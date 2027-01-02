use super::*;
use crate::{rules::discover::golden::row, types::EditionKind::Issue};

fn named(id: u64, family: FormatFamily, name: &str) -> WorkRecord {
    let mut r = row(id, name, 2000, Issue);
    r.family = family;
    r.provider = match family {
        Book => Provider::OpenLibrary,
        Comic => Provider::Gcd,
        _ => Provider::AniList,
    };
    r.creators = vec!["A Writer".into()];
    r
}

fn cards(rows: Vec<WorkRecord>) -> Vec<Card> {
    present(rows, "Tide", Some("en"), None, None, None)
}

#[test]
fn book_subtitles_require_the_whole_base_title_and_prefer_the_lead() {
    let mut lead = named(1, Book, "Batman");
    lead.provider = Provider::Hardcover;
    let mut member = named(2, Book, "BATMAN");
    member.aliases = vec!["Batman; Hush".into()];
    lead.aliases = vec![
        "Batman's World: Hush".into(),
        "Batman: BATMAN".into(),
        "Batman: ...".into(),
    ];
    assert_eq!(lead.subtitle(), None);
    assert_eq!(
        lead.card_subtitle(std::slice::from_ref(&member)),
        Some("Hush")
    );
    lead.aliases.push("BATMAN: The Long Halloween".into());
    assert_eq!(
        lead.card_subtitle(std::slice::from_ref(&member)),
        Some("The Long Halloween")
    );
    lead.title = "Another".into();
    assert_eq!(lead.card_subtitle(std::slice::from_ref(&member)), None);
    lead.title = "Batman".into();
    lead.family = Comic;
    assert_eq!(lead.subtitle(), None);
    assert_eq!(lead.card_subtitle(&[member]), None);
    assert!(!WorkRecord::is_base_title(": Hush", ""));
    assert!(WorkRecord::is_base_title("BATMAN; Hush", "batman"));
}

#[test]
fn reprints_preserve_tracks_and_companions_stay_apart() {
    let a = named(1, Book, "Tide");
    let mut b = named(2, Book, "The Tide");
    b.first_year = Some(2011);
    b.creators = vec!["Writer, A".into()];
    let mut other = named(3, Book, "Tide");
    other.creators = vec!["B Author".into()];
    let mut stub = named(4, Book, "Tide");
    stub.creators.clear();
    let mut companion = a.clone();
    companion.external_id = "5".into();
    companion.title = "Study Guide: Tide".into();
    companion.creators = vec!["BookCaps".into()];
    companion.evidence.popularity = 500;
    companion
        .evidence
        .links
        .push((a.provider, a.external_id.clone()));
    assert_eq!(group(vec![a.clone(), companion.clone()]).len(), 2);
    let out = cards(vec![
        a.clone(),
        b.clone(),
        other,
        stub.clone(),
        companion.clone(),
    ]);
    assert_eq!(out.len(), 3);
    assert_eq!(out[0].len(), 2);
    assert_eq!(out[2][0][0], companion);
    stub.cover_url = Some("cover".into());
    assert_eq!(cards(vec![a.clone(), stub]).len(), 2);
    b.evidence.subjects.push("Graphic novels".into());
    assert_eq!(cards(vec![a, b]).len(), 2);
}

#[test]
fn print_evidence_is_separate_from_prose_and_other_runs() {
    let mut a = named(1, Webtoon, "Tide");
    a.evidence.popularity = 200;
    a.aliases.push("Wave".into());
    let mut print = named(2, Comic, "Wave");
    print.creators.clear();
    let mut b = named(3, Manga, "Tide");
    b.provider = Provider::MangaUpdates;
    let mut prose = named(4, Book, "Tide");
    assert_eq!(cards(vec![a.clone(), prose.clone()]).len(), 1);
    prose.evidence.isbns = vec!["9780306406157".into()];
    assert_eq!(cards(vec![a.clone(), prose.clone()]).len(), 1);
    prose.evidence.popularity = 100;
    let out = cards(vec![a.clone(), print.clone(), b.clone(), prose.clone()]);
    assert_eq!(out.len(), 2);
    assert_eq!(out[0][0][0], prose);
    assert_eq!(out[1].len(), 3);
    prose.evidence.subjects.push("Comics".into());
    assert_eq!(cards(vec![a.clone(), prose.clone()])[0].len(), 2);
    print.first_year = Some(1999);
    assert!(!matches(&a, &print));
    print.first_year = Some(2001);
    print.creators = vec!["Other".into()];
    assert!(!matches(&a, &print));
    print.creators = a.creators.clone();
    assert!(matches(&a, &print));
    assert!(!matches(&print, &a));
    b.creators.clear();
    assert!(matches(&a, &b));
    b.first_year = None;
    assert!(!matches(&a, &b));
    a.first_year = None;
    assert!(!matches(&a, &b));
    b.creators = a.creators.clone();
    assert!(matches(&a, &b));
    b.provider = a.provider;
    assert!(!matches(&a, &b));
    b.title = "Another".into();
    assert!(!matches(&a, &b));
    a.title.clear();
    b.title.clear();
    assert!(!matches(&a, &b));
}

#[test]
fn publisher_and_year_are_required_for_unlinked_issue_runs() {
    let mut a = named(1, Comic, "Tide");
    let mut b = named(2, Comic, "Tide");
    assert!(!matches(&a, &b));
    b.provider = Provider::Metron;
    b.publisher = Some("DC".into());
    assert!(matches(&a, &b));
    b.evidence.links = vec![(Provider::ComicVine, "3".into())];
    assert!(matches(&a, &b));
    b.evidence.links.push((a.provider, a.external_id.clone()));
    assert!(matches(&a, &b));
    b.evidence.links[1].1 = "wrong".into();
    assert!(!matches(&a, &b));
    assert!(!matches(&b, &a));
    b.evidence.links.clear();
    b.publisher = Some("Marvel".into());
    assert!(!matches(&a, &b));
    b.publisher = a.publisher.clone();
    b.first_year = Some(2024);
    assert!(!matches(&a, &b));
    a.first_year = None;
    b.first_year = None;
    assert!(!matches(&a, &b));
    a.first_year = Some(2000);
    b.first_year = a.first_year;
    a.series_volume = Some(1);
    b.series_volume = Some(2);
    assert!(!matches(&a, &b));
    b.series_volume = Some(1);
    assert!(matches(&a, &b));
    b.unit_kind = Some(UnitKind::Volume);
    assert!(!matches(&a, &b));
    assert!(!matches(&b, &a));
    let mut book = named(3, Book, "Tide");
    assert_eq!(cards(vec![a.clone(), book.clone()]).len(), 1);
    book.evidence.subjects.push("Fiction".into());
    assert_eq!(cards(vec![a.clone(), book.clone()]).len(), 2);
    book.provider = Provider::Hardcover;
    book.evidence.subjects.clear();
    assert_eq!(cards(vec![a.clone(), book.clone()]).len(), 2);
    book.evidence.subjects.push("Manga".into());
    assert_eq!(cards(vec![a, book]).len(), 1);
}

#[test]
fn language_and_rank_use_evidence_across_the_card() {
    let mut a = named(1, Comic, "Tide");
    let mut b = named(2, Comic, "Tide");
    b.evidence.language = Some("fr".into());
    assert_eq!(cards(vec![a.clone(), b.clone()]).len(), 1);
    assert!(cards(vec![b.clone()]).is_empty());
    assert_eq!(
        present(vec![a.clone(), b.clone()], "Tide", None, None, None, None).len(),
        2
    );
    b.title = "Tide Bleue".into();
    assert!(cards(vec![b.clone()]).is_empty());
    b.evidence.language = None;
    assert_eq!(cards(vec![b.clone()]).len(), 1);
    b.provider = Provider::ComicVine;
    b.evidence.language = Some("fr".into());
    assert!(cards(vec![b.clone()]).is_empty());
    b.evidence.languages = vec!["en".into()];
    assert!(language(&b, "en"));
    assert!(!language(&b, "ja"));
    b.title = "Blue Tide".into();
    b.evidence.popularity = 900;
    let mut prefix = named(3, Comic, "Tide two");
    prefix.creators.clear();
    let mut guide = named(4, Manga, "Tide");
    guide.evidence.doujinshi = true;
    let out = cards(vec![b.clone(), a.clone(), prefix.clone(), guide]);
    assert_eq!(
        out.iter()
            .map(|c| c[0][0].external_id.as_str())
            .collect::<Vec<_>>(),
        ["1", "3", "2", "4"]
    );
    b.aliases.push("Tide".into());
    assert_eq!(cards(vec![b.clone(), prefix])[0][0][0], b);
    b.aliases.clear();
    b.title = "Tide".into();
    b.provider = Provider::Gcd;
    b.first_year = Some(2010);
    b.unit_kind = Some(UnitKind::Volume);
    assert_eq!(
        present(
            vec![a.clone(), b.clone()],
            "Tide",
            None,
            Some(2000),
            Some(Comic),
            Some(UnitKind::Issue)
        )[0][0][0],
        a
    );
    assert_eq!(
        present(
            vec![a.clone(), b.clone()],
            "Tide",
            None,
            None,
            None,
            Some(UnitKind::Issue)
        )[0][0][0],
        a
    );
    a.cover_url = Some("cover".into());
    assert_eq!(cards(vec![b.clone(), a.clone()])[0][0][0], a);
    b.cover_url = a.cover_url.clone();
    assert_eq!(cards(vec![a.clone(), b.clone()])[0][0][0], b);
    b.creators.clear();
    assert_eq!(cards(vec![a.clone(), b])[0][0][0], a);
}

#[test]
fn namesakes_and_explicit_reader_preferences() {
    let mut a = named(1, Book, "A Sea");
    a.aliases.push("Tide".into());
    let b = named(2, Book, "Tide");
    assert!(!strip(&a));
    assert!(!matches(&a, &b));
    a.family = Manga;
    let mut c = named(3, Comic, "An Ocean");
    assert!(!matches(&a, &c));
    c.title = "Tide".into();
    assert!(matches(&a, &c));
    let mut d = c.clone();
    d.external_id = "4".into();
    d.evidence.doujinshi = true;
    d.evidence.links.push((c.provider, c.external_id.clone()));
    assert_eq!(group(vec![c.clone(), d]).len(), 2);
    let mut alt = c.clone();
    alt.provider = Provider::ComicVine;
    alt.first_year = Some(2002);
    alt.evidence.language = Some("de".into());
    alt.evidence.popularity = 30;
    assert_eq!(cards(vec![c.clone(), alt.clone()])[0][0][0], c);
    assert_eq!(
        present(vec![alt, c.clone()], "Tide", None, Some(2000), None, None)[0][0][0],
        c
    );
    let mut manga = named(5, Manga, "Tide");
    manga.first_year = Some(2010);
    assert_eq!(
        present(
            vec![manga.clone(), c.clone()],
            "Tide",
            None,
            None,
            Some(Comic),
            None
        )[0][0][0],
        c
    );
    assert_eq!(
        present(
            vec![manga.clone(), c.clone()],
            "Tide",
            None,
            None,
            Some(Manga),
            None
        )[0][0][0],
        manga
    );
    let mut stub = b.clone();
    stub.external_id = "6".into();
    stub.creators.clear();
    let mut another = stub.clone();
    another.external_id = "7".into();
    assert_eq!(cards(vec![stub.clone(), another]).len(), 1);
    let mut other = b.clone();
    other.title = "Other".into();
    assert_eq!(cards(vec![other.clone(), stub.clone()]).len(), 2);
    other.title = "Tide".into();
    other.creators = vec!["QuickRead".into()];
    assert_eq!(cards(vec![other, stub.clone()]).len(), 1);
    stub.evidence.popularity = 5;
    stub.cover_url = Some("art".into());
    assert_eq!(cards(vec![manga, stub]).len(), 1);
}

