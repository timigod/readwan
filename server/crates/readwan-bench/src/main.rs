//! Spike 3 benchmark harness. See `bench/rust/run-spike3.sh` for how the pieces fit together.

mod draw;
mod library;
mod load;
mod pages;
mod quality;
mod report;
mod rng;
mod server;

use std::{
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use readwan_core::{PageGeometryManifest, ReadingDirection};

/// Pages the published numbers come from. The detector was tuned on [`TUNING_SEED`] only.
const HELD_OUT_SEED: u64 = 0x5B1C_E300;
const TUNING_SEED: u64 = 1;

fn parallel_map<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let next = AtomicUsize::new(0);
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get()).min(8);
    let mut done: Vec<(usize, R)> = std::thread::scope(|s| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                s.spawn(|| {
                    let mut out = Vec::new();
                    loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        let Some(item) = items.get(i) else { return out };
                        out.push((i, work(item)));
                    }
                })
            })
            .collect();
        workers.into_iter().flat_map(|w| w.join().expect("worker finished")).collect()
    });
    done.sort_by_key(|(i, _)| *i);
    done.into_iter().map(|(_, r)| r).collect()
}

/// Shared by the server and load processes, unlike `Instant`.
fn monotonic_ns() -> u64 {
    let t = rustix::time::clock_gettime(rustix::time::ClockId::Monotonic);
    t.tv_sec as u64 * 1_000_000_000 + t.tv_nsec as u64
}

const USAGE: &str = "usage: readwan-bench <command>
  corpus <root>                          build the 1,000-file library
  serve <root> <database> <port-file>    run the server under test
  load <label> <root> <port-file> <out> [seconds]
                                         measure a running server, then stop it; without a time,
                                         run until the scan ends and then check re-importing
  panels <out> | panels tuning           score the detector on the held-out or tuning pages
  report <out> <panels> <load>...        check invariants and write the scorecard report
  timing                                 time each step of page analysis
  dump <dir> <seed> <first> <count>      write annotated corpus pages to look at
  look <dir> <ltr|rtl> <image>...        write annotated copies of your own pages";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let write = |path: &str, value: serde_json::Value| {
        std::fs::write(path, format!("{value:#}\n")).expect("write output file");
    };
    match args[..] {
        ["corpus", root] => {
            let expected = library::build(Path::new(root), HELD_OUT_SEED).expect("build corpus");
            println!("Corpus ready: {expected:?}");
        }
        ["serve", root, database, port_file] => {
            server::run(Path::new(root), Path::new(database), Path::new(port_file));
        }
        ["load", label, root, port_file, out, ref seconds @ ..] if seconds.len() < 2 => {
            let window = seconds.first().map(|s| Duration::from_secs(s.parse().expect("seconds")));
            let expected = library::build(Path::new(root), HELD_OUT_SEED).expect("read corpus");
            let result = load::run(label, Path::new(port_file), &expected, window);
            write(out, serde_json::json!({ "expected": expected, "result": result }));
        }
        ["panels", "tuning"] => quality::evaluate(TUNING_SEED).print(),
        ["panels", out] => {
            let quality = quality::evaluate(HELD_OUT_SEED);
            quality.print();
            write(out, serde_json::to_value(quality).expect("serialise"));
        }
        ["report", out, panels, ref loads @ ..] if !loads.is_empty() => {
            std::process::exit(if report::write(out, panels, loads) { 0 } else { 1 });
        }
        ["timing"] => quality::print_timing(),
        ["dump", dir, seed, first, count] => {
            let number = |text: &str| text.parse::<u64>().expect("a number");
            dump(dir, number(seed), number(first) as usize, number(count) as usize);
        }
        ["look", dir, direction, ref files @ ..] => {
            let direction = if direction == "rtl" { ReadingDirection::Rtl } else { ReadingDirection::Ltr };
            for file in files {
                let name = Path::new(file).file_stem().unwrap_or_default().to_string_lossy();
                annotate(dir, &name, &std::fs::read(file).expect("read image"), direction, |_| "page");
            }
        }
        _ => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    }
}

/// Write annotated pages for looking at.
fn dump(dir: &str, seed: u64, first: usize, count: usize) {
    let ids = quality::page_ids();
    parallel_map(&ids[first..first + count], |&(class, i)| {
        let page = pages::labelled_page(seed, class, i);
        let verdict = |m: &PageGeometryManifest| if quality::is_exact(m, &page.panels) { "ok" } else { "BAD" };
        annotate(dir, &format!("{class:?}-{i:03}-{}", page.kind), &page.bytes, page.direction, verdict);
    });
}

/// Save a small copy with detected panels outlined and numbered by strokes, scores in the name.
fn annotate(
    dir: &str,
    name: &str,
    bytes: &[u8],
    direction: ReadingDirection,
    verdict: impl Fn(&PageGeometryManifest) -> &'static str,
) {
    std::fs::create_dir_all(dir).expect("create folder");
    let (m, _) = quality::analyse(bytes, direction);
    let mut canvas = draw::Canvas { img: image::load_from_memory(bytes).expect("readable image").into_rgb8() };
    let (w, h) = (m.width as f32, m.height as f32);
    for (k, p) in m.panels.iter().enumerate() {
        let b = draw::Box2::new(p.rect.x * w, p.rect.y * h, p.rect.w * w, p.rect.h * h);
        canvas.frame(&b.into(), w / 150.0, [255, (k * 40).min(255) as u8, 0]);
        for n in 0..=k {
            canvas.rect(draw::Box2::new(b.x + w / 60.0 * (1.0 + n as f32), b.y + w / 60.0, w / 85.0, w / 30.0), [255, 0, 0]);
        }
    }
    let weakest = m.panels.iter().map(|p| p.confidence).fold(1.0, f32::min);
    let file = format!("{name}-{}-o{:.2}-p{weakest:.2}.jpg", verdict(&m), m.order_confidence);
    let small = image::imageops::thumbnail(&canvas.img, 400, (400.0 * h / w) as u32);
    small.save(Path::new(dir).join(file)).expect("save page");
}
