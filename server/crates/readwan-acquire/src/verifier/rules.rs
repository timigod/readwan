//! Decide using the inspected container first. A file extension can only veto it.
use super::Failure;
use crate::types::FormatFamily;

#[derive(Debug, Copy, Clone, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Format {
    Cbz,
    Epub,
    Pdf,
}

impl Format {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Cbz => "cbz",
            Self::Epub => "epub",
            Self::Pdf => "pdf",
        }
    }
    pub fn check(self, family: FormatFamily, claim: Option<Format>) -> Result<Self, Failure> {
        let fits = match self {
            Self::Epub => family == FormatFamily::Book,
            Self::Cbz => family != FormatFamily::Book,
            Self::Pdf => true,
        };
        if fits && claim.is_none_or(|expected| expected == self) {
            Ok(self)
        } else {
            Err(Failure::Mismatch)
        }
    }
}

pub(super) fn drm(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "meta-inf/rights.xml" | "meta-inf/encryption.xml" | "meta-inf/license.lcpl"
    )
}

#[cfg(test)]
mod tests {
    use super::{Format::*, *};
    use FormatFamily::*;
    #[test]
    fn family_and_explicit_claim_must_both_match() {
        for (format, ext, allowed) in [
            (Cbz, "cbz", vec![Comic, Manga, Webtoon]),
            (Epub, "epub", vec![Book]),
            (Pdf, "pdf", FormatFamily::ALL.to_vec()),
        ] {
            assert_eq!(format.extension(), ext);
            for &family in FormatFamily::ALL {
                for claim in [None, Some(Cbz), Some(Epub), Some(Pdf)] {
                    let expected = if allowed.contains(&family)
                        && (claim.is_none() || claim == Some(format))
                    {
                        Ok(format)
                    } else {
                        Err(Failure::Mismatch)
                    };
                    assert_eq!(format.check(family, claim), expected);
                }
            }
        }
    }
    #[test]
    fn drm_entries_are_case_insensitive() {
        for entry in [
            "META-INF/rights.xml",
            "Meta-Inf/encryption.XML",
            "META-INF/license.lcpl",
        ] {
            assert!(drm(entry));
        }
        assert!(!drm("META-INF/container.xml"));
    }
}