#[test]
fn reordering_book_credits_keeps_the_lead_but_a_shared_editor_is_not_enough() {
    let mut a = named(1, Book, "Xenocide");
    a.creators = vec!["Card, Orson Scott".into(), "Editor".into()];
    let mut b = named(2, Book, "Xenocide");
    b.provider = Provider::Hardcover;
    b.creators = vec!["Other".into(), "Orson Scott Card".into()];
    assert!(matches(&a, &b));
    assert!(matches(&b, &a));
    b.creators[1] = "Editor".into();
    assert!(!matches(&a, &b));
    assert!(!matches(&b, &a));
    b.creators.clear();
    assert!(!matches(&a, &b));
}

#[test]
fn numbered_books_collapse_under_series_and_covered_prose_leads_bare_comics() {
    let mut batman = named(1, Comic, "Absolute Batman");
    batman.first_year = Some(2024);
    batman.creators.clear();
    let mut issue4 = named(2, Book, "Absolute Batman #4");
    issue4.provider = Provider::Hardcover;
    let mut vol1 = named(3, Book, "Absolute Batman Vol. 1: The Zoo");
    vol1.provider = Provider::Hardcover;
    let out = present(
        vec![batman, issue4, vol1],
        "Absolute Batman",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0][0][0].external_id, "1");

    let mut solo = named(4, Webtoon, "Solo Leveling");
    solo.first_year = Some(2018);
    let mut solo_vol = named(5, Book, "Solo Leveling, Vol. 4 (comic)");
    solo_vol.provider = Provider::Hardcover;
    let out = present(
        vec![solo, solo_vol],
        "Solo Leveling",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0][0][0].family, Webtoon);

    let mut op = named(6, Manga, "One Piece");
    op.first_year = Some(1997);
    let mut op1 = named(7, Book, "ONE PIECE 1");
    op1.provider = Provider::Hardcover;
    let mut op_compact = named(10, Book, "One Piece Vol.1");
    op_compact.provider = Provider::Hardcover;
    let out = present(
        vec![op, op1, op_compact],
        "One Piece",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0][0][0].family, Manga);

    let mut spidey_comic = named(8, Comic, "Ultimate Spider-Man");
    spidey_comic.first_year = Some(2000);
    spidey_comic.creators.clear();
    let mut spidey_book = named(9, Book, "The ultimate Spider-Man");
    spidey_book.first_year = Some(1994);
    spidey_book.creators = vec!["Stan Lee".into()];
    spidey_book.cover_url = Some("cover".into());
    spidey_book.evidence.subjects.push("Fiction".into());
    let out = present(
        vec![spidey_book, spidey_comic],
        "Ultimate Spider-Man",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out[0][0][0].family, Book);
}

#[test]
fn prose_novels_survive_comic_namesakes_unrelated_manga_aliases_stay_apart_and_same_year_books_dedupe()
 {
    // 1. Classic novel whose Open Library record lists a graphic-novel subject must not be dropped.
    let mut hobbit_comic = named(1, Comic, "The Hobbit");
    hobbit_comic.first_year = Some(1989);
    hobbit_comic.creators.clear();
    let mut hobbit_book = named(2, Book, "The Hobbit");
    hobbit_book.external_id = "OL27482W".into();
    hobbit_book.creators = vec!["J.R.R. Tolkien".into()];
    hobbit_book.first_year = Some(1937);
    hobbit_book.cover_url = Some("cover".into());
    hobbit_book.evidence.popularity = 484;
    hobbit_book.evidence.subjects = vec!["Fiction".into(), "Graphic novels".into()];
    let out = present(
        vec![hobbit_comic, hobbit_book],
        "The Hobbit",
        Some("en"),
        None,
        None,
        None,
    );
    assert!(
        out.iter().any(|c| c[0][0].external_id == "OL27482W"),
        "Tolkien's novel must keep its own card"
    );

    // 2. Manga alias must not absorb an unrelated book or later comic series.
    let mut bat_manga = named(10, Manga, "Bat-Manga!");
    bat_manga.creators = vec!["Jirou Kuwata".into()];
    bat_manga.first_year = Some(1966);
    bat_manga.aliases = vec!["Batman".into()];
    let mut batman_book = named(11, Book, "Batman");
    batman_book.creators = vec!["Alan Moore".into()];
    batman_book.first_year = Some(1988);
    batman_book.evidence.subjects = vec!["Comic books, strips".into()];
    let mut batman_gcd = named(12, Comic, "Batman");
    batman_gcd.creators.clear();
    batman_gcd.first_year = Some(1971);
    let out = present(
        vec![bat_manga, batman_book, batman_gcd],
        "Batman",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 3);

    // 3. Manga adaptation of a classic novel must not absorb the original novel.
    let mut gatsby_manga = named(20, Manga, "The Great Gatsby");
    gatsby_manga.creators = vec!["Variety Art Works".into()];
    gatsby_manga.first_year = Some(2009);
    let mut gatsby_novel = named(21, Book, "The Great Gatsby");
    gatsby_novel.creators = vec!["F. Scott Fitzgerald".into()];
    gatsby_novel.first_year = Some(1925);
    gatsby_novel.evidence.subjects = vec!["Graphic novels".into()];
    let out = present(
        vec![gatsby_manga, gatsby_novel],
        "The Great Gatsby",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 2);

    // 4. Two Open Library records for the same novel (same author and year) merge even when one
    // carries a comics subject.
    let mut lt_a = named(30, Book, "The Lightning Thief");
    lt_a.creators = vec!["Rick Riordan".into()];
    lt_a.first_year = Some(2005);
    lt_a.evidence.subjects = vec!["Cartoons and comics".into()];
    let mut lt_b = named(31, Book, "The Lightning Thief");
    lt_b.creators = vec!["Rick Riordan".into()];
    lt_b.first_year = Some(2005);
    let out = present(
        vec![lt_a, lt_b],
        "The Lightning Thief",
        Some("en"),
        None,
        None,
        None,
    );
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].len(), 2);
}

#[test]
fn prose_is_discoverable() {
    let mut webtoon = named(1, Webtoon, "Solo Leveling");
    webtoon.first_year = Some(2018);
    webtoon.aliases = vec!["나 혼자만 레벨업".into(), "나 혼자만 레벨 업".into()];
    webtoon.creators = vec!["Chugong".into()];

    let mut novel_en = named(2, Book, "Solo Leveling, Vol. 1 (novel)");
    novel_en.provider = Provider::OpenLibrary;
    novel_en.creators = vec!["Chugong".into()];

    let mut novel_ko_1 = named(3, Book, "나 혼자만 레벨 업 1 (novel)");
    novel_ko_1.external_id = "OL19924210W".into();
    novel_ko_1.provider = Provider::OpenLibrary;
    novel_ko_1.creators = vec!["추공".into()];

    let mut novel_ko_7 = named(4, Book, "나 혼자만 레벨 업 7 (novel)");
    novel_ko_7.external_id = "OL28832972W".into();
    novel_ko_7.provider = Provider::OpenLibrary;
    novel_ko_7.creators = vec!["추공".into()];

    let mut comic_en = named(5, Book, "Solo Leveling, Vol. 4 (comic)");
    comic_en.provider = Provider::OpenLibrary;
    comic_en.creators = vec!["추공".into(), "Dubu".into()];

    let mut comic_ko = named(6, Book, "나 혼자만 레벨업 1 (comic)");
    comic_ko.provider = Provider::OpenLibrary;
    comic_ko.creators = vec!["추공".into(), "Dubu".into()];

    let out = present(
        vec![
            webtoon, novel_en, novel_ko_1, novel_ko_7, comic_en, comic_ko,
        ],
        "Solo Leveling",
        Some("en"),
        None,
        None,
        None,
    );
    let titles: Vec<&str> = out.iter().map(|c| c[0][0].title.as_str()).collect();
    assert_eq!(out[0][0][0].family, Webtoon);
    assert!(
        titles.contains(&"Solo Leveling, Vol. 1 (novel)"),
        "{titles:?}"
    );
    assert!(
        titles.contains(&"나 혼자만 레벨 업 1 (novel)"),
        "{titles:?}"
    );
    assert!(
        titles.contains(&"나 혼자만 레벨 업 7 (novel)"),
        "{titles:?}"
    );
    assert!(
        !titles.contains(&"Solo Leveling, Vol. 4 (comic)"),
        "{titles:?}"
    );
    assert!(
        !titles.contains(&"나 혼자만 레벨업 1 (comic)"),
        "{titles:?}"
    );
}

#[test]
fn credit_art_and_readership_outweigh_an_empty_adaptation() {
    for title in ["Moby-Dick", "Dune", "Dracula", "Xenocide"] {
        let mut novel = named(1, Book, title);
        novel.evidence.popularity = 100;
        novel.cover_url = Some("cover".into());
        novel.evidence.subjects = vec!["Fiction".into(), "Graphic novels".into()];
        let mut stub = named(2, Comic, title);
        stub.creators.clear();
        assert_eq!(
            present(vec![stub, novel], title, None, None, None, None)[0][0][0].family,
            Book
        );
    }
    for (title, family) in [
        ("Absolute Batman", Comic),
        ("Ultimate Spider-Man", Comic),
        ("Berserk", Manga),
        ("Solo Leveling", Webtoon),
    ] {
        let mut other = named(1, Book, title);
        other.creators = vec!["Other".into()];
        assert_eq!(
            present(
                vec![other, named(2, family, title)],
                title,
                None,
                None,
                None,
                None
            )[0][0][0]
                .family,
            family
        );
    }
}
#[test]
fn volume_stems_are_hints_only() {
    assert_eq!(numbered_series_stem("Tide (Evolution)"), None);
    assert_eq!(numbered_series_stem("Tide (Revolution)"), None);
    assert_eq!(
        numbered_series_stem("Sword Art Online 19"),
        Some(("swordartonline".into(), false))
    );
}

#[test]
fn a_stem_cannot_override_different_creators() {
    for (base, title) in [
        ("Sword Art Online", "Sword Art Online 19"),
        ("Tide", "Tide (Evolution)"),
        ("Tide", "Tide (Revolution)"),
    ] {
        let mut book = named(1, Book, title);
        book.creators = vec!["Other".into()];
        assert_eq!(cards(vec![book, named(2, Manga, base)]).len(), 2);
    }
}

#[test]
fn a_credited_cover_beats_bare_namesakes_at_any_edition_count() {
    for title in ["Dune", "Moby-Dick", "Dracula", "Frankenstein"] {
        for count in [0, 1, 9, 10, 100] {
            let mut novel = named(1, Book, title);
            novel.evidence.popularity = count;
            novel.cover_url = Some("cover".into());
            let mut rows = vec![novel];
            for i in 2..10 {
                let mut stub = named(i, Comic, title);
                stub.creators.clear();
                stub.first_year = Some(2000 + i as i64);
                rows.push(stub);
            }
            for _ in 0..2 {
                let out = present(rows.clone(), title, None, None, None, None);
                assert_eq!(out[0][0][0].family, Book, "{title} {count}");
                assert_eq!(out.len(), 1);
                rows.reverse();
            }
        }
    }
}

