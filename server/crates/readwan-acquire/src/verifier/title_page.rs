//! Keep the first page unless it is a distribution notice and the front
//! matter contains a title page that agrees with the book's own title.
use crate::rules::title::key;

pub(super) fn select(title: &str, first: &str, later: impl Iterator<Item = String>) -> usize {
    // Text runs may wrap or lose spaces at font changes. Match only the
    // distribution header or Gutenberg's delimited start marker.
    let mut header: String = first.split_whitespace().collect();
    header.make_ascii_lowercase();
    if !header.starts_with("theprojectgutenbergebook")
        && !header.starts_with("thisebookisfortheuseofanyoneanywhere")
        && !header.starts_with("projectgutenberglicense")
        && !header.contains("***startoftheprojectgutenberg")
    {
        return 0;
    }
    // Library imports pass the raw PDF Title. Acquisitions already cleaned it.
    let Some(title) = readwan_archive::book_info::clean(title) else {
        return 0;
    };
    let name = key(title.split([',', ':']).next().unwrap_or_default());
    if name.is_empty() {
        return 0;
    }
    let mut half_title = 0;
    for (i, text) in later.take(5).enumerate() {
        let (heading, subtitle) = text.split_once(':').unwrap_or((&text, ""));
        if key(heading) == name {
            if !subtitle.trim().is_empty() {
                return i + 1;
            }
            half_title = i + 1;
        }
    }
    half_title
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notices_require_a_matching_title_even_when_the_pdf_title_has_a_catalogue_prefix() {
        let title = "The Project Gutenberg eBook #123: Sea, second edition";
        let pages = || {
            ["Note", "SEA", "Imprint", "SEA: Poems"]
                .map(String::from)
                .into_iter()
        };
        for notice in [
            "The Project Gutenberg EBook of Sea",
            "This eBook is for the use of anyone anywhere in the United States",
            "This eBook is for the use of anyone\nanywhere",
            "Credits\n*** START OF THE PROJECT GUTENBERG EBOOK SEA ***",
            "Project Gutenberg License",
        ] {
            assert_eq!(select(title, notice, pages()), 4, "{notice}");
            assert_eq!(select("River", notice, pages()), 0);
        }
        assert_eq!(
            select(title, "About the Project Gutenberg License", pages()),
            0
        );
    }

    #[test]
    #[ignore = "set READWAN_CALCULUS_PDF to the pinned try-pack PDF"]
    fn calculus_library_cover_is_the_typeset_title_page() {
        let path = std::path::PathBuf::from(std::env::var_os("READWAN_CALCULUS_PDF").unwrap());
        let metadata = lopdf::Document::load_metadata(&path).unwrap();
        let doc = lopdf::Document::load(&path).unwrap();
        let title = metadata.title.unwrap();
        let page = |n| doc.extract_text_with_limit(&[n], 1 << 20).unwrap();
        assert_eq!(select(&title, &page(1), (2..=6).map(page)), 4);
        let actual = super::super::pdf_cover(&path, doc, &title, metadata.page_count).unwrap();
        assert_eq!(actual, super::super::cover::pdf(&path, 4).unwrap());
    }

    #[test]
    fn keep_real_art_and_skip_notices_only_for_a_matching_title() {
        let notice = "   The Project Gutenberg EBook of Sea, by Jo";
        let check = |title, first, pages: &[&str]| {
            select(title, first, pages.iter().map(|s| s.to_string()))
        };
        let pages = ["Notes", "SEA", "Credit: Jo", "Sea: Poems"];
        assert_eq!(check("Sea", "Front cover", &pages), 0);
        assert_eq!(check("Sea, second edition", notice, &pages), 4);
        assert_eq!(check("Sea: Poems", notice, &pages[..3]), 2);
        assert_eq!(check("River", notice, &pages), 0);
        assert_eq!(check("", notice, &[": Unknown"]), 0);
        let late = ["", "Notes", "Credit", "Intro", "Sea: ", "Sea: Poems"];
        assert_eq!(check("Sea", notice, &late), 5);
    }
}
