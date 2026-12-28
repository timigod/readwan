//! ACBF frames refer to image paths relative to the metadata file. No external
//! resources or embedded binary objects are resolved here.

use std::collections::HashMap;

use readwan_core::{DetectedPanel, NormRect, PageGeometryManifest};
use readwan_panel_cv::{PageContext, manifest_without_panels};
use roxmltree::{Document, ParsingOptions};

pub const MAX_BYTES: usize = 2 << 20;

#[derive(Default)]
pub struct Frames(HashMap<String, Vec<String>>);

pub fn parse(name: &str, xml: &[u8]) -> Option<Frames> {
    if xml.len() > MAX_BYTES {
        return None;
    }
    let doc = Document::parse_with_options(
        std::str::from_utf8(xml).ok()?,
        ParsingOptions {
            nodes_limit: 50_000,
            ..Default::default()
        },
    )
    .ok()?;
    let root = doc.root_element();
    if !root.has_tag_name("ACBF") {
        return None;
    }
    let body = root.children().find(|n| n.has_tag_name("body"))?;
    let mut frames = Frames::default();
    for page in body.children().filter(|n| n.has_tag_name("page")) {
        let Some(href) = page
            .children()
            .find(|n| n.has_tag_name("image"))
            .and_then(|image| image.attributes().find(|a| a.name() == "href"))
        else {
            continue;
        };
        let Ok(path) = percent_encoding::percent_decode_str(href.value()).decode_utf8() else {
            continue;
        };
        let mut parts: Vec<_> = name.split('/').collect();
        parts.pop();
        for part in path.split('/') {
            match part {
                "." => (),
                ".." => {
                    parts.pop()?;
                }
                "" => return None,
                _ => parts.push(part),
            }
        }
        let points = page
            .children()
            .filter(|n| n.has_tag_name("frame"))
            .map(|f| f.attribute("points").unwrap_or_default().to_owned())
            .collect();
        // Multiple pages claiming the same image have no unambiguous order.
        frames
            .0
            .entry(parts.join("/"))
            .and_modify(|v| v.clear())
            .or_insert(points);
    }
    Some(frames)
}

impl Frames {
    pub fn manifest(&self, name: &str, ctx: &PageContext) -> Option<PageGeometryManifest> {
        let frames = self.0.get(name)?;
        if !(2..=256).contains(&frames.len()) {
            return None;
        }
        let mut result = manifest_without_panels(ctx);
        for (i, points) in frames.iter().enumerate() {
            let rect = normalize(points, ctx.width, ctx.height)?;
            let id = format!("p{i}");
            result.reading_order.push(id.clone());
            result.panels.push(DetectedPanel {
                rect,
                id,
                confidence: 1.0,
            });
        }
        result.order_confidence = 1.0;
        result.detector_version = "acbf-1".into();
        Some(result)
    }
}

/// Two opposite corners or the vertices of a polygon in original page pixels.
fn normalize(points: &str, width: u32, height: u32) -> Option<NormRect> {
    let (mut left, mut top, mut right, mut bottom) = (width, height, 0, 0);
    for point in points.split_whitespace() {
        let (x, y) = point.split_once(',')?;
        let (x, y) = (x.parse::<u32>().ok()?, y.parse::<u32>().ok()?);
        left = left.min(x);
        top = top.min(y);
        right = right.max(x);
        bottom = bottom.max(y);
    }
    if right > width || bottom > height || left >= right || top >= bottom {
        return None;
    }
    Some(NormRect {
        x: left as f32 / width as f32,
        y: top as f32 / height as f32,
        w: (right - left) as f32 / width as f32,
        h: (bottom - top) as f32 / height as f32,
    })
}

