//! Comparing titles and names that people spell differently.

/// Lower-case letters without their accents. Covers the Latin letters that turn up in Western
/// and romanised titles; other scripts pass through.
pub fn fold(c: char) -> impl Iterator<Item = char> {
    let plain = match c {
        'À'..='Å' | 'à'..='å' | 'Ā'..='ą' => "a",
        'Æ' | 'æ' => "ae",
        'Ç' | 'ç' | 'Ć'..='č' => "c",
        'Ď'..='đ' | 'Ð' | 'ð' => "d",
        'È'..='Ë' | 'è'..='ë' | 'Ē'..='ě' => "e",
        'Ĝ'..='ģ' => "g",
        'Ì'..='Ï' | 'ì'..='ï' | 'Ĩ'..='ı' => "i",
        'Ł' | 'ł' => "l",
        'Ñ' | 'ñ' | 'Ń'..='ň' => "n",
        'Ò'..='Ö' | 'ò'..='ö' | 'Ø' | 'ø' | 'Ō'..='ő' => "o",
        'Œ' | 'œ' => "oe",
        'Ŕ'..='ř' => "r",
        'Ś'..='š' => "s",
        'ß' => "ss",
        'Ţ'..='ŧ' => "t",
        'Ù'..='Ü' | 'ù'..='ü' | 'Ũ'..='ų' => "u",
        'Ý' | 'ý' | 'ÿ' | 'Ÿ' => "y",
        'Ź'..='ž' => "z",
        _ => "",
    };
    plain.chars().chain(
        plain
            .is_empty()
            .then(|| c.to_lowercase())
            .into_iter()
            .flatten(),
    )
}

/// What sits between letters without parting words: apostrophes, so "Hitchhiker's" is one word,
/// and accents stored on their own, as macOS writes them in file names.
pub fn is_silent(c: char) -> bool {
    matches!(
        c,
        '\'' | '\u{2018}' | '\u{2019}' | '`' | '\u{02BC}' | '＇' | '‛' | '\u{0300}'..='\u{036F}'
    )
}

/// The words of a title or name, folded, without punctuation. `&` counts as "and".
pub fn words(text: &str) -> Vec<String> {
    let mut words = vec![String::new()];
    for c in text.chars().filter(|c| !is_silent(*c)) {
        if c.is_alphanumeric() {
            words.last_mut().expect("never empty").extend(fold(c));
        } else {
            words.push(String::new());
            if c == '&' {
                words.extend(["and".into(), String::new()]);
            }
        }
    }
    words.retain(|word| !word.is_empty());
    words
}

pub(super) fn is_article(word: &str) -> bool {
    matches!(word, "the" | "a" | "an")
}

/// Words joined for comparison, without a leading article: "The Amazing Spider-Man" and
/// "Amazing Spiderman" have the same key. An empty key matches nothing.
pub fn key_of<S: AsRef<str>>(words: &[S]) -> String {
    let rest = match words {
        [first, rest @ ..] if !rest.is_empty() && is_article(first.as_ref()) => rest,
        all => all,
    };
    rest.iter().map(AsRef::as_ref).collect()
}

pub fn key(text: &str) -> String {
    key_of(&words(text))
}

/// The title as a shelf sorts it: "The Sandman" under S.
pub fn sort_title(title: &str) -> String {
    let words = words(title);
    let article = words.len() > 1 && is_article(&words[0]);
    words[usize::from(article)..].join(" ")
}

/// Whether two names are one person, in either order: "Herbert, Frank" is "Frank Herbert".
pub fn same_person(a: &[String], b: &[String]) -> bool {
    let joined = a.concat();
    !joined.is_empty()
        && (0..b.len()).any(|turn| [&b[turn..], &b[..turn]].concat().concat() == joined)
}

/// What tells works with one name apart.
#[derive(Debug, Clone, Copy)]
pub struct Identity<'a> {
    pub title: &'a str,
    pub first_year: Option<i64>,
    pub creators: &'a [String],
}

