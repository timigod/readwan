//! Numbering follows the search panel's frozen 100-case corpus. Provider parser
//! cases live in gcd, binding checks in scoring and durable cases in server tests.
use super::*;
use crate::rules::containment::{Collected, Span};
use crate::types::{
    EditionKind::{Hardcover, Issue, Omnibus, Tpb},
    FormatFamily::*,
    WorkStatus,
};

pub(super) fn row(id: u64, title: &str, year: i64, kind: EditionKind) -> WorkRecord {
    WorkRecord {
        provider: Provider::Gcd,
        external_id: id.to_string(),
        title: title.into(),
        first_year: Some(year),
        family: Comic,
        binding: Some(kind),
        unit_kind: Some(if kind == Issue {
            UnitKind::Issue
        } else {
            UnitKind::Volume
        }),
        publisher: Some("DC Comics".into()),
        evidence: Evidence {
            language: Some("en".into()),
            country: Some("us".into()),
            ..Default::default()
        },
        aliases: vec![],
        creators: vec![],
        status: WorkStatus::Unknown,
        series_volume: None,
        latest_unit: None,
        unit_count: None,
        cover_url: None,
        description: None,
        attribution_url: String::new(),
        credits: vec![],
    }
}
fn link(a: &mut WorkRecord, b: &WorkRecord) {
    a.evidence.links.push((b.provider, b.external_id.clone()))
}
fn check(case: u8, rows: Vec<WorkRecord>, sizes: &[usize]) {
    let mut reverse = rows.clone();
    reverse.reverse();
    let groups = group(rows);
    assert_eq!(
        groups.iter().map(Vec::len).collect::<Vec<_>>(),
        sizes,
        "case {case}"
    );
    assert_eq!(groups, group(reverse), "order in case {case}");
}
#[test]
fn golden_001_015_and_092() {
    let mut run = row(216143, "Absolute Batman", 2024, Issue);
    run.unit_count = Some(25);
    let mut trade = row(226633, &run.title, 2025, Tpb);
    trade.evidence.labels = ["The Zoo", "Abomination", "Devil's Workshop"]
        .map(String::from)
        .to_vec();
    trade.publisher = Some("DC Comics · Trade Paperback".into());
    let mut hard = trade.clone();
    hard.external_id = "226632".into();
    hard.binding = Some(Hardcover);
    assert_eq!(publisher(&trade), Some("DC Comics"));
    let set = vec![run.clone(), trade.clone(), hard.clone()];
    check(1, set.clone(), &[3]);
    let first = group(set.clone());
    let reversed = group(set.into_iter().rev().collect());
    assert_eq!(work_key(&first[0][0]), work_key(&reversed[0][0]));
    assert_eq!(reversed[0][0].unit_count, Some(25));
    assert_eq!(reversed[0][1].evidence.labels.len(), 3);
    for lag in 0..=3 {
        let mut v = if lag == 2 {
            hard.clone()
        } else {
            trade.clone()
        };
        v.first_year = Some(2024 + lag);
        check(3 + lag as u8, vec![run.clone(), v], &[2]);
    }
    trade.first_year = Some(2034);
    link(&mut trade, &run);
    check(7, vec![run.clone(), trade], &[2]);
    hard.first_year = Some(2034);
    hard.evidence.source_year = Some(2024);
    hard.publisher = Some("DC".into());
    check(8, vec![run.clone(), hard], &[2]);
    for (case, title, a, b, year) in [
        (9, "Saga", 63051, 69146, 2012),
        (10, "Invincible", 17010, 65547, 2003),
        (11, "Ultimate Spider-Man", 7825, 32858, 2000),
        (12, "Ultimate Spider-Man", 206726, 215143, 2024),
    ] {
        let mut x = row(a, title, year, Issue);
        let mut y = row(b, title, year, Tpb);
        if case == 12 {
            x.creators = vec!["Hickman".into(), "Checchetto".into()];
            y.creators = x.creators.clone()
        }
        if case == 11 {
            check(case, vec![x, y, row(32859, title, year, Hardcover)], &[3])
        } else {
            check(case, vec![x, y], &[2])
        }
    }
    assert_eq!(group(vec![run.clone(), run.clone()])[0].len(), 1);
    let mut metron = run.clone();
    metron.provider = Provider::Metron;
    link(&mut metron, &run);
    check(14, vec![metron.clone(), run.clone()], &[2]);
    run.provider = Provider::ComicVine;
    link(&mut run, &metron);
    check(15, vec![run, metron], &[2]);
}