impl Frames {
    pub fn valid_page(&self, name: &str, width: u32, height: u32) -> bool {
        self.0.get(name).is_some_and(|frames| {
            (2..=256).contains(&frames.len()) && frames.iter().all(|points| normalize(points, width, height).is_some())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        analyse_archive,
        test_support::{ZipBuilder, png_page},
    };

    #[test]
    fn corners_and_polygons_must_be_inside_the_page() {
        assert_eq!(
            normalize("60,40 20,30 40,10 50,20", 80, 50),
            Some(NormRect {
                x: 0.25,
                y: 0.2,
                w: 0.5,
                h: 0.6
            })
        );
        assert_eq!(
            normalize("0,0 80,50", 80, 50),
            Some(NormRect {
                x: 0.,
                y: 0.,
                w: 1.,
                h: 1.
            })
        );
        for bad in [
            "", "0,0", "1,0 1,20", "0,1 5,1", "0,0 81,1", "0,0 1,51", "-2,3 3,6", "2,b", "3",
        ] {
            assert_eq!(normalize(bad, 80, 50), None, "{bad}");
        }
    }

    #[test]
    fn import_uses_author_order_per_image_and_falls_back_per_page() {
        let png = png_page(100, 200);
        let xml = br#"<ACBF xmlns="urn:acbf" xmlns:xlink="urn:xlink"><body>
            <page><image xlink:href=".././p%202.png"/><frame points="50,20 100,20 90,180 50,180"/><frame points="0,0 50,200"/></page>
            <page><image href="../1.png"/><frame points="0,0 20,20"/></page>
            <page><image href="../3.png"/><frame points="1,1 9,8"/><frame points="0,0 101,80"/></page>
        </body></ACBF>"#;
        let file = ZipBuilder::new()
            .deflated("meta/book.ACBF", xml)
            .stored("1.png", &png)
            .stored("p 2.png", &png)
            .stored("3.png", &png)
            .write();
        let pages = analyse_archive(&file, &Default::default()).unwrap().pages;
        assert_eq!(pages[0].geometry.detector_version, readwan_panel_cv::DETECTOR_VERSION);
        assert_eq!(pages[1].geometry.detector_version, readwan_panel_cv::DETECTOR_VERSION);
        let m = &pages[2].geometry;
        assert_eq!(m.detector_version, "acbf-1");
        assert_eq!(m.order_confidence, 1.);
        assert_eq!(m.reading_order, ["p0", "p1"]);
        assert_eq!(
            m.panels[0].rect,
            NormRect {
                x: 0.5,
                y: 0.1,
                w: 0.5,
                h: 0.8
            }
        );
        assert_eq!(m.panels[1].rect.x, 0.);
        assert!(m.panels.iter().all(|p| p.confidence == 1.));
    }

    #[test]
    fn missing_invalid_and_ambiguous_image_references_are_ignored() {
        let xml = br#"<ACBF><body>
            <page/><page><image/></page><page><image href="%FF.png"/></page>
            <page><image href="1.png"/><frame points="0,0 10,10"/></page>
            <page><image href="1.png"/><frame points="1,1 10,10"/></page>
        </body></ACBF>"#;
        let frames = parse("book.acbf", xml).unwrap();
        assert_eq!(frames.0.len(), 1);
        assert!(frames.0["1.png"].is_empty());
        assert!(
            parse(
                "book.acbf",
                b"<ACBF><body><page><image href='../1.png'/></page></body></ACBF>"
            )
            .is_none()
        );
    }

    #[test]
    fn broken_metadata_is_optional() {
        for bad in [
            b"<ACBF>".as_slice(),
            b"<!DOCTYPE ACBF><ACBF><body/></ACBF>",
            b"<other><body/></other>",
        ] {
            assert!(parse("file.acbf", bad).is_none());
            let file = ZipBuilder::new()
                .stored("book.acbf", bad)
                .stored("1.png", &png_page(20, 40))
                .write();
            let page = &analyse_archive(&file, &Default::default()).unwrap().pages[0];
            assert_eq!(page.geometry.detector_version, readwan_panel_cv::DETECTOR_VERSION);
        }
        assert!(parse("x", b"<ACBF><body><page><image href='/1.png'/></page></body></ACBF>").is_none());
        let crowded = format!("<ACBF><body>{}</body></ACBF>", "<p/>".repeat(50_000));
        assert!(parse("x", crowded.as_bytes()).is_none());
        let mut xml = b"<ACBF><body/></ACBF>".to_vec();
        xml.resize(MAX_BYTES, b' ');
        assert!(parse("x", &xml).is_some());
        xml.push(b' ');
        assert!(parse("x", &xml).is_none());
    }
}
