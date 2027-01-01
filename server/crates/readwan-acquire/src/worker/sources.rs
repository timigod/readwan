use crate::{
    Error, Result,
    feeds::{Indexer, Query},
    rules::{
        containment::Collected,
        quality::Quality,
        release::FileFormat,
        scoring::{Candidate, Wanted, coverage, judge, rank},
        title::key,
    },
    source_provider::{Descriptor, Provider, Search},
    transfers::{Priority, sabnzbd, torbox},
    types::UnitKind,
    verifier::{Format, Stage},
};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    time::Duration,
};
use tokio::time::{Instant, timeout, timeout_at};

#[derive(Default)]
pub struct Sources {
    pub indexers: Vec<Indexer>,
    /// Stable operator-chosen IDs distinguish adapters with overlapping release IDs.
    pub providers: Vec<(String, Provider)>,
    pub sab: Option<(sabnzbd::Client, PathBuf)>,
    pub cloud: Option<torbox::Client>,
}

impl Sources {
    pub fn can_download(&self) -> bool {
        !self.providers.is_empty()
            || (!self.indexers.is_empty() && (self.sab.is_some() || self.cloud.is_some()))
    }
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
}

/// Only a ranked release with proven coverage can be queued. Keep the prediction
/// and score from that same reading of its name through transfer selection.
pub(super) struct Eligible<'a> {
    pub offer: Offer<'a>,
    pub prediction: Quality,
    pub score: i32,
    pub resolved: Option<(crate::rules::release::Release, crate::selector::Scope)>,
    pub coverage: Collected,
}

