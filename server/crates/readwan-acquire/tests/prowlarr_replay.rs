//! Offline replay. Inputs contain only listings. No indexer or downloader is contacted.
use readwan_acquire::{
    feeds::permits_reading,
    rules::{
        containment::{Collected, Span},
        scoring::{Candidate, Wanted, judge, rank},
    },
    types::{
        FormatFamily::*,
        UnitKind::{self, Issue, Volume},
    },
};
use serde_json::Value;
use std::{collections::BTreeMap, fmt::Write, fs, path::PathBuf};

#[test]
#[ignore = "requires the two local Prowlarr captures and a scorecard destination"]
fn replay() {
    let source = PathBuf::from(std::env::var_os("READWAN_CAPTURES").unwrap());
    let output = std::env::var_os("READWAN_SCORECARD").unwrap();
    let mut report = String::from(
        "# Prowlarr replay\n\nEach request runs against every listing in each file. Duplicates are retained. Rank 1 is best. The feed category is checked before ranking. Every raw title and byte size also goes through judge independently. A category exclusion overrides the title result. No publisher credits are supplied.\n\n",
    );
    for file in ["prowlarr-solo.json", "prowlarr-10-series.json"] {
        let capture: BTreeMap<String, Vec<Value>> =
            serde_json::from_slice(&fs::read(source.join(file)).unwrap()).unwrap();
        let rows: Vec<_> = capture
            .iter()
            .flat_map(|(q, rows)| rows.iter().map(move |r| (q, r)))
            .collect();
        // The export contains category names rather than Newznab IDs.
        let eligible: Vec<_> = rows
            .iter()
            .map(|(_, row)| {
                let ids: Vec<_> = row["categories"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(|s| match s.split('/').next() {
                        Some("Movies") => 2000,
                        Some("Audio") => 3000,
                        Some("TV") => 5000,
                        Some("Books") => 7000,
                        _ => 8000,
                    })
                    .collect();
                permits_reading(&ids)
            })
            .collect();
        let candidates: Vec<_> = rows
            .iter()
            .enumerate()
            .map(|(n, (_, r))| Candidate {
                categories: vec![],
                id: format!("{:03}", n + 1),
                name: r["title"].as_str().unwrap().into(),
                bytes: Some(r["size"].as_u64().unwrap()),
            })
            .collect();
        writeln!(
            report,
            "## {file}\n\n{} rows\n\n| Request | Accepted | Rank 1 |\n|---|---:|---|",
            rows.len()
        )
        .unwrap();
        let mut results = vec![Vec::new(); rows.len()];
        let mut requests: Vec<_> = (1..=15)
            .map(|n| ("Solo Leveling", Webtoon, 2018, Volume, n, "Chugong"))
            .collect();
        if file == "prowlarr-10-series.json" {
            requests.extend([
                ("Vinland Saga", Manga, 2005, Volume, 15, "Makoto Yukimura"),
                ("One Piece", Manga, 1997, Volume, 113, "Eiichiro Oda"),
                ("Berserk", Manga, 1989, Volume, 41, "Kentaro Miura"),
                ("Berserk", Manga, 1989, Volume, 1, "Kentaro Miura"),
                ("Absolute Batman", Comic, 2024, Issue, 1, "Scott Snyder"),
                (
                    "Us Against You",
                    Book,
                    2017,
                    UnitKind::Book,
                    1,
                    "Fredrik Backman",
                ),
                ("A Most Perilous World: The True Story of the Young Abolitionists and Their Crusade Against Slavery", Book, 2025, UnitKind::Book, 1, "Kristina R. Gaddy"),
                ("Your Data Will Be Used Against You: Policing in the Age of Self-Surveillance", Book, 2024, UnitKind::Book, 1, "Andrew Guthrie Ferguson"),
                ("Saga", Comic, 2012, Volume, 11, "Brian K. Vaughan"),
                ("Saga", Comic, 2012, Volume, 12, "Brian K. Vaughan"),
                (
                    "Project Hail Mary",
                    Book,
                    2021,
                    UnitKind::Book,
                    1,
                    "Andy Weir",
                ),
                ("Chainsaw Man", Manga, 2018, Volume, 1, "Tatsuki Fujimoto"),
                (
                    "Omniscient Reader's Viewpoint",
                    Webtoon,
                    2020,
                    Volume,
                    1,
                    "singNsong",
                ),
                ("One Piece", Manga, 1997, Volume, 1, "Eiichiro Oda"),
                ("Saga", Comic, 2012, Volume, 1, "Brian K. Vaughan"),
            ]);
        }
        for (title, family, year, kind, n, author) in requests {
            let wanted = Wanted {
                titles: vec![title.into()],
                family,
                binding: None,
                publishers: vec![],
                creators: vec![author.into()],
                first_year: Some(year),
                issue_year: None,
                series_volume: None,
                edition_title: None,
                has_namesake: false,
                standalone: family == Book,
                language: Some("en".into()),
                collections: vec![],
                unit: Collected {
                    span: Span::one(kind, n as f64).unwrap(),
                    contents: vec![],
                },
            };
            let label = format!("{title} {kind:?} {n}");
            let ranked = rank(
                &wanted,
                candidates
                    .iter()
                    .zip(&eligible)
                    .filter(|(_, keep)| **keep)
                    .map(|(c, _)| c.clone()),
            );
            if title == "Solo Leveling" {
                let prefix = format!("Yen.Press-Solo.Leveling.Vol.{n:02}.");
                let expected = candidates
                    .iter()
                    .filter(|c| c.name.starts_with(&prefix))
                    .count();
                assert_eq!(expected > 0, matches!(n, 1..=10 | 12 | 14));
                assert_eq!(ranked.len(), expected, "{file} {label}");
                assert!(ranked.iter().all(|r| r.candidate.name.starts_with(&prefix)));
            }
            if let Some(prefix) = match (title, n) {
                ("Vinland Saga", 15) => Some("Kodansha-Vinland.Saga.Vol.15."),
                ("One Piece", 113) => Some("VIZ.Media-One.Piece.Vol.113."),
                ("Berserk", 41) => Some("Dark.Horse-Berserk.Vol.41."),
                ("Absolute Batman", 1) => Some("Absolute Batman 001"),
                ("Us Against You", 1) => Some("Fredrik Backman"),
                ("Saga", 11 | 12) => Some("Image Comics-Saga"),
                _ if author == "Kristina R. Gaddy" => Some("Kristina.R.Gaddy-"),
                _ if author == "Andrew Guthrie Ferguson" => Some("Andrew Guthrie Ferguson-"),
                _ => None,
            } {
                assert!(
                    ranked
                        .first()
                        .is_some_and(|r| r.candidate.name.starts_with(prefix)),
                    "{label}"
                );
            }
            for hit in &ranked {
                let name = hit.candidate.name.to_lowercase();
                for rejected in [
                    "ragnarok",
                    "arise.overdrive",
                    "vol00+",
                    "berserker unbound",
                    "beyond ark",
                    "audiobook",
                    "flac",
                    "par2",
                ] {
                    assert!(!name.contains(rejected), "{label}: {name}");
                }
            }
            writeln!(
                report,
                "| {label} | {} | {} |",
                ranked.len(),
                ranked.first().map_or("", |r| &r.candidate.name)
            )
            .unwrap();
            for (i, c) in candidates.iter().enumerate() {
                let pos = ranked.iter().position(|r| r.candidate.id == c.id);
                let verdict = judge(&wanted, c);
                assert_eq!(eligible[i] && verdict.is_ok(), pos.is_some());
                if !eligible[i] {
                    results[i].push("Excluded by feed category".to_owned());
                    continue;
                }
                let result = match verdict {
                    Ok((_, score)) => format!("{label} rank {} ({score})", pos.unwrap() + 1),
                    Err(reason) => format!("{reason:?}"),
                };
                results[i].push(result);
            }
        }
        report.push_str("\n### All rows\n\nRejections are counted across the requests above. Every accepted result includes its rank and score.\n\n| Row | Capture query | Bytes | Category | Listing | Decisions |\n|---:|---|---:|---|---|---|\n");
        for (((q, row), c), result) in rows.iter().zip(&candidates).zip(results) {
            let mut counts = BTreeMap::new();
            for verdict in result {
                *counts.entry(verdict).or_insert(0) += 1;
            }
            let decisions = counts
                .into_iter()
                .map(|(key, n)| if n == 1 { key } else { format!("{key} x{n}") })
                .collect::<Vec<_>>()
                .join(", ");
            let category = row["categories"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            writeln!(
                report,
                "| {} | {q} | {} | {category} | {} | {decisions} |",
                c.id,
                c.bytes.unwrap(),
                c.name.replace('|', "\\|")
            )
            .unwrap();
        }
        report.push('\n');
    }
    fs::write(output, report).unwrap();
}

mod common;
use readwan_acquire::{
    clock::BoxFuture,
    selector::{CandidateSelector, Picker, Scope},
    types::FormatFamily,
};
use serde::Deserialize;
use std::sync::atomic::{AtomicUsize, Ordering};

type Query = (
    String,
    String,
    String,
    FormatFamily,
    UnitKind,
    u32,
    Vec<String>,
    bool,
    Vec<usize>,
);
#[derive(Deserialize)]
struct Capture {
    queries: Vec<Query>,
    reviewed: Vec<Vec<usize>>,
    rows: Vec<(String, Option<u64>, Vec<u32>, u8)>,
    controls: Vec<(String, FormatFamily, String, bool)>,
}
fn fixture() -> Capture {
    serde_json::from_str(include_str!("fixtures/prowlarr.json")).unwrap()
}

fn wanted(title: &str, family: FormatFamily, kind: UnitKind, n: u32) -> Wanted {
    Wanted {
        titles: vec![title.into()],
        family,
        binding: None,
        publishers: vec![],
        creators: vec![],
        first_year: None,
        issue_year: None,
        series_volume: None,
        edition_title: None,
        has_namesake: false,
        standalone: family == Book,
        language: Some("en".into()),
        collections: vec![],
        unit: Collected {
            span: Span::one(kind, n.into()).unwrap(),
            contents: vec![],
        },
    }
}
fn listing(name: &str) -> Candidate {
    Candidate {
        id: "private-source-id".into(),
        name: name.into(),
        bytes: Some(1000000),
        categories: vec![],
    }
}

fn raw_capture(set: &str) -> Option<Value> {
    let base = PathBuf::from("/home/bo/.cache/backoffice-agent-tmp");
    let file = base.join(match set {
        "32" => "readwan-arch-gap-panel/prowlarr-30-corpus.json",
        "10" => "readwan-v1-clean-grad-rc9/solo-leveling-forensics/prowlarr-10-series.json",
        "solo" => "readwan-v1-clean-grad-rc9/solo-leveling-forensics/prowlarr-solo.json",
        _ => "readwan-v1-clean-grad-rc8/real-indexer-corpus-20.json",
    });
    file.exists()
        .then(|| serde_json::from_slice(&fs::read(file).unwrap()).unwrap())
}

fn raw_rows<'a>(source: &'a Value, set: &str, query: &str) -> &'a [Value] {
    match set {
        "32" => &source[query]["items"],
        "20" => &source
            .as_array()
            .unwrap()
            .iter()
            .find(|q| q["title"] == query)
            .unwrap()["candidates"],
        _ => &source[query],
    }
    .as_array()
    .unwrap()
}