#[test]
fn golden_016_020_060_061() {
    let mut a = row(1, "Dune", 1965, Tpb);
    a.family = Book;
    a.provider = Provider::OpenLibrary;
    a.creators = vec!["Frank Herbert".into()];
    let mut b = a.clone();
    b.external_id = "2".into();
    check(60, vec![a.clone(), b.clone()], &[1, 1]);
    link(&mut b, &a);
    check(16, vec![a.clone(), b.clone()], &[2]);
    a.evidence.isbns.push("0-306-40615-2".into());
    b.evidence.isbns.push("9781861972712".into());
    check(17, vec![a.clone(), b.clone()], &[2]);
    b.evidence.links.clear();
    b.evidence.isbns = vec!["9780306406157".into()];
    check(18, vec![a.clone(), b.clone()], &[2]);
    b.creators = vec!["Other".into()];
    check(61, vec![a.clone(), b], &[1, 1]);
    a.provider = Provider::MangaUpdates;
    a.family = Manga;
    a.title = "進撃の巨人".into();
    let mut b = a.clone();
    b.title = "Shingeki no Kyojin".into();
    assert_eq!(group(vec![a.clone(), b.clone()])[0].len(), 1);
    a.family = Webtoon;
    b.family = Webtoon;
    b.external_id = "3".into();
    b.evidence.language = Some("ja".into());
    link(&mut b, &a);
    let g = group(vec![a, b]);
    assert_eq!(g.len(), 1);
    assert_ne!(g[0][0].evidence.language, g[0][1].evidence.language);
    for s in [
        "",
        "x",
        "9780306406158",
        "1234567890123",
        "0306406153",
        "030640615X",
    ] {
        assert_eq!(isbn(s), None)
    }
    assert_eq!(isbn("0-8044-2957-X"), Some("9780804429573".into()));
}

