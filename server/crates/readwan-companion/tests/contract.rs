use readwan_companion::rules::*;
use serde_json::{Value, json};
use std::{path::Path, process::Command};

#[test]
fn reader_policy_matches_typescript() {
    let mut cases: Vec<String> = [
        "",
        "Does he die?",
        "don't spoil it",
        "NO SPOILERS! Spoil me.",
        "Don't mind spoilers",
        "I don’t...mind\n spoilers",
        "don‘t mind spoiler",
        "No spoiler",
        "without spoiler",
        "without spoilers",
        "do not spoil",
        "never spoil",
        "spoiler-free",
        "stop spoilers",
        "keep spoilers off",
        "do not mind spoilers",
        "spoilers are fine",
        "spoilers fine",
        "spoilers ok",
        "spoilers okay",
        "spoilers allowed",
        "allow spoilers",
        "turn on spoilers",
        "give me spoilers",
        "show me spoilers",
        "spoil it",
        "spoil me",
        "spoil the ending",
        "tell me the ending",
        "I've read this before",
        "Rereading",
        "re-reading",
        "prereading",
        "rereading5",
        "spoilers ok4",
        "spoil itè",
        "spoil it all without spoilers",
        "spo il it",
        "spoil 1 it",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    let shared: std::collections::BTreeMap<String, Vec<String>> = serde_json::from_str(
        include_str!("../../../../packages/core/test/spoiler-cases.json"),
    )
    .unwrap();
    for (directive, messages) in shared {
        for message in messages {
            assert_eq!(
                json!(detect_spoiler_directive(&message)),
                directive,
                "{message}"
            );
            cases.push(message);
        }
    }
    let history: Vec<_> = [0.1, 0.4, 0.5, 0.500001, 0.5000011, 0.9]
        .into_iter()
        .flat_map(|fraction| {
            [false, true].map(|past_limit| HistoryPair {
                question: "Q".into(),
                answer: "A".into(),
                past_limit,
                evidence_fraction: fraction,
            })
        })
        .collect();
    let pages = [-1., 0., 0.7, 1., 1.5, 2., 3., 2., 4.];
    let mut catalogs = vec![];
    for n in 0..=4 {
        for mask in 0..(1 << n) {
            let models: Vec<_> = (0..n)
                .map(|i| ModelInfo {
                    id: i.to_string(),
                    label: "test".into(),
                    supports_vision: mask & (1 << i) != 0,
                    supports_thinking_depth: false,
                    thinking_levels: vec![],
                    default_thinking_level: None,
                    tier_note: None,
                })
                .collect();
            catalogs.push(models);
        }
    }
    let script = r#"
        import * as c from './packages/core/companion-contract.ts';
        const {cases,history,pages,catalogs} = JSON.parse(process.argv[1]);
        console.log(JSON.stringify([
          cases.map(c.detectSpoilerDirective),
          ['through_here','spoilers_allowed'].map(scope => [
            cases.map(q => c.resolveTurnScope(scope,q)),
            c.filterSafeHistory(history,scope,0.5),
            c.validateSafePageCitations(pages,2,scope)
          ]),
          catalogs.map(ms => ['0','1','2','3','?'].map(id=>c.defaultFriendsModel(ms,id)))
        ]))"#;
    let input =
        json!({"cases":cases.as_slice(),"history":history,"pages":pages,"catalogs":catalogs});
    let out = Command::new("node")
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.."))
        .args([
            "--experimental-strip-types",
            "--no-warnings",
            "--input-type=module",
            "-e",
            script,
            &input.to_string(),
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let expected: Value = serde_json::from_slice(&out.stdout).unwrap();
    let scopes = [SpoilerScope::ThroughHere, SpoilerScope::SpoilersAllowed];
    let actual = json!([
        cases
            .iter()
            .map(|q| detect_spoiler_directive(q))
            .collect::<Vec<_>>(),
        scopes.map(|scope| json!([
            cases
                .iter()
                .map(|q| resolve_turn_scope(scope, q))
                .collect::<Vec<_>>(),
            filter_safe_history(&history, scope, 0.5),
            validate_safe_page_citations(&pages, 2, scope)
        ])),
        catalogs
            .iter()
            .map(|ms| ["0", "1", "2", "3", "?"].map(|id| default_friends_model(ms, id)))
            .collect::<Vec<_>>()
    ]);
    assert_eq!(actual, expected);
}

#[test]
fn every_provider_in_the_reader_contract_round_trips() {
    use readwan_companion::ProviderKind;
    let contract = include_str!("../../../../packages/core/companion-contract.ts");
    let (_, kinds) = contract.split_once("type CompanionProviderKind =").unwrap();
    let (kinds, _) = kinds.split_once(';').unwrap();
    let mut names = Vec::new();
    for name in kinds.split('|').map(str::trim).filter(|s| !s.is_empty()) {
        let name = name.trim_matches('\'');
        let kind: ProviderKind = serde_json::from_value(json!(name)).unwrap();
        assert_eq!(json!(kind), name);
        assert_eq!(kind.device(), name.starts_with("device_"));
        names.push(name);
    }
    assert_eq!(names.len(), 7);
}
