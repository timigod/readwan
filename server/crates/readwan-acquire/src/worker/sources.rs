use crate::{
    Error, Result,
    feeds::{CATEGORIES, Indexer, Query},
    rules::{
        containment::Collected,
        release::FileFormat,
        scoring::{Candidate, Wanted, coverage, judge, rank},
        title::key,
    },
    source_provider::{Descriptor, Provider, Search},
    transfers::{Priority, sabnzbd, torbox},
    types::UnitKind,
    verifier::{Format, Stage},
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::PathBuf};

#[derive(Default)]
pub struct Sources {
    pub indexers: Vec<Indexer>,
    /// Stable operator-chosen IDs distinguish adapters with overlapping release IDs.
    pub providers: Vec<(String, Provider)>,
    pub sab: Option<(sabnzbd::Client, PathBuf)>,
    pub cloud: Option<torbox::Client>,
}

pub(super) enum Route<'a> {
    Provider(&'a Provider, Descriptor),
    Nzb(url::Url),
    Cloud(String),
}

pub(super) struct Offer<'a> {
    pub candidate: Candidate,
    pub route: Route<'a>,
    pub claim: Option<Format>,
    pub coverage: Option<Collected>,
}

#[derive(Serialize, Deserialize)]
pub(super) enum Ticket {
    Sab(String),
    Cloud(u64),
    Direct,
}

/// Common spellings of one unit, before falling back to the unqualified title.
fn targeted_queries(wanted: &Wanted) -> Vec<String> {
    let span = wanted.unit.span;
    let n = span.start();
    if n != span.end() {
        return vec![];
    }
    let title = wanted.titles[0].trim();
    let mut queries = Vec::new();
    if let Some(binding) = wanted.binding {
        queries.push(format!("{title} {} {n}", binding.as_str()));
    }
    let integer = n.fract() == 0.;
    match span.kind() {
        UnitKind::Volume => {
            if integer {
                queries.push(format!("{title} Vol {n:02.0}"));
                queries.push(format!("{title} v{n:02.0}"));
            } else {
                queries.push(format!("{title} Vol {n}"));
            }
            if let Some(subtitle) = &wanted.edition_title {
                let subtitle = subtitle.split_whitespace().collect::<Vec<_>>().join(" ");
                let suffix = key(&subtitle);
                if !suffix.is_empty() && !key(title).contains(&suffix) && subtitle.len() <= 300 {
                    let query = format!("{title} {subtitle}");
                    if !queries.iter().any(|q| key(q) == key(&query)) {
                        queries.push(query);
                    }
                }
            }
        }
        UnitKind::Issue | UnitKind::Chapter if integer => {
            queries.push(format!("{title} {n:03.0}"));
            if span.kind() == UnitKind::Issue && n < 100. {
                queries.push(format!("{title} {n}"));
            }
        }
        _ => {}
    }
    queries
}

