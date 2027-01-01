use std::collections::HashSet;

pub(super) fn creators(names: &mut Vec<String>) {
    let mut seen = HashSet::new();
    names.retain_mut(|name| {
        *name = name.split_whitespace().collect::<Vec<_>>().join(" ");
        let clean = crate::rules::discover::presentation::clean_credit(name);
        if clean.len() != name.len() {
            *name = clean.to_owned();
        }
        !name.is_empty() && seen.insert(name.to_lowercase())
    });
}

pub(super) fn title(value: &str) -> String {
    let mut title = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mixed = title.chars().any(char::is_uppercase);
    // Catalogue punctuation separates fields. Leave ordinary colons and times alone.
    while let Some(at) = title.find(" : ") {
        title.remove(at);
        if mixed && let Some(first) = title.get_mut(at + 2..at + 3) {
            first.make_ascii_uppercase();
        }
    }
    title.replace(" ; ", "; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credits_keep_the_first_spelling_and_order() {
        let mut names = [
            "  Jeph  Loeb          ",
            "",
            "Bram Stoker",
            "bram\tSTOKER ",
            "   ",
            "JEPh\u{a0}Loeb",
            "Zoë Smith",
            "ZOË SMITH",
            "Zoe Smith",
            "JIN(REDICE JIN(REDICE STUDIO)",
            "JIN(REDICE STUDIO)",
        ]
        .map(String::from)
        .to_vec();
        creators(&mut names);
        assert_eq!(
            names,
            [
                "Jeph Loeb",
                "Bram Stoker",
                "Zoë Smith",
                "Zoe Smith",
                "JIN(REDICE STUDIO)"
            ]
        );
    }

    #[test]
    fn only_stray_catalogue_separators_change_case() {
        for (raw, clean) in [
            (
                "  Absolute Batman : the  Dark Knight ",
                "Absolute Batman: The Dark Knight",
            ),
            (
                "A ; part 1 : the story : a sequel",
                "A; part 1: The story: A sequel",
            ),
            ("lower : case", "lower: case"),
            ("Notes: the 10:30 train", "Notes: the 10:30 train"),
            ("Part : 2 : été", "Part: 2: été"),
            ("Title : A", "Title: A"),
            ("", ""),
        ] {
            assert_eq!(title(raw), clean);
            assert_eq!(title(clean), clean);
        }
    }
}