#[test]
fn covered_matches_lead_and_repeated_empty_cards_collapse() {
    let title = "Absolute Batman";
    let mut rows = vec![];
    for (i, suffix) in ["", ": Year One", " 2025 Annual", "", ""]
        .iter()
        .enumerate()
    {
        let mut work = named(i as u64, Comic, &format!("{title}{suffix}"));
        if i >= 3 || i == 1 {
            work.creators.clear();
        }
        if i == 2 || i == 0 {
            work.cover_url = Some("art".into());
        }
        rows.push(work);
    }
    let mut repeats = Vec::new();
    for n in 0..8 {
        let mut stub = named(n, Comic, "Frankenstein");
        stub.creators.clear();
        stub.first_year = Some(2000 + n as i64);
        repeats.push(stub);
    }
    assert_eq!(
        present(repeats, "Frankenstein", None, None, None, None).len(),
        1
    );
    let out = present(rows, title, None, None, None, None);
    assert_eq!(
        out.iter()
            .map(|c| c[0][0].title.as_str())
            .collect::<Vec<_>>(),
        [
            title,
            "Absolute Batman 2025 Annual",
            "Absolute Batman: Year One"
        ]
    );
}

#[test]
fn exact_coverless_comic_beats_unrelated_covered_titles() {
    let mut comic = named(1, Comic, "Absolute Batman");
    comic.first_year = Some(2024);
    comic.unit_count = Some(3);
    comic.cover_url = None;
    let mut annual = named(2, Comic, "Absolute Batman 2025 Annual");
    annual.cover_url = Some("art".into());
    let mut year_one = named(3, Comic, "Absolute Batman: Year One");
    year_one.cover_url = None;
    let mut unrelated = named(4, Webtoon, "Absolute Bachelor");
    unrelated.cover_url = Some("art".into());

    let out = present(
        vec![unrelated, year_one, annual, comic],
        "Absolute Batman",
        Some("en"),
        None,
        None,
        None,
    );
    let titles: Vec<&str> = out.iter().map(|c| c[0][0].title.as_str()).collect();
    assert_eq!(
        titles,
        [
            "Absolute Batman",
            "Absolute Batman 2025 Annual",
            "Absolute Batman: Year One",
            "Absolute Bachelor",
        ]
    );
}

#[test]
fn hardcover_comic_duplicates_and_foreign_editions_collapse_cleanly() {
    let mut run = named(1, Comic, "Absolute Batman");
    run.first_year = Some(2024);
    run.unit_count = Some(25);
    run.creators.clear();
    run.cover_url = Some("art".into());

    let mut annual_gcd = named(2, Comic, "Absolute Batman 2025 Annual");
    annual_gcd.first_year = Some(2025);
    annual_gcd.unit_count = Some(1);
    annual_gcd.creators.clear();
    annual_gcd.cover_url = Some("art".into());

    let mut annual_hc = named(3, Book, "Absolute Batman 2025 Annual");
    annual_hc.provider = Provider::Hardcover;
    annual_hc.first_year = Some(2025);
    annual_hc.creators = vec!["Daniel Warren Johnson".into(), "James Harren".into()];
    annual_hc.cover_url = Some("art".into());

    let mut vol1_hc = named(4, Book, "Absolute Batman, Vol. 1: The Zoo");
    vol1_hc.provider = Provider::Hardcover;
    vol1_hc.first_year = Some(2025);
    vol1_hc.creators = vec!["Scott Snyder".into(), "Nick Dragotta".into()];
    vol1_hc.evidence.popularity = 273;
    vol1_hc.cover_url = Some("art".into());

    let mut issue4_hc = named(5, Book, "Absolute Batman #4");
    issue4_hc.provider = Provider::Hardcover;
    issue4_hc.first_year = Some(2025);
    issue4_hc.creators.clear();
    issue4_hc.cover_url = Some("art".into());

    let mut pt_split = named(
        6,
        Book,
        "Absolute Batman (Portuguese Split), Vol. 4: Zero Absoluto!",
    );
    pt_split.provider = Provider::Hardcover;
    pt_split.evidence.language = Some("pt".into());
    pt_split.first_year = Some(2026);
    pt_split.cover_url = Some("art".into());

    let mut french_tome = named(7, Book, "Absolute Batman Tome 1");
    french_tome.provider = Provider::OpenLibrary;
    french_tome.first_year = Some(2025);

    let mut german_bd = named(8, Book, "Absolute Batman - Bd. 2");
    german_bd.provider = Provider::OpenLibrary;
    german_bd.first_year = Some(2025);

    let mut inc_book = named(9, Book, "Absolute Batman Incorporated");
    inc_book.provider = Provider::OpenLibrary;
    inc_book.first_year = Some(2015);
    inc_book.creators = vec!["Grant Morrison".into()];

    let mut inc_gcd = named(10, Comic, "Absolute Batman Incorporated");
    inc_gcd.first_year = Some(2015);
    inc_gcd.creators.clear();
    inc_gcd.unit_count = None;

    let out = present(
        vec![
            run,
            annual_gcd,
            annual_hc,
            vol1_hc,
            issue4_hc,
            pt_split,
            french_tome,
            german_bd,
            inc_book,
            inc_gcd,
        ],
        "Absolute Batman",
        Some("en"),
        None,
        None,
        None,
    );
    let summary: Vec<(&str, FormatFamily, &[String])> = out
        .iter()
        .map(|c| {
            (
                c[0][0].title.as_str(),
                c[0][0].family,
                c[0][0].creators.as_slice(),
            )
        })
        .collect();
    assert_eq!(summary.len(), 3);
    assert_eq!(summary[0].0, "Absolute Batman");
    assert_eq!(summary[0].1, Comic);
    assert_eq!(summary[0].2, ["Scott Snyder", "Nick Dragotta"]);
    assert_eq!(summary[1].0, "Absolute Batman 2025 Annual");
    assert_eq!(summary[1].1, Comic);
    assert_eq!(summary[1].2, ["Daniel Warren Johnson", "James Harren"]);
    assert_eq!(summary[2].0, "Absolute Batman Incorporated");
    assert_eq!(summary[2].1, Comic);
    assert_eq!(summary[2].2, ["Grant Morrison"]);
}

#[test]
fn an_earlier_credited_novel_leads_a_later_issue_listing_at_any_depth() {
    for count in [0, 1, 9, 10, 100] {
        for subjects in [
            vec![],
            vec!["Science fiction".into()],
            vec!["Graphic novels".into()],
        ] {
            for covered in [true, false] {
                let mut novel = named(1, Book, "Dune");
                novel.creators = vec!["Frank Herbert".into()];
                novel.first_year = Some(1965);
                novel.binding = None;
                novel.unit_kind = None;
                novel.evidence.popularity = count;
                novel.evidence.subjects = subjects.clone();
                novel.cover_url = covered.then(|| "cover".into());
                let mut comic = named(2, Comic, "Dune");
                comic.creators.clear();
                comic.first_year = Some(2020);
                comic.unit_count = Some(2);
                let mut rows = vec![comic, novel.clone()];
                for _ in 0..2 {
                    let out = present(rows.clone(), "Dune", Some("en"), None, None, None);
                    assert_eq!(out[0][0][0], novel);
                    assert_eq!(out[1][0][0].family, Comic);
                    assert!(out[1][0][0].creators.is_empty());
                    rows.reverse();
                }
            }
        }
    }
}

#[test]
fn a_direct_print_link_is_stronger_than_an_uncredited_namesake() {
    let mut comic = named(1, Comic, "Tide");
    comic.creators.clear();
    comic.unit_count = Some(2);
    let mut print = named(2, Book, "Tide");
    print.first_year = Some(1999);
    print.cover_url = Some("cover".into());
    print
        .evidence
        .links
        .push((comic.provider, comic.external_id.clone()));
    let out = cards(vec![print, comic]);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0][0][0].family, Comic);
}

#[test]
fn exact_titles_outrank_other_works_in_either_arrival_order() {
    for (family, title, author, other, writer) in [
        (
            Book,
            "A Summary of the Law of Contracts",
            "C. C. Langdell",
            "The Law of Contracts",
            "Samuel Williston",
        ),
        (
            Book,
            "Dune",
            "Frank Herbert",
            "Study Guide: Dune",
            "BookCaps",
        ),
        (
            Manga,
            "Naruto",
            "Masashi Kishimoto",
            "Naruto Pilot",
            "Masashi Kishimoto",
        ),
    ] {
        let mut exact = named(2, family, title);
        exact.creators = vec![author.into()];
        exact.aliases = vec!["Summary & Analysis".into()];
        let mut loose = named(1, family, other);
        loose.creators = vec![writer.into()];
        if family == Manga {
            loose.provider = Provider::MangaUpdates;
        }
        loose.cover_url = Some("cover".into());
        loose.evidence.popularity = 500;
        for aliases in [vec![], vec![title.into()]] {
            loose.aliases = aliases;
            let mut rows = vec![loose.clone(), exact.clone()];
            for _ in 0..2 {
                let results = present(rows.clone(), title, None, None, Some(family), None);
                assert_eq!(results.len(), 2);
                assert_eq!(results[0][0][0], exact);
                assert_eq!(results[1][0][0], loose);
                rows.reverse();
            }
        }
    }
}

#[test]
fn complete_query_requires_a_coherent_title_and_credit() {
    for (name, author, query) in [
        ("Xenocide", "Card, Orson Scott", "Orson Scott Card Xenoc"),
        ("Dune", "Frank Herbert", "Frank Herbert Dune"),
        ("Tower of God", "SIU", "Tower God"),
        ("Moby Dick", "Herman Melville", "Moby-Dick"),
        (
            "A Summary of the Law of Contracts",
            "Langdell",
            "Summary Law Contracts",
        ),
        (
            "Ultimate Spider-Man",
            "Brian Michael Bendis",
            "Ultimate Spider Man",
        ),
        ("Été", "René", "ete"),
        ("X", "Unknown", "X"),
    ] {
        let mut book = named(1, Book, name);
        book.creators = vec![author.into()];
        let partial = named(2, Webtoon, "Frank Tower Law Spider Man");
        let mut results = cards(vec![book.clone(), partial]);
        let mut missed = results.clone();
        focus(&mut missed, "misspelled example");
        assert!(missed.is_empty());
        focus(&mut results, query);
        assert_eq!(results, vec![vec![vec![book]]], "{query}");
    }
    let mut alias = named(3, Manga, "Original");
    alias.aliases = vec!["Lune bleue".into()];
    let mut results = vec![
        vec![vec![alias], vec![named(4, Manga, "Tide")]],
        vec![vec![named(5, Comic, "Moon")]],
    ];
    focus(&mut results, "Lune bleue");
    assert_eq!(results.len(), 1);
    assert_eq!(results[0].len(), 2);
}

#[test]
fn a_confirmed_series_can_supply_the_missing_link_between_translated_names() {
    let mut manga = named(1, Manga, "One Piece");
    manga.creators = vec!["Eiichirou Oda".into()];
    let mut volume = named(2, Book, "ONE PIECE 1");
    volume.creators = vec!["尾田栄一郎".into()];
    volume.evidence.subjects.push("series:ONE PIECE".into());
    assert_eq!(cards(vec![manga, volume]).len(), 1);
}

#[test]
fn edition_labels_group_collections_only_with_the_same_publisher() {
    use crate::types::EditionKind::Hardcover;
    let collection = row(1, "Tide", 2024, Hardcover);
    let mut reissue = row(2, "Tide (30th Anniversary Edition)", 2019, Hardcover);
    assert_eq!(cards(vec![collection.clone(), reissue.clone()]).len(), 1);
    reissue.publisher = Some("Elsewhere".into());
    assert_eq!(cards(vec![collection, reissue]).len(), 2);
}

