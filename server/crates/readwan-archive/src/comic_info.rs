//! The parts of `ComicInfo.xml` that decide reading direction and spreads.

use std::collections::HashMap;

use readwan_core::ReadingDirection;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ComicInfo {
    pub title: Option<String>,
    pub series: Option<String>,
    /// Only set when the file states it. `Manga=Yes` alone does not say which way to read.
    pub direction: Option<ReadingDirection>,
    /// Explicit `DoublePage` flags by page number.
    pub double_page: HashMap<u32, bool>,
}

/// `None` if the XML cannot be read. DTDs, and with them entity expansion, are not accepted.
pub fn parse(xml: &[u8]) -> Option<ComicInfo> {
    let text = std::str::from_utf8(xml).ok()?;
    let doc = roxmltree::Document::parse(text.trim_start_matches('\u{feff}')).ok()?;
    let root = doc.root_element();
    let text_of = |tag: &str| {
        let node = root.children().find(|n| n.has_tag_name(tag))?;
        node.text().map(str::trim).filter(|t| !t.is_empty())
    };
    let direction = text_of("Manga").and_then(|v| match v.to_ascii_lowercase().as_str() {
        "yesandrighttoleft" => Some(ReadingDirection::Rtl),
        "no" => Some(ReadingDirection::Ltr),
        _ => None,
    });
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
        direction,
        double_page,
    })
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
        let direction = |v: &str| parse(format!("<ComicInfo><Manga>{v}</Manga></ComicInfo>").as_bytes()).unwrap().direction;
        assert_eq!(direction("No"), Some(ReadingDirection::Ltr));
        assert_eq!(direction("Yes"), None);
    }

    #[test]
    fn refuses_entities_and_garbage() {
        assert_eq!(parse(b"<!DOCTYPE x [<!ENTITY a 'b'>]><ComicInfo><Title>&a;</Title></ComicInfo>"), None);
        assert_eq!(parse(b"\xff\xfe<"), None);
        assert_eq!(parse(b"<ComicInfo>"), None);
    }
}