impl Sources {
    pub(super) async fn search(
        &self,
        work_id: &str,
        wanted: &Wanted,
    ) -> Result<(Vec<Offer<'_>>, Vec<Candidate>)> {
        let title = &wanted.titles[0];
        let query = Search {
            work_id: work_id.into(),
            title: title.clone(),
            edition: wanted.unit.span,
            format: wanted.family,
            binding: wanted.binding,
        };
        let mut offers = HashMap::new();
        let mut unavailable = false;
        for (id, provider) in &self.providers {
            let Ok(found) = provider.search(&query).await else {
                unavailable = true;
                continue;
            };
            for d in found {
                let mut name = d.name.clone();
                for hint in &d.quality_hints {
                    if matches!(
                        hint.to_ascii_lowercase().as_str(),
                        "acbf" | "guided view" | "digital" | "digital-hd" | "scan" | "webrip"
                    ) {
                        name.push_str(&format!(" ({hint})"));
                    }
                }
                if let Some(format) = d.format_hint {
                    name.push_str(&format!(".{}", format.extension()));
                }
                let candidate = Candidate {
                    id: format!("{}:{id}:{}", id.len(), d.id),
                    name,
                    bytes: d.bytes,
                };
                offers.insert(
                    candidate.id.clone(),
                    Offer {
                        candidate,
                        claim: d.format_hint,
                        coverage: None,
                        route: Route::Provider(provider, d),
                    },
                );
            }
        }
        let mut indexed = HashMap::new();
        for text in targeted_queries(wanted) {
            unavailable |= self.indexer_search(&text, &mut indexed).await;
        }
        // Count distinct, usable offers. A page of the latest issues is no
        // reason to skip the fallback when looking for an older collection.
        if indexed
            .values()
            .filter(|o| judge(wanted, &o.candidate).is_ok())
            .take(3)
            .count()
            < 3
        {
            unavailable |= self.indexer_search(title.trim(), &mut indexed).await;
        }
        offers.extend(indexed);
        let ranked = rank(wanted, offers.values().map(|o| o.candidate.clone()));
        if unavailable && ranked.is_empty() {
            return Err(Error::Transport);
        }
        let mut all: Vec<_> = offers.values().map(|o| o.candidate.clone()).collect();
        all.sort_by_key(|c| (!judge(wanted, c).is_ok(), c.id.clone()));
        Ok((
            ranked
                .into_iter()
                .filter_map(|r| {
                    let mut offer = offers.remove(&r.candidate.id)?;
                    offer.coverage = Some(coverage(wanted, &r.release).ok()?);
                    if offer.claim.is_none() && r.release.formats.len() == 1 {
                        offer.claim = match r.release.formats.first()? {
                            FileFormat::Cbz => Some(Format::Cbz),
                            FileFormat::Epub => Some(Format::Epub),
                            FileFormat::Pdf => Some(Format::Pdf),
                            _ => None,
                        };
                    }
                    Some(offer)
                })
                .collect(),
            all,
        ))
    }