#[test]
fn an_unillustrated_novel_keeps_its_own_credit_and_art() {
    let mut novel = named(1, Book, "Tide");
    novel.evidence.subjects.push("Fiction".into());
    novel.cover_url = Some("cover".into());
    let mut comic = named(2, Comic, "Tide");
    comic.creators.clear();
    comic.unit_count = Some(8);
    assert_eq!(cards(vec![comic, novel.clone()])[0][0][0], novel);
}

#[test]
fn the_first_issue_supplies_the_credit_and_cover_independent_of_order() {
    let mut run = named(1, Comic, "Tide");
    run.creators.clear();
    let mut old = named(2, Book, "Tide");
    old.first_year = Some(1999);
    old.evidence.popularity = 500;
    old.creators = vec!["Earlier writer".into()];
    let mut issue = named(3, Book, "Tide #1");
    issue.creators = vec!["Writer".into(), "Artist".into()];
    issue.cover_url = Some("art".into());
    let mut later = named(4, Book, "Tide #2");
    later.creators = vec!["Guest".into()];
    let mut reissue = named(5, Book, "Tide Vol. 1");
    reissue.first_year = Some(2001);
    reissue.evidence.popularity = 600;
    reissue.cover_url = Some("later cover".into());
    let mut rows = vec![run, old, later, reissue, issue.clone()];
    for _ in 0..2 {
        let result = cards(rows.clone());
        let comic = result
            .iter()
            .find(|card| card[0][0].family == Comic)
            .unwrap();
        assert_eq!(comic[0][0].creators, issue.creators);
        assert_eq!(comic[1][0].cover_url, issue.cover_url);
        rows.reverse();
    }
}

#[test]
fn catalogue_subtitles_identify_dated_issues_and_specials_only_when_confirmed() {
    let mut issue = named(1, Comic, "Tide 2025 Annual");
    issue.creators.clear();
    issue.unit_count = Some(1);
    let mut annual = named(2, Book, "Tide");
    annual.aliases.push("Tide: Annual 2025 #1".into());
    annual.cover_url = Some("art".into());
    let mut story = named(3, Book, "Tide");
    story.aliases.push("Tide: Blue Water".into());
    let out = cards(vec![issue, annual, story]);
    assert_eq!(out.len(), 2);
    assert_eq!(out[0][0][0].title, "Tide");
    assert_eq!(out[1][1][0].title, "Tide: Annual 2025 #1");
    assert_ne!(print_key("Tide: A-B"), print_key("Tide A B Special"));
    assert_ne!(
        print_key("Tide and Moon"),
        print_key("Tide Moon (2026 Edition)")
    );
    assert_ne!(print_key("Tide (Part Two)"), print_key("Tide"));
    assert_ne!(print_key("Tide Moon #1"), print_key("Tide Moon"));
}

#[test]
fn sparse_imprints_do_not_lend_a_collected_run_their_credits() {
    use crate::types::EditionKind::Tpb;
    let mut run = named(1, Comic, "Tide");
    run.creators.clear();
    let trade = row(2, "Tide", 2001, Tpb);
    let mut rows = vec![run, trade];
    for id in 3..7 {
        let mut imprint = named(id, Book, "Tide");
        imprint.first_year = Some(1994 + id as i64);
        imprint.evidence.popularity = 1;
        imprint.creators = vec![format!("Other {id}")];
        rows.push(imprint);
    }
    let mut novel = named(7, Book, "Tide");
    novel.first_year = Some(1900);
    novel.evidence.popularity = 1;
    novel.evidence.subjects.push("Fiction".into());
    rows.push(novel.clone());
    let out = cards(rows);
    assert_eq!(out.len(), 2);
    assert_eq!(out[0][0][0], novel);
    assert!(out[1][0][0].creators.is_empty());
}

#[test]
fn unmatched_words_are_not_ignored_and_qualifiers_must_be_complete() {
    let mut derivative = named(1, Manga, "Tide");
    derivative.evidence.doujinshi = true;
    let mut out = cards(vec![derivative, named(2, Book, "Tide (")]);
    focus(&mut out, "a & the");
    assert!(out.is_empty());
    assert_eq!(numbered_series_stem("Tide #3-5"), None);
    assert_eq!(
        numbered_series_stem("Tide (Vol. 2)"),
        Some(("tide".into(), true))
    );
}

#[test]
fn a_printed_pseudonym_connects_only_the_matching_series() {
    let mut series = named(1, Webtoon, "Tower of God");
    series.creators = vec!["SIU".into()];
    let mut first = named(2, Book, "Tower of God Volume One");
    first.creators = vec!["S.I.U.".into()];
    let mut second = named(3, Book, "Tower of God 2");
    second.creators = vec!["Lee Jong Hui".into()];
    let mut third = named(4, Book, "Tower of God n.3");
    third.creators = vec!["Lee Jong Hui (SIU)".into()];
    let mut unrelated = named(5, Book, "Tower of God Volume Four");
    unrelated.creators = vec!["Someone Else".into()];
    let mut rows = vec![series, first, second, third, unrelated.clone()];
    for _ in 0..2 {
        let result = cards(rows.clone());
        assert_eq!(result.len(), 2);
        assert!(result.iter().any(|c| c[0][0] == unrelated));
        rows.reverse();
    }
}

#[test]
fn unnumbered_editions_require_a_unique_credit_or_a_matching_expansion() {
    let mut book = named(1, Book, "Tide");
    book.creators = vec!["Ada B. Smith".into()];
    book.evidence.popularity = 3;
    let mut missing = named(2, Book, "Tide");
    missing.creators.clear();
    missing.evidence.popularity = 1;
    missing.cover_url = Some("scan".into());
    let mut expanded = named(3, Book, "Tide");
    expanded.creators = vec!["Ada B. (Ada Beth Smith".into()];
    expanded.first_year = Some(2020);
    let out = cards(vec![book.clone(), expanded.clone(), missing.clone()]);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].len(), 3);
    expanded.creators = vec!["Ada B. (Ada Beth Jones".into()];
    expanded.first_year = book.first_year;
    expanded.evidence.popularity = 5;
    assert_eq!(
        cards(vec![book.clone(), expanded, missing.clone()]).len(),
        3
    );
    missing.evidence.isbns.push("9780306406157".into());
    assert_eq!(cards(vec![book, missing]).len(), 2);
}

#[test]
fn reprint_labels_do_not_override_other_identity_fields() {
    use crate::types::EditionKind::Hardcover;
    let mut a = row(1, "Tide (2026 Edition)", 2026, Hardcover);
    let mut b = row(2, "Tide", 2000, Hardcover);
    a.creators.push("A Writer".into());
    assert!(reprint(&a, &b));
    b.creators.push("B Writer".into());
    assert!(!reprint(&a, &b));
    b.creators.clone_from(&a.creators);
    assert!(reprint(&a, &b));
    b.series_volume = Some(2);
    assert!(!reprint(&a, &b));
    b.series_volume = None;
    b.evidence.country = Some("ca".into());
    assert!(!reprint(&a, &b));
    b.evidence.country.clone_from(&a.evidence.country);
    b.evidence.language = Some("fr".into());
    assert!(!reprint(&a, &b));
    b.title = "Wave".into();
    assert!(!reprint(&a, &b));
    assert!(!reprint(&b, &b));
    assert_eq!(edition_base("(2026 Edition)"), "(2026 Edition)");
    assert_ne!(print_key("Tide Issue One #1"), print_key("Tide One Issue"));
    assert_ne!(
        print_key("Tide Issue Four #1"),
        print_key("Tide Four Issue")
    );
    a.creators = vec!["Writer".into()];
    b.creators = vec!["Writer (Another Writer)".into()];
    assert!(!expanded_credit(&a, &b));
}

#[test]
fn incomplete_catalogue_records_do_not_bridge_authors_or_years() {
    let mut book = named(1, Book, "Tide");
    let mut copy = named(2, Book, "Tide");
    book.creators = vec!["Ada B. Smith".into()];
    for author in ["Ada C. (Ada Beth Smith)", "Ada B. (Alma Beth Smith)"] {
        copy.creators = vec![author.into()];
        assert!(!matches(&book, &copy));
    }
    copy.creators = vec!["Ada B. (Ada Beth Smith)".into()];
    assert!(matches(&copy, &book));
    book.evidence.popularity = 3;
    copy.creators.clear();
    assert!(!matches(&book, &copy));
    copy.evidence.popularity = 1;
    book.evidence.isbns.push("9780306406157".into());
    assert!(!matches(&book, &copy));
    book.evidence.isbns.clear();
    book.first_year = None;
    assert!(!matches(&book, &copy));
    copy.creators.clone_from(&book.creators);
    copy.evidence.subjects.push("Comics".into());
    assert!(!matches(&book, &copy));
    book.evidence.language = None;
    book.title = "Tide (English Edition)".into();
    assert!(!foreign_edition(&book, "en"));
    book.evidence.languages.push("fr".into());
    assert!(foreign_edition(&book, "en"));
}

#[test]
fn comic_print_evidence_accounts_for_the_whole_run() {
    use crate::types::EditionKind::Tpb;
    let mut run = named(1, Comic, "Tide");
    run.creators.clear();
    let trade = row(2, "Tide", 2001, Tpb);
    let mut print = named(3, Book, "Tide");
    let collected = vec![vec![run.clone(), trade.clone()]];
    assert!(comic_print(&collected, &print, false));
    assert!(comic_print(&vec![vec![trade]], &print, false));
    print.first_year = Some(1950);
    assert!(!comic_print(&collected, &print, false));
    print.evidence.subjects = vec!["Fiction".into(), "Comics".into()];
    assert!(!comic_print(&collected, &print, true));
    print.first_year = Some(2001);
    run.cover_url = Some("art".into());
    assert!(comic_print(&vec![vec![run.clone()]], &print, false));
    print.evidence.subjects.clear();
    print.creators.clear();
    print.provider = Provider::MangaUpdates;
    assert!(!comic_print(&collected, &print, false));
    run.evidence.links.push((Provider::Hardcover, "3".into()));
    run.evidence
        .links
        .push((print.provider, print.external_id.clone()));
    assert!(comic_print(&vec![vec![run]], &print, false));
}

#[test]
fn numbered_prints_require_series_evidence_and_respect_prose() {
    let manga = named(1, Manga, "Tide");
    let mut volume = named(2, Book, "Tide Vol. 1");
    volume.evidence.subjects.push("Fiction".into());
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 2);
    volume.evidence.subjects.push("Graphic novels".into());
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 1);
    volume.evidence.subjects.clear();
    volume.creators.insert(0, "Other (Unknown)".into());
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 1);
    volume.creators.pop();
    volume
        .evidence
        .links
        .push((manga.provider, manga.external_id.clone()));
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 1);
    volume.evidence.links.clear();
    volume.creators.clear();
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 1);
    volume.title = "Tide 1".into();
    assert_eq!(cards(vec![manga.clone(), volume.clone()]).len(), 2);
    volume.evidence.doujinshi = true;
    assert_eq!(cards(vec![manga.clone(), volume]).len(), 2);
    for title in ["Volume Two", "Other Volume Two"] {
        assert_eq!(cards(vec![manga.clone(), named(3, Book, title)]).len(), 2);
    }
    assert_eq!(
        cards(vec![named(4, Book, "Wave"), named(5, Book, "Wave #1")]).len(),
        2
    );
    for title in [
        "Tide #",
        "Tide #10000",
        "Tide Vol. 1234",
        "Tide Vol. 2abc",
        "- 2",
    ] {
        assert_eq!(numbered_series_stem(title), None, "{title}");
    }
    assert_eq!(
        numbered_series_stem("Tide  2"),
        Some(("tide".into(), false))
    );
}