fn categories(row: &Value) -> Vec<u32> {
    row["categories"]
        .as_array()
        .or(row["cats"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|n| {
            n.as_u64().map(|i| i as u32).or_else(|| {
                let text = n.as_str()?;
                Some(match text.split('/').next()? {
                    "TV" => 5000,
                    "Movies" => 2000,
                    "Audio" => 3000,
                    "Books" => 7000,
                    "Other" => 8000,
                    _ => text.parse().ok()?,
                })
            })
        })
        .collect()
}

#[tokio::test]
async fn all_captured_queries_and_flagships() {
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let reply = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    let capture = fixture();
    assert_eq!(capture.queries.len(), 64);
    for raw in [false, true] {
        let mut total = 0;
        let mut traps = 0;
        let mut hard_rejections = 0;
        let mut volumes = vec![];
        let mut backman = false;
        for (set, count) in [("32", 1078), ("10", 434), ("solo", 160), ("20", 666)] {
            let source = if raw {
                let Some(v) = raw_capture(set) else {
                    continue;
                };
                Some(v)
            } else {
                None
            };
            let mut nrows = 0;
            let mut video_examples = [0; 2];
            for (query_index, (_, q, title, family, kind, n, creators, standalone, ids)) in capture
                .queries
                .iter()
                .enumerate()
                .filter(|(_, v)| v.0 == set)
            {
                let mut target = wanted(title, *family, *kind, *n);
                target.creators.clone_from(creators);
                target.standalone = *standalone;
                let real = source.as_ref().map(|v| raw_rows(v, set, q));
                if let Some(rows) = real {
                    assert_eq!(rows.len(), ids.len());
                }
                let mut accepted = false;
                let mut query_rows = Vec::new();
                for (i, id) in ids.iter().enumerate() {
                    let (name, bytes, cats, veto) = &capture.rows[*id];
                    let mut c = Candidate {
                        id: id.to_string(),
                        name: name.clone(),
                        bytes: *bytes,
                        categories: cats.clone(),
                    };
                    if let Some(rows) = real {
                        let r = &rows[i];
                        c.name = r["title"].as_str().or(r["name"].as_str()).unwrap().into();
                        c.bytes = r["size"].as_u64().or(r["bytes"].as_u64());
                        c.categories = categories(r);
                    }
                    if set == "solo" && c.name.contains("ANiME.DUAL.COMPLETE.BLURAY-iFPD") {
                        traps += 1;
                    }
                    let result = judge(&target, &c);
                    if c.name.contains("Chainsaw Man")
                        && c.name.contains("BDRip")
                        && c.name.contains("AC-3")
                    {
                        video_examples[0] += 1;
                        assert!(c.check_media().is_err());
                    }
                    if c.name.contains("Berserk") && c.name.contains("HEVC2 AAC") {
                        video_examples[1] += 1;
                        assert!(c.check_media().is_err());
                    }
                    if matches!(
                        c.name.as_str(),
                        "One Piece volumes 1-102 JP"
                            | "Berserk Vol. 1/39 (Jap, 1989)"
                            | "Jujutsu Kaisen [Vol.1 - Vol.30][Inventario Oculto][Español Latino][CBZ]"
                    ) {
                        assert!(result.is_err(), "{}", c.name);
                    }
                    if *veto == 1 {
                        hard_rejections += 1;
                        assert!(
                            c.check_media().is_err() && result.is_err(),
                            "{set} {q} row {i}"
                        );
                    }
                    if title == "Solo Leveling" {
                        volumes.push(c.clone());
                    }
                    if title == "Us Against You"
                        && c.name
                            .starts_with("Fredrik Backman - [Beartown 02] - Us Against You")
                        && result.is_ok()
                    {
                        backman = true;
                    }
                    if result.is_ok() {
                        accepted = true;
                        // Only reviewed rows may pass for this exact target and unit.
                        assert!(
                            capture.reviewed[query_index].contains(id),
                            "{set} {q} row {i} id {id}"
                        );
                        assert!(!c.name.to_lowercase().contains("ragnarok"), "{set} {q} {i}");
                    }
                    query_rows.push(c);
                    nrows += 1;
                }
                if !capture.reviewed[query_index].is_empty() {
                    assert!(accepted, "lost all reviewed results for {set} {q}");
                }
                if q == "Monstress Vol 1" {
                    let picked = picker
                        .choose(&store, &reply, "replay", q, &target, &query_rows)
                        .await
                        .unwrap();
                    assert_eq!(picked.candidate.id, "694");
                }
            }
            assert_eq!(nrows, count);
            if set == "10" {
                assert_eq!(video_examples, [3, 1]);
            }
            total += nrows;
            if set == "solo" {
                assert_eq!(traps, 38);
                if total == 1672 {
                    assert_eq!(hard_rejections, 458);
                    eprintln!(
                        "raw={raw}: 0 video escapes in 1672 listings, {hard_rejections} labelled media and parity refusals"
                    );
                }
            }
        }
        if !raw || total == 2338 {
            assert_eq!(total, 2338);
            assert_eq!(hard_rejections, 469);
            assert!(backman);
            // Independently labelled rows, including space-separated and short
            // volume notation. Rank the entire feed, including the spinoffs.
            let expected: [&[usize]; 14] = [
                &[868, 871, 917, 1373, 1883],
                &[867, 916, 1372, 1882],
                &[866, 915, 1371, 1881],
                &[878, 914, 1370, 1880],
                &[877, 913, 1369, 1879],
                &[876, 912, 1368, 1878],
                &[875, 911, 1367, 1877],
                &[874, 910, 1366, 1876, 1885, 1887],
                &[879, 918, 1374, 1875],
                &[869, 919, 1375, 1884],
                &[1886],
                &[865, 909, 1365, 1868, 1874],
                &[1873],
                &[864, 870, 908, 1308],
            ];
            for (offset, valid) in expected.into_iter().enumerate() {
                let n = offset as u32 + 1;
                let v = wanted("Solo Leveling", Webtoon, Volume, n);
                let mut ranked = rank(&v, volumes.clone());
                if ranked.is_empty() {
                    ranked.extend(
                        picker
                            .choose(&store, &reply, "replay", &n.to_string(), &v, &volumes)
                            .await,
                    );
                }
                assert!(!ranked.is_empty(), "missing Vol {n}");
                for r in ranked {
                    assert!(
                        valid.contains(&r.candidate.id.parse::<usize>().unwrap()),
                        "{}",
                        r.candidate.name
                    );
                }
            }
        }
        if total > 0 {
            eprintln!("raw={raw}, {total} rows, {traps} duplicate video traps, zero media escapes");
        }
    }
}

struct Reply(&'static str, AtomicUsize);
impl CandidateSelector for Reply {
    fn scope<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Option<Scope>> {
        Box::pin(async move {
            (self.0 != "denied").then(|| Scope {
                revision: "1".into(),
                model: "test".into(),
            })
        })
    }
    fn pick<'a>(&'a self, _: &'a str, _: &'a Scope, input: Value) -> BoxFuture<'a, Option<String>> {
        Box::pin(async move {
            self.1.fetch_add(1, Ordering::SeqCst);
            let rows = input["candidates"].as_array().unwrap();
            assert!((1..=8).contains(&rows.len()));
            for (i, c) in rows.iter().enumerate() {
                assert_eq!(c["id"], format!("c{:02}", i + 1));
            }
            for s in [
                "private",
                "https",
                "reader-id",
                "deadbeef",
                "credential",
                "history",
                "indexer",
                "secret",
            ] {
                assert!(!input.to_string().contains(s));
            }
            if self.0 == "bounded" {
                assert_eq!(rows.len(), 8);
                return Some(r#"{"pick":"c08"}"#.into());
            }
            if self.0 == "timeout" {
                return std::future::pending().await;
            }
            Some(self.0.to_owned())
        })
    }
}

#[tokio::test]
async fn safe_identity_only_and_exact_response_contract() {
    let dir = tempfile::tempdir().unwrap();
    let clock = common::ManualClock::new();
    let store = common::store(dir.path(), &clock).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let good = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    for (i, (title, family, name, expected)) in fixture().controls.into_iter().enumerate() {
        let target = wanted(
            &title,
            family,
            if family == Book {
                UnitKind::Book
            } else {
                Volume
            },
            1,
        );
        let c = listing(&name);
        let calls = good.1.load(Ordering::SeqCst);
        let matched = judge(&target, &c).is_ok()
            || picker
                .choose(&store, &good, "reader-id", &i.to_string(), &target, &[c])
                .await
                .is_some();
        assert_eq!(matched, expected, "{name}");
        if !expected {
            assert_eq!(good.1.load(Ordering::SeqCst), calls, "{name}");
        }
    }
    let w = wanted("Breakwater", Webtoon, Volume, 1);
    let ambiguous = [listing("Night Editions - Breakwater v01 (comic).cbz")];
    assert!(rank(&w, ambiguous.clone()).is_empty());
    for (i, answer) in [
        "denied",
        "none",
        r#"{"pick":"none"}"#,
        r#"{"pick":"c09"}"#,
        r#"{"pick":"c01","pick":"c01"}"#,
        r#"{"pick":"c01","extra":0}"#,
        r#"{"pick":["c01"]}"#,
        r#"Yes {"pick":"c01"}"#,
        "timeout",
    ]
    .into_iter()
    .enumerate()
    {
        let bad = Reply(answer, AtomicUsize::new(0));
        assert!(
            picker
                .choose(&store, &bad, &format!("case{i}"), "id", &w, &ambiguous)
                .await
                .is_none()
        );
        assert_eq!(
            bad.1.load(Ordering::SeqCst),
            usize::from(answer != "denied")
        );
    }
    let pair = [
        listing("Night Editions - Breakwater v01 (novel).pdf"),
        listing("Night Editions - Breakwater v01 (comic).pdf"),
    ];
    assert!(rank(&w, pair.clone()).is_empty());
    let selected = picker
        .choose(&store, &good, "pair", "pair", &w, &pair)
        .await
        .unwrap();
    assert_eq!(selected.candidate, pair[1]);
    let once = Reply(good.0, AtomicUsize::new(0));
    let call = || picker.choose(&store, &once, "reader-id", "single", &w, &ambiguous);
    let (a, b) = tokio::join!(call(), call());
    assert!(a.is_some() && b.is_some());
    let mut refreshed = ambiguous.clone();
    refreshed[0].id = "rotated".into();
    let selected = picker
        .choose(&store, &once, "reader-id", "next", &w, &refreshed)
        .await
        .unwrap();
    assert_eq!(selected.candidate.id, "rotated");
    assert_eq!(once.1.load(Ordering::SeqCst), 1);
    clock.advance(common::DAY);
    assert!(call().await.is_some());
    assert_eq!(once.1.load(Ordering::SeqCst), 2);
}

#[test]
fn media_precedes_title_and_categories_cannot_rescue_codec_tags() {
    let w = wanted("Breakwater", Webtoon, Volume, 1);
    for tag in [
        "mkv",
        "mp4",
        "avi",
        "mov",
        "m4v",
        "wmv",
        "ts",
        "1080p",
        "2160p",
        "720p",
        "480p",
        "BluRay",
        "BDRip",
        "BRRip",
        "WEB-DL",
        "WEBRip",
        "DVDRip",
        "H264",
        "H.264",
        "x264",
        "HEVC",
        "HEVC2",
        "x265",
        "AV1",
        "AC-3",
        "AC3",
        "AAC",
        "DTS",
        "FLAC",
        "Dual.Audio",
        "S01E01",
        "mp3",
        "m4b",
        "audiobook",
        "par2",
        "vol01+02",
    ] {
        let mut c = listing(&format!("Wrong title v01.{tag}.cbz"));
        c.categories = vec![7000];
        assert_eq!(
            judge(&w, &c).unwrap_err(),
            readwan_acquire::rules::scoring::Rejection::Unreadable,
            "{tag}"
        );
    }
    for cat in [2000, 2999, 5000, 5070, 5999] {
        let mut c = listing("Breakwater v01");
        c.categories = vec![cat];
        assert!(judge(&w, &c).is_err());
        c.categories.push(7030);
        assert!(judge(&w, &c).is_ok());
        c.categories.pop();
        c.name.push_str(".cbz");
        assert!(judge(&w, &c).is_ok());
    }
}

#[tokio::test]
async fn shortlist_privacy_expiry_and_call_limits() {
    let dir = tempfile::tempdir().unwrap();
    let clock = common::ManualClock::new();
    let store = common::store(dir.path(), &clock).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let mut w = wanted("Breakwater", Webtoon, Volume, 1);
    w.titles.push("https://private/secret".into());
    w.creators.push("private@example.test".into());
    let mut listings: Vec<_> = ('A'..='J')
        .map(|ch| listing(&format!("{ch} Publishing - Breakwater v01.cbz")))
        .collect();
    for bad in [
        "https://private",
        "/private/",
        "secret=credential",
        "deadbeef",
        "private@example.test",
        "C:\\private",
        "private?secret",
    ] {
        listings.push(listing(&format!("{bad} - Breakwater v01.cbz")));
    }
    let bounded = Reply("bounded", AtomicUsize::new(0));
    assert_eq!(
        picker
            .choose(&store, &bounded, "reader-id", "request", &w, &listings)
            .await
            .unwrap()
            .candidate,
        listings[7]
    );
    for (answer, ttl) in [(r#"{"pick":"none"}"#, 1800000), ("bad", 60000)] {
        let reply = Reply(answer, AtomicUsize::new(0));
        for elapsed in [0, ttl - 1, 1] {
            clock.advance(elapsed);
            assert!(
                picker
                    .choose(&store, &reply, answer, "request", &w, &listings)
                    .await
                    .is_none()
            );
        }
        assert_eq!(reply.1.load(Ordering::SeqCst), 2);
    }
    let accept = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    for i in 0..=21 {
        let batch = if i <= 5 {
            String::from("group")
        } else {
            i.to_string()
        };
        listings[0].bytes = Some(1000000 + i);
        let accepted = picker
            .choose(&store, &accept, "limits", &batch, &w, &listings)
            .await
            .is_some();
        assert_eq!(accepted, i != 5 && i != 21, "{i}");
    }
    assert_eq!(accept.1.load(Ordering::SeqCst), 20);
    clock.advance(common::DAY);
    assert!(
        picker
            .choose(&store, &accept, "limits", "next", &w, &listings)
            .await
            .is_some()
    );
}

#[tokio::test]
async fn access_is_rechecked_on_cache_hits_and_on_return() {
    struct Grant {
        epoch: AtomicUsize,
        calls: AtomicUsize,
    }
    impl CandidateSelector for Grant {
        fn scope<'a>(&'a self, _: &'a str) -> BoxFuture<'a, Option<Scope>> {
            Box::pin(async move {
                let n = self.epoch.load(Ordering::SeqCst);
                (n != 0).then(|| Scope {
                    revision: n.to_string(),
                    model: "test".into(),
                })
            })
        }
        fn pick<'a>(&'a self, _: &'a str, _: &'a Scope, _: Value) -> BoxFuture<'a, Option<String>> {
            Box::pin(async move {
                if self.calls.fetch_add(1, Ordering::SeqCst) == 2 {
                    self.epoch.store(0, Ordering::SeqCst);
                }
                Some(r#"{"pick":"c01"}"#.into())
            })
        }
    }
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let grant = Grant {
        epoch: AtomicUsize::new(1),
        calls: AtomicUsize::new(0),
    };
    let w = wanted("Breakwater", Webtoon, Volume, 1);
    let items = [listing("Juniper House - Breakwater v01.cbz")];
    for (revision, ok, calls) in [
        (1, true, 1),
        (1, true, 1),
        (0, false, 1),
        (2, true, 2),
        (3, false, 3),
    ] {
        grant.epoch.store(revision, Ordering::SeqCst);
        let r = picker
            .choose(&store, &grant, "reader", "request", &w, &items)
            .await;
        assert_eq!(r.is_some(), ok);
        assert_eq!(grant.calls.load(Ordering::SeqCst), calls);
    }
}

#[tokio::test]
async fn containers_never_enter_either_identity_tier() {
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let selector = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    let target = wanted("Breakwater", Webtoon, Volume, 1);
    for categories in [vec![], vec![7020]] {
        let mut rows = Vec::new();
        for ext in [
            "webm", "m4a", "ogg", "oga", "ogv", "opus", "wav", "wma", "aiff", "aif", "alac", "ape",
            "wv", "mpeg", "mpg", "flv", "f4v", "vob", "m2ts", "mts", "divx", "xvid", "3gp", "3g2",
            "rmvb", "asf", "ogm", "mka", "flac", "mkv", "mp4", "mp3", "m4b", "par2", "exe", "scr",
            "js", "bat", "msi", "jar", "ps1", "apk", "iso", "aax", "aaxc", "weba", "3gpp2", "appx",
        ] {
            for prefix in ["", "Night Editions - "] {
                for suffix in [
                    format!(".{ext}"),
                    format!(" {}", ext.to_uppercase()),
                    format!(" [cbz {ext}].cbz"),
                    format!(".{ext}.epub"),
                ] {
                    let mut row = listing(&format!("{prefix}Breakwater v01{suffix}"));
                    row.categories.clone_from(&categories);
                    row.id = rows.len().to_string();
                    assert!(row.check_media().is_err(), "{}", row.name);
                    assert!(judge(&target, &row).is_err(), "{}", row.name);
                    rows.push(row);
                }
            }
        }
        assert!(rank(&target, rows.clone()).is_empty());
        assert!(
            picker
                .choose(&store, &selector, "reader", "formats", &target, &rows)
                .await
                .is_none()
        );
        assert_eq!(selector.1.load(Ordering::SeqCst), 0);
        for suffix in ["", ".cbz", ".cbr", ".pdf"] {
            let mut row = listing(&format!("Breakwater v01{suffix}"));
            row.categories.clone_from(&categories);
            judge(&target, &row).unwrap();
        }
        let mut book = listing("The Bat.epub");
        book.categories = categories;
        judge(&wanted("The Bat", Book, UnitKind::Book, 1), &book).unwrap();
    }
}

#[tokio::test]
async fn inner_containers_are_never_offered_to_the_book_selector() {
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let selector = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    for (title, name) in [
        ("The Bell Jar", "The Bell Jar.jar.epub"),
        ("The Bell Jar", "The Bell Jar.bat.epub"),
        ("The Bell Jar", "The Bell Jar.wav.epub"),
        ("The Bell Jar", "The.Bell.Jar.jar.epub"),
        ("The Bell Jar", "The.Bell.Jar.jar"),
        ("Dune", "Dune.jar.epub"),
        ("Dune", "Dune.bat.epub"),
        ("Dune", "Dune.wav.epub"),
        ("The Bat", "The Bat.jar.epub"),
        ("The Fifth Wave", "The Fifth Wave.wav.epub"),
        ("Jar", "Jar.jar.epub"),
        ("Bat", "Bat.bat.cbz"),
    ] {
        let target = wanted(title, Book, UnitKind::Book, 1);
        let mut row = listing(name);
        row.categories = vec![7020];
        assert!(row.check_media().is_err(), "{name}");
        assert!(rank(&target, [row.clone()]).is_empty(), "{name}");
        let pick = picker
            .choose(&store, &selector, name, "request", &target, &[row])
            .await;
        assert!(pick.is_none(), "{name}");
        assert_eq!(selector.1.load(Ordering::SeqCst), 0, "{name}");
    }
}

#[tokio::test]
async fn qualified_suffixes_and_collection_tags_are_rejected_before_selection() {
    use readwan_acquire::{rules::scoring::Rejection::Executable, types::EditionKind};
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let selector = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    let tide = wanted("Tide", Manga, Volume, 1);
    let mut batman = wanted("Batman", Comic, Issue, 1);
    batman.first_year = Some(2016);
    let mut berserk = wanted("Berserk", Manga, Volume, 1);
    berserk.binding = Some(EditionKind::Omnibus);
    let saga = wanted("Saga", Comic, Volume, 1);
    let mut dune = wanted("Dune", Book, UnitKind::Book, 1);
    dune.first_year = Some(1965);
    let mut bell = wanted("The Bell Jar", Book, UnitKind::Book, 1);
    bell.first_year = Some(1963);
    let mut fugitive = wanted("Fugitive", Book, UnitKind::Book, 1);
    fugitive.titles.push("Fugitive: Life on the Run".into());
    let wave = wanted("Wave Run", Book, UnitKind::Book, 1);
    for (target, name) in [
        (&tide, "Tide.v01.2020.Digital.JAR-GROUP.cbz"),
        (&tide, "Tide.v01.jar-GROUP.cbz"),
        (&batman, "Batman.2016.001.Digital.BAT-Empire.cbz"),
        (&tide, "Tide v01 (2020) JAR-GROUP.cbz"),
        (&tide, "Tide v01 - Prologue.bat (2020).cbz"),
        (&batman, "Batman (2016) 001 - Gotham.jar (Digital).cbz"),
        (&dune, "Dune.jar (2020).epub"),
        (&dune, "Dune.bat [Retail].epub"),
        (&dune, "Dune.jar-GROUP.epub"),
        (&dune, "Dune.jar-GROUP (2020).epub"),
        (&dune, "Dune.jar (2020)-GROUP.epub"),
        (&bell, "The Bell Jar.jar (1963).epub"),
        (&berserk, "Berserk Deluxe 1 (2019) JAR.cbz"),
        (&tide, "Tide TPB 1 BAT.cbz"),
        (&saga, "Saga Omnibus 1 JAR.cbz"),
        (&fugitive, "Fugitive.Life.on.the.Run.run.epub"),
        (&wave, "Wave.Run.wave.run.epub"),
    ] {
        let mut row = listing(name);
        row.categories = vec![if target.family == Book { 7020 } else { 7030 }];
        assert_eq!(row.check_media(), Err(Executable), "{name}");
        assert_eq!(judge(target, &row).unwrap_err(), Executable, "{name}");
        assert!(rank(target, [row.clone()]).is_empty(), "{name}");
        assert!(
            picker
                .choose(&store, &selector, name, "request", target, &[row])
                .await
                .is_none(),
            "{name}"
        );
        assert_eq!(selector.1.load(Ordering::SeqCst), 0, "{name}");
    }
    judge(&wave, &listing("Wave.Run.zip")).unwrap();
}

#[test]
fn dotted_book_titles_survive_readable_archive_and_transfer_suffixes() {
    for title in [
        "The Bell Jar",
        "Born to Run",
        "The Bat",
        "The Fifth Wave",
        "Dune",
        "Jar",
    ] {
        let target = wanted(title, Book, UnitKind::Book, 1);
        for suffix in ["epub", "nzb", "torrent", "zip", "rar", "7z", "tar", "gz"] {
            let mut row = listing(&format!("{}.{suffix}", title.replace(' ', ".")));
            row.categories = vec![7020];
            let (release, _) = judge(&target, &row).expect(&row.name);
            assert_eq!(release.title, title.to_lowercase(), "{}", row.name);
        }
    }
}

#[tokio::test]
async fn readable_title_words_reach_the_selector_only_for_a_namesake() {
    let dir = tempfile::tempdir().unwrap();
    let store = common::store(dir.path(), &common::ManualClock::new()).await;
    store.prepare_picks().await.unwrap();
    let picker = Picker::default();
    let selector = Reply(r#"{"pick":"c01"}"#, AtomicUsize::new(0));
    for title in ["The Bell Jar", "Born to Run", "The Bat", "The Fifth Wave"] {
        for name in [
            format!("{title}.epub"),
            format!("{}.epub", title.replace(' ', ".")),
            title.to_owned(),
        ] {
            let mut target = wanted(title, Book, UnitKind::Book, 1);
            let valid = listing(&name);
            assert!(judge(&target, &valid).is_ok(), "{name}");
            target.has_namesake = true;
            let selected = picker
                .choose(&store, &selector, &name, "request", &target, &[valid])
                .await;
            assert_eq!(selected.unwrap().candidate.name, name);
        }
    }
    assert_eq!(selector.1.load(Ordering::SeqCst), 12);
}
