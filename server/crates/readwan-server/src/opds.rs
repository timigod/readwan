//! An OPDS 1.2 catalogue for e-reader apps, at `/opds`.

use std::fmt::Write;

use axum::{
    extract::{Path, Query, State},
    http::header::CONTENT_TYPE,
    response::{IntoResponse, Response},
};
use readwan_auth::{Principal, Scope};
use serde::Deserialize;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{
    App,
    catalog::{self, Edition, Search, Sort},
    db::now,
    error::{ApiError, Result},
    library::Format,
};

const PAGE_SIZE: u32 = 50;
const NAVIGATION: &str = "application/atom+xml;profile=opds-catalog;kind=navigation";
const ACQUISITION: &str = "application/atom+xml;profile=opds-catalog;kind=acquisition";
const ENTRY: &str = "application/atom+xml;type=entry;profile=opds-catalog";
const NAMESPACES: &str = "xmlns=\"http://www.w3.org/2005/Atom\" xmlns:dc=\"http://purl.org/dc/terms/\" \
                          xmlns:opds=\"http://opds-spec.org/2010/catalog\"";

/// Escaped text. Control characters cannot appear in XML at all, so they are dropped.
fn esc(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\t' | '\n' | '\r' => out.push(' '),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => {}
            c => out.push(c),
        }
    }
    out
}

fn date(ms: i64) -> String {
    OffsetDateTime::from_unix_timestamp(ms / 1000)
        .ok()
        .and_then(|time| time.format(&Rfc3339).ok())
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_owned())
}

fn atom(kind: &'static str, xml: String) -> Response {
    let body = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{xml}");
    ([(CONTENT_TYPE, kind)], body).into_response()
}

fn feed(app: &App, path: &str, title: &str, kind: &str, updated: i64, links: &str, entries: &str) -> String {
    format!(
        "<feed {NAMESPACES}><id>urn:readwan:{path}</id><title>{title}</title><updated>{updated}</updated>\
         <author><name>{name}</name></author>\
         <link rel=\"self\" href=\"{path}\" type=\"{kind}\"/>\
         <link rel=\"start\" href=\"/opds\" type=\"{NAVIGATION}\"/>\
         <link rel=\"search\" href=\"/opds/search.xml\" type=\"application/opensearchdescription+xml\"/>\
         {links}{entries}</feed>",
        path = esc(path),
        title = esc(title),
        updated = date(updated),
        name = esc(&app.capabilities.instance_name),
    )
}

fn shelf_title(format: Format) -> &'static str {
    match format {
        Format::Manga => "Manga",
        Format::Webtoon => "Webtoons",
        Format::Comic => "Comics",
        Format::Epub => "Books",
        Format::Pdf => "PDFs",
    }
}

pub async fn root(State(app): State<App>, principal: Principal) -> Result<Response> {
    let mut entries = String::new();
    let mut updated = 0;
    let mut add = |path: &str, title: &str, rel: &str, count: i64, newest: i64| {
        let noun = if count == 1 { "title" } else { "titles" };
        write!(
            entries,
            "<entry><id>urn:readwan:{path}</id><title>{title}</title><updated>{}</updated>\
             <content type=\"text\">{count} {noun}</content>\
             <link rel=\"{rel}\" href=\"{path}\" type=\"{ACQUISITION}\"/></entry>",
            date(newest)
        )
        .expect("writing to a string");
    };
    let newest = |search| {
        let (app, principal) = (&app, &principal);
        async move {
            let found = catalog::search(app, principal, &search).await?;
            Ok::<_, ApiError>((found.total, found.editions.first().map_or(0, |e| e.added_at)))
        }
    };
    let latest = Search { sort: Sort::Added, limit: Some(1), ..Default::default() };
    let (total, last) = newest(latest.clone()).await?;
    updated = updated.max(last);
    add("/opds/new", "Recently added", "http://opds-spec.org/sort/new", total, last);
    for format in Format::ALL {
        let (count, last) = newest(Search { format: Some(format), ..latest.clone() }).await?;
        if count > 0 {
            add(&format!("/opds/shelves/{}", format.name()), shelf_title(format), "subsection", count, last);
        }
    }
    let title = &app.capabilities.instance_name;
    Ok(atom(NAVIGATION, feed(&app, "/opds", title, NAVIGATION, updated, "", &entries)))
}

#[derive(Default, Deserialize)]
pub struct ListQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    page: u32,
}

pub async fn newest(state: State<App>, principal: Principal, Query(query): Query<ListQuery>) -> Result<Response> {
    let search = Search { sort: Sort::Added, ..Default::default() };
    acquisition(&state, &principal, "/opds/new", "Recently added", "", search, query.page).await
}