#[test]
fn an_alias_alone_does_not_identify_a_print() {
    let mut strip = named(1, Manga, "Tide");
    strip.aliases.push("Wave".into());
    let mut comic = named(2, Comic, "Tide");
    comic.creators.clear();
    assert!(matches(&strip, &comic));
    comic.title = "Wave".into();
    strip.first_year = None;
    assert!(!matches(&strip, &comic));
    let mut book = named(3, Book, "Tide");
    book.evidence.subjects.push("Comics".into());
    book.creators.insert(0, "Editor".into());
    assert!(matches(&strip, &book));
    book.creators.clear();
    assert!(matches(&strip, &book));
    book.evidence.subjects.push("Fiction".into());
    assert!(!matches(&strip, &book));
    book.title = "Wave".into();
    book.evidence.subjects.clear();
    strip.creators.clear();
    assert_eq!(cards(vec![strip.clone(), book.clone()]).len(), 1);
    book.creators.push("Other".into());
    assert_eq!(cards(vec![strip, book]).len(), 2);
    comic.first_year = None;
    assert_eq!(cards(vec![comic]).len(), 1);
}

#[test]
fn credited_queries_match_whole_titles_and_aliases_in_either_order() {
    for (catalogue, requested, creator) in [
        ("Moby Dick", "Moby-Dick", "Herman Melville"),
        ("Moby-Dick; or, The Whale", "Moby Dick", "Herman Melville"),
        ("Spider-Man: Blue", "Spider Man", "Jeph Loeb"),
        ("Spider Man", "Spider-Man", "Jeph Loeb"),
        (
            "Frankenstein; or, The Modern Prometheus",
            "Frankenstein",
            "Mary Shelley",
        ),
        ("Dune", "Dune", "Frank Herbert"),
    ] {
        let mut row = named(1, Book, catalogue);
        row.creators = vec![creator.into()];
        for alias in [false, true] {
            if alias {
                row.title = "Original title".into();
                row.aliases.push(catalogue.into());
            }
            for query in [
                format!("{creator}'s {requested}"),
                format!("{creator}’s {requested}"),
                format!("{creator} {requested}"),
                format!("{requested} by {creator}"),
                format!("{catalogue} by {creator}"),
            ] {
                assert!(matches_byline(&query, &row), "{query} (alias={alias})");
            }
        }
    }
}

#[test]
fn credited_queries_require_the_entire_title_and_an_attested_creator() {
    let mut row = named(1, Book, "The Stand-In");
    row.creators = vec!["Stephen King".into()];
    row.aliases.push("The Stand: Part One".into());
    for query in [
        "Stephen King's Stand",
        "Stephen Kings The Stand",
        "Stephen King's The Stand Part",
        "The Stand by Another Writer",
        "The Stand with Stephen King",
        "Stephen King",
    ] {
        assert!(!matches_byline(query, &row), "{query}");
    }
    row.aliases.clear();
    assert!(!matches_byline("The Stand by Stephen King", &row));
    assert!(!matches_byline("Stephen King’s The Stand", &row));
}

#[test]
fn unqualified_series_search_keeps_the_catalogue_title_or_alias() {
    for (family, title, query) in [
        (Manga, "Frieren: Beyond Journey's End", "Sousou no Frieren"),
        (Comic, "Absolute Batman", "Absolute Batman"),
        (Comic, "Ultimate Spider Man", "Ultimate Spider-Man"),
    ] {
        let mut series = named(1, family, title);
        if family == Manga {
            series.aliases.push(query.into());
        }
        let mut results = vec![
            vec![vec![named(2, family, "Other")]],
            vec![vec![series.clone()]],
        ];
        focus(&mut results, query);
        assert_eq!(results, vec![vec![vec![series]]], "{query}");
    }
}

#[test]
fn focus_keeps_the_original_when_a_listing_includes_the_byline() {
    let mut original = named(1, Book, "Moby Dick");
    original.first_year = Some(1851);
    original.creators = vec!["Herman Melville".into()];
    let byline = named(2, Book, "Moby Dick by Herman Melville");
    let mut other = named(3, Book, "Moby Dick");
    other.creators.push("Herman Melville".into());
    let mut results = vec![
        vec![vec![original.clone()]],
        vec![vec![byline.clone()]],
        vec![vec![other]],
    ];
    focus(&mut results, "Moby-Dick by Herman Melville");
    assert_eq!(results, vec![vec![vec![original]]]);
}

#[test]
fn focus_matches_compounds_in_either_direction_with_other_terms() {
    for (query, title) in [
        ("Spiderman", "Ultimate Spider-Man"),
        ("Spiderma", "Ultimate Spider-Man"),
        ("Spider Ma", "Ultimate Spiderman"),
        ("Ultimate Spiderman", "Ultimate Spider-Man Annual"),
        ("Bendis Ultimate Spiderman", "Ultimate Spider-Man"),
        ("Spider Man", "Spiderman"),
        ("Spider Man", "Ultimate Spiderman"),
        ("Bendis Ultimate Spider Man", "Ultimate Spiderman"),
        ("XMen", "X-Men"),
        ("XMen", "X-Men Annual"),
        ("X Men", "X-Men"),
    ] {
        let mut hit = named(1, Comic, title);
        hit.creators = vec!["Brian Michael Bendis".into()];
        let noise = named(2, Comic, "Ultimate Spider");
        let mut results = vec![vec![vec![hit.clone()]], vec![vec![noise]]];
        focus(&mut results, query);
        assert_eq!(results, vec![vec![vec![hit]]], "{query} against {title}");
    }
}

#[test]
fn focus_joins_only_adjacent_words_within_one_field() {
    let mut alias = named(1, Comic, "Webs");
    alias.aliases = vec!["Spider-Man Returns".into()];
    let mut creator = named(2, Comic, "Sketchbook");
    creator.creators = vec!["Spider Man".into()];
    let mut split = named(3, Comic, "Spider");
    split.creators = vec!["Man".into()];
    let mut split_alias = named(4, Comic, "Spider");
    split_alias.aliases = vec!["Man".into()];
    let mut results = vec![
        vec![vec![alias.clone()]],
        vec![vec![creator.clone()]],
        vec![vec![split]],
        vec![vec![split_alias]],
        vec![vec![named(5, Comic, "Spider and Man")]],
    ];
    focus(&mut results, "Spiderman");
    assert_eq!(results, vec![vec![vec![alias]], vec![vec![creator]]]);
}

#[test]
fn focus_requires_single_letters_and_korean_syllables() {
    for (query, noise) in [
        ("신의 탑", "신의 물방울"),
        ("X-Men", "Of Mice and Men"),
        ("K-On!", "On the Road"),
        ("World War Z", "World War II"),
        ("Absolute Batman", "Zettai"),
        ("Absolute Batman", "Absolute"),
        ("Absolute Batman", "Batman"),
        ("By", "Elsewhere"),
        ("A", "Elsewhere"),
    ] {
        let hit = named(1, Comic, query);
        let mut other = named(2, Comic, noise);
        other.creators.clear();
        let mut results = vec![vec![vec![hit.clone()]], vec![vec![other]]];
        focus(&mut results, query);
        assert_eq!(results, vec![vec![vec![hit]]], "{query} against {noise}");
    }
}

#[test]
fn focus_preserves_compounds_articles_and_one_edit_without_crossing_aliases() {
    for noise in [
        "The Stand-In",
        "The Stand‐by",
        "The Standby",
        "Stand",
        "Last Stand",
        "Between the Scenes: Follow & Stand By",
        "Myanmar, the Last Stand",
        "We Stand at the End of the World",
    ] {
        let mut results = vec![vec![vec![named(1, Book, noise)]]];
        focus(&mut results, "The Stand");
        assert!(results.is_empty(), "{noise}");
    }
    for (query, hit, noise) in [
        ("The Stand", "The Stand", "The Stand-In"),
        (
            "The Stand",
            "The Stand: Part One",
            "The Stand‑by Significant Other",
        ),
        ("The Stand", "The Stand", "Stand"),
        ("The Stand", "The Stand", "Lingerie Design on the Stand"),
        ("The One", "The One", "One"),
        ("Solo Level", "Solo Leveling", "Piano Solos"),
        ("Solo Levelling", "Solo Leveling", "Sacred Solos"),
        ("Ultimte Spider-Man", "Ultimate Spider-Man", "Spider-Man"),
        ("Hitchhiker’s Guide", "Hitchhiker's Guide", "Guide"),
        ("Complete Tome", "Complete Tome", "Incomplete Tome"),
    ] {
        let mut other = named(2, Book, noise);
        other.aliases = vec!["Leveling".into(), "Solo".into()];
        let mut results = vec![vec![vec![named(1, Book, hit)]], vec![vec![other]]];
        focus(&mut results, query);
        assert_eq!(results.len(), 1, "{query}");
        assert_eq!(results[0][0][0].title, hit);
    }
}

#[test]
fn display_copies_need_matching_credits_and_leave_distinct_runs_intact() {
    let mut novel = named(1, Book, "Moby Dick");
    novel.creators = vec!["Herman Melville".into()];
    novel.evidence.popularity = 100;
    let mut byline = named(2, Book, "Moby Dick by Herman Melville");
    byline.creators.clone_from(&novel.creators);
    let mut other = named(3, Book, "Moby Dick");
    other.creators = vec!["Different Writer".into()];
    let results = present(
        vec![byline, novel, other],
        "Moby-Dick",
        None,
        None,
        None,
        None,
    );
    assert_eq!(results.len(), 2);
    assert!(results.iter().all(|c| c[0][0].title == "Moby Dick"));

    let mut works = present(
        vec![
            named(1, Book, "The Ultimate Spider-Man (Spiderman)"),
            named(2, Book, "The Ultimate Spider-Man"),
            named(3, Book, "Ultimate Spider-Man Web-Warriors"),
            named(4, Book, "Marvel Ultimate Spider-Man Web Warriors"),
        ],
        "Ultimate Spider-Man",
        None,
        None,
        None,
        None,
    );
    focus(&mut works, "Ultimate Spider-Man");
    assert_eq!(works.len(), 2);
}

#[test]
fn a_print_only_answer_shows_one_unqualified_listing_for_numbered_collections() {
    let mut unrelated = named(4, Book, "Ultimate Spider-Man Vol. 3");
    unrelated.creators = vec!["Different Writer".into()];
    let works = present(
        vec![
            named(1, Book, "Ultimate Spider-Man"),
            named(2, Book, "Ultimate Spider-Man, Vol. 1"),
            named(3, Book, "Ultimate Spider-Man Vol. 2"),
            unrelated,
        ],
        "Ultimate Spider-Man",
        None,
        None,
        None,
        None,
    );
    assert_eq!(works.len(), 2);
    assert_eq!(works[0][0][0].title, "Ultimate Spider-Man");
    assert_eq!(works[1][0][0].creators[0], "Different Writer");
}

