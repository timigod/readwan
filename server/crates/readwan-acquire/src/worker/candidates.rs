use super::{Worker, selection::key};
use crate::{
    Result,
    rules::{
        quality::Quality,
        scoring::{Candidate, Wanted, judge},
    },
    state::Intent,
};
use serde_json::json;
use std::collections::HashSet;

impl Worker {
    pub(super) async fn snapshots(
        &self,
        intent: &Intent,
        wanted: &Wanted,
        candidates: &[Candidate],
        excluded: &HashSet<String>,
        offers: &[super::sources::Eligible<'_>],
    ) -> Result<()> {
        let mut tx = self.store.begin().await?;
        sqlx::query("DELETE FROM candidate_snapshots WHERE intent_id=?")
            .bind(&intent.id)
            .execute(&mut *tx)
            .await?;
        for c in candidates.iter().take(100) {
            let id = key(&c.id);
            let resolved = offers
                .iter()
                .find(|o| o.offer.candidate.id == c.id)
                .and_then(|o| Some((o.resolved.as_ref()?.0.clone(), o.score)));
            let picked = resolved.is_some();
            let result = resolved.map_or_else(|| judge(wanted, c), Ok);
            let blocked = excluded.contains(&id);
            let (tier, score, format, language) = match &result {
                Ok((r, score)) => {
                    let q = Quality::predicted(r);
                    let f = if q.epub {
                        "epub"
                    } else if r.formats.contains(&crate::rules::release::FileFormat::Cbz) {
                        "cbz"
                    } else if r.formats.contains(&crate::rules::release::FileFormat::Cbr) {
                        "cbr"
                    } else if r.formats.contains(&crate::rules::release::FileFormat::Pdf) {
                        "pdf"
                    } else {
                        "unknown"
                    };
                    (
                        q.tier(wanted.family, intent.span.kind()),
                        *score,
                        f,
                        r.languages.first().copied(),
                    )
                }
                Err(_) => ("", 0, "unknown", None),
            };
            // Never serialize the release name. It can contain a URL, credentials or a private hostname.
            let snapshot = json!({"candidateId":id,"categories":c.categories,"identityResolved":picked,"title":wanted.titles[0],"bytes":c.bytes,"tier":tier,"score":score,
 "format":format,"language":language,"eligible":result.is_ok()&&!blocked,"blocked":blocked,"current":false,
 "rejectReason":result.err().map(|e|e.to_string())});
            sqlx::query("INSERT OR REPLACE INTO candidate_snapshots VALUES(?,?,?,?)")
                .bind(&intent.id)
                .bind(intent.generation)
                .bind(id)
                .bind(snapshot.to_string())
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
