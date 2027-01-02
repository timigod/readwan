//! Pack names are hints. Only one exact member can establish a unit.
use super::{
    release::parse_release,
    scoring::{Candidate, Wanted, coverage, judge},
};

pub fn supported(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, ext)| {
        matches!(
            ext.to_ascii_lowercase().as_str(),
            "cbz" | "cbr" | "epub" | "pdf" | "zip"
        )
    })
}

/// Every delivered basename goes through the same release judgment as
/// its listing. A pack must prove the requested unit. A lone file may
/// have a generic transport name, but cannot contradict the listing.
fn candidate(name: &str) -> Candidate {
    Candidate {
        categories: vec![],
        id: String::new(),
        name: name.to_owned(),
        bytes: None,
    }
}

// A folder or an embedded field can be just a qualifier ("Box Set", "01-03").
// Read it as a group so its first word is not lost as a title.
pub(crate) fn collection_label(wanted: &Wanted, value: &str) -> bool {
    parse_release(&format!("[{value}]")).is_collection()
        && judge(wanted, &candidate(value)).is_err()
}

// A serial can live in a folder naming the entire run.
fn member(wanted: &Wanted, path: &str) -> Option<Candidate> {
    let mut parts = path.rsplit(['/', '\\']);
    let file = parts.next()?;
    if wanted.standalone && parts.any(|dir| collection_label(wanted, dir)) {
        return None;
    }
    Some(candidate(file))
}

pub fn member_conflicts(wanted: &Wanted, path: &str) -> bool {
    use super::title::{key, words};
    let Some(candidate) = member(wanted, path) else {
        return true;
    };
    if candidate.check_media_for(&wanted.titles).is_err() {
        return true;
    }
    if candidate
        .name
        .rsplit_once('.')
        .is_some_and(|(stem, _)| super::release::unit_only(stem))
    {
        return select_pack_member(wanted, &[path]).is_none();
    }
    if judge(wanted, &candidate).is_ok() {
        return false;
    }
    let parsed = parse_release(&candidate.name);
    parsed.specifies_units()
        || (wanted.standalone && collection_label(wanted, &candidate.name))
        || wanted.titles.iter().any(|title| {
            let expected = key(title);
            !expected.is_empty() && key(&candidate.name).contains(&expected)
        })
        || words(&parsed.title).len() > 1
}

/// Map each requested unit to its one distinct member. Missing or duplicate
/// units have no mapping, without disqualifying their siblings.
pub fn select_pack_members(
    wanted: &Wanted,
    entries: &[&str],
) -> Vec<(super::containment::Span, usize)> {
    select_members(wanted, entries, &[])
}

pub(crate) fn select_members(
    wanted: &Wanted,
    entries: &[&str],
    categories: &[u32],
) -> Vec<(super::containment::Span, usize)> {
    let span = wanted.unit.span;
    if span.end() - span.start() > 1000. || (span.end() - span.start()).fract() != 0. {
        return vec![];
    }
    let mut matches = vec![];
    let mut unit = wanted.clone();
    if span.start() != span.end() {
        unit.unit.contents.clear();
    }
    for offset in 0..=(span.end() - span.start()) as u32 {
        let Some(one) =
            super::containment::Span::one(span.kind(), span.start() + f64::from(offset))
        else {
            continue;
        };
        unit.unit.span = one;
        let mut hits = entries.iter().enumerate().filter_map(|(i, path)| {
            let mut candidate = member(&unit, path)?;
            if !supported(&candidate.name) {
                return None;
            }
            candidate.categories = categories.to_vec();
            if !unit.standalone
                && let Some((stem, _)) = candidate.name.rsplit_once('.')
                && super::release::unit_only(stem)
            {
                candidate.name = format!("{} {}", unit.titles.first()?, candidate.name);
            }
            let (release, _) = judge(&unit, &candidate).ok()?;
            let held = coverage(&unit, &release).ok()?;
            (held.span == one && !release.is_collection()).then_some(i)
        });
        if let Some(hit) = hits.next()
            && hits.next().is_none()
        {
            matches.push((one, hit));
        }
    }
    matches
}

pub fn select_pack_member(wanted: &Wanted, entries: &[&str]) -> Option<usize> {
    if wanted.unit.span.start() == wanted.unit.span.end() {
        return select_pack_members(wanted, entries)
            .first()
            .map(|(_, i)| *i);
    }
    // A single file can still represent one explicitly requested range.
    let mut hits = entries.iter().enumerate().filter_map(|(i, path)| {
        let candidate = member(wanted, path)?;
        if !supported(&candidate.name) {
            return None;
        }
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
            publishers: vec![],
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
        assert!(!member_conflicts(&w, "Tide v01-14/Tide v01.cbz"));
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
    fn one_file_per_unit_and_duplicates_are_local() {
        let mut w = wanted();
        w.unit.span = Span::new(UnitKind::Volume, 1., 15.).unwrap();
        let mut files: Vec<_> = (1..=15).map(|i| format!("v{i:02}.cbz")).collect();
        let selected = |files: &[String]| {
            select_pack_members(&w, &files.iter().map(String::as_str).collect::<Vec<_>>())
        };
        assert_eq!(selected(&files).len(), 15);
        files.push("Tide Vol 1.cbz".into());
        let unique = selected(&files);
        assert_eq!(unique.len(), 14);
        assert_eq!(unique[0].0.start(), 2.);
        assert!(select_pack_members(&w, &["Tide v01-15.cbz"]).is_empty());
    }

    #[test]
    fn only_credited_prefixes_can_identify_pack_members() {
        let mut w = wanted();
        let entries = ["Other-Tide v01.cbz", "New.Press-Tide v01.cbz"];
        assert_eq!(select_pack_member(&w, &entries), None);
        w.publishers = vec!["Example".into(), "New Press".into()];
        assert_eq!(select_pack_member(&w, &entries), Some(1));
        assert!(member_conflicts(&w, entries[0]));
        assert!(!member_conflicts(&w, entries[1]));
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
                        categories: vec![],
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
