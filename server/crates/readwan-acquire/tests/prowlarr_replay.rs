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
