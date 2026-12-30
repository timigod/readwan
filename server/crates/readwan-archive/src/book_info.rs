//! Display metadata shared by archive imports and acquired books.
//! Keep embedded titles intact. Only a filename gets release-name parsing.
use regex_lite::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BookInfo {
    pub title: String,
    pub author: Option<String>,
}

// Trailing release labels, source domains, year/publisher groups and the
// collision suffix used when a verified download enters the library.
static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)(?: *-? *(?:\[[^\[\]]+\]|",
        r"\((?:[^()]*\b(?:18|19|20)\d\d\b[^()]*|digital[^()]*|scan|retail|pdf|epub|cbz|[a-z]-lib(?:rary)?[^()]*)\)|",
        r"(?: - | -- | +)\(?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,12}\)?|",
        r"(?: - | -- | +)[a-z]-lib(?:rary)?|",
        r"-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}))+$"
    ))
    .unwrap()
});
static BY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i) +by +").unwrap());
static PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^the project gutenberg ebook (?:#\d+:|of) ").unwrap());

fn normalized(text: &str) -> String {
    text.split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// Collapse control characters, spacing and blank or placeholder fields.
pub fn clean(text: &str) -> Option<String> {
    let text = normalized(text);
    let text = PREFIX.replace(&text, "");
    match text.to_ascii_lowercase().as_str() {
        "" | "unknown" | "unknown author" | "untitled" => None,
        _ => Some(text.into_owned()),
    }
}

// Match the publication reader's LEFTOVERS only for PDF titles. Names and
// other metadata (including language codes) keep their own cleanup rules.
static PDF_LEFTOVERS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?i)^(?:untitled|unknown|unknown author|title|document|layout|author|user|admin|administrator|owner)[- \d]*$",
        r"|^microsoft \w+ - |\.(?:docx?|pdf|indd|qx[dp]|rtf|odt|tex|dvi|ps|html?|txt|epub|cb[zr])$",
        r"|^www\.|^\S*(?:_|\\|://)\S*$|^[\d-]{10,}$"
    ))
    .unwrap()
});

/// A filename copied into metadata should leave room for a better title.
pub fn pdf_title(text: &str, stem: &str) -> Option<String> {
    let raw = normalized(stem).to_lowercase();
    let parsed = (!raw.is_empty()).then(|| resolve(stem, None, None).title.to_lowercase());
    clean(text).filter(|title| {
        let lower = title.to_lowercase();
        lower != raw
            && parsed.as_deref() != Some(lower.as_str())
            && !PDF_LEFTOVERS.is_match(title)
            && title.chars().any(char::is_alphanumeric)
    })
}