    /// Return whether any indexer was unavailable, keeping successful answers.
    async fn indexer_search<'a>(
        &'a self,
        text: &str,
        offers: &mut HashMap<String, Offer<'a>>,
    ) -> bool {
        let mut unavailable = false;
        for indexer in &self.indexers {
            let Ok(found) = indexer
                .search(&Query {
                    text,
                    categories: CATEGORIES,
                    limit: 100,
                })
                .await
            else {
                unavailable = true;
                continue;
            };
            for hit in found {
                let route = if let Some(magnet) = hit
                    .magnet
                    .map(|link| String::from(link.into_url()))
                    .or(hit.infohash)
                {
                    if self.cloud.is_none() {
                        continue;
                    }
                    Route::Cloud(magnet)
                } else if let Some(url) = hit.download {
                    if self.sab.is_none() {
                        continue;
                    }
                    Route::Nzb(url.into_url())
                } else {
                    continue;
                };
                offers
                    .entry(hit.candidate.id.clone())
                    .or_insert_with(|| Offer {
                        candidate: hit.candidate,
                        claim: None,
                        coverage: None,
                        route,
                    });
            }
        }
        unavailable
    }

    pub(super) async fn submit(&self, offer: &Offer<'_>, priority: Priority) -> Result<Ticket> {
        match &offer.route {
            Route::Provider(..) => Ok(Ticket::Direct),
            Route::Nzb(url) => {
                let (client, _) = self.sab.as_ref().ok_or(Error::Failed)?;
                Ok(Ticket::Sab(
                    client
                        .submit(
                            sabnzbd::Nzb::Url(url),
                            priority,
                            offer.candidate.bytes.unwrap_or(0),
                        )
                        .await?,
                ))
            }
            Route::Cloud(input) => Ok(Ticket::Cloud(
                self.cloud
                    .as_ref()
                    .ok_or(Error::Failed)?
                    .submit(input)
                    .await?
                    .id,
            )),
        }
    }

    pub(super) async fn collect(&self, ticket: &Ticket, stage: &Stage) -> Result<bool> {
        match ticket {
            Ticket::Direct => return Ok(stage.file().is_file()),
            Ticket::Sab(id) => {
                let (client, spool) = self.sab.as_ref().ok_or(Error::Failed)?;
                let path = match client.poll_status(id).await? {
                    crate::transfers::Poll::Complete(v) => v,
                    crate::transfers::Poll::Pending(s) => {
                        stage.record(&s).await?;
                        return Ok(false);
                    }
                    crate::transfers::Poll::Missing => return Err(Error::NotFound("transfer")),
                    crate::transfers::Poll::Failed(e) => return Err(e),
                };
                client.collect(&path, spool, stage).await?;
            }
            Ticket::Cloud(id) => {
                let cloud = self.cloud.as_ref().ok_or(Error::Failed)?;
                let files = match cloud.poll_status(*id).await? {
                    crate::transfers::Poll::Complete(v) => v,
                    crate::transfers::Poll::Pending(s) => {
                        stage.record(&s).await?;
                        return Ok(false);
                    }
                    crate::transfers::Poll::Missing => return Err(Error::NotFound("transfer")),
                    crate::transfers::Poll::Failed(e) => return Err(e),
                };
                let mut matches = files.iter().filter(|f| {
                    f.name.rsplit_once('.').is_some_and(|(_, ext)| {
                        matches!(
                            ext.to_ascii_lowercase().as_str(),
                            "cbz" | "epub" | "pdf" | "zip"
                        )
                    })
                });
                let file = matches.next().ok_or(Error::Failed)?;
                if matches.next().is_some() {
                    return Err(Error::Failed);
                }
                cloud.download(*id, file.id, stage).await?;
            }
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{rules::containment::Span, types::FormatFamily};

    fn wanted(kind: UnitKind, number: f64, subtitle: Option<&str>) -> Wanted {
        Wanted {
            family: FormatFamily::Comic,
            binding: None,
            titles: vec!["Absolute Batman".into()],
            edition_title: subtitle.map(str::to_owned),
            creators: vec![],
            first_year: Some(2025),
            series_volume: None,
            has_namesake: false,
            unit: Collected {
                span: Span::one(kind, number).unwrap(),
                contents: vec![],
            },
            collections: vec![],
            language: None,
        }
    }

    #[test]
    fn index_queries_are_bounded_and_specific_to_the_unit() {
        use UnitKind::*;
        let queries = |kind, number, text| targeted_queries(&wanted(kind, number, text));
        assert_eq!(
            queries(Volume, 1., Some("  The   Zoo ")),
            [
                "Absolute Batman Vol 01",
                "Absolute Batman v01",
                "Absolute Batman The Zoo"
            ]
        );
        for repeated in [" ", "Batman", "v01", "Vol. 01"] {
            assert_eq!(
                queries(Volume, 1., Some(repeated)),
                ["Absolute Batman Vol 01", "Absolute Batman v01"]
            );
        }
        assert_eq!(queries(Volume, 1.5, None), ["Absolute Batman Vol 1.5"]);
        assert_eq!(
            queries(Issue, 1., None),
            ["Absolute Batman 001", "Absolute Batman 1"]
        );
        assert_eq!(
            queries(Issue, 99., None),
            ["Absolute Batman 099", "Absolute Batman 99"]
        );
        assert_eq!(queries(Issue, 100., None), ["Absolute Batman 100"]);
        assert_eq!(queries(Chapter, 7., None), ["Absolute Batman 007"]);
        assert!(queries(Chapter, 7.5, None).is_empty());
        assert!(queries(Issue, 0.5, None).is_empty());
        assert!(queries(Book, 1., None).is_empty());
        let mut run = wanted(Volume, 1., None);
        run.unit.span = Span::new(Volume, 1., 4.).unwrap();
        assert!(targeted_queries(&run).is_empty());
    }
}
