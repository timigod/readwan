use crate::{
    Error, Result,
    feeds::{CATEGORIES, Indexer, Query},
    rules::{
        containment::Collected,
        release::FileFormat,
        scoring::{Candidate, Wanted, coverage, rank},
    },
    source_provider::{Descriptor, Provider, Search},
    transfers::{Priority, sabnzbd, torbox},
    verifier::{Format, Stage},
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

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

impl Sources {
    pub(super) async fn search(&self, work_id: &str, wanted: &Wanted) -> Result<Vec<Offer<'_>>> {
        let title = &wanted.titles[0];
        let query = Search {
            work_id: work_id.into(),
            title: title.clone(),
            edition: wanted.unit.span,
            format: wanted.family,
        };
        let mut offers = std::collections::HashMap::new();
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
        for indexer in &self.indexers {
            let Ok(found) = indexer
                .search(&Query {
                    text: title,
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
                offers.insert(
                    hit.candidate.id.clone(),
                    Offer {
                        candidate: hit.candidate,
                        claim: None,
                        coverage: None,
                        route,
                    },
                );
            }
        }
        let ranked = rank(wanted, offers.values().map(|o| o.candidate.clone()));
        if unavailable && ranked.is_empty() {
            return Err(Error::Transport);
        }
        Ok(ranked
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
            .collect())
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
                let Some(path) = client.poll(id).await? else {
                    return Ok(false);
                };
                client.collect(&path, spool, stage).await?;
            }
            Ticket::Cloud(id) => {
                let cloud = self.cloud.as_ref().ok_or(Error::Failed)?;
                let Some(files) = cloud.poll(*id).await? else {
                    return Ok(false);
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