/// Whether two catalogue records of the same format describe one work. Different first years
/// mean different works. Without two years to compare, a shared creator settles it, and with
/// nothing to compare the records stay apart: a duplicate can be merged, a wrong merge cannot
/// be undone.
pub fn same_work(a: Identity, b: Identity) -> bool {
    let title = key(a.title);
    if title.is_empty() || title != key(b.title) {
        return false;
    }
    if let (Some(a), Some(b)) = (a.first_year, b.first_year) {
        return a == b;
    }
    a.creators
        .iter()
        .any(|a| b.creators.iter().any(|b| same_person(&words(a), &words(b))))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accents_and_case_do_not_matter() {
        assert_eq!(words("Pokémon ADVENTURES"), ["pokemon", "adventures"]);
        let folded = |text: &str| text.chars().flat_map(fold).collect::<String>();
        assert_eq!(folded("ÀåĀą Çç Ćč Ďđ Ðð"), "aaaa cc cc dd dd");
        assert_eq!(folded("ÈËèë Ēě Ĝģ"), "eeee ee gg");
        assert_eq!(folded("ÌÏìï Ĩı Łł"), "iiii ii ll");
        assert_eq!(folded("Ññ Ńň ÒÖòö Øø Ōő"), "nn nn oooo oo oo");
        assert_eq!(folded("Ææ Œœ ß Ŕř Śš Ţŧ"), "aeae oeoe ss rr ss tt");
        assert_eq!(folded("ÙÜùü Ũų Ýýÿ Ÿ Źž"), "uuuu uu yyy y zz");
        assert_eq!(folded("ワンピース Я"), "ワンピース я");
    }

    #[test]
    fn punctuation_parts_words_and_apostrophes_do_not() {
        assert_eq!(
            words("The Hitchhiker\u{2019}s Guide: Part-One"),
            ["the", "hitchhikers", "guide", "part", "one"]
        );
        assert_eq!(words("Jack'n`Jill \u{2018}x\u{02BC}"), ["jacknjill", "x"]);
        assert_eq!(words("Poke\u{301}mon"), ["pokemon"]);
        assert_eq!(words("Cloak&Dagger"), ["cloak", "and", "dagger"]);
        assert_eq!(words(" ... "), Vec::<String>::new());
    }

    #[test]
    fn keys_ignore_spacing_and_a_leading_article() {
        assert_eq!(key("The Amazing Spider-Man"), key("Amazing Spiderman"));
        assert_eq!(key("A Game of Thrones"), "gameofthrones");
        assert_eq!(key("An Ember in the Ashes"), "emberintheashes");
        assert_eq!(key("Into the Wild"), "intothewild");
        assert_eq!(key("The"), "the");
        assert_eq!(key("!!!"), "");
        assert_ne!(key("Dune"), key("Dune Messiah"));
    }

    #[test]
    fn shelves_sort_without_the_article() {
        assert_eq!(sort_title("The Sandman"), "sandman");
        assert_eq!(sort_title("A Silent Voice"), "silent voice");
        assert_eq!(sort_title("An Elderly Lady"), "elderly lady");
        assert_eq!(
            sort_title("Saga of the Swamp Thing"),
            "saga of the swamp thing"
        );
        assert_eq!(sort_title("A"), "a");
        assert_eq!(sort_title(""), "");
    }

    #[test]
    fn names_match_in_either_order() {
        let same = |a, b| same_person(&words(a), &words(b));
        assert!(same("Frank Herbert", "Herbert, Frank"));
        assert!(same("J.R.R. Tolkien", "JRR Tolkien"));
        assert!(same("Tolkien, J.R.R.", "J.R.R. Tolkien"));
        assert!(!same("Frank Herbert", "Brian Herbert"));
        assert!(!same("Frank", "Frank Herbert"));
        assert!(!same("", ""));
        assert!(!same("", "Frank"));
    }

    #[test]
    fn works_are_told_apart_by_year_then_creator() {
        let (moore, king, nobody) = (
            ["Alan Moore".to_owned()],
            ["King, Tom".to_owned()],
            [""; 0].map(str::to_owned),
        );
        let work = |title, first_year, creators| Identity {
            title,
            first_year,
            creators,
        };
        let same = |a, b| same_work(a, b) && same_work(b, a);
        assert!(same(
            work("Batman", Some(1940), &moore),
            work("BATMAN", Some(1940), &king)
        ));
        assert!(!same_work(
            work("Batman", Some(1940), &moore),
            work("Batman", Some(2016), &moore)
        ));
        assert!(!same_work(
            work("Batman", Some(1940), &moore),
            work("Robin", Some(1940), &moore)
        ));
        let tom = ["Tom King".to_owned()];
        assert!(same(
            work("Batman", None, &king),
            work("Batman", Some(2016), &tom)
        ));
        assert!(!same_work(
            work("Batman", None, &moore),
            work("Batman", Some(2016), &king)
        ));
        assert!(!same_work(
            work("Batman", None, &nobody),
            work("Batman", None, &nobody)
        ));
        assert!(!same_work(
            work("?", Some(1940), &moore),
            work("!", Some(1940), &moore)
        ));
    }
}