#[test]
fn golden_021_048_053_059_062_069() {
    for (i, base, other) in [
        (21, "Batman", "Batman"),
        (22, "Batman", "Batman"),
        (23, "Batman", "Batman"),
        (24, "Batman", "Absolute Batman"),
        (25, "Ultimate Spider-Man", "Ultimate Spider-Man"),
        (
            27,
            "Ultimate Spider-Man",
            "Ultimate Spider-Man Miles Morales",
        ),
        (28, "Absolute Batman", "Absolute Batman Beyond Ark M"),
        (29, "Batman", "Batman Annual"),
        (30, "Batman", "Batman Day"),
        (31, "Batman", "Batman Facsimile"),
        (32, "Saga", "Saga of the Swamp Thing"),
        (33, "Invincible", "Invincible"),
        (34, "Dune", "Dune"),
        (35, "Solo Leveling", "Solo Leveling"),
        (36, "Solo Leveling", "Solo Leveling Ragnarok"),
        (37, "One Piece", "One Piece Recipes"),
        (38, "Berserk", "Berserk Gaiden"),
        (
            39,
            "Braiding Sweetgrass",
            "Braiding Sweetgrass for Young Adults",
        ),
        (40, "Project Hail Mary", "Project Hail Mary Summary"),
        (62, "Batman Annual", "Batman"),
        (63, "Batman", "Anthology"),
        (64, "Batman", "Batman by Someone"),
        (68, "The Batman", "Batman"),
    ] {
        let mut a = row(1, base, 2016, Issue);
        let mut b = row(2, other, 2016, Tpb);
        match i {
            21 => b.first_year = Some(1940),
            22 => b.first_year = Some(2011),
            23 => b.first_year = Some(2025),
            25 => {
                a.first_year = Some(2000);
                b.first_year = Some(2024)
            }
            33 => {
                a.creators = vec!["Kirkman".into()];
                b.creators = vec!["Lem".into()]
            }
            34 => a.family = Book,
            35 => {
                a.family = Webtoon;
                b.family = Book
            }
            62 | 63 => b.binding = Some(Omnibus),
            _ => {}
        }
        check(i, vec![a, b], &[1, 1]);
    }
    check(
        26,
        [2000, 2009, 2024]
            .map(|y| row(y as u64, "Ultimate Spider-Man", y, Issue))
            .to_vec(),
        &[1, 1, 1],
    );
    for i in [
        41, 42, 43, 44, 45, 46, 47, 48, 53, 54, 55, 56, 57, 58, 59, 65, 66, 67,
    ] {
        let mut a = row(1, "Batman", 2016, Issue);
        let mut b = row(2, "Batman", 2017, Tpb);
        match i {
            41 => b = row(2, "Batman", 2016, Issue),
            42 => b.publisher = Some("Another".into()),
            43 => {
                a.series_volume = Some(1);
                b.series_volume = Some(2)
            }
            44 => {
                a.creators = vec!["One".into()];
                b.creators = vec!["Two".into()]
            }
            45 => {
                a.family = Book;
                b.unit_kind = None
            }
            46 => b.first_year = Some(2015),
            47 => b.first_year = Some(2020),
            48 => b.first_year = Some(2026),
            53..=55 => {
                a.publisher = None;
                b.publisher = None;
                if i != 53 {
                    a.evidence.publisher_id = Some(91);
                    b.evidence.publisher_id = Some(91)
                }
                if i == 55 {
                    b.provider = Provider::Metron
                }
            }
            56 => b.first_year = None,
            57 => b.evidence.language = None,
            58 => b.evidence.language = Some("fr".into()),
            59 => b.evidence.country = Some("ca".into()),
            65 => {
                a.creators = vec!["Same".into(), "One".into()];
                b.creators = vec!["Same".into(), "Two".into()]
            }
            66 => b.evidence.links.push((Provider::Gcd, "9".into())),
            67 => {
                b.title = "Batman!".into();
                link(&mut b, &a)
            }
            _ => unreachable!(),
        }
        check(
            i,
            vec![a, b],
            if matches!(i, 54 | 67) { &[2] } else { &[1, 1] },
        );
    }
    assert_eq!(norm("1984"), "1984");
}
#[test]
fn golden_049_051_070() {
    let a = row(1, "Batman", 2016, Issue);
    let b = row(2, "Batman", 2017, Issue);
    let mut c = row(3, "Batman", 2018, Tpb);
    check(49, vec![a.clone(), b.clone(), c.clone()], &[1, 1, 1]);
    c.evidence.source_year = Some(2017);
    check(50, vec![a.clone(), b.clone(), c.clone()], &[1, 2]);
    c.evidence.labels.push("The Zoo".into());
    let mut d = c.clone();
    d.external_id = "4".into();
    d.binding = Some(Hardcover);
    check(51, vec![c.clone(), d], &[2]);
    link(&mut c, &a);
    link(&mut c, &b);
    check(70, vec![a, b, c], &[1, 1, 1]);
}
#[test]
fn golden_078_081_085_087() {
    use Alternative::*;
    let first = Span::one(UnitKind::Volume, 1.).unwrap();
    let volume = |end| Collected {
        span: first,
        contents: vec![Span::new(UnitKind::Issue, 1., end).unwrap()],
    };
    let empty = Collected {
        span: first,
        contents: vec![],
    };
    let labels = (Some("The Zoo"), Some("The Zoo"));
    let both = (Tpb, Hardcover);
    assert_eq!(
        alternative(&volume(6.), &volume(6.), both, labels),
        Equivalent
    );
    assert_eq!(alternative(&empty, &empty, both, labels), Display);
    assert_eq!(
        alternative(&empty, &empty, both, (labels.0, Some("Abomination"))),
        Distinct
    );
    assert_eq!(
        alternative(&volume(6.), &volume(7.), both, labels),
        Distinct
    );
    assert_eq!(
        alternative(&volume(6.), &volume(6.), (Omnibus, Tpb), labels),
        Distinct
    );
    assert_ne!(alternative(&volume(6.), &empty, both, labels), Equivalent);
}