#[test]
fn comic_subtitles_absorb_only_matching_same_author_prints_near_the_run() {
    let mut run = named(
        1,
        Comic,
        "Marvel Universe Ultimate Spider-Man: Web Warriors",
    );
    run.first_year = Some(2015);
    let mut print = named(2, Book, "Ultimate Spider-Man web-warriors");
    print.first_year = Some(2016);
    print.evidence.subjects = vec!["Fiction".into()];
    assert!(duplicate(&run, &print, "ultimatespiderman"));
    print.first_year = Some(1994);
    assert!(!duplicate(&run, &print, "ultimatespiderman"));
}

#[test]
fn split_prints_collapse_only_for_the_same_credit_and_an_unqualified_search() {
    for (base, suffixes) in [
        ("The Stand", vec![" [1/2]", " [2/2]"]),
        (
            "Tide",
            vec![", eBook 1", ", eBook 2", ", eBook 3", ", eBook 4"],
        ),
    ] {
        let mut rows = vec![named(1, Book, base)];
        rows.extend(
            suffixes
                .iter()
                .enumerate()
                .map(|(i, suffix)| named(i as u64 + 2, Book, &format!("{base}{suffix}"))),
        );
        assert_eq!(group(rows.clone()).len(), rows.len());
        let mut parts = rows[1..].to_vec();
        parts.reverse();
        let siblings = present(parts, base, None, None, None, None);
        assert_eq!(siblings.len(), 1);
        assert_eq!(siblings[0][0][0].title, rows[1].title);
        let ordinary = present(rows.clone(), base, None, None, None, None);
        assert_eq!(ordinary.len(), 1);
        assert_eq!(ordinary[0][0][0].title, base);
        let part = &rows[2].title;
        let mut explicit = present(rows.clone(), part, None, None, None, None);
        focus(&mut explicit, part);
        assert_eq!(explicit.len(), 1);
        assert_eq!(&explicit[0][0][0].title, part);
        rows[1].creators = vec!["Another Writer".into()];
        rows.push(named(9, Book, &format!("{base} 2")));
        rows.push(named(10, Book, &format!("{base}: Part 2 - The Return")));
        assert_eq!(present(rows, base, None, None, None, None).len(), 4);
    }
}

#[test]
fn strip_aliases_work_in_both_directions_and_do_not_join_unrelated_series() {
    let mut local = named(1, Manga, "Beyond the Tide");
    local.aliases.push("Umi no Mukou".into());
    local.evidence.popularity = 100;
    let mut original = named(2, Manga, "Umi no Mukou");
    original.provider = Provider::MangaUpdates;
    original.creators.clear();
    original.cover_url = Some("image".into());
    for query in ["Beyond the Tide", "Umi no Mukou"] {
        let out = present(
            vec![original.clone(), local.clone()],
            query,
            None,
            None,
            None,
            None,
        );
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].len(), 2);
        assert!(out[0].iter().flatten().any(art));
    }
    original.first_year = Some(2015);
    assert!(!matches(&local, &original));
    original.first_year = local.first_year;
    original.creators.push("Another Writer".into());
    assert!(!matches(&original, &local));
}

#[test]
fn a_single_swap_is_one_edit_but_a_second_change_is_not() {
    assert!(query::one_edit("frankenstien", "frankenstein"));
    assert!(!query::one_edit("franknestien", "frankenstein"));
    let mut literal = named(1, Book, "Frankenstien");
    let mut hint = named(2, Book, "Frankenstein and Friends");
    hint.evidence.popularity = 4;
    let rows = [literal.clone(), hint];
    assert_eq!(
        spelling(&rows, "Frankenstien", None).as_deref(),
        Some("Frankenstein")
    );
    literal.evidence.popularity = 100;
    assert_eq!(
        spelling(&[literal, rows[1].clone()], "Frankenstien", None),
        None
    );
    let weak = named(3, Book, "Frankenstein");
    assert!(recovered_book(&[weak], &rows, "Frankenstien", "Frankenstein").is_none());
}

#[test]
fn a_similar_surname_without_translation_evidence_keeps_both_authors() {
    let mut first = named(1, Book, "A Story");
    first.creators = vec!["John Smith".into()];
    let mut second = named(2, Book, "A Story");
    second.creators = vec!["John Smyth".into()];
    assert_eq!(cards(vec![first, second]).len(), 2);
}

#[test]
fn one_edit_hints_are_attested_by_any_family_and_preserve_short_titles() {
    let mut shorter = named(1, Manga, "Dracul");
    shorter.evidence.popularity = 900;
    assert_eq!(
        spelling(&[shorter, named(2, Manga, "Dracula")], "Dracual", None).as_deref(),
        Some("Dracula")
    );
    for family in [Book, Comic, Manga, Webtoon] {
        for (query, title) in [
            ("Dracual", "Dracula"),
            ("Dracla", "Dracula"),
            ("Dracua", "Dracula"),
            ("Batamn", "Batman"),
            ("Batmen", "Batman"),
            ("Batman", "Batma"),
        ] {
            let row = named(1, family, title);
            assert_eq!(
                spelling(&[row], query, None).as_deref(),
                Some(title),
                "{family:?}: {query}"
            );
        }
        for (query, title) in [
            ("Duen", "Dune"),
            ("Batamn", "Batman Returns"),
            ("Dracluu", "Dracula"),
        ] {
            assert_eq!(spelling(&[named(1, family, title)], query, None), None);
        }
    }
}

#[test]
fn numbered_subtitles_and_translations_match_without_losing_named_stories() {
    let mut run = named(1, Manga, "Demon Slayer: Kimetsu no Yaiba");
    run.evidence.native_creators.push("吾峠呼世晴".into());
    run.aliases.push("鬼滅の刃".into());
    run.creators = vec!["Koyoharu Gotouge".into()];
    run.evidence.popularity = 200000;
    run.cover_url = Some("cover".into());
    let volumes: Vec<_> = ["Vol. 1", "Volume 2", "Book 3", "Part 4", "#5", "6"]
        .iter()
        .enumerate()
        .map(|(i, suffix)| {
            let mut r = named(2 + i as u64, Book, "Demon Slayer");
            r.creators = vec!["Koyoharu Gotoge".into()];
            r.evidence.native_creators = vec!["吾峠呼世晴".into()];
            r.first_year = Some(2000 + i as i64);
            if i % 2 == 0 {
                r.evidence.subjects.push("Manga".into());
            }
            r.aliases = vec![format!("Demon Slayer: Kimetsu no Yaiba, {suffix}")];
            r
        })
        .collect();
    assert_eq!(
        present(volumes.clone(), "Demon Slayer", None, None, None, None).len(),
        1
    );
    let mut rows = volumes;
    rows.push(run);
    let out = present(rows, "Demon Slayer", None, None, None, None);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].len(), 7);
    assert_eq!(out[0][0][0].family, Manga);
    assert_ne!(
        subtitle_key("Vol. 1: Hush"),
        subtitle_key("Vol. 2: The Long Halloween")
    );
    let mut print = named(10, Book, "Tide");
    print.aliases.push("Tide: The Return, Vol. 1".into());
    let mut other = named(11, Book, "Tide");
    other.aliases.push("Tide: Another Story, Vol. 2".into());
    assert_eq!(cards(vec![print, other]).len(), 2);
}

#[test]
fn a_shared_translation_and_debut_join_two_serial_catalogues_only() {
    let mut first = named(1, Manga, "English");
    first.aliases.push("Shared Alias".into());
    let mut second = named(2, Manga, "Original");
    second.provider = Provider::MangaUpdates;
    second.creators.clear();
    second.aliases.push("Shared-Alias".into());
    assert!(matches(&first, &second));
    second.first_year = Some(2001);
    assert!(!matches(&first, &second));
    let mut deluxe = named(3, Book, "English Deluxe Volume 1");
    assert!(matches(&first, &deluxe));
    deluxe.creators = vec!["Other".into()];
    assert!(!matches(&first, &deluxe));
}

#[test]
fn a_deep_exact_work_limits_unqualified_repeats_without_hiding_a_named_story() {
    let mut original = named(1, Book, "Watchmen");
    original.cover_url = Some("cover".into());
    original.evidence.popularity = 150;
    let mut other = named(2, Book, "The Watchmen");
    other.creators = vec!["Other".into()];
    other.evidence.popularity = 3;
    let mut named_story = other.clone();
    named_story.external_id = "3".into();
    named_story.creators = vec!["Photographer".into()];
    named_story.title = "Watchmen".into();
    named_story.aliases = vec!["Watchmen: Portraits".into()];
    let rows = vec![original, other.clone(), named_story];
    let page = present(rows.clone(), "Watchmen", None, None, None, None);
    assert_eq!(page.len(), 2);
    assert_eq!(page[1][0][0].subtitle(), Some("Portraits"));
    let books = present(rows, "The Watchmen", None, None, Some(Book), None);
    assert!(books.iter().any(|card| card[0][0] == other));
}

#[test]
fn full_title_and_overlapping_credits_join_printings_in_any_order() {
    let mut original = named(1, Book, "Batman: Year One");
    original.external_id = "OL15016298W".into();
    original.creators = vec!["Frank Miller".into()];
    original.first_year = Some(1986);
    original.cover_url = None;
    let mut print = original.clone();
    print.external_id = "OL16638646W".into();
    print.title = "Batman".into();
    print.aliases = vec!["Batman: Year One".into()];
    print.creators.push("David Mazzucchelli".into());
    print.first_year = Some(1988);
    print.cover_url = Some("cover".into());
    let mut digital = print.clone();
    digital.provider = Provider::AppleBooks;
    digital.external_id = "3".into();
    digital.title = "Batman - Year One".into();
    digital.aliases.clear();
    digital.first_year = Some(2012);
    let mut sequel = original.clone();
    sequel.external_id = "4".into();
    sequel.title = "Batman: Year Two".into();
    let mut other = original.clone();
    other.external_id = "5".into();
    other.creators = vec!["Different Author".into()];
    let mut rows = vec![original, print, digital, sequel, other];
    for _ in 0..2 {
        let found = present(rows.clone(), "Batman: Year One", None, None, None, None);
        assert_eq!(found.len(), 3, "{found:?}");
        assert_eq!(found[0].iter().flatten().count(), 3);
        assert!(found[0][0][0].cover_url.is_some());
        rows.reverse();
    }
}

#[test]
fn a_short_swap_requires_a_credited_well_attested_title() {
    let mut r = named(1, Book, "Dune");
    r.evidence.popularity = 156;
    assert_eq!(spelling(&[r], "Duen", None).as_deref(), Some("Dune"));
    assert_eq!(
        transpositions("Duen").as_deref(),
        Some("title:(uDen OR Deun OR Dune)")
    );
    assert!(transpositions("Duen OR *").is_none());
}

#[test]
fn combined_search_ranks_the_original_and_keeps_distinct_adaptations() {
    let mut original = named(1, Book, "Nightfall");
    original.aliases = vec!["Nightfall: A Tale".into()];
    original.cover_url = Some("jacket".into());
    original.evidence.popularity = 240;
    let mut adaptation = named(2, Manga, "Nightfall");
    adaptation.creators = vec!["Another Artist".into(), "A Writer".into()];
    adaptation.first_year = Some(2021);
    adaptation.cover_url = Some("manga".into());
    adaptation.evidence.popularity = 5000;
    let mut companion = named(3, Book, "Nightfall");
    companion.aliases = vec!["Nightfall: Companion".into()];
    companion.creators = vec!["Another Writer".into()];
    companion.cover_url = Some("other".into());
    companion.evidence.popularity = 3;
    let mut results = vec![
        vec![vec![adaptation.clone()]],
        vec![vec![companion]],
        vec![vec![original.clone()]],
    ];
    refine(&mut results, "Nightfall");
    assert_eq!(results, vec![vec![vec![original]], vec![vec![adaptation]]]);
}

