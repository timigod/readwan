//! Keep the first page unless it is a distribution notice and the front
//! matter contains a title page that agrees with the book's own title.
use crate::rules::title::key;

pub(super) fn select(title: &str, first: &str, later: impl Iterator<Item = String>) -> usize {
    if !first
        .trim_start()
        .to_ascii_lowercase()
        .starts_with("the project gutenberg ebook")
    {
        return 0;
    }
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
