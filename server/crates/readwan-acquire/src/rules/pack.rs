//! Pack names are hints. Only one exact member can establish a unit.
use super::scoring::{Candidate, Wanted, coverage, judge};

pub fn supported(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "cbz" | "cbr" | "epub" | "pdf" | "zip"
        )
    })
}

/// A lone member can have a generic transport name. An explicit unit or a
/// qualified variant of the requested title is stronger evidence and must agree.
pub fn member_conflicts(wanted: &Wanted, path: &str) -> bool {
    use super::{
        release::parse_release,
        title::{key, words},
    };
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let parsed = parse_release(name);
    let identified = parsed.issue.is_some()
        || parsed.volume.is_some()
        || parsed.chapter.is_some()
        || parsed.bare.is_some()
        || parsed.collection.is_some()
        || wanted.titles.iter().any(|title| {
            let expected = key(title);
            !expected.is_empty() && key(name).contains(&expected)
        })
        || words(&parsed.title).len() > 1;
    identified
        && judge(
            wanted,
            &Candidate {
                id: String::new(),
                name: name.to_owned(),
                bytes: None,
            },
        )
        .is_err()
}

pub fn select_pack_member(wanted: &Wanted, entries: &[&str]) -> Option<usize> {
    let mut hits = entries.iter().enumerate().filter_map(|(i, path)| {
        let name = path.rsplit(['/', '\\']).next()?;
        if !supported(name) {
            return None;
        }
        let candidate = Candidate {
            id: String::new(),
            name: name.to_owned(),
            bytes: None,
        };
        let (release, _) = judge(wanted, &candidate).ok()?;
        let held = coverage(wanted, &release).ok()?;
        (held.span == wanted.unit.span).then_some(i)
    });
    let hit = hits.next()?;
    hits.next().is_none().then_some(hit)
}

#[cfg(test)]
mod tests {
    use super::super::stages::{self, phase, reason};
    use super::*;
    use crate::{
        rules::containment::{Collected, Span},
        types::{FormatFamily, State, UnitKind},
    };
    fn wanted() -> Wanted {
        Wanted {
            family: FormatFamily::Webtoon,
            binding: None,
            titles: vec!["Tide".into()],
            edition_title: None,
            creators: vec![],
            first_year: None,
            issue_year: None,
            series_volume: None,
            has_namesake: false,
            standalone: false,
            unit: Collected {
                span: Span::one(UnitKind::Volume, 1.).unwrap(),
                contents: vec![],
            },
            collections: vec![],
            language: Some("en".into()),
        }
    }

    #[test]
    fn a_sole_member_cannot_contradict_the_request() {
        let w = wanted();
        assert!(!member_conflicts(&w, "book.cbz"));
        assert!(member_conflicts(&w, "Tide v02.cbz"));
        assert!(!member_conflicts(&w, "Tide v01.cbz"));
    }

    #[test]
    fn exact_member_or_nothing() {
        let w = wanted();
        for ext in ["EPUB", "cbz", "CBR", "Zip", "PDF"] {
            assert!(supported(&format!("a.{ext}")))
        }
        for f in ["file", "a.exe", "a.rar", "a.cb7"] {
            assert!(!supported(f))
        }
        let one = "folder/Tide v01.cbz";
        let two = "Tide v02.cbz";
        let range = "Tide v01-14.cbz";
        assert_eq!(select_pack_member(&w, &[two, range]), None);
        assert_eq!(select_pack_member(&w, &[one, two, range]), Some(0));
        assert_eq!(select_pack_member(&w, &[two, "Tide v01.txt", one]), Some(2));
        assert_eq!(select_pack_member(&w, &[one, one]), None);
    }

    #[test]
    fn only_safe_reasons_cross_the_reader_boundary() {
        use State::*;
        let w = wanted();
        let explain = |names: &[&str]| {
            stages::no_match(
                &w,
                &names
                    .iter()
                    .map(|s| Candidate {
                        id: String::new(),
                        name: s.to_string(),
                        bytes: None,
                    })
                    .collect::<Vec<_>>(),
            )
        };
        let missing = "No matching copy was found yet.";
        let unsupported = "Only unsupported formats (such as MOBI or AZW3) were found.";
        let language = "Found copies were in a different language.";
        assert_eq!(explain(&[]), missing);
        assert_eq!(explain(&["Tide v01.cb7"]), unsupported);
        for lang in ["French", "Japanese", "Russian"] {
            assert_eq!(explain(&[&format!("Tide v01 ({lang}).cbz")]), language);
        }
        assert_eq!(explain(&["Tide v01.cb7", "Other"]), missing);
        for note in [stages::PACK, stages::INCOMPLETE, language, unsupported] {
            assert_eq!(reason(NeedsManual, Some(note)), Some(note));
        }
        assert_eq!(reason(NeedsManual, Some("internal")), Some(missing));
        assert_eq!(reason(Quarantined, None), Some(stages::INCOMPLETE));
        assert_eq!(
            reason(FailedRetryable, None),
            Some("Download sources are temporarily busy.")
        );
        assert_eq!(reason(Approved, None), None);
        for (s, p) in [
            (Requested, "requested"),
            (Approved, "searching"),
            (Queued, "queued"),
            (Downloading, "downloading"),
            (Verifying, "verifying"),
            (Imported, "ready"),
            (Cancelled, "cancelled"),
            (NeedsManual, "needs_attention"),
        ] {
            assert_eq!(phase(s, true), p);
        }
        assert_eq!(phase(Imported, false), "indexing");
    }
}