/// The stem excludes the extension. Prefer an explicit separator over a
/// "by" in a title. A lone word after "by" is ambiguous, as in "Stand by Me".
pub fn resolve(stem: &str, title: Option<&str>, author: Option<&str>) -> BookInfo {
    let stem = clean(&stem.replace('_', " ")).unwrap_or_default();
    let stem = NOISE.replace(&stem, "");
    let stem = stem.trim();
    let title = title.and_then(clean);
    let author = author.and_then(clean);
    let (name, by) = if let Some((name, by)) = stem.split_once(" -- ") {
        (name, by.split(" -- ").next().unwrap_or_default())
    } else if let Some((left, right)) = stem.split_once(" - ") {
        // Default to "Author - Title". A matching embedded field can
        // disambiguate the reverse without guessing from the person's name.
        if title.as_ref().is_some_and(|v| v.eq_ignore_ascii_case(left))
            || author.as_ref().is_some_and(|v| v.eq_ignore_ascii_case(right))
        {
            (left, right)
        } else {
            (right, left)
        }
    } else if let Some(separator) = BY.find_iter(stem).last().filter(|m| stem[m.end()..].contains(' ')) {
        (&stem[..separator.start()], &stem[separator.end()..])
    } else {
        (stem, "")
    };
    BookInfo {
        title: title.or_else(|| clean(name)).unwrap_or_else(|| "Untitled".into()),
        author: author.or_else(|| clean(by)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_candidates_exclude_filenames_and_generated_fields_only() {
        for text in [
            "", " Unknown ", "Untitled-1", "Document 12", "Microsoft Word - Notes", "Book.pdf",
            "River", "RIVER", "www.example.com", "my_file", "978-1571313355", "???",
        ] {
            assert_eq!(pdf_title(text, "River"), None, "{text}");
        }
        for text in ["1984", "猫", "The Unknown", "A.pdf story", "My Microsoft Word - Notes"] {
            assert_eq!(pdf_title(text, "River").as_deref(), Some(text));
        }
        assert_eq!(pdf_title("Rivière Bleue", " RIVIÈRE  Bleue "), None);
        assert_eq!(pdf_title("The Project Gutenberg eBook of Untitled", "River"), None);
        assert_eq!(pdf_title("The Project Gutenberg eBook of 1984", "River").as_deref(), Some("1984"));
        assert_eq!(clean("Document").as_deref(), Some("Document"));
    }

    #[test]
    fn clean_filenames_without_a_source_directory_or_site_list() {
        for input in [
            "Mary_Shelley_-_Frankenstein_(2013,_Publisher)_-_books.example",
            "Mary Shelley - Frankenstein (Publisher, 2013) [Retail] [v2]",
            "Frankenstein -- Mary Shelley -- 2013 -- Publisher",
            "Frankenstein_by_Mary_Shelley [Digital] - a-lib",
            "Frankenstein BY Mary Shelley (A-Library) [epub]",
            "Frankenstein by Mary Shelley (2013) - files.books.example",
        ] {
            let info = resolve(input, None, None);
            assert_eq!(info.title, "Frankenstein", "{input}");
            assert_eq!(info.author.as_deref(), Some("Mary Shelley"), "{input}");
        }
        for (input, title) in [
            ("Spider-Man_001_(Digital)_[HD]", "Spider-Man 001"),
            ("1984", "1984"),
            ("Stand_by_Me_(files.example)", "Stand by Me"),
            ("Day by Day", "Day by Day"),
            ("The_Trial_(A_Novel)", "The Trial (A Novel)"),
            ("Café_au_lait-12345678-1234-1234-1234-123456789abc", "Café au lait"),
            ("Two_words___[group]", "Two words"),
            ("[unknown]", "Untitled"),
            ("__\t", "Untitled"),
        ] {
            let info = resolve(input, None, None);
            assert_eq!(info.title, title, "{input}");
            assert_eq!(info.author, None);
        }
    }

    #[test]
    fn embedded_fields_win_independently_and_keep_real_punctuation() {
        let info = resolve("Stand by Me - Jo Park", Some("Stand By Me"), None);
        assert_eq!(info.author.as_deref(), Some("Jo Park"));
        let info = resolve("Stand by Me - Jo Park", None, Some("Jo Park"));
        assert_eq!(info.title, "Stand by Me");
        assert_eq!(resolve("Stand by Me by Jo Park", None, None), info);
        assert_eq!(resolve("Jo Park - Stand by Me", None, None), info);
        let info = resolve("Ana - Draft", Some("\tPart One - Notes [II]"), Some(" Unknown Author "));
        assert_eq!(info.title, "Part One - Notes [II]");
        assert_eq!(info.author.as_deref(), Some("Ana"));
        let info = resolve("Draft_(2013)", Some("Untitled"), Some("坂本\0  太郎"));
        assert_eq!(info.title, "Draft");
        assert_eq!(info.author.as_deref(), Some("坂本 太郎"));
        assert_eq!(clean("The Project Gutenberg eBook #123: My Title").as_deref(), Some("My Title"));
        assert_eq!(clean("The Project Gutenberg eBook of Sea").as_deref(), Some("Sea"));
        assert_eq!(resolve("River", Some("THE PROJECT GUTENBERG EBOOK OF Sea"), None).title, "Sea");
        assert_eq!(clean("Unknown"), None);
    }
}
