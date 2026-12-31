//! Refresh derived geometry without reimporting an edition or hiding it during analysis.

use std::{fs::File, path::Path};

use readwan_core::{PageGeometryManifest, ReadingDirection};
use readwan_panel_cv::{PageContext, detect_page, manifest_without_panels};

use super::{FileStamp, Lane, Result, Store, StoreError};
use crate::{
    import::{heavy_import, read_entry},
    index_zip,
    page_image::read_page_image,
};

// This predicate is shared by the startup scan and the per-edition read.
// Keep publisher frames and versions from a newer installation on downgrade.
macro_rules! stale_pages {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            " CASE WHEN json_valid(geometry) THEN json_extract(geometry,'$.detector_version') END
              IN ('readwan-cv-1','readwan-cv-2') ",
            $after
        )
    };
}

impl Store {
    pub(super) async fn upgrade_stale_geometry(&self) -> Result<()> {
        let editions: Vec<(i64, String)> = sqlx::query_as(stale_pages!(
            "SELECT id, direction FROM editions e WHERE ready=1 AND EXISTS (
                SELECT 1 FROM pages WHERE edition_id=e.id AND",
            ") ORDER BY id DESC"
        ))
        .fetch_all(&self.readers)
        .await?;
        for (id, direction) in editions {
            let Ok(direction) = serde_json::from_value(serde_json::Value::String(direction)) else { continue };
            if let Err(error) = self.refresh_edition(id, direction).await {
                // A moved archive or a concurrent refresh must not stall the rest of the library.
                eprintln!("Skipped panel refresh for edition {id}: {error}");
            }
        }
        Ok(())
    }

    async fn refresh_edition(&self, id: i64, direction: ReadingDirection) -> Result<()> {
        let files: Vec<(String, i64, i64)> =
            sqlx::query_as("SELECT path, len, mtime_ns FROM files WHERE edition_id=?")
                .bind(id)
                .fetch_all(&self.readers)
                .await?;
        let pages: Vec<(u32, String, String)> = sqlx::query_as(stale_pages!(
            "SELECT page_index, name, geometry FROM pages WHERE edition_id=? AND",
            "ORDER BY page_index"
        ))
        .bind(id)
        .fetch_all(&self.readers)
        .await?;
        if pages.is_empty() {
            return Ok(());
        }
        let updates = tokio::task::spawn_blocking(move || {
            files.into_iter().find_map(|(path, len, mtime_ns)| {
                let stamp = FileStamp { len: len as u64, mtime_ns };
                refresh(Path::new(&path), stamp, &pages, direction)
            })
        })
        .await
        .map_err(|_| StoreError::Sql(sqlx::Error::WorkerCrashed))?
        .ok_or(StoreError::NotFound)?;

        // Compare every old value in the same transaction. A race rolls back the
        // entire edition, including the cache revision, never just the last page.
        self.write(Lane::Background, move |c| {
            Box::pin(async move {
                for (index, old, new) in updates {
                    let done = sqlx::query(
                        "UPDATE pages SET geometry=? WHERE edition_id=? AND page_index=? AND geometry=?
                         AND EXISTS (SELECT 1 FROM editions WHERE id=? AND ready=1)",
                    )
                    .bind(new)
                    .bind(id)
                    .bind(index)
                    .bind(old)
                    .bind(id)
                    .execute(&mut *c)
                    .await?;
                    if done.rows_affected() != 1 {
                        return Err(StoreError::NotFound);
                    }
                }
                // The standalone archive store has no HTTP catalog. When present its
                // manifest ETag must change with the panels, even on an unchanged file.
                let catalog: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='server_editions')",
                )
                .fetch_one(&mut *c)
                .await?;
                if catalog {
                    sqlx::query(
                        "UPDATE server_editions SET manifest_revision=manifest_revision+1 WHERE archive_edition=?",
                    )
                    .bind(id)
                    .execute(c)
                    .await?;
                }
                Ok(())
            })
        })
        .await
    }
}

fn refresh(
    path: &Path,
    stamp: FileStamp,
    pages: &[(u32, String, String)],
    direction: ReadingDirection,
) -> Option<Vec<(u32, String, String)>> {
    let index = index_zip(path, &Default::default()).ok()?;
    if index.stamp != stamp {
        return None;
    }
    let mut updates = Vec::with_capacity(pages.len());
    for (i, name, old) in pages {
        let prior: PageGeometryManifest = serde_json::from_str(old).ok()?;
        let entry = index.pages.get(*i as usize)?;
        if entry.name != *name || prior.page_index != *i {
            return None;
        }
        let _permit = heavy_import();
        let bytes = read_entry(path, stamp, entry).ok()?;
        let image = read_page_image(&bytes)?;
        drop(bytes);
        if (image.width, image.height) != (prior.width, prior.height) {
            return None;
        }
        let ctx = PageContext {
            page_index: *i,
            width: prior.width,
            height: prior.height,
            is_greyscale: prior.is_greyscale,
            is_spread: prior.is_spread,
            crop_rect: prior.crop_rect,
            direction,
        };
        let new = match image.pixels {
            Some(pixels) => detect_page(&pixels.luma, &ctx),
            // Match import for header-only pages, but never erase a previously
            // readable page's panels on a decode failure.
            None if prior.panels.is_empty() => manifest_without_panels(&ctx),
            None => return None,
        };
        updates.push((*i, old.clone(), serde_json::to_string(&new).ok()?));
    }
    (FileStamp::of(&File::open(path).ok()?).ok()? == stamp).then_some(updates)
}
