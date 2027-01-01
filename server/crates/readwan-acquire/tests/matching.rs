//! Hundreds of release names with a known truth. What each name is was written down when it was
//! made, not worked out from the matcher.

use readwan_acquire::{
    rules::{
        containment::{Collected, Span},
        scoring::{Candidate, Collection, Rejection, Wanted, judge, rank},
    },
    types::{EditionKind, FormatFamily, UnitKind},
};

const MIB: u64 = 1 << 20;

/// `None` when the release should be taken, or the reason it should not.
type Truth = Option<Rejection>;

struct Case {
    wanted: Wanted,
    name: String,
    bytes: Option<u64>,
    truth: Truth,
}

fn case(wanted: &Wanted, name: impl Into<String>, truth: Truth) -> Case {
    Case {
        wanted: wanted.clone(),
        name: name.into(),
        bytes: Some(80 * MIB),
        truth,
    }
}

fn run(kind: UnitKind, start: f64, end: f64) -> Span {
    Span::new(kind, start, end).unwrap()
}

fn wanted(family: FormatFamily, title: &str, creator: &str, year: u16, unit: Span) -> Wanted {
    Wanted {
        family,
        binding: None,
        titles: vec![title.into()],
        publishers: vec![],
        edition_title: None,
        creators: vec![creator.into()],
        first_year: Some(year),
        issue_year: None,
        series_volume: None,
        has_namesake: false,
        standalone: family == FormatFamily::Book,
        unit: Collected {
            span: unit,
            contents: vec![],
        },
        collections: vec![],
        language: Some("en".into()),
    }
}

const BOOKS: [(&str, &str, u16); 12] = [
    ("Dune", "Frank Herbert", 1965),
    ("1984", "George Orwell", 1949),
    ("Fahrenheit 451", "Ray Bradbury", 1953),
    ("Catch-22", "Joseph Heller", 1961),
    ("The Left Hand of Darkness", "Ursula K. Le Guin", 1969),
    ("Frankenstein", "Mary Shelley", 1818),
    ("2001: A Space Odyssey", "Arthur C. Clarke", 1968),
    ("Digital Fortress", "Dan Brown", 1998),
    ("Les Mis\u{e9}rables", "Victor Hugo", 1862),
    ("Ender's Game", "Orson Scott Card", 1985),
    ("Slaughterhouse-Five", "Kurt Vonnegut", 1969),
    ("Station Eleven", "Emily St. John Mandel", 2014),
];

fn books() -> Vec<Case> {
    use Rejection::*;
    let mut cases = Vec::new();
    for (title, author, year) in BOOKS {
        let wanted = wanted(FormatFamily::Book, title, author, year, Span::BOOK);
        let dots = |text: &str| text.replace([' ', ':'], ".").replace("..", ".");
        let (first, last) = author.rsplit_once(' ').unwrap();
        for name in [
            format!("{title}.epub"),
            format!("{author} - {title}.epub"),
            format!("{author} - {title} (retail) (epub)"),
            format!("{last}, {first} - {title} [EPUB]"),
            format!("{title} by {author}.pdf"),
            format!(
                "{}.{}.2015.RETAIL.EPUB.eBook-GROUP",
                dots(author),
                dots(title)
            ),
            format!("{} - {}.epub", author.to_uppercase(), title.to_uppercase()),
            format!("{title} (DRM-free) (en).epub"),
        ] {
            cases.push(case(&wanted, name, None));
        }
        for (name, reason) in [
            (
                format!("{title} - {author} (2015) [English] {{Group}}.epub"),
                WrongTitle,
            ),
            (
                format!("[Group] {author} - {title} 50th Anniversary Edition (epub)"),
                WrongTitle,
            ),
            (format!("{title}.epub.exe"), Executable),
            (format!("{author} - {title}.scr"), Executable),
            (format!("{title}.iso"), Executable),
            (format!("{title} (DRM).epub"), Protected),
            (
                format!("{author} - {title} [password protected].epub"),
                Protected,
            ),
            (format!("{title} encrypted epub"), Protected),
            (format!("{title}.mobi"), Unreadable),
            (format!("{author} - {title} (azw3)"), Unreadable),
            (format!("{author} - {title} (Unabridged) M4B"), Unreadable),
            (format!("{title} (Sample).epub"), Sample),
            (format!("{author} - {title} (German).epub"), WrongLanguage),
            (format!("{title} [French] (epub)"), WrongLanguage),
            (format!("{title} (es).epub"), WrongLanguage),
            (format!("{author} - {title} Returns.epub"), WrongTitle),
            (
                format!("{author} - The Making of {title} Vol. 2.epub"),
                WrongTitle,
            ),
            (format!("{author} - Collected Letters.epub"), WrongTitle),
            (format!("{title} v02.epub"), WrongUnit),
        ] {
            cases.push(case(&wanted, name, Some(reason)));
        }
        cases.push(Case {
            bytes: Some(0),
            ..case(&wanted, format!("{title}.epub"), Some(Empty))
        });
        cases.push(Case {
            bytes: Some(9000 * MIB),
            ..case(&wanted, format!("{title}.epub"), Some(TooLarge))
        });
    }
    cases
}

