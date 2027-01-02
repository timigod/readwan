use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
type Flight = tokio::sync::OnceCell<Result<(Vec<WorkRecord>, bool)>>;

use super::{MetadataError, MetadataProvider, Result, SearchQuery, WorkDetails, WorkRecord};
use crate::{
    db::{ExternalRef, NewEdition, NewRef, NewWork, Store, Work},
    error::Error,
    rules::title::words,
    types::{FormatFamily, Provider, UnitKind},
};

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
const SEARCH_TTL: Duration = DAY;
const DETAILS_TTL: Duration = DAY.saturating_mul(7);
const MAX_RESULTS: u32 = 25;

/// Asks the providers that know a format, first choice first, and keeps what they say.
pub struct MetadataRouter {
    store: Store,
    providers: Vec<Box<dyn MetadataProvider>>,
    shared: Mutex<HashMap<(Provider, String), Weak<Flight>>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Search {
    pub works: Vec<WorkRecord>,
    /// At least one provider returned an incomplete page.
    /// A filtered page is still an answer, even if its continuation failed.
    pub partial: bool,
    /// Providers that were asked and could not answer, for the owner to see.
    pub failed: Vec<(Provider, MetadataError)>,
}

impl From<Error> for MetadataError {
    fn from(error: Error) -> Self {
        Self::Cache(error.to_string())
    }
}

fn catalogue_text(text: &str) -> String {
    text.trim().replace(['‘', '’'], "'").replace(['“', '”'], "\"")
}

impl MetadataRouter {
    /// Providers in order of preference. Leave out the ones nobody has a key for.
    pub fn new(store: Store, providers: Vec<Box<dyn MetadataProvider>>) -> Self {
        Self {
            store,
            providers,
            shared: Default::default(),
        }
    }

    /// The formats that can be searched for.
    pub fn families(&self) -> Vec<FormatFamily> {
        let known =
            |family: &&FormatFamily| self.providers.iter().any(|p| p.families().contains(family));
        FormatFamily::ALL.iter().filter(known).copied().collect()
    }

    pub fn enabled(&self, name: Provider) -> bool {
        self.providers.iter().any(|p| p.provider() == name)
    }
    pub async fn search(&self, query: &SearchQuery) -> Result<Search> {
        self.search_with_budget(query, Duration::from_millis(4800))
            .await
    }
    pub async fn search_with_budget(
        &self,
        query: &SearchQuery,
        budget: Duration,
    ) -> Result<Search> {
        self.search_page(query, budget, false).await
    }

    pub async fn search_page(
        &self,
        query: &SearchQuery,
        budget: Duration,
        fresh: bool,
    ) -> Result<Search> {
        self.search_for(query, &query.text, budget, fresh).await
    }

    /// Store listings are edition-specific. Use the original request, including
    /// any qualifiers, for both ebook families and reuse it during corrections.
    pub async fn search_for(
        &self,
        query: &SearchQuery,
        ebook_text: &str,
        budget: Duration,
        fresh: bool,
    ) -> Result<Search> {
        let query = SearchQuery {
            limit: query.limit.clamp(1, MAX_RESULTS),
            text: catalogue_text(&query.text),
            ..query.clone()
        };
        let ebook = SearchQuery {
            text: catalogue_text(ebook_text),
            ..query.clone()
        };
        let mut search = Search {
            works: vec![],
            partial: false,
            failed: vec![],
        };
        let mut answered = false;
        let lookups = self
            .providers
            .iter()
            .filter(|p| p.families().contains(&query.family))
            .map(|p| {
                let name = p.provider();
                let query = if name == Provider::AppleBooks {
                    &ebook
                } else {
                    &query
                };
                async move {
                    let result = tokio::time::timeout(
                        budget,
                        self.search_one(p.as_ref(), query, budget, fresh),
                    )
                    .await
                    .unwrap_or(Err(MetadataError::Unreachable(name)));
                    (name, result)
                }
            });
        for (name, result) in futures_util::future::join_all(lookups).await {
            match result {
                Ok((rows, partial)) => {
                    answered = true;
                    search.partial |= partial;
                    search.works.extend(
                        rows.into_iter()
                            .filter(|r| r.family == query.family)
                            .take(query.limit as usize),
                    );
                }
                Err(error) => {
                    // A complete alternative supplies this family. Preserve individual
                    // outages for diagnostics and interrupted pages for the reader.
                    search.failed.push((name, error));
                }
            }
        }
        match search.failed.first() {
            Some((_, error)) if !answered => Err(error.clone()),
            None if !answered => Err(MetadataError::NotConfigured(query.family)),
            _ => Ok(search),
        }
    }

