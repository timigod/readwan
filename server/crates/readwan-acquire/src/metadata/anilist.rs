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
    "id format isAdult genres countryOfOrigin tags { name } startDate { year } status chapters volumes popularity
 title { english romaji native } synonyms description(asHtml: false) coverImage { extraLarge large }
 siteUrl staff(perPage: 6) { edges { role node { name { full native } } } }";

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
    let mut native_creators = vec![];
    for edge in v["staff"]["edges"].as_array().into_iter().flatten() {
        if matches!(
            edge["role"]
                .as_str()
                .and_then(|role| role.split(" (").next()),
            Some("Story" | "Art" | "Story & Art" | "Original Story")
        ) && let Some(n) = edge["node"]["name"]["full"].as_str()
            && !creators.iter().any(|c| c == n)
        {
            creators.push(n.to_owned());
            if let Some(native) = edge["node"]["name"]["native"].as_str() {
                native_creators.push(native.to_owned());
            }
        }
    }
    let count = |field: &str| v[field].as_u64().map(|n| n as usize);
    let (chapters, volumes) = (count("chapters"), count("volumes"));
    let vertical = v["tags"].as_array().is_some_and(|tags| {
        tags.iter()
            .any(|t| t["name"] == "Webtoon" || t["name"] == "Long Strip")
    });
    // Origin is a display fallback only when counts do not distinguish the layouts.
    let family = match (vertical, chapters, volumes) {
        (true, _, _) => FormatFamily::Webtoon,
        (_, None, Some(_)) => FormatFamily::Manga,
        (_, Some(_), None) if v["countryOfOrigin"] != "JP" => FormatFamily::Webtoon,
        _ if v["countryOfOrigin"] == "KR" => FormatFamily::Webtoon,
        _ => FormatFamily::Manga,
    };
    // Use the reported unit when only one count is available.
    let (unit, n) = match (family, chapters, volumes) {
        (_, Some(_), None) | (FormatFamily::Webtoon, Some(_), _) => (UnitKind::Chapter, chapters),
        (FormatFamily::Webtoon, None, Some(_)) => (UnitKind::Volume, volumes),
        (FormatFamily::Webtoon, None, None) => (UnitKind::Chapter, None),
        _ => (UnitKind::Volume, volumes),
    };
    let cover_url = ["extraLarge", "large"]
        .iter()
        .find_map(|size| web_url(v["coverImage"][size].as_str().map(String::from)));
    Some(WorkRecord {
        evidence: Evidence {
            native_creators,
            country: v["countryOfOrigin"].as_str().map(str::to_owned),
            labels: v["format"]
                .as_str()
                .map(str::to_owned)
                .into_iter()
                .collect(),
            layout_unknown: !vertical,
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
    async fn query(
        &self,
        query: String,
        variables: Value,
        page: Option<super::PageNumber>,
    ) -> Result<Value> {
        let request = self
            .0
            .post(&[])?
            .json(&json!({ "query":query,"variables":variables }));
        let reply: Value = match page {
            Some(page) => self.0.search_json("media", request, page.index > 0).await?,
            None => self.0.json_once("media", request).await?,
        };
        reply
            .get("data")
            .filter(|v| v.is_object() && reply["errors"].as_array().is_none_or(Vec::is_empty))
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
    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        budget: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>> {
        Box::pin(async move {
            let categories = super::SearchCategories::requested(q);
            let adult_filter = if categories.adult {
                ""
            } else {
                "isAdult: false,"
            };
            let query = format!(
                "query($search:String!,$limit:Int!,$page:Int!) {{ Page(page:$page,perPage:$limit) {{ pageInfo {{ hasNextPage }} media(search:$search,type:MANGA,format_not:NOVEL,{adult_filter}sort:[SEARCH_MATCH,POPULARITY_DESC]) {{ {FIELDS} }} }} }}"
            );
            super::paginate(
                SOURCE,
                budget,
                |rows| rows.len() >= q.limit as usize,
                |page: super::PageNumber| {
                    let call = self.query(
                        query.clone(),
                        json!({"search":q.text,"limit":q.limit,"page":page.index + 1}),
                        Some(page),
                    );
                    async move {
                        let data = call.await?;
                        let media = data["Page"]["media"]
                            .as_array()
                            .ok_or(MetadataError::Malformed(SOURCE))?;
                        let more = data["Page"]["pageInfo"]["hasNextPage"] == true;
                        Ok((
                            media
                                .iter()
                                .filter(|item| {
                                    (categories.adult || item["isAdult"] != true)
                                        && item["genres"]
                                            .as_array()
                                            .into_iter()
                                            .flatten()
                                            .filter_map(Value::as_str)
                                            .chain(
                                                item["tags"]
                                                    .as_array()
                                                    .into_iter()
                                                    .flatten()
                                                    .filter_map(|tag| tag["name"].as_str()),
                                            )
                                            .all(|genre| categories.allows(genre))
                                })
                                .filter_map(record)
                                .collect(),
                            page.next(media.len(), more),
                        ))
                    }
                },
            )
            .await
        })
    }
    fn fetch<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(async move {
            let query = format!("query($id:Int!) {{ Media(id: $id, type: MANGA) {{ {FIELDS} }} }}");
            let data = self
                .query(query, json!({"id":numeric_id(SOURCE,id)?}), None)
                .await?;
            let work = record(&data["Media"])
                .filter(|r| r.external_id == id)
                .ok_or(MetadataError::NotFound(SOURCE))?;
            Ok(WorkDetails {
                work,
                editions: vec![],
                partial: false,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_does_not_override_layout_or_available_units() {
        let mut row = json!({"id":1,"format":"MANGA","countryOfOrigin":"KR","title":{"english":"Tide"},"volumes":8,"siteUrl":"https://anilist.co/manga/1"});
        let print = record(&row).unwrap();
        assert_eq!(print.family, FormatFamily::Manga);
        assert!(print.evidence.layout_unknown);
        row["countryOfOrigin"] = json!("CN");
        row["chapters"] = json!(80);
        row["volumes"] = Value::Null;
        let serial = record(&row).unwrap();
        assert_eq!(serial.family, FormatFamily::Webtoon);
        assert_eq!(serial.latest_unit, Some(80.));
        assert!(serial.evidence.layout_unknown);
        row["tags"] = json!([{"name":"Long Strip"}]);
        assert!(!record(&row).unwrap().evidence.layout_unknown);
    }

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