#[test]
fn chapter_depth_identifies_a_series_ahead_of_its_later_printings() {
    let mut series = named(1, Webtoon, "Sunrise");
    series.provider = Provider::MangaDex;
    series.evidence.chapters = Some(280);
    series.cover_url = Some("serial".into());
    let mut later = named(2, Book, "Sunrise");
    later.first_year = Some(2022);
    later.evidence.popularity = 6;
    later.cover_url = Some("print".into());
    later.aliases = vec!["Sunrise: Volume Four".into()];
    for query in ["Sunrise", "Sunrise A Writer"] {
        let mut results = vec![vec![vec![later.clone()]], vec![vec![series.clone()]]];
        refine(&mut results, query);
        assert_eq!(results, vec![vec![vec![series.clone()]]]);
    }
}

#[test]
fn a_series_mention_inside_another_title_is_not_a_sequel() {
    let mut series = named(1, Manga, "Morning Sun");
    series.cover_url = Some("cover".into());
    series.evidence.popularity = 100;
    let mut anthology = series.clone();
    anthology.external_id = "2".into();
    anthology.title = "A Writer Before Morning Sun: 13-15".into();
    let mut sequel = series.clone();
    sequel.external_id = "3".into();
    sequel.title = "Morning Sun: Tomorrow".into();
    let mut cards = vec![
        vec![vec![series.clone()]],
        vec![vec![anthology]],
        vec![vec![sequel.clone()]],
    ];
    refine(&mut cards, "Morning Sun");
    assert_eq!(cards, vec![vec![vec![series]], vec![vec![sequel]]]);
}

#[test]
fn a_store_reissue_needs_a_distinct_story_or_independent_catalogue() {
    let track = |id, title| {
        let mut row = named(id, Comic, title);
        row.provider = Provider::AppleBooks;
        row.evidence.popularity = 80;
        row.cover_url = Some("jacket".into());
        row
    };
    let original = track(1, "Blue Sky");
    let story = track(2, "Blue Sky: A Journey");
    let mut stub = named(6, Comic, "Blue Sky: Another Printing");
    stub.creators.clear();
    stub.cover_url = None;
    let mut results: Vec<_> = [
        stub,
        original.clone(),
        story.clone(),
        track(3, "Blue Sky: A Journey 20th Anniversary"),
        track(4, "Blue Sky Book One"),
        track(5, "Blue Sky #19 Remastered"),
    ]
    .into_iter()
    .map(|r| vec![vec![r]])
    .collect();
    refine(&mut results, "Blue Sky");
    assert_eq!(results, vec![vec![vec![original]], vec![vec![story]]]);
}

#[test]
fn a_well_attested_ebook_can_lead_when_the_print_index_does_not_answer() {
    let mut novel = named(1, Book, "Daybreak");
    novel.provider = Provider::AppleBooks;
    novel.evidence.popularity = 500;
    novel.cover_url = Some("book".into());
    let mut adaptation = named(2, Manga, "Daybreak");
    adaptation.creators = vec!["Other".into()];
    adaptation.evidence.chapters = Some(20);
    adaptation.cover_url = Some("manga".into());
    let mut results = vec![vec![vec![adaptation]], vec![vec![novel.clone()]]];
    refine(&mut results, "Daybreak");
    assert_eq!(results[0][0][0], novel);
}

#[test]
fn a_subtitled_edition_anchors_an_otherwise_unqualified_book_search() {
    let mut illustrated = named(1, Book, "The North Star: Illustrated");
    illustrated.provider = Provider::AppleBooks;
    illustrated.evidence.popularity = 150;
    illustrated.cover_url = Some("jacket".into());
    let mut other = illustrated.clone();
    other.title = "The North Star: A Journey".into();
    other.external_id = "2".into();
    let mut incidental = illustrated.clone();
    incidental.title = "Photographs of The North Star".into();
    incidental.creators = vec!["Photographer".into()];
    incidental.external_id = "3".into();
    let mut cards = vec![
        vec![vec![illustrated.clone()]],
        vec![vec![incidental]],
        vec![vec![other.clone()]],
    ];
    refine(&mut cards, "North Star");
    assert_eq!(cards, vec![vec![vec![illustrated]], vec![vec![other]]]);
}

#[test]
fn linked_webtoons_keep_one_key_in_both_orders_and_filters() {
    let mut rows: Vec<WorkRecord> =
        serde_json::from_str(include_str!("solo-leveling.json")).unwrap();
    for _ in 0..2 {
        for family in [None, Some(Webtoon)] {
            let out = present(
                rows.clone(),
                "Solo Leveling",
                Some("en"),
                None,
                family,
                None,
            );
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].len(), 1);
            let track = &out[0][0];
            assert_eq!(track.len(), 2);
            assert!(track.iter().all(art));
            assert_eq!(
                super::super::work_key(&track[0]),
                "cw_3df5290071839564a611909832396f75"
            );
        }
        rows.reverse();
    }

    let [series, linked] = rows.as_slice() else {
        unreachable!()
    };
    let mut translated = linked.clone();
    translated.aliases.clear();
    let mut pair = vec![series.clone(), translated];
    relevant(&mut pair, &series.title);
    assert_eq!(pair.len(), 2);
    assert_eq!(group(pair).len(), 1);

    let mut third = named(3, Webtoon, "Solo Leveling");
    third.provider = Provider::MangaUpdates;
    third.first_year = series.first_year;
    third.creators.clear();
    let mut bridge = linked.clone();
    bridge
        .evidence
        .links
        .push((third.provider, third.external_id.clone()));
    let joined = group(vec![bridge.clone(), third.clone(), series.clone()]);
    assert_eq!(joined.len(), 1);
    assert_eq!(joined[0].len(), 3);
    third.external_id = "4".into();
    assert_eq!(cards(vec![bridge, third, series.clone()]).len(), 2);

    for change in 0..7 {
        let mut other = linked.clone();
        other.title.clone_from(&series.title);
        other.creators.clone_from(&series.creators);
        let mut original = series.clone();
        match change {
            0 => other.evidence.links[0].1 = "179445".into(),
            1 => original
                .evidence
                .links
                .push((other.provider, "wrong".into())),
            2 => {
                // A sequel has its own identity, not the original's catalogue link.
                other.evidence.links.clear();
                other.title.push_str(": Ragnarok");
            }
            3 => other.first_year = Some(2024),
            4 => {
                original
                    .evidence
                    .links
                    .push((Provider::MangaUpdates, "1".into()));
                other
                    .evidence
                    .links
                    .push((Provider::MangaUpdates, "2".into()));
            }
            5 => other.family = Manga,
            _ => other.evidence.doujinshi = true,
        }
        assert_eq!(cards(vec![original, other]).len(), 2, "case {change}");
    }
    let mut novel = named(9, Book, &series.title);
    novel.evidence.subjects.push("Fiction".into());
    novel
        .evidence
        .links
        .push((series.provider, series.external_id.clone()));
    novel.cover_url = Some("novel".into());
    assert_eq!(cards(vec![novel, series.clone(), linked.clone()]).len(), 2);
}

#[test]
fn a_numbered_print_can_have_a_localized_credit_and_an_anonymous_isbn_copy() {
    let title = "Omniscient Reader's Viewpoint (novel), Vol. 2";
    let mut native = named(1, Book, title);
    native.first_year = Some(2025);
    native.creators = vec!["싱숑".into()];
    native.evidence.isbns.push("9798400903731".into());
    let mut anonymous = native.clone();
    anonymous.external_id = "2".into();
    anonymous.creators.clear();
    let mut store = native.clone();
    store.provider = Provider::AppleBooks;
    store.creators = vec!["singNsong".into(), "J. Torres".into()];
    store.evidence.isbns.clear();
    store.cover_url = Some("jacket".into());
    let out = cards(vec![anonymous, store.clone(), native.clone()]);
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].len(), 2);
    assert_eq!(out[0].iter().flatten().count(), 3);
    assert!(out[0].iter().flatten().any(art));
    store.evidence.isbns.push("9780306406157".into());
    assert!(!matches(&native, &store));
    store.evidence.isbns.clear();
    store.first_year = Some(2026);
    assert!(!matches(&native, &store));
    store.first_year = native.first_year;
    store.title = "Omniscient Reader's Viewpoint (novel), Vol. 3".into();
    assert!(!matches(&native, &store));
    store.title = "Omniscient Reader's Viewpoint".into();
    native.title.clone_from(&store.title);
    assert!(!matches(&native, &store));
}

#[test]
fn display_credits_repair_only_repeated_opening_fragments() {
    let mut row = named(1, Comic, "Solo Leveling: Ragnarok");
    row.creators = [
        "JIN(REDICE JIN(REDICE STUDIO)",
        "JIN(REDICE STUDIO)",
        "Daul",
        "Yo Yo Ma",
        "Lee (Lee)",
    ]
    .map(String::from)
    .to_vec();
    let out = cards(vec![row]);
    assert_eq!(
        out[0][0][0].creators,
        ["JIN(REDICE STUDIO)", "Daul", "Yo Yo Ma", "Lee (Lee)"]
    );
}

#[test]
fn a_doubled_letter_is_one_lookup_edit_and_needs_a_real_title() {
    for query in ["solo levelling", "sollo leveling"] {
        assert_eq!(doubled_letters(query), ["solo leveling"]);
    }
    assert_eq!(
        doubled_letters("Bookkeeper"),
        ["Bokkeeper", "Bookeeper", "Bookkeper"]
    );
    assert_eq!(doubled_letters("running 11"), ["runing 11"]);
    assert!(doubled_letters("dracual").is_empty());
    let mut volume = named(1, Comic, "Solo Levelling");
    volume.provider = Provider::AppleBooks;
    volume.aliases.push("Solo Levelling, Vol. 8".into());
    assert!(!title_witness(&volume, "solo levelling", Some("en")));
    let mut series = named(2, Webtoon, "Solo Leveling");
    assert!(title_witness(&series, "solo leveling", Some("en")));
    series.creators.clear();
    assert!(!title_witness(&series, "solo leveling", Some("en")));
}

#[test]
fn whole_work_spelling_survives_a_literal_numbered_printing() {
    let mut series = named(1, Webtoon, "Solo Leveling");
    series.latest_unit = Some(201.);
    let print = named(2, Book, "Solo Levelling Vol. 8");
    for mut rows in [vec![series.clone(), print.clone()], vec![print, series]] {
        let query = "solo levelling";
        assert_eq!(
            spelling(&rows, query, Some("en")).as_deref(),
            Some("Solo Leveling")
        );
        relevant(&mut rows, query);
        let mut cards = present(rows, query, Some("en"), None, None, None);
        focus(&mut cards, query);
        refine(&mut cards, query);
        assert_eq!(cards[0][0][0].title, "Solo Leveling");
    }
}