/// Title, author, first year, and how many volumes go in one omnibus.
const MANGA: [(&str, &str, u16, f64); 6] = [
    ("Berserk", "Kentaro Miura", 1989, 3.0),
    ("One Piece", "Eiichiro Oda", 1997, 3.0),
    ("20th Century Boys", "Naoki Urasawa", 1999, 2.0),
    ("Vagabond", "Takehiko Inoue", 1998, 3.0),
    ("No. 6", "Atsuko Asano", 2011, 3.0),
    ("Mob Psycho 100", "ONE", 2012, 3.0),
];

fn manga() -> Vec<Case> {
    use Rejection::*;
    let mut cases = Vec::new();
    for (title, author, year, each) in MANGA {
        // Volume 5 holds chapters 38 to 46.
        let chapters = run(UnitKind::Chapter, 38.0, 46.0);
        let omnibus = |number: f64| Collection {
            kind: EditionKind::Omnibus,
            number,
            holds: vec![run(
                UnitKind::Volume,
                (number - 1.0) * each + 1.0,
                number * each,
            )],
        };
        let tankobon = Collection {
            kind: EditionKind::Tankobon,
            number: 5.0,
            holds: vec![chapters],
        };
        let collections = vec![omnibus(1.0), omnibus(2.0), omnibus(3.0), tankobon];
        let mut volume = wanted(
            FormatFamily::Manga,
            title,
            author,
            year,
            run(UnitKind::Volume, 5.0, 5.0),
        );
        volume.unit.contents = vec![chapters];
        volume.collections = collections;
        let holder = (5.0 / each).ceil();
        let (from, to) = ((holder - 1.0) * each + 1.0, holder * each);
        for name in [
            format!("{title} v05 (2019) (Digital) (Group).cbz"),
            format!("{title} Vol. 5.cbz"),
            format!("{title} - Volume 05 [English] [1920px].cbz"),
            format!("{title} v05"),
            format!("{title} v01-v08 (Digital).cbz"),
            format!("{title} Vol. 1 - 8 (Complete)"),
            format!("{title} v05 c038-046.cbz"),
            format!("{title} c038-046 (digital).cbz"),
            format!("{title} Deluxe Edition {holder} (Digital).cbz"),
            format!("{title} Omnibus v0{holder} (v0{from}-v0{to}).cbz"),
            format!("{title} Omnibus Vol. {holder}.cbz"),
            format!("[Group] {title} Tankobon 05.cbz"),
            format!("{title} 05.cbz"),
        ] {
            cases.push(case(&volume, name, None));
        }
        for (name, reason) in [
            (format!("{title} v06 (Digital).cbz"), WrongUnit),
            (format!("{title} v01-v04.cbz"), WrongUnit),
            (format!("{title} c005.cbz"), WrongUnit),
            (format!("{title} 005.cbz"), WrongUnit),
            (format!("{title} v05 c038-040.cbz"), WrongUnit),
            (format!("{title} Deluxe Edition 5.cbz"), WrongUnit),
            (format!("{title} Omnibus v01.cbz"), WrongUnit),
            (format!("{title} v05 [raw].cbz"), WrongLanguage),
            (format!("{title} v05 (Japanese).cbz"), WrongLanguage),
            (
                format!("{title} v05 (Spanish) (Digital).cbz"),
                WrongLanguage,
            ),
            (format!("{title} v05.cb7"), Unreadable),
            (format!("{title} v05.cbz.exe"), Executable),
            (format!("{title} v05 (preview).cbz"), Sample),
            (format!("{title} Gaiden v05.cbz"), WrongTitle),
            (format!("{title} v05 ({}).cbz", year - 5), WrongYear),
        ] {
            cases.push(case(&volume, name, Some(reason)));
        }

        // A bonus chapter between two whole ones, and a chapter after the last volume.
        let of = |n: f64| Wanted {
            unit: Collected {
                span: run(UnitKind::Chapter, n, n),
                contents: vec![],
            },
            ..volume.clone()
        };
        let bonus = of(40.5);
        for (name, truth) in [
            (format!("{title} c040.5 (Digital).cbz"), None),
            (format!("{title} Ch. 40.5.cbz"), None),
            (format!("{title} c038-046.cbz"), None),
            (format!("{title} v05 (Digital).cbz"), None),
            (format!("{title} c040.cbz"), Some(WrongUnit)),
            (format!("{title} c041.cbz"), Some(WrongUnit)),
            (format!("{title} v04.cbz"), Some(WrongUnit)),
            (format!("{title} v40.cbz"), Some(WrongUnit)),
        ] {
            cases.push(case(&bonus, name, truth));
        }
        let late = of(104.0);
        for (name, truth) in [
            (format!("{title} 104 (Digital).cbz"), None),
            (format!("{title} c104v2.cbz"), None),
            (format!("{title} - Chapter 104 - The End.cbz"), None),
            (format!("{title} c100-110.cbz"), None),
            (format!("{title} c10.4.cbz"), Some(WrongUnit)),
            (format!("{title} v104.cbz"), Some(WrongUnit)),
            (format!("{title} c1040.cbz"), Some(WrongUnit)),
        ] {
            cases.push(case(&late, name, truth));
        }
    }
    cases
}

