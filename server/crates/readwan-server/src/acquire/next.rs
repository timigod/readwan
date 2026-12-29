//! Reader handoffs come from the local catalogue. Opening the shelf must never
//! refresh providers or turn a gap in an issue list into an invented release.
use super::Acquisition;
use readwan_acquire::types::UnitKind;
use serde_json::{Value, json};

#[derive(sqlx::FromRow)]
struct Next {
    position: i64,
    work_key: String,
    work_id: String,
    unit_kind: UnitKind,
    number: f64,
}

impl Acquisition {
    pub(crate) async fn next_unowned(&self, items: &mut [Value]) -> sqlx::Result<()> {
        // Only the ends of owned runs need a lookup. Query the whole page at once.
        let ends: Vec<_> = items
            .iter()
            .enumerate()
            .filter(|(_, item)| !item["seriesId"].is_null() && item["nextEditionId"].is_null())
            .map(|(i, item)| (i, &item["editionId"], &item["workKey"], &item["unitKind"], &item["seriesOrdinal"]))
            .collect();
        if ends.is_empty() {
            return Ok(());
        }
        // A newly listed edition can be between the library commit and the ownership commit.
        // Wait for that handoff before deciding which unit is missing.
        let _handoff = self.handoff.lock().await;
        let rows: Vec<Next> = sqlx::query_as(
            "WITH shelf AS (
                SELECT value ->> 0 AS position, value ->> 1 AS id, value ->> 2 AS work_key,
                       value ->> 3 AS unit_kind, value ->> 4 AS ordinal
                FROM json_each(?)
             ), current_unit AS (
                SELECT s.position, m.work_key, e.work_id, e.unit_kind, e.number_end AS last,
                       CAST(e.number_end AS INTEGER)+1 AS successor,
                       CASE WHEN m.provider IN ('mangaupdates','anilist') THEN
                           CASE e.unit_kind
                               WHEN 'volume' THEN json_extract(m.record,'$.evidence.volumes')
                               WHEN 'chapter' THEN json_extract(m.record,'$.evidence.chapters')
                           END
                       END AS released
                FROM shelf s JOIN editions e ON e.owned_library_edition_id=s.id
                JOIN canonical_members m ON m.work_id=e.work_id
                LEFT JOIN canonical_redirects r ON r.old_key=s.work_key
                WHERE e.unit_kind!='book'
                  AND (s.work_key IS NULL OR m.work_key=coalesce(r.work_key,s.work_key))
                  AND (s.unit_kind IS NULL OR s.unit_kind=e.unit_kind)
                  AND (s.ordinal IS NULL OR s.ordinal=e.number_start)
                  AND NOT EXISTS (SELECT 1 FROM canonical_conflicts WHERE work_key=m.work_key)
             ), candidates AS (
                SELECT c.position, c.work_key, c.work_id, c.unit_kind,
                       coalesce(min(n.number_start), CASE WHEN c.successor<=c.released THEN c.successor END) AS number
                FROM current_unit c LEFT JOIN editions n
                    ON n.work_id=c.work_id AND n.unit_kind=c.unit_kind
                    AND n.number_start>c.last AND n.number_start<=c.successor AND n.number_start=n.number_end
                GROUP BY c.position,c.work_key,c.work_id,c.unit_kind,c.last
             )
             SELECT c.position, c.work_key, c.work_id, c.unit_kind, CAST(c.number AS REAL) AS number FROM candidates c
             WHERE c.number IS NOT NULL AND c.number<=1000000
               AND NOT EXISTS (
                   SELECT 1 FROM canonical_members m JOIN editions e ON e.work_id=m.work_id
                   WHERE m.work_key=c.work_key AND e.owned_library_edition_id IS NOT NULL AND (
                     (e.unit_kind=c.unit_kind AND c.number BETWEEN e.number_start AND e.number_end)
                     OR EXISTS (SELECT 1 FROM edition_contents x WHERE x.edition_id=e.id
                                AND x.unit_kind=c.unit_kind AND c.number BETWEEN x.number_start AND x.number_end)))
               AND NOT EXISTS (
                   SELECT 1 FROM canonical_members m JOIN acquisition_intents i ON i.work_id=m.work_id
                   WHERE m.work_key=c.work_key AND (i.state NOT IN ('imported','cancelled') OR i.id IN (SELECT intent_id FROM pending_publications))
                     AND i.unit_kind=c.unit_kind AND c.number BETWEEN i.number_start AND i.number_end)
             ORDER BY c.position",
        )
        .bind(json!(ends).to_string())
        .fetch_all(&self.db)
        .await?;
        // A manually linked file may represent several works. Never guess between them.
        for group in rows.chunk_by(|a, b| a.position == b.position) {
            let [n] = group else { continue };
            let label = crate::catalog::unit_label(n.unit_kind.as_str(), n.number);
            items[n.position as usize]["nextUnowned"] = json!({
                "workKey":n.work_key, "workId":n.work_id, "unitKind":n.unit_kind,
                "number":n.number, "label":label
            });
        }
        Ok(())
    }
}