#[test]
fn abbreviations_use_complete_titles_and_catalogue_aliases() {
    for (query, title) in [
        ("LOTR", "The Lord of the Rings"),
        ("tLotR", "The Lord of the Rings"),
        ("AOT", "Attack on Titan"),
        ("orv", "Omniscient Reader's Viewpoint"),
        ("nw", "A New World"),
        ("us", "An Unlikely Story"),
        ("ABCDEF", "Alpha Bravo Charlie Delta Echo Foxtrot"),
    ] {
        assert!(abbreviates(query, &named(1, Book, title)));
        assert!(!abbreviates(
            query,
            &named(2, Book, &format!("{title} Guide"))
        ));
    }
    let mut run = named(1, Manga, "Fullmetal Alchemist");
    assert!(!abbreviates("FMA", &run));
    run.aliases.push("Full Metal Alchemist".into());
    assert!(abbreviates("FMA", &run));
    let mut run = named(2, Manga, "Jujutsu Kaisen");
    run.aliases.push("JJK".into());
    assert!(abbreviates("jjk", &run));
    for bad in ["J", "J J K", "J3K", "JJKKKKK", "JJK 0", "J.J.K.", "JĴK"] {
        assert!(!abbreviates(bad, &run));
    }
    let mut unrelated = named(3, Comic, "Light Over");
    unrelated.aliases.push("The River".into());
    assert!(!abbreviates("LOTR", &unrelated));
}

#[test]
fn supported_abbreviations_beat_mentions_but_do_not_replace_literal_titles() {
    let mut run = named(1, Webtoon, "Omniscient Reader");
    run.aliases.push("Omniscient Reader's Viewpoint".into());
    run.evidence.popularity = 500;
    run.cover_url = Some("cover".into());
    let mut other = named(2, Book, "ORV Planner");
    other.evidence.popularity = 10;
    for rows in [vec![run.clone(), other.clone()], vec![other, run]] {
        let mut results = present(rows, "orv", Some("en"), None, None, None);
        focus(&mut results, "orv");
        refine(&mut results, "orv");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0][0][0].title, "Omniscient Reader");
    }
    for (title, expansion) in [
        ("It", "Invisible Towns"),
        ("Dune", "Down Under Northern Earth"),
    ] {
        let mut literal = named(3, Book, title);
        literal.evidence.popularity = 100;
        literal.cover_url = Some("cover".into());
        let mut alternative = named(4, Manga, expansion);
        alternative.evidence.popularity = 900;
        alternative.cover_url = Some("cover".into());
        let mut results = present(vec![alternative, literal], title, None, None, None, None);
        focus(&mut results, title);
        refine(&mut results, title);
        assert_eq!(results.len(), 1);
        assert_eq!(results[0][0][0].title, title);
    }
}

#[test]
fn abbreviation_hints_need_distinct_titles_and_cannot_be_hits_themselves() {
    let a = named(1, Book, "The Lord of the Rings Guide");
    let b = named(2, Book, "Lord of the Rings Maps");
    assert_eq!(
        abbreviation_hint(&[a.clone(), a.clone()], "LOTR", None),
        None
    );
    assert_eq!(
        abbreviation_hint(&[a, b], "lotr", None).as_deref(),
        Some("lord of the rings")
    );
}

#[test]
fn catalogue_abbreviations_survive_missing_rating_counts() {
    for (query, title, alias) in [
        ("aot", "Attack on Titan", None),
        ("FMA", "Fullmetal Alchemist", Some("FMA")),
        ("JJK", "Jujutsu Kaisen", Some("JJK")),
    ] {
        let mut hit = named(1, Manga, title);
        hit.cover_url = Some("cover".into());
        hit.aliases.extend(alias.map(str::to_owned));
        let mut results = vec![vec![vec![hit]]];
        focus(&mut results, query);
        assert_eq!(results[0][0][0].title, title);
    }
}

#[test]
fn series_hints_cross_languages_families_and_article_boundaries() {
    let mut first = named(1, Comic, "The Walking Dead 1: Gute alte Zeit");
    first.evidence.language = Some("de".into());
    let mut other = named(2, Book, "The Walking Dead 18: Grenzen");
    other.evidence.language = Some("de".into());
    assert_eq!(
        abbreviation_hint(&[first, other], "TWD", Some("en")).as_deref(),
        Some("the walking dead")
    );
    let wrapped = named(3, Book, "The A Song of Ice and Fire Series");
    assert_eq!(
        abbreviation_hint(&[wrapped], "asoiaf", None).as_deref(),
        Some("A Song of Ice and Fire")
    );
    assert_eq!(
        abbreviation_hint(
            &[named(4, Book, "The Cold Northern Sea Guide")],
            "CNS",
            None
        ),
        None
    );
    for family in [Manga, Webtoon] {
        let rows = [
            named(5, family, "A Cold Sea 1"),
            named(6, family, "A Cold Sea 2"),
        ];
        assert_eq!(
            abbreviation_hint(&rows, "ACS", None).as_deref(),
            Some("a cold sea")
        );
    }
}

#[test]
fn ordinary_series_search_prefers_the_base_without_joining_acquisition_tracks() {
    let volume = |id, title| {
        let mut row = named(id, Comic, title);
        row.unit_kind = Some(UnitKind::Volume);
        row.provider = Provider::AppleBooks;
        row.creators = vec!["Brian K. Vaughan".into()];
        row.cover_url = Some("cover".into());
        row
    };
    let mut rows: Vec<_> = [
        "Saga",
        "Saga 1",
        "Saga 11",
        "Saga: Book One",
        "Saga: Compendium One",
        "Saga: Book Three Deluxe",
        "Saga Deluxe",
        "Saga: Deluxe Edition Book 4 HC",
        "Saga Omnibus II",
        "Saga Hardcover",
    ]
    .into_iter()
    .enumerate()
    .map(|(id, title)| volume(id as u64, title))
    .collect();
    for _ in 0..2 {
        let page = present(rows.clone(), "Saga Brian Vaughan", None, None, None, None);
        assert_eq!(page.len(), 1);
        assert_eq!(page[0][0][0].title, "Saga");
        assert!(matches_byline("Saga Brian Vaughan", &page[0][0][0]));
        rows.reverse();
    }
    let mut namesake = volume(55, "Saga 2");
    namesake.creators = vec!["Other".into()];
    rows.extend([namesake, volume(56, "Saga: Book One: Another Story")]);
    assert_eq!(
        present(rows.clone(), "Saga", None, None, None, None).len(),
        3
    );
    assert!(
        present(rows, "Saga 1", None, None, None, None)
            .iter()
            .any(|c| c[0][0].title == "Saga 1")
    );
    let mut run = named(60, Comic, "The Sandman");
    run.creators = vec!["Neil Gaiman".into(), "Sam Kieth".into()];
    run.first_year = Some(2010);
    let mut collected = volume(61, "Sandman");
    collected.creators = vec!["Sam Kieth".into(), "Neil Gaiman".into()];
    collected.first_year = Some(2018);
    let mut reboot = run.clone();
    reboot.external_id = "62".into();
    reboot.first_year = Some(2025);
    let page = present(
        vec![collected, reboot, run],
        "Sandman Neil Gaiman",
        None,
        None,
        None,
        None,
    );
    assert_eq!(page.len(), 2);
    assert!(page.iter().all(|c| anchor(&c[0][0])));
}

#[test]
fn a_credited_book_outranks_repeated_byline_and_subtitle_reprints() {
    let mut rows: Vec<_> = [
        "Dracula: Bram Stoker's Classic Horror Collection",
        "Bram Stoker’s Dracula",
        "Dracula: Annotated",
        "Bram Stoker's Dracula - Unabridged",
        "Dracula",
    ]
    .into_iter()
    .enumerate()
    .map(|(i, title)| {
        let mut book = named(i as u64, Book, title);
        book.creators = vec!["Bram Stoker".into()];
        book.evidence.popularity = 999 - i;
        book.cover_url = Some("art".into());
        book
    })
    .collect();
    let mut alias = rows.last().unwrap().clone();
    alias.external_id = "100".into();
    alias.evidence.popularity = 5000;
    alias.aliases.push(rows[0].title.clone());
    rows.push(alias);
    for _ in 0..2 {
        let q = "Dracula Bram Stoker";
        let mut page = present(rows.clone(), q, Some("en"), None, None, None);
        focus(&mut page, q);
        refine(&mut page, q);
        assert_eq!(page.len(), 1);
        assert_eq!(page[0][0][0].title, "Dracula");
        assert_eq!(page[0][0][0].subtitle(), None);
        rows.reverse();
    }
}

#[test]
fn transitive_links_keep_one_covered_track_before_and_after_filtering() {
    let manga = serde_json::from_str(include_str!("../fixtures/uzumaki.json")).unwrap();
    let [mut series, mut bridge]: [WorkRecord; 2] =
        serde_json::from_str(include_str!("solo-leveling.json")).unwrap();
    let mut third = series.clone();
    third.provider = Provider::MangaUpdates;
    third.external_id = "15180124327".into();
    third.creators.reverse();
    series.title.push_str(": The Webtoon");
    bridge
        .evidence
        .links
        .push((third.provider, third.external_id.clone()));
    for (fixture, title, family, year) in [
        (manga, "Uzumaki", Manga, 1998),
        ([series, bridge, third], "Solo Leveling", Webtoon, 2018),
    ] {
        for input in super::super::golden::orders(fixture) {
            for tab in [None, Some(family)] {
                let mut rows = input.clone();
                if tab.is_none() {
                    relevant(&mut rows, title);
                }
                let mut page = present(rows, title, Some("en"), None, tab, None);
                assert_eq!(page.len(), 1);
                assert_eq!(page[0].len(), 1);
                assert_eq!(page[0][0].len(), 3);
                focus(&mut page, title);
                if tab.is_none() {
                    refine(&mut page, title);
                }
                assert_eq!(page.len(), 1);
                let lead = &page[0][0][0];
                assert_eq!(lead.first_year, Some(year));
                assert!(lead.cover_url.is_some());
            }
        }
    }
}

#[test]
fn a_linked_series_does_not_collect_an_unlinked_prefix_sequel() {
    let mut manga: Vec<WorkRecord> =
        serde_json::from_str(include_str!("../fixtures/uzumaki.json")).unwrap();
    let mut later = manga[2].clone();
    later.external_id = "60465398319".into();
    later.first_year = Some(2008);
    later.title = "Uzumaki Charge".into();
    manga.push(later);
    let mut webtoon: Vec<WorkRecord> =
        serde_json::from_str(include_str!("solo-leveling.json")).unwrap();
    let mut sequel = webtoon[0].clone();
    sequel.provider = Provider::MangaUpdates;
    sequel.external_id = "2".into();
    sequel.title.push_str(": Ragnarok");
    webtoon.push(sequel);
    for (rows, title, family) in [
        (manga, "Uzumaki", Manga),
        (webtoon, "Solo Leveling", Webtoon),
    ] {
        assert_eq!(group(rows.clone()).len(), 2);
        for tab in [None, Some(family)] {
            let page = present(rows.clone(), title, None, None, tab, None);
            assert_eq!(page.len(), 2);
            assert!(page.iter().all(|card| card.len() == 1));
        }
    }
}

#[test]
fn an_undated_leader_cannot_hide_a_conflict_on_its_linked_member() {
    let mut bridge = named(1, Manga, "Tide");
    bridge.provider = Provider::MangaUpdates;
    bridge.first_year = None;
    let original = named(2, Manga, "Tide");
    let mut later = named(3, Manga, "Tide");
    later.provider = Provider::MangaDex;
    later.first_year = Some(2010);
    for record in [&original, &later] {
        bridge
            .evidence
            .links
            .push((record.provider, record.external_id.clone()));
    }
    assert!(matches(&bridge, &later));
    let rows = vec![bridge, original, later];
    for tab in [None, Some(Manga)] {
        let page = present(rows.clone(), "Tide", None, None, tab, None);
        assert_eq!(page.len(), 2);
        assert!(page.iter().all(|card| card.len() == 1));
    }
}