const WEBTOONS: [(&str, &str, u16); 5] = [
    ("Tower of God", "SIU", 2010),
    ("Solo Leveling", "Chugong", 2018),
    ("The God of High School", "Yongje Park", 2011),
    ("unOrdinary", "uru-chan", 2016),
    ("Omniscient Reader", "Sing Shong", 2020),
];

fn webtoons() -> Vec<Case> {
    use Rejection::*;
    let mut cases = Vec::new();
    for (title, author, year) in WEBTOONS {
        let episode = wanted(
            FormatFamily::Webtoon,
            title,
            author,
            year,
            run(UnitKind::Chapter, 12.0, 12.0),
        );
        for (name, truth) in [
            (format!("{title} Ep. 12.cbz"), None),
            (format!("{title} Episode 012 (Webtoon).cbz"), None),
            (format!("{title} 12.cbz"), None),
            (
                format!("{title} c012 (webrip) (long strip).cbz"),
                Some(Unreadable),
            ),
            (format!("{title} Ch. 1-20 [English]"), None),
            (format!("{}.012.Digital.cbz", title.replace(' ', ".")), None),
            (format!("{title} Ep. 13.cbz"), Some(WrongUnit)),
            (format!("{title} Ep. 12.5.cbz"), Some(WrongUnit)),
            (format!("{title} v12.cbz"), Some(WrongUnit)),
            (format!("{title} 112.cbz"), Some(WrongUnit)),
            (format!("{title} Ep. 12 (Korean).cbz"), Some(WrongLanguage)),
            (format!("{title} Ep. 12 [RAW].cbz"), Some(WrongLanguage)),
            (format!("{title} Ep. 12.zip.exe"), Some(Executable)),
            (format!("{title} Side Story Ep. 12.cbz"), Some(WrongTitle)),
            (format!("{title} (Novel) (epub)"), Some(Unreadable)),
        ] {
            cases.push(case(&episode, name, truth));
        }
    }
    cases
}