#[test]
fn collection_notes_are_scoped_and_complete() {
    let parse = |s| collection_note(s, "Absolute Batman", Some("DC Comics"));
    let (year, range) = parse("Collects Absolute Batman (DC, 2024 series) #1-6.").unwrap();
    assert_eq!(year, 2024);
    assert_eq!(range.end(), 6.);
    for note in [
        "Collects Batman (DC, 2024 series) #1-6.",
        "Collects Absolute Batman (Image, 2024 series) #1-6.",
        "Collects Absolute Batman (DC, 2024 series) #1-6 and Annual #1.",
        "Collects Absolute Batman (DC, 2024 series) #3-1.",
        "No data",
    ] {
        assert_eq!(parse(note), None)
    }
}

#[test]
fn incomplete_evidence_never_proves_a_match() {
    assert!(isbn("9791090636071").is_some());
    let mut a = row(1, "Saga", 2012, Tpb);
    let mut b = row(2, "Saga", 2012, Hardcover);
    assert!(!compatible(&a, &b));
    b.first_year = Some(2013);
    assert!(!compatible(&a, &b));
    b.first_year = a.first_year;
    a.evidence.language = None;
    assert!(!compatible(&a, &b));
    a.evidence.language = b.evidence.language.clone();
    a.publisher = None;
    b.publisher = None;
    a.evidence.publisher_id = Some(1);
    b.evidence.publisher_id = Some(2);
    assert!(!compatible(&a, &b));
    a.family = Manga;
    b.family = Manga;
    assert!(!compatible(&a, &b));
    a.family = Book;
    b.family = Book;
    assert!(!compatible(&a, &b));
    a.creators.push("Herbert".into());
    assert!(!compatible(&a, &b));
    a.evidence.links.push((Provider::Gcd, "3".into()));
    assert!(!compatible(&a, &b));
    a.evidence.links.clear();
    b.evidence.links.push((Provider::Metron, "3".into()));
    assert!(!compatible(&a, &b));
    let v = |n| Collected {
        span: Span::one(UnitKind::Volume, n).unwrap(),
        contents: vec![],
    };
    for (number, label) in [(1., ""), (2., "Saga")] {
        assert_eq!(
            alternative(
                &v(1.),
                &v(number),
                (Hardcover, Tpb),
                (Some(label), Some(label))
            ),
            Alternative::Distinct
        );
    }
}

#[test]
fn namespace_numbers_and_binding_order_are_stable() {
    assert!(isbn("978030640615").is_none());
    assert!(isbn("0000000000000").is_none());
    let mut anchor = row(1, "Batman", 2016, Issue);
    let mut other = row(2, "Batman", 2017, Tpb);
    anchor.evidence.links.push((Provider::Metron, "2".into()));
    assert!(!direct(&anchor, &other));
    assert!(compatible(&anchor, &other));
    anchor.evidence.links.clear();
    anchor.evidence.links.push((Provider::Gcd, "99".into()));
    assert!(!compatible(&anchor, &other));
    other.evidence.links.clear();
    assert_ne!(work_key(&anchor), work_key(&other));
    assert!(work_key(&anchor).starts_with("cw_"));
    assert_eq!(
        [Tpb, Hardcover, Omnibus, Issue]
            .map(|binding| preference(&row(2, "Batman", 2016, binding))),
        [0, 1, 2, 3]
    );
    let empty = Collected {
        span: Span::one(UnitKind::Volume, 1.).unwrap(),
        contents: vec![],
    };
    let full = Collected {
        span: empty.span,
        contents: vec![Span::one(UnitKind::Issue, 1.).unwrap()],
    };
    for (a, b) in [(&empty, &full), (&full, &empty)] {
        assert_eq!(
            alternative(a, b, (Tpb, Hardcover), (Some("Zoo"), Some("Zoo"))),
            Alternative::Display
        );
    }
}

