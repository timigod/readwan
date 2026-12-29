//! The same ladder is used for predictions and measured files. Numeric fit scores
//! break ties only inside a tier.
use super::release::{FileFormat, Hint, Release};
use crate::types::{FormatFamily as Family, UnitKind};
use serde::{Deserialize, Serialize};

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Quality {
    pub digital: bool,
    pub scan: bool,
    pub low: bool,
    pub panels: bool,
    pub strip: bool,
    pub colour: bool,
    pub width: u32,
    pub height: u32,
    pub searchable: bool,
    pub epub: bool,
    pub cbz: bool,
    pub retail: bool,
    pub pages: usize,
    pub navigation: bool,
}
pub fn is_strip(shapes: impl IntoIterator<Item = (u32, u32)>) -> bool {
    let mut tall = 0;
    let mut total = 0;
    for (w, h) in shapes.into_iter().take(8) {
        total += 1;
        tall += usize::from(w > 0 && u64::from(h) * 2 > u64::from(w) * 5);
    }
    tall * 2 > total
}
impl Quality {
    pub fn predicted(r: &Release) -> Self {
        let has = |h| r.hints.contains(&h);
        let digital = has(Hint::Digital);
        let pixels = r
            .pixels
            .unwrap_or(if has(Hint::HighQuality) { 1600 } else { 0 });
        Self {
            digital,
            scan: has(Hint::Scan) || has(Hint::Ocr),
            low: has(Hint::LowQuality),
            panels: has(Hint::Panels),
            strip: has(Hint::Strip),
            colour: true,
            width: pixels,
            height: pixels,
            searchable: !has(Hint::Scan),
            epub: r.formats.contains(&FileFormat::Epub),
            cbz: r.formats.contains(&FileFormat::Cbz) || r.formats.contains(&FileFormat::Cbr),
            retail: digital,
            navigation: true,
            pages: 0,
        }
    }
    pub fn measured(mut self, claim: Self, cover: bool) -> Self {
        self.digital = claim.digital;
        self.retail = claim.retail && cover && self.navigation;
        self.low = claim.low;
        self.scan = claim.scan;
        self
    }
    pub fn tier(self, family: Family, kind: UnitKind) -> &'static str {
        let clean = self.digital && !self.low && !self.scan;
        match family {
            Family::Book if self.epub && self.retail && clean => "B4",
            Family::Book if self.epub => "B3",
            Family::Book if self.searchable => "B2",
            Family::Book => "B1",
            Family::Comic if clean && self.cbz && self.height >= 1600 && self.panels => "C4",
            Family::Comic if clean && self.cbz => "C3",
            Family::Comic if !self.low && self.height >= 1600 => "C2",
            Family::Comic => "C1",
            Family::Manga if clean && kind == UnitKind::Volume && self.height >= 1400 => "M4",
            Family::Manga if clean => "M3",
            Family::Manga if !self.low && kind == UnitKind::Volume => "M2",
            Family::Manga => "M1",
            Family::Webtoon if clean && self.strip && self.width >= 720 && self.colour => "W3",
            Family::Webtoon if !self.low && self.strip => "W2",
            Family::Webtoon => "W1",
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shape_not_total_height() {
        assert!(!is_strip([(1200, 1800); 2]));
        assert!(is_strip([(800, 3000); 2]));
    }
    #[test]
    fn retail_requires_navigation_and_actual_cover() {
        let claim = Quality {
            retail: true,
            digital: true,
            ..Default::default()
        };
        for nav in [false, true] {
            for cover in [false, true] {
                let file = Quality {
                    epub: true,
                    navigation: nav,
                    ..Default::default()
                };
                assert_eq!(
                    file.measured(claim, cover)
                        .tier(Family::Book, UnitKind::Book),
                    if nav && cover { "B4" } else { "B3" }
                );
            }
        }
    }
    #[test]
    fn lower_tiers_need_positive_evidence_too() {
        use crate::rules::release::parse_release;
        let scanned = Quality::predicted(&parse_release("Comic 001 (Scan).cbz"));
        assert!(scanned.scan);
        assert!(!scanned.searchable);
        let plain = Quality::predicted(&parse_release("Comic 001.pdf"));
        assert!(plain.searchable);
        assert_eq!(plain.tier(Family::Book, UnitKind::Book), "B2");
        let non_retail = Quality {
            digital: true,
            epub: true,
            ..Default::default()
        };
        assert_eq!(non_retail.tier(Family::Book, UnitKind::Book), "B3");
        let pdf = Quality {
            retail: true,
            digital: true,
            ..Default::default()
        };
        assert_eq!(pdf.tier(Family::Book, UnitKind::Book), "B1");
        assert_eq!(
            Quality::predicted(&parse_release("Comic 001 (HD).cbz")).height,
            1600
        );
        let mut q = Quality {
            digital: true,
            retail: true,
            scan: true,
            epub: true,
            ..Default::default()
        };
        assert_eq!(q.tier(Family::Book, UnitKind::Book), "B3");
        q.scan = false;
        q.low = true;
        assert_eq!(q.tier(Family::Book, UnitKind::Book), "B3");
        q.low = false;
        assert_eq!(q.tier(Family::Comic, UnitKind::Issue), "C1");
        q.cbz = true;
        q.height = 1600;
        assert_eq!(q.tier(Family::Comic, UnitKind::Issue), "C3");
        assert_eq!(q.tier(Family::Manga, UnitKind::Chapter), "M3");
        assert_eq!(q.tier(Family::Webtoon, UnitKind::Chapter), "W1");
        q.strip = true;
        q.width = 720;
        assert_eq!(q.tier(Family::Webtoon, UnitKind::Chapter), "W2");
        q.digital = false;
        assert_eq!(q.tier(Family::Manga, UnitKind::Chapter), "M1");
        assert_eq!(
            q.measured(Quality::default(), true)
                .tier(Family::Book, UnitKind::Book),
            "B3"
        );
    }
    #[test]
    fn measured_boundaries() {
        let mut q = Quality {
            digital: true,
            cbz: true,
            panels: true,
            strip: true,
            colour: true,
            width: 720,
            height: 1600,
            ..Default::default()
        };
        let grade = |q: Quality, f| q.tier(f, UnitKind::Volume);
        assert_eq!(grade(q, Family::Webtoon), "W3");
        q.width -= 1;
        assert_eq!(grade(q, Family::Webtoon), "W2");
        assert_eq!(grade(q, Family::Comic), "C4");
        q.height -= 1;
        assert_eq!(grade(q, Family::Comic), "C3");
        q.height = 1400;
        assert_eq!(grade(q, Family::Manga), "M4");
        q.height -= 1;
        assert_eq!(grade(q, Family::Manga), "M3");
        q.digital = false;
        q.height = 1600;
        assert_eq!(grade(q, Family::Manga), "M2");
        assert_eq!(grade(q, Family::Comic), "C2");
        q.low = true;
        assert_eq!(grade(q, Family::Comic), "C1");
        assert_eq!(grade(q, Family::Manga), "M1");
        assert_eq!(grade(q, Family::Webtoon), "W1");
        assert_eq!(grade(q, Family::Book), "B1");
        q.searchable = true;
        assert_eq!(grade(q, Family::Book), "B2");
        q.epub = true;
        assert_eq!(grade(q, Family::Book), "B3");
        q.digital = true;
        q.retail = true;
        q.low = false;
        assert_eq!(grade(q, Family::Book), "B4");
    }
}