/// The year a series began, and which series of its name it is.
type Run = (u16, u32);

const COMICS: [(&str, &str, Run, Run); 6] = [
    (
        "The Amazing Spider-Man",
        "Nick Spencer",
        (1963, 1),
        (2018, 5),
    ),
    ("Batman", "Tom King", (1940, 1), (2016, 3)),
    ("Uncanny X-Men", "Chris Claremont", (1981, 1), (2013, 3)),
    (
        "Saga of the Swamp Thing",
        "Alan Moore",
        (1972, 1),
        (1982, 2),
    ),
    ("Blade Runner 2049", "Mike Johnson", (1990, 1), (2020, 2)),
    ("Cloak & Dagger", "Bill Mantlo", (1983, 1), (2010, 3)),
];

fn comics() -> Vec<Case> {
    use Rejection::*;
    let mut cases = Vec::new();
    for (title, author, old, new) in COMICS {
        for ((year, series), (other_year, other_series)) in [(old, new), (new, old)] {
            let mut issue = wanted(
                FormatFamily::Comic,
                title,
                author,
                year,
                run(UnitKind::Issue, 1.0, 1.0),
            );
            issue.series_volume = Some(series);
            issue.has_namesake = true;
            for (name, truth) in [
                (format!("{title} 001 ({year}) (Digital) (Group).cbz"), None),
                (format!("{title} ({year}) 001.cbz"), None),
                (format!("{title} ({year}) #1 (Digital)"), None),
                (format!("{title} v{series} 001.cbz"), None),
                (format!("{title} v{year} #001.cbz"), None),
                (format!("{title} 01 (of 06) ({year}) (c2c).cbz"), None),
                (format!("{title} #1-6 ({year}) TPB.cbz"), None),
                (
                    format!("{title} 001 ({other_year}) (Digital).cbz"),
                    Some(WrongYear),
                ),
                (format!("{title} ({other_year}) 001.cbz"), Some(WrongYear)),
                (
                    format!("{title} v{other_series} 001.cbz"),
                    Some(WrongSeries),
                ),
                (format!("{title} 001.cbz"), Some(Ambiguous)),
                (format!("{title} 002 ({year}).cbz"), Some(WrongUnit)),
                (format!("{title} Annual 001 ({year}).cbz"), Some(WrongTitle)),
                (format!("{title} 001 ({year}).cb7"), Some(Unreadable)),
                (format!("{title} 001 ({year}).cbr"), None),
                (
                    format!("{title} 001 ({year}) (Digital) (Guided View).cbz"),
                    None,
                ),
                (format!("{title} ({year}) #1 (ComiXology) (Panels)"), None),
                (format!("{title} 001 ({year}) (PaperScan) (ACBF).cbz"), None),
                (
                    format!("{title} 001 ({other_year}) (Digital) (Guided View).cbz"),
                    Some(WrongYear),
                ),
                (
                    format!("{title} v{other_series} 001 (PanelView).cbz"),
                    Some(WrongSeries),
                ),
                (
                    format!("{title} 001 (Digital-HD) (Guided View).cbz"),
                    Some(Ambiguous),
                ),
                (
                    format!("{title} 002 ({year}) (Guided View).cbz"),
                    Some(WrongUnit),
                ),
                (
                    format!("{title} Annual 001 ({year}) (Panels).cbz"),
                    Some(WrongTitle),
                ),
                (
                    format!("{title} 001 ({year}) (Guided View) (German).cbz"),
                    Some(WrongLanguage),
                ),
                (format!("{title} 001 ({year}).acbf"), Some(Unreadable)),
                (format!("{title} 001 ({year}).cbz.scr"), Some(Executable)),
                (
                    format!("{title} 001 ({year}) (French).cbz"),
                    Some(WrongLanguage),
                ),
            ] {
                cases.push(case(&issue, name, truth));
            }
            // The first trade paperback holds issues 1 to 6.
            let issues = run(UnitKind::Issue, 1.0, 6.0);
            let mut book = issue.clone();
            book.unit = Collected {
                span: run(UnitKind::Volume, 1.0, 1.0),
                contents: vec![issues],
            };
            book.collections = vec![Collection {
                kind: EditionKind::Tpb,
                number: 1.0,
                holds: vec![issues],
            }];
            for (name, truth) in [
                (format!("{title} v01 ({year}) (TPB) (Digital).cbz"), None),
                (format!("{title} ({year}) TPB 1.cbz"), None),
                (format!("{title} 001-006 ({year}).cbz"), None),
                (format!("{title} v02 ({year}) (TPB).cbz"), Some(WrongUnit)),
                (format!("{title} 001-003 ({year}).cbz"), Some(WrongUnit)),
                (format!("{title} v01 (TPB).cbz"), Some(Ambiguous)),
                (
                    format!("{title} v01 ({year}) (TPB) (Digital) (Guided View).cbz"),
                    None,
                ),
                (
                    format!("{title} v02 ({year}) (TPB) (Guided View).cbz"),
                    Some(WrongUnit),
                ),
            ] {
                cases.push(case(&book, name, truth));
            }
        }
    }
    cases
}