#[test]
fn linked_issue_records_keep_the_print_bindings_and_separate_eras() {
    let mut run = row(1, "Ultimate Spider-Man", 2024, Issue);
    run.publisher = Some("Marvel".into());
    let mut metron = run.clone();
    metron.provider = Provider::Metron;
    metron.evidence.language = None;
    metron.evidence.country = None;
    let mut vine = metron.clone();
    vine.provider = Provider::ComicVine;
    link(&mut metron, &vine);
    link(&mut metron, &run);
    let mut trade = row(2, &run.title, 2025, Tpb);
    trade.publisher = Some("Marvel Comics".into());
    let mut old = run.clone();
    old.first_year = Some(2000);
    old.external_id = "3".into();
    let unrelated = row(4, "Spider-Man Annual", 2025, Tpb);
    check(
        101,
        vec![metron, vine, run, trade, old, unrelated],
        &[4, 1, 1],
    );
    assert_eq!(publisher_key("Marvel Comics"), "marvel");
    assert_eq!(publisher_key("Marvel Press"), "marvel press");
}

#[test]
fn linked_subtitles_keep_one_covered_card_in_either_order() {
    let [long, short, _]: [WorkRecord; 3] =
        serde_json::from_str(include_str!("fixtures/uzumaki.json")).unwrap();
    for rows in [[long.clone(), short.clone()], [short.clone(), long.clone()]] {
        let mut rows = rows.to_vec();
        presentation::relevant(&mut rows, "Uzumaki");
        let mut cards = presentation::present(rows, "Uzumaki", Some("en"), None, None, None);
        presentation::focus(&mut cards, "Uzumaki");
        presentation::refine(&mut cards, "Uzumaki");
        assert_eq!(cards.len(), 1);
        assert!(cards[0][0][0].cover_url.is_some());
        assert_eq!(cards[0].iter().flatten().count(), 2);
    }
}

#[test]
fn a_link_only_overrides_the_prefix_heuristic() {
    for (family, title, subtitle) in [
        (Manga, "Akira", "Akira: The Original Edition"),
        (Webtoon, "Tower of God", "Tower of God: Season One"),
    ] {
        let mut a = row(1, title, 2018, Tpb);
        a.family = family;
        a.provider = Provider::MangaDex;
        a.series_volume = Some(1);
        let mut b = a.clone();
        b.provider = Provider::AniList;
        b.external_id = "2".into();
        b.title = subtitle.into();
        b.aliases.push(title.into());
        assert!(different_run(&a, &b));
        link(&mut a, &b);
        assert!(!different_run(&a, &b));
        assert_eq!(group(vec![b.clone(), a.clone()]).len(), 1);
        let distinct = |other: WorkRecord| {
            assert!(different_run(&a, &other));
            assert!(different_run(&other, &a));
            assert_eq!(group(vec![other, a.clone()]).len(), 2);
        };
        let mut other = b.clone();
        other.first_year = Some(2023);
        distinct(other);
        let mut other = b.clone();
        other.series_volume = Some(2);
        distinct(other);
        let mut other = b.clone();
        other.evidence.doujinshi = true;
        distinct(other);
        let mut other = b.clone();
        other.family = Book;
        distinct(other);
        let mut other = b.clone();
        other.evidence.links.push((a.provider, "3".into()));
        distinct(other);
        a.evidence.links.push((Provider::MangaUpdates, "5".into()));
        b.evidence.links.push((Provider::MangaUpdates, "6".into()));
        assert!(different_run(&a, &b));
    }
}

pub(super) fn orders(rows: [WorkRecord; 3]) -> impl Iterator<Item = Vec<WorkRecord>> {
    [
        [0, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ]
    .into_iter()
    .map(move |order| order.map(|i| rows[i].clone()).to_vec())
}

#[test]
fn transitive_links_keep_the_full_capture_and_stable_key() {
    let rows = serde_json::from_str(include_str!("fixtures/uzumaki.json")).unwrap();
    for input in orders(rows) {
        let tracks = group(input);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].len(), 3);
        assert_eq!(
            work_key(&tracks[0][0]),
            "cw_1458b55bf57274ccb82b37372c59cf44"
        );
    }
}

