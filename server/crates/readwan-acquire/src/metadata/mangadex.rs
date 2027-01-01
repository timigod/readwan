//! The format tag, independent of language and country, identifies a vertical series.
use super::{
    Connection, Limit, MetadataError, MetadataProvider, Result, SearchCategories, SearchQuery,
    WorkDetails, WorkRecord, http::Api, plain_text,
};
use crate::{
    clock::BoxFuture,
    rules::discover::Evidence,
    types::{FormatFamily, Provider, UnitKind, WorkStatus},
};
use serde_json::Value;
use std::time::Duration;

const SOURCE: Provider = Provider::MangaDex;
const LONG_STRIP: &str = "3e2b8dae-350e-4ab8-a8ce-016e844b9f0d";
const DOUJINSHI: &str = "b13b2a48-c720-44a9-9c77-39c9979373fb";
pub struct MangaDex(Api);

fn record(item: &Value, categories: SearchCategories) -> Option<WorkRecord> {
    let id = uuid::Uuid::parse_str(item["id"].as_str()?).ok()?;
    let a = &item["attributes"];
    if !matches!(a["contentRating"].as_str(), Some("safe" | "suggestive")) && !categories.adult {
        return None;
    }
    let tagged = |id: &str| {
        a["tags"]
            .as_array()
            .is_some_and(|tags| tags.iter().any(|t| t["id"] == id))
    };
    let doujinshi = tagged(DOUJINSHI);
    if doujinshi && !categories.doujinshi {
        return None;
    }
    let strip = tagged(LONG_STRIP);
    let family = if strip {
        FormatFamily::Webtoon
    } else {
        FormatFamily::Manga
    };
    let mut titles = vec![];
    for field in std::iter::once(&a["title"]).chain(a["altTitles"].as_array().into_iter().flatten())
    {
        for name in std::iter::once(&field["en"])
            .chain(field.as_object().into_iter().flat_map(|o| o.values()))
        {
            if let Some(name) = name.as_str().map(str::trim).filter(|n| !n.is_empty())
                && !titles.iter().any(|s| s == name)
            {
                titles.push(name.to_owned());
            }
        }
    }
    let mut titles = titles.into_iter();
    let mut creators = vec![];
    let mut cover_url = None;
    for rel in item["relationships"].as_array().into_iter().flatten() {
        let fields = &rel["attributes"];
        match rel["type"].as_str() {
            Some("author") => {
                if let Some(name) = fields["name"].as_str() {
                    creators.push(name.to_owned())
                }
            }
            Some("cover_art") => {
                if let Some(file) = fields["fileName"].as_str()
                    && file
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
                    && !file.is_empty()
                {
                    cover_url = Some(format!(
                        "https://uploads.mangadex.org/covers/{id}/{file}.512.jpg"
                    ));
                }
            }
            _ => {}
        }
    }
    let count = |k: &str| a[k].as_str()?.parse::<usize>().ok().filter(|n| *n > 0);
    let (chapters, volumes) = (count("lastChapter"), count("lastVolume"));
    let (unit, n) = if strip || volumes.is_none() && chapters.is_some() {
        (UnitKind::Chapter, chapters)
    } else {
        (UnitKind::Volume, volumes)
    };
    Some(WorkRecord {
        provider: SOURCE,
        external_id: id.to_string(),
        family,
        title: titles.next()?,
        aliases: titles.collect(),
        creators,
        status: match a["status"].as_str() {
            Some("completed") => WorkStatus::Completed,
            Some("ongoing") => WorkStatus::Ongoing,
            Some("hiatus") => WorkStatus::Hiatus,
            _ => WorkStatus::Unknown,
        },
        first_year: a["year"].as_i64(),
        series_volume: None,
        unit_kind: Some(unit),
        binding: None,
        latest_unit: n.map(|n| n as f64),
        unit_count: n,
        publisher: None,
        cover_url,
        description: a["description"]["en"].as_str().and_then(plain_text),
        attribution_url: format!("https://mangadex.org/title/{id}"),
        credits: vec![],
        evidence: Evidence {
            chapters,
            volumes,
            doujinshi,
            // MangaUpdates URLs encode the numeric series ID in base 36.
            links: [
                ("al", Provider::AniList, 10),
                ("mu", Provider::MangaUpdates, 36),
            ]
            .into_iter()
            .filter_map(|(field, provider, radix)| {
                let raw = a["links"][field].as_str()?;
                let id = u64::from_str_radix(raw, radix).ok()?;
                (id > 0).then(|| (provider, id.to_string()))
            })
            .collect(),
            ..Default::default()
        },
    })
}

impl MangaDex {
    pub fn at(connection: Connection) -> Result<Self> {
        Api::new(
            SOURCE,
            connection,
            Default::default(),
            &[Limit::spaced(4, Duration::from_secs(1))],
            &[],
        )
        .map(Self)
    }
}
const INCLUDE: [(&str, &str); 2] = [("includes[]", "cover_art"), ("includes[]", "author")];
impl MetadataProvider for MangaDex {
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
            super::paginate(
                SOURCE,
                budget,
                |rows| rows.len() >= q.limit as usize,
                |page: super::PageNumber| async move {
                    let mut req = self
                        .0
                        .get(&["manga"])?
                        .query(&INCLUDE)
                        .query(&[
                            ("contentRating[]", "safe"),
                            ("contentRating[]", "suggestive"),
                            ("title", q.text.as_str()),
                        ])
                        .query(&[("limit", q.limit as usize), ("offset", page.offset)]);
                    if !q.categories.doujinshi {
                        req = req.query(&[("excludedTags[]", DOUJINSHI)]);
                    }
                    if q.categories.adult {
                        req = req.query(&[
                            ("contentRating[]", "erotica"),
                            ("contentRating[]", "pornographic"),
                        ]);
                    }
                    let body: Value = self.0.search_json("manga", req, page.index > 0).await?;
                    let rows = body["data"]
                        .as_array()
                        .filter(|_| body["result"] == "ok")
                        .ok_or(MetadataError::Malformed(SOURCE))?;
                    let more = body["total"]
                        .as_u64()
                        .is_some_and(|n| n as usize > page.offset + rows.len());
                    Ok((
                        rows.iter()
                            .filter_map(|r| record(r, q.categories))
                            .collect(),
                        page.next(rows.len(), more),
                    ))
                },
            )
            .await
        })
    }
    fn fetch<'a>(&'a self, id: &'a str) -> BoxFuture<'a, Result<WorkDetails>> {
        Box::pin(async move {
            let id = uuid::Uuid::parse_str(id)
                .map_err(|_| MetadataError::NotFound(SOURCE))?
                .to_string();
            let data: Value = self
                .0
                .json("manga", self.0.get(&["manga", &id])?.query(&INCLUDE))
                .await?;
            let work = record(
                &data["data"],
                SearchCategories {
                    adult: true,
                    doujinshi: true,
                },
            )
            .filter(|w| w.external_id == id)
            .ok_or(MetadataError::Malformed(SOURCE))?;
            Ok(WorkDetails {
                work,
                editions: vec![],
                partial: false,
            })
        })
    }
}