#[test]
fn every_release_is_taken_or_refused_for_the_right_reason() {
    let families = [
        ("books", books()),
        ("manga", manga()),
        ("webtoons", webtoons()),
        ("comics", comics()),
    ];
    let mut wrong = Vec::new();
    let mut names = std::collections::HashSet::new();
    let (mut total, mut taken) = (0, 0);
    for (family, cases) in families {
        println!("{family}: {}", cases.len());
        for Case {
            wanted,
            name,
            bytes,
            truth,
        } in cases
        {
            total += 1;
            taken += usize::from(truth.is_none());
            names.insert((
                name.clone(),
                bytes,
                format!("{:?}{:?}", wanted.first_year, wanted.unit),
            ));
            let answer = judge(
                &wanted,
                &Candidate {
                    categories: vec![],
                    id: name.clone(),
                    name: name.clone(),
                    bytes,
                },
            )
            .err();
            if answer != truth {
                wrong.push(format!("{name}: {answer:?} instead of {truth:?}"));
            }
        }
    }
    println!(
        "{total} cases, {taken} to take and {} to refuse",
        total - taken
    );
    assert!(
        wrong.is_empty(),
        "{} of {total} wrong:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
    assert!(total >= 700, "{total} cases");
    assert_eq!(names.len(), total, "no case is there twice");
}

/// Names best first. A `=` in front means it is as good as the one before, and only its name puts
/// it after.
fn in_order(wanted: &Wanted, names: &[&str]) {
    let best_first: Vec<_> = names
        .iter()
        .map(|name| name.trim_start_matches('='))
        .collect();
    let candidates: Vec<_> = best_first
        .iter()
        .map(|n| Candidate {
            categories: vec![],
            id: (*n).into(),
            name: (*n).into(),
            bytes: Some(80 * MIB),
        })
        .collect();
    // Every rotation, forwards and backwards.
    for turn in 0..names.len() {
        let mut shuffled = candidates.clone();
        shuffled.rotate_left(turn);
        for _ in 0..2 {
            shuffled.reverse();
            let ranked = rank(wanted, shuffled.clone());
            let order: Vec<_> = ranked.iter().map(|r| r.candidate.name.as_str()).collect();
            assert_eq!(order, best_first);
            for (pair, name) in ranked.windows(2).zip(&names[1..]) {
                assert_eq!(
                    pair[0].score == pair[1].score,
                    name.starts_with('='),
                    "{name}"
                );
            }
        }
    }
}

#[test]
fn the_best_release_comes_first() {
    let dune = wanted(
        FormatFamily::Book,
        "Dune",
        "Frank Herbert",
        1965,
        Span::BOOK,
    );
    in_order(
        &dune,
        &[
            "Frank Herbert - Dune (retail).epub",
            "Frank Herbert - Dune.epub",
            "Dune.epub",
            "Frank Herbert - Dune.pdf",
            "Frank Herbert - Dune",
            "Frank Herbert - Dune (scan).pdf",
        ],
    );
    let mut berserk = wanted(
        FormatFamily::Manga,
        "Berserk",
        "Kentaro Miura",
        1989,
        run(UnitKind::Volume, 5.0, 5.0),
    );
    berserk.unit.contents = vec![run(UnitKind::Chapter, 38.0, 46.0)];
    berserk.collections = vec![Collection {
        kind: EditionKind::Omnibus,
        number: 2.0,
        holds: vec![run(UnitKind::Volume, 4.0, 6.0)],
    }];
    in_order(
        &berserk,
        &[
            "Berserk v05 (Digital) (HQ).cbz",
            "Berserk v05 (Digital) (Other).cbz",
            "=Berserk v05 (Digital).cbz",
            "Berserk Deluxe Edition 2 (Digital).cbz",
            "Berserk v05.cbz",
            "Berserk c038-046.cbz",
            "Berserk v01-v41.cbz",
            "Berserk v05.pdf",
        ],
    );
    let god = wanted(
        FormatFamily::Webtoon,
        "Tower of God",
        "SIU",
        2010,
        run(UnitKind::Chapter, 12.0, 12.0),
    );
    in_order(
        &god,
        &[
            "Tower of God Ep. 12 (Digital) (Webtoon).cbz",
            "Tower of God Ep. 12 (Webtoon).cbz",
            "Tower of God Ep. 12.cbz",
            "Tower of God Ep. 10-12.cbz",
            "Tower of God Ep. 12 (600px).cbz",
        ],
    );
    let batman = wanted(
        FormatFamily::Comic,
        "Batman",
        "Tom King",
        2016,
        run(UnitKind::Issue, 1.0, 1.0),
    );
    in_order(
        &batman,
        &[
            "Batman 001 (2016) (Digital).cbz",
            "Batman 001 (2016) (Digital).cbr",
            "Batman 001 (Digital).cbz",
            "Batman 001 (2016).cbz",
            "Batman 001.cbz",
            "Batman 001 (2016) (c2c).cbz",
            "Batman 001-006 (2016) (c2c).cbz",
            "Batman 001 (2016) (scan) (lq).cbz",
        ],
    );
}

/// Panels known, then digital, then scanned. For one issue and for the book that collects it,
/// and in every series, whichever year it began.
#[test]
fn comic_quality_precedes_panel_hints_and_digital_precedes_scans() {
    for (title, author, old, new) in COMICS {
        for (year, _) in [old, new] {
            let issue = wanted(
                FormatFamily::Comic,
                title,
                author,
                year,
                run(UnitKind::Issue, 1.0, 1.0),
            );
            let issues = run(UnitKind::Issue, 1.0, 6.0);
            let mut book = issue.clone();
            book.unit = Collected {
                span: run(UnitKind::Volume, 1.0, 1.0),
                contents: vec![issues],
            };
            for (wanted, unit) in [(&issue, "001"), (&book, "v01 (TPB)")] {
                let names = [
                    "(Digital-HD) (Guided View)",
                    "=(Digital-HD) (1920px)",
                    "(ComiXology) (PanelView)",
                    "=(Digital) (Guided View)",
                    "(Digital-HD)",
                    "(Digital)",
                    "(HD)",
                    "(PaperScan) (HD)",
                    "(ACBF)",
                    "(Scan)",
                    "=(c2c) (Panels)",
                    "=(c2c)",
                ];
                let names = names.map(|tags| {
                    let same = if tags.starts_with('=') { "=" } else { "" };
                    let tags = tags.trim_start_matches('=');
                    format!("{same}{title} {unit} ({year}) {tags}.cbz")
                });
                in_order(wanted, &names.each_ref().map(String::as_str));
            }
        }
    }
}

#[test]
fn nothing_suitable_is_an_empty_list() {
    let dune = wanted(
        FormatFamily::Book,
        "Dune",
        "Frank Herbert",
        1965,
        Span::BOOK,
    );
    let traps = [
        "Dune.epub.exe",
        "Dune.mobi",
        "Dune (DRM).epub",
        "Emma.epub",
        "",
        "...",
        "()",
    ];
    let traps = traps.map(|name| Candidate {
        categories: vec![],
        id: name.into(),
        name: name.into(),
        bytes: None,
    });
    assert_eq!(rank(&dune, traps), []);
}

#[test]
fn standalone_graphic_novels_and_oneshot_manga_accept_unnumbered_releases() {
    let mut watchmen = wanted(
        FormatFamily::Comic,
        "Watchmen",
        "",
        1987,
        Span::one(UnitKind::Volume, 1.0).unwrap(),
    );
    watchmen.binding = Some(EditionKind::Tpb);
    watchmen.standalone = true;
    assert!(
        judge(
            &watchmen,
            &Candidate {
                categories: vec![],
                id: "1".into(),
                name: "Watchmen (1987) (Digital) (TPB).cbz".into(),
                bytes: None,
            },
        )
        .is_ok()
    );
    assert_eq!(
        judge(
            &watchmen,
            &Candidate {
                categories: vec![],
                id: "2".into(),
                name: "Watchmen v02 (1987) (Digital) (TPB).cbz".into(),
                bytes: None,
            },
        )
        .unwrap_err(),
        Rejection::WrongUnit
    );

    let mut maus = wanted(
        FormatFamily::Comic,
        "The Complete Maus",
        "",
        1996,
        Span::one(UnitKind::Volume, 1.0).unwrap(),
    );
    maus.binding = Some(EditionKind::Hardcover);
    maus.standalone = true;
    assert!(
        judge(
            &maus,
            &Candidate {
                categories: vec![],
                id: "3".into(),
                name: "The Complete Maus (1996) (Digital).cbz".into(),
                bytes: None,
            },
        )
        .is_ok()
    );

    let mut look_back = wanted(
        FormatFamily::Manga,
        "Look Back",
        "Tatsuki Fujimoto",
        2022,
        Span::one(UnitKind::Volume, 1.0).unwrap(),
    );
    look_back.standalone = true;
    assert!(
        judge(
            &look_back,
            &Candidate {
                categories: vec![],
                id: "4".into(),
                name: "Look Back (2022) (Digital) (1r0n).cbz".into(),
                bytes: None,
            },
        )
        .is_ok()
    );

    let series = wanted(
        FormatFamily::Comic,
        "Watchmen",
        "",
        1986,
        Span::one(UnitKind::Issue, 1.0).unwrap(),
    );
    assert_eq!(
        judge(
            &series,
            &Candidate {
                categories: vec![],
                id: "5".into(),
                name: "Watchmen (1986) (Digital).cbz".into(),
                bytes: None,
            },
        )
        .unwrap_err(),
        Rejection::WrongUnit
    );
}

#[test]
fn standalone_books_and_pack_members_refuse_every_grouped_run_or_collection() {
    use readwan_acquire::rules::{
        pack::{member_conflicts, select_pack_member},
        release::parse_release,
    };
    let book = wanted(
        FormatFamily::Book,
        "Dune",
        "Frank Herbert",
        1965,
        Span::BOOK,
    );
    for (open, close) in [('[', ']'), ('(', ')'), ('{', '}')] {
        for field in [
            "1-3",
            "01-03",
            "1-6",
            "v1-v3",
            "Vol 1-3",
            "Books 1-3",
            "1..3",
            "1 to 3",
            "1&2",
            "1 - 3",
            "1\u{2013}3",
            "#1-#3",
            "Vol. 1 to Vol. 3",
            "EPUB 1-3 Unabridged",
            "Omnibus",
            "Box Set",
            "3-in-1",
            "3-in-1 Edition",
            "Collection",
            "Complete Series",
            "Trilogy",
        ] {
            let group = format!("{open}{field}{close}");
            for name in [
                format!("Dune {group}.epub"),
                format!("{group} Frank Herbert - Dune [EPUB].epub"),
                format!("Dune (Unabridged) {group} (1965).epub"),
            ] {
                let parsed = parse_release(&name);
                assert!(
                    parsed.collection.is_some()
                        || parsed.grouped_numbers.iter().any(|n| n.is_run()),
                    "{name}: {parsed:?}"
                );
                let c = Candidate {
                    categories: vec![],
                    id: "one".into(),
                    name: name.clone(),
                    bytes: None,
                };
                assert_eq!(judge(&book, &c), Err(Rejection::WrongUnit), "{name}");
                assert!(member_conflicts(&book, &name), "{name}");
                assert!(member_conflicts(&book, &format!("file {group}.epub")));
                assert_eq!(select_pack_member(&book, &[&name, "Dune.epub"]), Some(1));
            }
        }
    }
}

#[test]
fn standalone_is_independent_of_format_and_a_serial_still_accepts_covering_runs() {
    use FormatFamily::*;
    use readwan_acquire::rules::pack::{member_conflicts, select_pack_member};
    for family in [Book, Manga, Webtoon, Comic] {
        let ext = if family == Book { "epub" } else { "cbz" };
        let span = if family == Book {
            Span::BOOK
        } else {
            run(UnitKind::Volume, 1., 1.)
        };
        let mut work = wanted(family, "Look Back", "Writer", 2022, span);
        work.standalone = true;
        for (label, valid) in [
            ("Look Back", true),
            ("Look Back (Unabridged)", true),
            ("Look Back [01-03]", false),
            ("Look Back (1-6)", false),
            ("Look Back {Vol 1-3}", false),
            ("Look Back Box Set", false),
            ("Look Back 3-in-1", false),
            ("Box Set/book", false),
            ("Look Back Box Set/book", false),
            ("Look Back Box Set/Look Back", false),
            ("Look Back Omnibus (Hardcover)", false),
            ("Look Back Collection", false),
            ("Look Back v01 [01-03]", false),
            ("Look Back v01-03", false),
        ] {
            let name = format!("{label}.{ext}");
            let candidate = Candidate {
                categories: vec![],
                id: "copy".into(),
                name: name.clone(),
                bytes: None,
            };
            assert_eq!(
                judge(&work, &candidate).is_ok(),
                valid,
                "{family:?}: {name}"
            );
            assert_eq!(member_conflicts(&work, &name), !valid, "{family:?}: {name}");
            assert_eq!(
                select_pack_member(&work, &["notes.txt", &name]),
                valid.then_some(1),
                "{family:?}: {name}"
            );
        }
        if family != Book {
            work.standalone = false;
            let candidate = Candidate {
                categories: vec![],
                id: "run".into(),
                name: "Look Back v01-03.cbz".into(),
                bytes: None,
            };
            assert!(judge(&work, &candidate).is_ok(), "{family:?}");
            assert!(!member_conflicts(&work, &candidate.name));
            assert_eq!(
                select_pack_member(&work, &["Box Set/Look Back v01.cbz"]),
                Some(0)
            );
            work.unit.span = run(UnitKind::Volume, 1., 3.);
            assert_eq!(select_pack_member(&work, &[&candidate.name]), Some(0));
        }
    }
}