#[test]
fn transitive_links_cannot_bridge_contradictory_endpoints() {
    let [mut left, mut bridge, mut right]: [WorkRecord; 3] =
        serde_json::from_str(include_str!("fixtures/uzumaki.json")).unwrap();
    // Make the bridge lead the track. Its missing data cannot overrule either endpoint.
    left.creators.clear();
    left.title.clone_from(&bridge.title);
    left.series_volume = Some(1);
    bridge.first_year = None;
    right.series_volume = Some(1);
    for change in 0..5 {
        let mut other = right.clone();
        match change {
            0 => other.first_year = Some(2008),
            1 => other.series_volume = Some(2),
            2 => other.family = Webtoon,
            3 => other.evidence.doujinshi = true,
            _ => other
                .evidence
                .links
                .push((left.provider, "different".into())),
        }
        for input in orders([left.clone(), bridge.clone(), other.clone()]) {
            let tracks = group(input.clone());
            assert_eq!(tracks.len(), 2, "case {change}");
            assert!(
                tracks
                    .iter()
                    .all(|track| !(track.contains(&left) && track.contains(&other)))
            );
            let cards = presentation::present(input, "Uzumaki", None, None, None, None);
            assert_eq!(cards.len(), 2, "case {change}");
        }
    }
}

#[test]
fn transitive_links_follow_a_chain_beyond_the_bridge() {
    let [mut a, mut b, c]: [WorkRecord; 3] =
        serde_json::from_str(include_str!("fixtures/uzumaki.json")).unwrap();
    let mut fourth = c.clone();
    fourth.provider = Provider::Hardcover;
    fourth.title.push_str(": Collected");
    b.evidence.links.remove(0);
    link(&mut a, &fourth);
    link(&mut fourth, &b);
    check(102, vec![a, b, c, fourth], &[4]);
}

#[test]
fn an_unlinked_book_needs_edition_evidence_to_join_a_linked_pair() {
    let mut original = row(1, "Tide", 2000, Tpb);
    original.provider = Provider::OpenLibrary;
    original.family = Book;
    original.evidence.isbns = vec!["9780306406157".into(), "9781861972712".into()];
    let mut linked = original.clone();
    linked.provider = Provider::Hardcover;
    link(&mut original, &linked);
    let mut print = linked.clone();
    print.provider = Provider::AppleBooks;
    print.evidence.isbns.clear();
    let tracks = |print: WorkRecord| group(vec![print, original.clone(), linked.clone()]).len();
    assert_eq!(tracks(print.clone()), 2);
    print.evidence.isbns.push("0306406152".into());
    assert_eq!(tracks(print.clone()), 1);
    print.aliases.push("Tide: Companion".into());
    assert_eq!(tracks(print.clone()), 2);
    print.first_year = None;
    assert!(!compatible(&print, &original));
}

#[test]
fn only_cross_catalogue_links_override_serial_prefixes() {
    let mut original = row(1, "Tide", 2000, Tpb);
    original.provider = Provider::AniList;
    original.family = Manga;
    let mut sequel = original.clone();
    sequel.external_id = "2".into();
    sequel.title.push_str(": Return");
    assert!(!conflicting_links(&original, &original));
    link(&mut original, &sequel);
    assert!(!conflicting_links(&original, &sequel));
    assert!(different_run(&original, &sequel));
    check(103, vec![original, sequel], &[1, 1]);
}

#[test]
fn unnumbered_prints_cannot_bridge_linked_issue_runs() {
    let mut run = row(1, "Tide", 2000, Issue);
    run.provider = Provider::Metron;
    run.publisher = Some("DC".into());
    let mut other = run.clone();
    other.provider = Provider::ComicVine;
    link(&mut other, &run);
    let mut print = row(2, "Tide", 2000, Tpb);
    print.unit_kind = None;
    print
        .evidence
        .links
        .push((other.provider, "another".into()));
    assert!(compatible(&run, &print));
    assert!(contradicts_run(&other, &print));
    check(104, vec![run, other, print], &[2, 1]);
}
