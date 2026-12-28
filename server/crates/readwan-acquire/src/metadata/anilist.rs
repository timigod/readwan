//! On-demand manga and manhwa lookups. Search and detail share the same fields.
use super::{
    Connection, Limit, MetadataError, MetadataProvider, Result, SearchQuery, WorkDetails,
    WorkRecord, http::Api, numeric_id, plain_text, web_url,
};
use crate::{
    clock::BoxFuture,
    rules::discover::Evidence,
    types::{FormatFamily, Provider, UnitKind, WorkStatus},
};
use serde_json::{Value, json};
use std::time::Duration;

const SOURCE: Provider = Provider::AniList;
const FIELDS: &str =
    "id format countryOfOrigin startDate { year } status chapters volumes popularity
 title { english romaji native } synonyms description(asHtml: false) coverImage { extraLarge large }
 siteUrl staff(perPage: 6) { edges { role node { name { full } } } }";

pub struct AniList(Api);

fn record(v: &Value) -> Option<WorkRecord> {
    if v["format"] == "NOVEL" {
        return None;
    }
    let id = v["id"].as_u64()?;
    let mut names = Vec::new();
    for t in ["english", "romaji", "native"]
        .iter()
        .map(|k| &v["title"][k])
        .chain(v["synonyms"].as_array().into_iter().flatten())
    {
        if let Some(s) = t.as_str().map(str::trim).filter(|s| !s.is_empty())
            && !names.iter().any(|n| n == s)
        {
            names.push(s.to_owned())
        }
    }
    let mut names = names.into_iter();
    let title = names.next()?;
    let mut creators = vec![];
    for edge in v["staff"]["edges"].as_array().into_iter().flatten() {
        if matches!(
            edge["role"]
                .as_str()
                .and_then(|role| role.split(" (").next()),
            Some("Story" | "Art" | "Story & Art" | "Original Story")
        ) && let Some(n) = edge["node"]["name"]["full"].as_str()
            && !creators.iter().any(|c| c == n)
        {
            creators.push(n.to_owned())
        }
    }
    let family = if v["countryOfOrigin"] == "KR" {
        FormatFamily::Webtoon
    } else {
        FormatFamily::Manga
    };
    let count = |field: &str| v[field].as_u64().map(|n| n as usize);
    let (chapters, volumes) = (count("chapters"), count("volumes"));
    // Ongoing manga on AniList omit volume counts until finished; volumes remain the primary unit.
    let (unit, n) = match (family, chapters, volumes) {
        (FormatFamily::Webtoon, Some(_), _) => (UnitKind::Chapter, chapters),
        (FormatFamily::Webtoon, None, Some(_)) => (UnitKind::Volume, volumes),
        (FormatFamily::Webtoon, None, None) => (UnitKind::Chapter, None),
        _ => (UnitKind::Volume, volumes),
    };
    let cover_url = ["extraLarge", "large"]
        .iter()
        .find_map(|size| web_url(v["coverImage"][size].as_str().map(String::from)));
    Some(WorkRecord {
        evidence: Evidence {
            chapters,
            volumes,
            popularity: count("popularity").unwrap_or_default(),
            ..Default::default()
        },
        provider: SOURCE,
        external_id: id.to_string(),
        family,
        title,
        creators,
        aliases: names.collect(),
        status: match v["status"].as_str() {
            Some("FINISHED") => WorkStatus::Completed,
            Some("RELEASING") => WorkStatus::Ongoing,
            Some("HIATUS") => WorkStatus::Hiatus,
            _ => WorkStatus::Unknown,
        },
        first_year: v["startDate"]["year"].as_i64(),
        series_volume: None,
        unit_kind: Some(unit),
        binding: None,
        latest_unit: n.map(|n| n as f64),
        unit_count: n,
        publisher: None,
        cover_url,
        description: v["description"].as_str().and_then(plain_text),
        attribution_url: web_url(v["siteUrl"].as_str().map(String::from))?,
        credits: vec![],
    })
}
impl AniList {
    pub fn at(connection: Connection) -> Result<Self> {
        Api::new(
            SOURCE,
            connection,
            Default::default(),
            &[Limit {
                requests: 60,
                window: Duration::from_secs(60),
                burst: 10,
            }],
            &[],
        )
        .map(Self)
    }
    async fn query(&self, query: String, variables: Value) -> Result<Value> {
        let reply: Value = self
            .0
            .json_once(
                "media",
                self.0
                    .post(&[])?
                    .json(&json!({ "query":query,"variables":variables })),
            )
            .await?;
        reply
            .get("data")
            .filter(|v| v.is_object())
            .cloned()
            .ok_or(MetadataError::Malformed(SOURCE))
    }
}
impl MetadataProvider for AniList {
    fn provider(&self) -> Provider {
        SOURCE
    }
    fn families(&self) -> &'static [FormatFamily] {
        &[FormatFamily::Manga, FormatFamily::Webtoon]
    }
    fn search<'a>(&'a self, q: &'a SearchQuery) -> BoxFuture<'a, Result<Vec<WorkRecord>>> {
        Box::pin(async move {
            let query = format!(
                "query($search:String!,$limit:Int!) {{ Page(perPage: $limit) {{ media(search: $search, type: MANGA, sort: [SEARCH_MATCH, POPULARITY_DESC]) {{ {FIELDS} }} }} }}"
            );
            let data = self
                .query(query, json!({"search":q.text,"limit":q.limit}))
                .await?;
            Ok(data["Page"]["media"]
                .as_array()
                .ok_or(MetadataError::Malformed(SOURCE))?
                .iter()
                .filter_map(record)
                .collect())
        })
    }
    fn fetch<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(async move {
            let query = format!("query($id:Int!) {{ Media(id: $id, type: MANGA) {{ {FIELDS} }} }}");
            let data = self
                .query(query, json!({"id":numeric_id(SOURCE,id)?}))
                .await?;
            let work = record(&data["Media"])
                .filter(|r| r.external_id == id)
                .ok_or(MetadataError::NotFound(SOURCE))?;
            Ok(WorkDetails {
                work,
                editions: vec![],
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ongoing_manga_without_volume_count_still_uses_volumes() {
        let raw = json!({
            "id": 30002,
            "format": "MANGA",
            "countryOfOrigin": "JP",
            "startDate": { "year": 1989 },
            "status": "RELEASING",
            "chapters": null,
            "volumes": null,
            "popularity": 250000,
            "title": { "english": "Berserk", "romaji": "Berserk", "native": "ベルセルク" },
            "synonyms": [],
            "description": null,
            "coverImage": { "extraLarge": "https://s4.anilist.co/berserk.jpg" },
            "siteUrl": "https://anilist.co/manga/30002",
            "staff": { "edges": [] }
        });
        let rec = record(&raw).unwrap();
        assert_eq!(rec.family, FormatFamily::Manga);
        assert_eq!(rec.unit_kind, Some(UnitKind::Volume));
        assert_eq!(rec.unit_count, None);
    }
}
