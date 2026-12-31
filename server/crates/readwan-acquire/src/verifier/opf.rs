//! EPUB 2 attributes and EPUB 3 refinements can describe the same contributor.
//! Index the refinements once, including every role held by each creator.
use readwan_archive::book_info::{BookInfo, clean, resolve};
use roxmltree::Node;
use std::collections::HashMap;

pub(super) fn credits(metadata: Option<Node<'_, '_>>, stem: &str) -> BookInfo {
    let fields = |name: &'static str| {
        metadata
            .into_iter()
            .flat_map(|n| n.children())
            .filter(move |n| n.has_tag_name(name))
    };
    let mut roles = HashMap::<_, bool>::new();
    let mut main = None;
    for meta in fields("meta") {
        let Some(id) = meta.attribute("refines").and_then(|r| r.strip_prefix('#')) else {
            continue;
        };
        let value = meta.text().unwrap_or_default().trim();
        match meta.attribute("property") {
            Some("title-type") if value == "main" => main = Some(id),
            Some("role") => *roles.entry(id).or_default() |= value == "aut",
            _ => (),
        }
    }
    let title = fields("title")
        .filter_map(|n| Some((n.attribute("id"), clean(n.text()?)?)))
        .min_by_key(|(id, _)| main.is_some_and(|title| Some(title) != *id))
        .map(|(_, name)| name);
    let authors = fields("creator")
        .filter(|n| {
            n.attribute("id")
                .and_then(|id| roles.get(id).copied())
                .unwrap_or_else(|| {
                    n.attributes()
                        .find(|a| a.name() == "role")
                        .is_none_or(|a| a.value() == "aut")
                })
        })
        .filter_map(|n| clean(n.text()?))
        .collect::<Vec<_>>()
        .join(", ");
    resolve(stem, title.as_deref(), Some(&authors))
}

pub(super) fn cover<'a>(metadata: Option<Node<'a, '_>>, manifest: Node<'a, '_>) -> Option<&'a str> {
    let legacy = metadata
        .into_iter()
        .flat_map(|n| n.children())
        .find(|n| n.has_tag_name("meta") && n.attribute("name") == Some("cover"))
        .and_then(|n| n.attribute("content"));
    manifest
        .children()
        .filter(|n| n.has_tag_name("item"))
        .filter_map(|n| {
            let href = n.attribute("href")?;
            let id = n.attribute("id")?;
            let name = href
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .to_ascii_lowercase();
            let priority = if n
                .attribute("properties")
                .unwrap_or_default()
                .split_whitespace()
                .any(|p| p == "cover-image")
            {
                0
            } else if Some(id) == legacy {
                1
            } else if matches!(name.rsplit('.').next(), Some("html" | "xhtml" | "htm")) {
                return None;
            } else if id.to_lowercase().contains("cover") {
                2
            } else if name.contains("cover") {
                3
            } else {
                return None;
            };
            Some((priority, href))
        })
        .min_by_key(|(priority, _)| *priority)
        .map(|(_, href)| href)
}

pub(super) fn guide<'a>(root: Node<'a, '_>) -> Option<&'a str> {
    root.descendants()
        .find(|n| n.has_tag_name("reference") && n.attribute("type") == Some("cover"))?
        .attribute("href")
}
pub(super) fn image_href<'a>(node: Node<'a, '_>) -> Option<&'a str> {
    if node.has_tag_name("img") {
        node.attribute("src")
    } else if node.has_tag_name("image") {
        node.attributes()
            .find(|a| a.name() == "href")
            .map(|a| a.value())
    } else {
        None
    }
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn main_title_and_all_author_roles_win_in_document_order() {
        let doc = roxmltree::Document::parse(
            r##"<metadata xmlns:opf="http://www.idpf.org/2007/opf">
            <title id="sub">Subtitle</title><title id="title">Main</title><title>Other</title>
            <meta refines="#title" property="title-type">main</meta>
            <meta refines="#sub" property="title-type">subtitle</meta>
            <creator id="ed">Ed</creator><creator id="jo">Jo</creator><creator>Al</creator>
            <creator opf:role="aut">Ana</creator><creator opf:role="edt">Editor</creator>
            <meta refines="#ed" property="role">edt</meta>
            <meta refines="#jo" property="role">aut</meta>
            <meta refines="#jo" property="role">ann</meta>
            <meta name="cover" content="front"/>
        </metadata>"##,
        )
        .unwrap();
        let info = credits(Some(doc.root_element()), "x");
        assert_eq!(info.title, "Main");
        assert_eq!(info.author.as_deref(), Some("Jo, Al, Ana"));
        assert_eq!(credits(None, "Al_-_Sea").title, "Al - Sea");
        assert_eq!(credits(None, "Al_-_Sea").author, None);
        let doc = roxmltree::Document::parse(
            "<metadata><title id='a'>One</title><title>Two</title></metadata>",
        )
        .unwrap();
        assert_eq!(credits(Some(doc.root_element()), "x").title, "One");
    }

    #[test]
    fn prefer_declared_art_over_file_names_and_do_not_render_cover_chapters() {
        let metadata = roxmltree::Document::parse(
            "<metadata><title>Cover story</title><meta name='publisher' content='other'/>
                <meta name='cover' content='legacy'/></metadata>",
        )
        .unwrap();
        let mut body = String::new();
        for (item, expected) in [
            (
                "<item id='other' properties='nav' href='page.xhtml'/>",
                None,
            ),
            ("<item id='page' href='page.png'/>", None),
            ("<item id='chapter' href='cover.xhtml'/>", None),
            (
                "<item id='art' href='Images/Cover.jpg'/>",
                Some("Images/Cover.jpg"),
            ),
            ("<item id='cover' href='file.png'/>", Some("file.png")),
            ("<item id='legacy' href='other.png'/>", Some("other.png")),
            (
                "<item id='front' properties='extra cover-image' href='art.svg'/>",
                Some("art.svg"),
            ),
        ] {
            body.push_str(item);
            let xml = format!("<manifest>{body}</manifest>");
            let doc = roxmltree::Document::parse(&xml).unwrap();
            assert_eq!(
                cover(Some(metadata.root_element()), doc.root_element()),
                expected
            );
        }
    }
}
