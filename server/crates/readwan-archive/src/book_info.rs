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

/// The filename can supply a fallback title, never a credit. A separator
/// can be part of a title even when another field has embedded metadata.
pub fn resolve(stem: &str, title: Option<&str>, author: Option<&str>) -> BookInfo {
    let fallback = || {
        let words = normalized(&stem.replace('_', " "));
        let bare = NOISE.replace(&words, "");
        let slug = stem.contains('-') && !stem.chars().any(|c| c.is_whitespace() || c.is_uppercase());
        if slug {
            let words = normalized(&bare.replace('-', " "));
            let mut chars = words.chars();
            Some(format!("{}{}", chars.next()?.to_uppercase(), chars.as_str()))
        } else {
            clean(&bare)
        }
    };
    BookInfo {
        title: title.and_then(clean).or_else(fallback).unwrap_or_else(|| "Untitled".into()),
        author: author.and_then(clean),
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
        for (input, title) in [
            ("Mary_Shelley_-_Frankenstein_(2013,_Publisher)_-_books.example", "Mary Shelley - Frankenstein"),
            ("Frankenstein -- Mary Shelley", "Frankenstein -- Mary Shelley"),
            ("Frankenstein_by_Mary_Shelley [Digital] - a-lib", "Frankenstein by Mary Shelley"),
            ("one-piece-vol-01", "One piece vol 01"),
            ("海 - 第二巻", "海 - 第二巻"),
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
        assert_eq!(info.author, None);
        let info = resolve("Stand by Me - Jo Park", None, Some("Jo Park"));
        assert_eq!(info.title, "Stand by Me - Jo Park");
        assert_eq!(info.author.as_deref(), Some("Jo Park"));
        let info = resolve("Ana - Draft", Some("\tPart One - Notes [II]"), Some(" Unknown Author "));
        assert_eq!(info.title, "Part One - Notes [II]");
        assert_eq!(info.author, None);
        let info = resolve("Draft_(2013)", Some("Untitled"), Some("坂本\0  太郎"));
        assert_eq!(info.title, "Draft");
        assert_eq!(info.author.as_deref(), Some("坂本 太郎"));
        assert_eq!(clean("The Project Gutenberg eBook #123: My Title").as_deref(), Some("My Title"));
        assert_eq!(clean("The Project Gutenberg eBook of Sea").as_deref(), Some("Sea"));
        assert_eq!(resolve("River", Some("THE PROJECT GUTENBERG EBOOK OF Sea"), None).title, "Sea");
        assert_eq!(clean("Unknown"), None);
    }
}