#[derive(Clone, Serialize, Deserialize)]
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
        worker: &super::Worker,
        intent: &crate::state::Intent,
        wanted: &Wanted,
        excluded: &HashSet<String>,
    ) -> Result<(Vec<Eligible<'_>>, Vec<Candidate>)> {
        let title = &wanted.titles[0];
        let query = Search {
            work_id: intent.work_id.clone(),
            title: title.clone(),
            edition: wanted.unit.span,
            format: wanted.family,
            binding: wanted.binding,
        };
        let mut offers = HashMap::new();
        let providers = join_all(
            self.providers
                .iter()
                .map(|(_, p)| timeout(Duration::from_secs(10), p.search(&query))),
        );
        let (provider_results, (mut succeeded_sources, mut failed_sources, indexed)) =
            tokio::join!(providers, self.indexer_search(wanted));
        for ((id, provider), result) in self.providers.iter().zip(provider_results) {
            let Ok(Ok(found)) = result else {
                failed_sources += 1;
                continue;
            };
            succeeded_sources += 1;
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
                    categories: vec![],
                    id: format!("{}:{id}:{}", id.len(), d.id),
                    name,
                    bytes: d.bytes,
                };
                offers.insert(
                    candidate.id.clone(),
                    Offer {
                        candidate,
                        claim: d.format_hint,
                        route: Route::Provider(provider, d),
                    },
                );
            }
        }
        offers.extend(indexed);
        let mut ranked = rank(wanted, offers.values().map(|o| o.candidate.clone()));
        if succeeded_sources == 0 && failed_sources > 0 {
            return Err(Error::Transport);
        }
        let usable = |c: &Candidate| {
            let id = super::selection::key(&c.id);
            !excluded.contains(&id) && intent.selected_candidate.as_ref().is_none_or(|s| s == &id)
        };
        let mut resolved = None;
        if !ranked.iter().any(|r| usable(&r.candidate))
            && let Some(selector) = worker.selector.as_deref()
        {
            let candidates: Vec<_> = offers
                .values()
                .filter(|o| usable(&o.candidate))
                .map(|o| o.candidate.clone())
                .collect();
            if let Some((pick, scope)) = worker
                .picker
                .choose_scoped(
                    &worker.store,
                    selector,
                    &intent.account_id,
                    &intent.id,
                    wanted,
                    &candidates,
                )
                .await
            {
                resolved = Some((pick.candidate.id.clone(), scope));
                ranked.insert(0, pick);
            }
        }
        if let Some(cloud) = &self.cloud {
            let inputs: Vec<_> = ranked
                .iter()
                .filter_map(|r| match &offers[&r.candidate.id].route {
                    Route::Cloud(s) => Some(s.as_str()),
                    _ => None,
                })
                .collect();
            if !inputs.is_empty()
                && let Ok(Ok(cached)) = timeout(Duration::from_secs(2), cloud.cached(&inputs)).await
            {
                let tier = |r: &crate::rules::scoring::Ranked| {
                    crate::rules::quality::Quality::predicted(&r.release)
                        .tier(wanted.family, wanted.unit.span.kind())
                };
                // Prefer immediately downloadable sources (Usenet, direct providers, and cached
                // cloud transfers) ahead of uncached torrents within the same quality tier.
                let instant =
                    |r: &crate::rules::scoring::Ranked| match &offers[&r.candidate.id].route {
                        Route::Cloud(s) => cached.contains(s),
                        Route::Nzb(_) | Route::Provider(..) => true,
                    };
                for same_tier in ranked.chunk_by_mut(|a, b| tier(a) == tier(b)) {
                    same_tier.sort_by_key(|r| !instant(r));
                }
            }
        }
        let mut all: Vec<_> = offers.values().map(|o| o.candidate.clone()).collect();
        let eligible: HashSet<_> = ranked.iter().map(|r| &r.candidate.id).collect();
        all.sort_by_key(|c| {
            (
                resolved.as_ref().is_none_or(|(id, _)| *id != c.id),
                !eligible.contains(&c.id),
                c.id.clone(),
            )
        });
        Ok((
            ranked
                .into_iter()
                .filter_map(|r| {
                    let mut offer = offers.remove(&r.candidate.id)?;
                    if offer.claim.is_none() && r.release.formats.len() == 1 {
                        offer.claim = match r.release.formats.first()? {
                            FileFormat::Cbz | FileFormat::Cbr => Some(Format::Cbz),
                            FileFormat::Epub => Some(Format::Epub),
                            FileFormat::Pdf => Some(Format::Pdf),
                            _ => None,
                        };
                    }
                    Some(Eligible {
                        resolved: resolved
                            .as_ref()
                            .filter(|(id, _)| *id == r.candidate.id)
                            .map(|(_, scope)| (r.release.clone(), scope.clone())),
                        offer,
                        prediction: Quality::predicted(&r.release),
                        score: r.score,
                        coverage: coverage(wanted, &r.release).ok()?,
                    })
                })
                .collect(),
            all,
        ))
    }

    // Indexers run independently. One deadline covers discovery, all spellings and fallback.
    async fn indexer_search(&self, wanted: &Wanted) -> (usize, usize, HashMap<String, Offer<'_>>) {
        let mut seen = HashSet::new();
        let mut texts = targeted_queries(wanted);
        texts.retain(|s| seen.insert(key(s)));
        let results = join_all(self.indexers.iter().map(|indexer| async {
            let deadline = Instant::now() + Duration::from_secs(10);
            let categories = indexer.categories(wanted.family).await;
            let mut answered = false;
            let mut hits = vec![];
            let mut accepted = HashSet::new();
            for text in texts
                .iter()
                .map(String::as_str)
                .chain([wanted.titles[0].trim()])
            {
                if accepted.len() >= 3 {
                    break;
                }
                match timeout_at(
                    deadline,
                    indexer.search(&Query {
                        text,
                        categories: &categories,
                        limit: 100,
                    }),
                )
                .await
                {
                    Ok(Ok(found)) => {
                        answered = true;
                        for hit in found {
                            if judge(wanted, &hit.candidate).is_ok() {
                                accepted.insert(hit.candidate.id.clone());
                            }
                            hits.push(hit);
                        }
                    }
                    Err(_) | Ok(Err(Error::Busy)) => break,
                    Ok(Err(_)) => continue,
                }
            }
            (answered, hits)
        }))
        .await;
        let succeeded = results.iter().filter(|(ok, _)| *ok).count();
        let mut offers = HashMap::new();
        for (_, found) in results {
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
                        route,
                    });
            }
        }
        (succeeded, self.indexers.len() - succeeded, offers)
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

    pub(super) async fn collect(
        &self,
        ticket: &Ticket,
        stage: &Stage,
        wanted: &Wanted,
        categories: &[u32],
    ) -> Result<bool> {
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
                client
                    .collect_categorized(&path, spool, stage, Some(wanted), categories)
                    .await?;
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
                let files: Vec<_> = files
                    .iter()
                    .filter(|f| crate::rules::pack::supported(&f.name))
                    .collect();
                let file = match files.as_slice() {
                    [] => return Err(Error::Failed),
                    [one] if !stage.pack && stage.conflicts(wanted, &one.name) => {
                        return Err(Error::AmbiguousPack);
                    }
                    [one] if !stage.pack => *one,
                    many => {
                        let names: Vec<_> = many.iter().map(|f| f.name.as_str()).collect();
                        let members =
                            crate::rules::pack::select_members(wanted, &names, categories);
                        let [(_, index)] = members.as_slice() else {
                            return Err(Error::AmbiguousPack);
                        };
                        many[*index]
                    }
                };
                let response = cloud.request_download(*id, file.id).await?;
                stage
                    .stream(response, Some(wanted), stage.pack || files.len() > 1)
                    .await?;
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
            publishers: vec![],
            edition_title: subtitle.map(str::to_owned),
            creators: vec![],
            first_year: Some(2025),
            issue_year: None,
            series_volume: None,
            has_namesake: false,
            standalone: false,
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