    async fn search_one(
        &self,
        provider: &dyn MetadataProvider,
        query: &SearchQuery,
        budget: Duration,
        fresh: bool,
    ) -> Result<(Vec<WorkRecord>, bool)> {
        let name = provider.provider();
        let words = words(&query.text).join(" ");
        if words.is_empty() {
            return Ok((vec![], false));
        }
        let asked = format!(
            "{}|{}|{}|{words}",
            match name {
                Provider::MangaUpdates | Provider::AniList | Provider::MangaDex => "strips",
                Provider::AppleBooks => "ebooks",
                _ => query.family.as_str(),
            },
            query.year.unwrap_or(0),
            query.limit
        );
        // Refresh cached pages missing category filters, translated aliases or cover provenance.
        let version = match name {
            Provider::OpenLibrary => "v11",
            Provider::MangaUpdates | Provider::AniList | Provider::AppleBooks => "v9",
            _ => "v8",
        };
        let asked = format!(
            "{version}|{}|{}|{}|{asked}",
            query.categories.adult,
            query.categories.doujinshi,
            query.language.as_deref().unwrap_or("*")
        );
        let flight = {
            let mut shared = self.shared.lock().unwrap();
            shared.retain(|_, v| v.strong_count() > 0);
            let slot = shared
                .entry((name, format!("{fresh}|{asked}")))
                .or_default();
            slot.upgrade().unwrap_or_else(|| {
                let cell = Arc::new(Flight::new());
                *slot = Arc::downgrade(&cell);
                cell
            })
        };
        flight
            .get_or_init(|| async {
                let kept = if fresh {
                    None
                } else {
                    self.store.cached_search(name, &asked).await?
                };
                // Records an older version wrote may be unreadable now. Then the provider is asked again.
                if let Some(works) =
                    kept.and_then(|refs| refs.iter().map(|r| Some(read(r)?.0)).collect())
                {
                    return Ok((works, false));
                }
                let (mut works, partial) = provider
                    .page(query, budget.saturating_sub(Duration::from_millis(350)))
                    .await?;
                for work in &mut works {
                    work.clean_display();
                }
                // An interrupted search should never replace a complete result in the cache.
                if partial {
                    return Ok((works, true));
                }
                // The run that began in the year asked for goes first. The rest keep their order.
                if let Some(year) = query.year {
                    works.sort_by_key(|work| work.first_year != Some(year.into()));
                }
                let refs: Vec<_> = works
                    .iter()
                    .map(|work| new_ref(work, None, SEARCH_TTL))
                    .collect::<Result<_>>()?;
                // A complete zero-hit page has no records to write, but its
                // empty ID list is a real answer and must share the search TTL.
                if !refs.is_empty() {
                    self.store.cache_refs(&refs).await?;
                }
                let ids: Vec<_> = works.iter().map(|work| work.external_id.clone()).collect();
                self.store
                    .cache_search(name, &asked, &ids, SEARCH_TTL)
                    .await?;
                Ok((works, false))
            })
            .await
            .clone()
    }

    /// A provider-specific title expression must never be fanned out as text.
    pub async fn title_witnesses(
        &self,
        query: &SearchQuery,
        budget: Duration,
        fresh: bool,
    ) -> Result<Search> {
        let provider = self
            .providers
            .iter()
            .find(|p| p.provider() == Provider::OpenLibrary)
            .ok_or(MetadataError::NotConfigured(FormatFamily::Book))?;
        let (works, partial) = tokio::time::timeout(
            budget,
            self.search_one(provider.as_ref(), query, budget, fresh),
        )
        .await
        .map_err(|_| MetadataError::Unreachable(Provider::OpenLibrary))??;
        Ok(Search {
            works,
            partial,
            failed: vec![],
        })
    }

    pub async fn isbn_cover(&self, number: &str) -> Option<String> {
        let provider = self
            .providers
            .iter()
            .find(|p| p.provider() == Provider::OpenLibrary)?;
        let q = SearchQuery {
            categories: Default::default(),
            language: None,
            family: FormatFamily::Book,
            text: format!("isbn:{number}"),
            year: None,
            limit: 3,
        };
        self.search_one(provider.as_ref(), &q, Duration::from_secs(3), false)
            .await
            .ok()?
            .0
            .into_iter()
            .find(|r| {
                r.evidence
                    .isbns
                    .iter()
                    .any(|s| crate::rules::discover::isbn(s).as_deref() == Some(number))
            })?
            .cover_url
    }
    /// The full record, from the cache while it is fresh.
    pub async fn fetch(&self, provider: Provider, external_id: &str) -> Result<WorkDetails> {
        let kept = self.store.cached_ref(provider, external_id).await?;
        if let Some((work, Some(editions), partial)) = kept.as_ref().and_then(read)
            && !(partial && work.family == FormatFamily::Book)
        {
            return Ok(WorkDetails {
                work,
                editions,
                partial,
            });
        }
        let source = self.providers.iter().find(|p| p.provider() == provider);
        let mut details = source
            .ok_or(MetadataError::BadSettings(provider))?
            .fetch(external_id)
            .await?;
        details.work.clean_display();
        if details.work.family == FormatFamily::Book
            && let Some((brief, _, _)) = kept.as_ref().and_then(read)
            && brief.external_id == details.work.external_id
        {
            details.work.include_isbns(&brief.evidence.isbns);
        }
        self.store
            .cache_refs(&[new_ref(&details.work, Some(&details), DETAILS_TTL)?])
            .await?;
        Ok(details)
    }

