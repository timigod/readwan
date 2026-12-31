//! Display metadata, reading direction and spreads from `ComicInfo.xml`.

use std::collections::HashMap;

use readwan_core::ReadingDirection;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ComicInfo {
    pub title: Option<String>,
    pub series: Option<String>,
    pub number: Option<String>,
    pub volume: Option<u32>,
    pub writer: Option<String>,
    pub front_cover: Option<u32>,
    pub manga: Option<bool>,
    /// Only set when the file states it. `Manga=Yes` alone does not say which way to read.
    pub direction: Option<ReadingDirection>,
    /// Explicit `DoublePage` flags by page number.
    pub double_page: HashMap<u32, bool>,
}

/// `None` if the XML cannot be read. DTDs, and with them entity expansion, are not accepted.
pub fn parse(xml: &[u8]) -> Option<ComicInfo> {
    let text = std::str::from_utf8(xml).ok()?;
    let doc = roxmltree::Document::parse_with_options(
        text.trim_start_matches('\u{feff}'),
        roxmltree::ParsingOptions {
            nodes_limit: 50_000,
            ..Default::default()
        },
    )
    .ok()?;
    let root = doc.root_element();
    if !root.has_tag_name("ComicInfo") {
        return None;
    }
    let text_of = |tag: &str| {
        let node = root.children().find(|n| n.has_tag_name(tag))?;
        node.text().map(str::trim).filter(|t| !t.is_empty())
    };
    let (manga, direction) = match text_of("Manga").map(str::to_ascii_lowercase).as_deref() {
        Some("yesandrighttoleft") => (Some(true), Some(ReadingDirection::Rtl)),
        Some("yes") => (Some(true), None),
        Some("no") => (Some(false), Some(ReadingDirection::Ltr)),
        _ => (None, None),
    };
    let double_page = root
        .descendants()
        .filter(|n| n.has_tag_name("Page"))
        .filter_map(|n| {
            let page = n.attribute("Image")?.trim().parse().ok()?;
            let flag = n.attribute("DoublePage")?.trim().to_ascii_lowercase();
            Some((page, flag == "true" || flag == "1"))
        })
        .collect();
    Some(ComicInfo {
        title: text_of("Title").map(str::to_owned),
        series: text_of("Series").map(str::to_owned),
        number: text_of("Number").map(str::to_owned),
        // ComicInfo uses -1 for an unspecified volume.
        volume: text_of("Volume").and_then(|v| v.parse().ok()),
        writer: text_of("Writer").or_else(|| text_of("Author")).map(str::to_owned),
        front_cover: root.descendants().filter(|n| n.has_tag_name("Page")).find_map(|n| {
            n.attribute("Type")?
                .split(',')
                .any(|v| v.trim().eq_ignore_ascii_case("FrontCover"))
                .then(|| n.attribute("Image")?.trim().parse().ok())?
        }),
        manga,
        direction,
        double_page,
    })
}

impl ComicInfo {
    pub fn book(&self, stem: &str) -> crate::book_info::BookInfo {
        use crate::book_info::{clean, resolve};
        let title = self.title.as_deref().and_then(clean).or_else(|| {
            let series = clean(self.series.as_deref()?)?;
            Some(match (self.number.as_deref().and_then(clean), self.volume) {
                (Some(n), _) => format!("{series} #{}", n.trim_start_matches('#')),
                (None, Some(v)) => format!("{series} Vol. {v}"),
                (None, None) => series,
            })
        });
        resolve(stem, title.as_deref(), self.writer.as_deref())
    }

    /// ComicInfo page indices are zero-based and refer to the sorted page list.
    pub fn cover_page(&self, pages: usize) -> u32 {
        self.front_cover.filter(|&i| (i as usize) < pages).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_direction_and_double_pages() {
        let info = parse(
            b"\xEF\xBB\xBF<?xml version='1.0'?><ComicInfo><Title> One </Title><Series/>
              <Manga>YesAndRightToLeft</Manga><Pages><Page Image='0'/>
              <Page Image='4' DoublePage='true'/><Page Image='5' DoublePage='False'/></Pages></ComicInfo>",
        )
        .unwrap();
        assert_eq!(info.title.as_deref(), Some("One"));
        assert_eq!(info.series, None);
        assert_eq!(info.direction, Some(ReadingDirection::Rtl));
        assert_eq!(info.double_page, HashMap::from([(4, true), (5, false)]));
        let direction = |v: &str| {
            parse(format!("<ComicInfo><Manga>{v}</Manga></ComicInfo>").as_bytes())
                .unwrap()
                .direction
        };
        assert_eq!(direction("No"), Some(ReadingDirection::Ltr));
        assert_eq!(direction("Yes"), None);
        assert_eq!(parse(b"<ComicInfo><Manga>yes</Manga></ComicInfo>").unwrap().manga, Some(true));
    }

    #[test]
    fn volumes_distinguish_untitled_collections_without_overriding_issue_titles() {
        let title = |fields: &str| {
            let xml = format!("<ComicInfo><Series>Lake</Series>{fields}</ComicInfo>");
            parse(xml.as_bytes()).unwrap().book("other").title
        };
        assert_eq!(title("<Volume>1</Volume>"), "Lake Vol. 1");
        assert_eq!(title("<Volume> 2 </Volume><Number/>"), "Lake Vol. 2");
        assert_eq!(title("<Volume>2</Volume><Number>7</Number>"), "Lake #7");
        assert_eq!(title("<Volume>2</Volume><Title>Shore</Title>"), "Shore");
        assert_eq!(title("<Volume>-1</Volume>"), "Lake");
    }

    #[test]
    fn credits_and_cover_are_independent_of_the_filename() {
        let info = parse(
            br#"<ComicInfo><Series>Lake</Series><Number>2</Number><Writer>Zo&#235; &amp; Alex</Writer>
            <Pages><Page Image="0" Type="Story"/><Page Image="1" Type="Other, FrontCover"/></Pages></ComicInfo>"#,
        )
        .unwrap();
        assert_eq!(info.book("other").title, "Lake #2");
        assert_eq!(info.book("other").author.as_deref(), Some("Zoë & Alex"));
        assert_eq!(info.cover_page(2), 1);
        assert_eq!(info.cover_page(1), 0);
        let plain = parse(b"<ComicInfo><Series>Lake</Series><Author>Jo</Author></ComicInfo>").unwrap();
        assert_eq!(plain.book("other").title, "Lake");
        assert_eq!(plain.book("other").author.as_deref(), Some("Jo"));
        assert_eq!(plain.cover_page(2), 0);
        assert_eq!(ComicInfo::default().book("Jo_-_Lake_[scan]").title, "Jo - Lake");
        assert!(parse(b"<wrong/>").is_none());
        let crowded = format!("<ComicInfo>{}</ComicInfo>", "<x/>".repeat(50_000));
        assert!(parse(crowded.as_bytes()).is_none());
    }

    #[test]
    fn refuses_entities_and_garbage() {
        assert_eq!(
            parse(b"<!DOCTYPE x [<!ENTITY a 'b'>]><ComicInfo><Title>&a;</Title></ComicInfo>"),
            None
        );
        assert_eq!(parse(b"\xff\xfe<"), None);
        assert_eq!(parse(b"<ComicInfo>"), None);
    }
}
