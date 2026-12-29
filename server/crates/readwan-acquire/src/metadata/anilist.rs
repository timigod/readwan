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
    "id format countryOfOrigin tags { name } startDate { year } status chapters volumes popularity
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
            Ok(self
                .page(q, Duration::from_secs(7))
                .await?
                .0
                .into_iter()
                .filter(|r| r.family == q.family)
                .take(q.limit as usize)
                .collect())
        })
    }
    fn page<'a>(
        &'a self,
        q: &'a SearchQuery,
        budget: Duration,
    ) -> BoxFuture<'a, Result<(Vec<WorkRecord>, bool)>> {
        Box::pin(async move {
            let deadline = tokio::time::Instant::now() + budget;
            let mut rows = Vec::new();
            let query = format!(
                "query($search:String!,$limit:Int!,$page:Int!) {{ Page(page:$page,perPage:$limit) {{ pageInfo {{ hasNextPage }} media(search:$search,type:MANGA,format_not:NOVEL,isAdult: false,sort:[SEARCH_MATCH,POPULARITY_DESC]) {{ {FIELDS} }} }} }}"
            );
            for page in 1..=super::MAX_PAGES {
                let call = self.query(
                    query.clone(),
                    json!({"search":q.text,"limit":q.limit,"page":page}),
                );
                let answer = tokio::time::timeout_at(deadline, call)
                    .await
                    .unwrap_or(Err(MetadataError::Unreachable(SOURCE)));
                let data = match answer {
                    Ok(d) => d,
                    Err(_) if page > 1 => break,
                    Err(e) => return Err(e),
                };
                let Some(media) = data["Page"]["media"].as_array() else {
                    if page > 1 {
                        break;
                    }
                    return Err(MetadataError::Malformed(SOURCE));
                };
                rows.extend(media.iter().filter_map(record));
                if data["Page"]["pageInfo"]["hasNextPage"] != true {
                    return Ok((rows, false));
                }
            }
            Ok((rows, true))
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