    /// Put a provider's record in the catalogue, because someone wants it. Asking twice, or
    /// after the cache was emptied, gives the same work.
    pub async fn adopt(&self, provider: Provider, external_id: &str) -> Result<Work> {
        let WorkDetails {
            work,
            editions,
            partial,
        } = self.fetch(provider, external_id).await?;
        let editions: Vec<_> = editions
            .into_iter()
            .enumerate()
            .map(|(i, edition)| NewEdition {
                // A catalogue of numbered omnibuses uses each book's own number.
                collection_number: (edition.kind == crate::types::EditionKind::Omnibus)
                    .then_some(edition.span.start()),
                title: edition.title,
                isbn: edition.isbn,
                language: edition.language,
                publisher: edition.publisher,
                release_date: edition.release_date,
                ..NewEdition::new(edition.kind, edition.span).holding(if i == 0 {
                    work.evidence.first_contents.clone()
                } else {
                    vec![]
                })
            })
            .collect();
        let new = NewWork {
            aliases: work.aliases,
            creators: work.creators,
            status: work.status,
            cover_url: work.cover_url,
            description: work.description,
            first_year: work.first_year,
            series_volume: work.series_volume,
            latest_unit: work.latest_unit,
            unit_kind: work.unit_kind,
            binding: work.binding,
            ..NewWork::new(work.family, work.title)
        };
        // A merged record comes back under the id it has now.
        Ok(self
            .store
            .link_listing(provider, &work.external_id, &new, &editions, partial)
            .await?)
    }
}

/// What is kept of a record: the work, and its editions once they were asked for.
type Payload = (WorkRecord, Option<Vec<super::EditionRecord>>, bool);

fn read(kept: &ExternalRef) -> Option<Payload> {
    let (mut work, editions, partial): Payload = serde_json::from_str(&kept.payload_json).ok()?;
    // Refresh old comic records that predate binding and used counts as issue numbers.
    if work.family == FormatFamily::Comic
        && work.binding.is_none()
        && !(work.provider == Provider::AppleBooks && work.unit_kind == Some(UnitKind::Volume))
    {
        return None;
    }
    // Older comic records kept the highest number alone. Full records already
    // have deduplicated entries. Ask again for search hits with no list.
    if work.provider == Provider::Gcd && work.latest_unit.is_some() && work.unit_count.is_none() {
        work.unit_count = Some(editions.as_ref()?.len());
    }
    work.clean_display();
    Some((work, editions, partial))
}

fn new_ref(work: &WorkRecord, details: Option<&WorkDetails>, ttl: Duration) -> Result<NewRef> {
    // Series search already includes every detail field. Mark its count-only
    // record complete for the search TTL so opening a sheet needs no second call.
    let editions = details.map(|d| d.editions.as_slice()).or_else(|| {
        matches!(work.provider, Provider::AniList | Provider::MangaDex).then_some([].as_slice())
    });
    let payload = serde_json::to_string(&(work, editions, details.is_some_and(|d| d.partial)));
    Ok(NewRef {
        provider: work.provider,
        external_id: work.external_id.clone(),
        attribution_url: work.attribution_url.clone(),
        payload_json: payload.map_err(|error| MetadataError::Cache(error.to_string()))?,
        has_editions: editions.is_some(),
        ttl,
    })
}

impl Store {
    /// The provider's list stays authoritative after an import. A file added to the shelf
    /// for a count-only series must not turn that one file into the entire catalogue.
    pub async fn catalogue_numbers(&self, work: &Work, unit: UnitKind) -> crate::Result<Vec<f64>> {
        let refs = self.refs_of(&work.id).await?;
        if let Some((record, Some(editions), _)) = refs
            .iter()
            .find(|r| Some(r.provider) == work.details_provider && r.has_editions)
            .and_then(read)
        {
            if record.unit_kind != Some(unit)
                && let Some(n) = match unit {
                    UnitKind::Volume => record.evidence.volumes,
                    UnitKind::Chapter => record.evidence.chapters,
                    _ => None,
                }
            {
                return Ok((1..=n.min(10000)).map(|n| n as f64).collect());
            }
            return Ok(editions
                .into_iter()
                .map(|e| e.span)
                .filter(|s| s.kind() == unit)
                .map(|s| s.start())
                .collect());
        }
        Ok(sqlx::query_scalar(
            "SELECT number_start FROM editions WHERE work_id = ? AND unit_kind = ?
             AND number_start = number_end AND owned_library_edition_id IS NULL",
        )
        .bind(&work.id)
        .bind(unit)
        .fetch_all(&self.pool)
        .await?)
    }
}
