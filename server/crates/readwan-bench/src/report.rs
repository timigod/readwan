//! Turns raw results into the scorecard report, after checking what the scorecard cannot.

use serde_json::{Value, json};

fn read(path: &str) -> Value {
    serde_json::from_str(&std::fs::read_to_string(path).expect("read result")).expect("parse result")
}

fn number(v: &Value, path: &str) -> f64 {
    v.pointer(path).and_then(Value::as_f64).unwrap_or_else(|| panic!("{path} is missing"))
}

/// The scorecard defines its latency limits under a two-CPU cap, so those come from the capped run.
/// Memory and access metrics take the worst value across all runs. Returns whether every
/// invariant held.
pub fn write(out: &str, panels: &str, loads: &[&str]) -> bool {
    let quality = read(panels);
    let loads: Vec<Value> = loads.iter().map(|p| read(p)).collect();
    let mut problems = Vec::new();
    let mut finished = 0;

    for load in &loads {
        let (expected, r) = (&load["expected"], &load["result"]);
        let label = r["label"].as_str().unwrap_or("?");
        let mut check = |what: &str, holds: bool| {
            if !holds {
                problems.push(format!("{label}: {what}"));
            }
        };
        let e = |key: &str| number(expected, &format!("/{key}"));
        let n = |path: &str| number(r, path);
        // Every refusal must be a file made to be refused, and every such file must be refused.
        let refused = |scan: &Value| -> (f64, f64) {
            let kinds = scan["refused"].as_object().expect("refusals by kind");
            let count = |bad: bool| {
                kinds.iter().filter(|(k, _)| k.starts_with("bad-") == bad).map(|(_, v)| number(v, "/0")).sum()
            };
            (count(true), count(false))
        };
        check("a good file was refused", refused(&r["scan"]).1 == 0.0);
        check("the scan imported too little to count as load", n("/scan/added") >= 20.0);
        check("the device limit was exceeded", n("/deviceLimitViolations") == 0.0);
        check("revocation was not exercised", n("/revocation/allowedBefore") > 0.0 && n("/revocation/refusedAfter") > 0.0);
        if r["scanFinished"] == true {
            finished += 1;
            let i = &r["integrity"];
            check("wrong number of editions", number(i, "/editions") == e("editions"));
            check("duplicate editions", number(i, "/duplicateEditions") == 0.0);
            check("a rescan added editions", number(i, "/rescanUnchanged/added") + number(i, "/rescanOtherPath/added") == 0.0);
            for scan in [&r["scan"], &i["rescanUnchanged"], &i["rescanOtherPath"]] {
                check("malformed files not all refused, or good ones were", refused(scan) == (e("malformed"), 0.0));
            }
        }
        println!(
            "{label} ({} CPUs, SQLite {}): stored {:.1} ms, deflated {:.1} ms, progress {:.1} ms (p95, {} samples each; bare thread wake-up {:.1} ms), peak {:.0} MiB, {} files imported in {:.0} s, revocation {} refused / {} leaked",
            r["serverCpus"], r["sqliteVersion"].as_str().unwrap_or("?"),
            number(r, "/stored/p95Ms"), number(r, "/deflated/p95Ms"), number(r, "/progress/p95Ms"),
            r["stored"]["samples"], number(r, "/wakeDelayP95Ms"), number(r, "/peakRssMib"), r["scan"]["added"], number(r, "/scan/seconds"),
            r["revocation"]["refusedAfter"], r["revocation"]["unauthorizedAfter"],
        );
    }

    if finished == 0 {
        problems.push("no run finished the scan, so re-importing was never checked".to_owned());
    }

    let capped = loads.iter().find(|l| l["result"]["serverCpus"] == 2).map(|l| &l["result"]);
    let capped = capped.expect("one load run is held to two CPUs");
    let worst = |path: &str| loads.iter().map(|l| number(&l["result"], path)).fold(0.0, f64::max);
    let metrics = json!({
        "rust.storedZipFirstByteP95Ms": number(capped, "/stored/p95Ms"),
        "rust.deflatedZipFirstByteP95Ms": number(capped, "/deflated/p95Ms"),
        "rust.progressWriteDuringScanP95Ms": number(capped, "/progress/p95Ms"),
        "rust.peakRssMiB": worst("/peakRssMib"),
        "panels.cropInkClipRate": number(&quality, "/cropInkClipRate"),
        "panels.guidedViewOrderExactness": number(&quality, "/guidedViewOrderExactness"),
        "panels.guidedViewGridCoverage": number(&quality, "/guidedViewGridCoverage"),
        "security.postRevocationUnauthorized": worst("/revocation/unauthorizedAfter"),
    });
    std::fs::write(out, format!("{metrics:#}\n")).expect("write report");
    println!("{metrics:#}");
    for problem in &problems {
        eprintln!("INVARIANT BROKEN: {problem}");
    }
    problems.is_empty()
}