pub async fn shelf(
    state: State<App>,
    principal: Principal,
    Path(format): Path<Format>,
    Query(query): Query<ListQuery>,
) -> Result<Response> {
    let search = Search { format: Some(format), ..Default::default() };
    let path = format!("/opds/shelves/{}", format.name());
    acquisition(&state, &principal, &path, shelf_title(format), "", search, query.page).await
}

pub async fn search(state: State<App>, principal: Principal, Query(query): Query<ListQuery>) -> Result<Response> {
    let encoded: String = url::form_urlencoded::byte_serialize(query.q.as_bytes()).collect();
    let search = Search { q: query.q, ..Default::default() };
    acquisition(&state, &principal, "/opds/search", "Search", &format!("q={encoded}&"), search, query.page).await
}

async fn acquisition(
    app: &App,
    principal: &Principal,
    path: &str,
    title: &str,
    keep: &str,
    search: Search,
    page: u32,
) -> Result<Response> {
    let offset = page.checked_mul(PAGE_SIZE).ok_or(ApiError::NOT_FOUND)?;
    let found = catalog::search(app, principal, &Search { offset, limit: Some(PAGE_SIZE), ..search }).await?;
    let link = |rel: &str, page: u32| {
        let href = esc(&format!("{path}?{keep}page={page}"));
        format!("<link rel=\"{rel}\" href=\"{href}\" type=\"{ACQUISITION}\"/>")
    };
    let mut links = String::new();
    if page > 0 {
        links += &link("previous", page - 1);
    }
    if (offset as i64 + PAGE_SIZE as i64) < found.total {
        links += &link("next", page + 1);
    }
    let updated = found.editions.iter().map(|e| e.added_at).max().unwrap_or_else(now);
    let mut entries = String::new();
    for edition in &found.editions {
        entries += &entry(app, principal, edition, "").await;
    }
    let this = format!("{path}?{keep}page={page}");
    Ok(atom(ACQUISITION, feed(app, &this, title, ACQUISITION, updated, &links, &entries)))
}

async fn entry(app: &App, principal: &Principal, edition: &Edition, namespaces: &str) -> String {
    let id = &edition.id;
    let mut xml = format!(
        "<entry{namespaces}><id>urn:readwan:edition:{id}</id><title>{}</title><updated>{}</updated>",
        esc(&edition.title),
        date(edition.added_at),
    );
    if let Some(creator) = &edition.creator {
        xml += &format!("<author><name>{}</name></author>", esc(creator));
    }
    if let Some(language) = &edition.language {
        xml += &format!("<dc:language>{}</dc:language>", esc(language));
    }
    if let Some(series) = &edition.series {
        xml += &format!("<summary type=\"text\">{}</summary>", esc(series));
    }
    xml += &format!("<link rel=\"alternate\" href=\"/opds/editions/{id}\" type=\"{ENTRY}\"/>");
    if edition.has_cover && app.library.cover(id).await.is_some() {
        for rel in ["http://opds-spec.org/image", "http://opds-spec.org/image/thumbnail"] {
            xml += &format!("<link rel=\"{rel}\" href=\"/opds/editions/{id}/cover\" type=\"image/jpeg\"/>");
        }
    }
    // Only offered to readers that may use it.
    if principal.may(Scope::Download, edition.format.name()) {
        xml += &format!(
            "<link rel=\"http://opds-spec.org/acquisition\" href=\"/opds/editions/{id}/file\" type=\"{}\" \
             length=\"{}\"/>",
            edition.format.media_type(),
            edition.byte_length,
        );
    }
    xml + "</entry>"
}

pub async fn edition(State(app): State<App>, principal: Principal, Path(id): Path<String>) -> Result<Response> {
    let edition = catalog::edition(&app, &principal, Scope::Browse, &id).await?;
    Ok(atom(ENTRY, entry(&app, &principal, &edition, &format!(" {NAMESPACES}")).await))
}

pub async fn search_description(State(app): State<App>, _: Principal) -> Response {
    let name: String = app.capabilities.instance_name.chars().take(16).collect();
    let xml = format!(
        "<OpenSearchDescription xmlns=\"http://a9.com/-/spec/opensearch/1.1/\"><ShortName>{}</ShortName>\
         <Description>Search this library</Description><InputEncoding>UTF-8</InputEncoding>\
         <Url type=\"{ACQUISITION}\" template=\"/opds/search?q={{searchTerms}}\"/></OpenSearchDescription>",
        esc(&name)
    );
    atom("application/opensearchdescription+xml", xml)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_and_dates_are_valid_xml() {
        assert_eq!(esc("a<b> & \"c\"\u{0}\u{8}\n"), "a&lt;b&gt; &amp; &quot;c&quot; ");
        assert_eq!(date(1_798_329_600_123), "2026-12-27T00:00:00Z");
    }
}
