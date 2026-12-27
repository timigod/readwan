use super::*;

const LTR: ReadingDirection = ReadingDirection::Ltr;
const RTL: ReadingDirection = ReadingDirection::Rtl;

fn r(x0: usize, y0: usize, x1: usize, y1: usize) -> Rect {
    Rect::new(x0, y0, x1, y1)
}

/// White page with black-framed panels, white inside.
fn page(w: u32, h: u32, frames: &[Rect]) -> Vec<u8> {
    let mut px = vec![255u8; (w * h) as usize];
    for f in frames {
        fill(&mut px, w, f, 0);
        fill(&mut px, w, &r(f.x0 + 3, f.y0 + 3, f.x1 - 3, f.y1 - 3), 255);
        // Something drawn inside, so a panel is not just an outline.
        let (cx, cy) = ((f.x0 + f.x1) / 2, (f.y0 + f.y1) / 2);
        fill(&mut px, w, &r(cx - 15, cy - 15, cx + 15, cy + 15), 90);
    }
    px
}

fn fill(px: &mut [u8], w: u32, f: &Rect, v: u8) {
    for y in f.y0..f.y1 {
        px[y * w as usize + f.x0..y * w as usize + f.x1].fill(v);
    }
}

fn detect(w: u32, h: u32, px: Vec<u8>, direction: ReadingDirection) -> PageGeometryManifest {
    let ctx = PageContext {
        page_index: 3,
        width: w * 2,
        height: h * 2,
        is_greyscale: true,
        is_spread: false,
        crop_rect: None,
        direction,
    };
    detect_page(&LumaImage::new(w, h, px).unwrap(), &ctx)
}

fn assert_panels(m: &PageGeometryManifest, w: u32, h: u32, expected: &[Rect]) {
    assert_eq!(m.panels.len(), expected.len(), "{:?}", m.panels);
    for (p, e) in m.panels.iter().zip(expected) {
        let got = [p.rect.x * w as f32, p.rect.y * h as f32, p.rect.w * w as f32, p.rect.h * h as f32];
        let want = [e.x0 as f32, e.y0 as f32, e.w() as f32, e.h() as f32];
        for (g, w) in got.iter().zip(want) {
            assert!((g - w).abs() < 1.5, "panel {} is {got:?}, expected {want:?}", p.id);
        }
    }
}

const GRID: [Rect; 4] = [
    Rect { x0: 40, y0: 40, x1: 290, y1: 440 },
    Rect { x0: 310, y0: 40, x1: 560, y1: 440 },
    Rect { x0: 40, y0: 460, x1: 290, y1: 860 },
    Rect { x0: 310, y0: 460, x1: 560, y1: 860 },
];

#[test]
fn white_panels_in_a_grid_read_by_direction_and_auto_activate() {
    let ltr = detect(600, 900, page(600, 900, &GRID), LTR);
    assert_panels(&ltr, 600, 900, &GRID);
    assert!(ltr.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
    assert_eq!(ltr.reading_order, ["p0", "p1", "p2", "p3"]);
    assert_eq!((ltr.page_index, ltr.width, ltr.height), (3, 1200, 1800));

    let rtl = detect(600, 900, page(600, 900, &GRID), RTL);
    assert_panels(&rtl, 600, 900, &[GRID[1], GRID[0], GRID[3], GRID[2]]);
    assert!(rtl.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
}

#[test]
fn black_gutters_work_like_white_ones() {
    let inverted = page(600, 900, &GRID).iter().map(|v| 255 - v).collect();
    let m = detect(600, 900, inverted, LTR);
    assert_panels(&m, 600, 900, &GRID);
    assert!(m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
}

#[test]
fn a_balloon_across_a_gutter_does_not_merge_panels() {
    let mut px = page(600, 900, &GRID);
    fill(&mut px, 600, &r(120, 400, 180, 500), 30);
    let m = detect(600, 900, px, LTR);
    assert_panels(&m, 600, 900, &GRID);
    assert!(m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
}

#[test]
fn a_tall_panel_is_not_cut_where_its_neighbours_gutter_ends() {
    let tall = r(40, 40, 160, 860);
    let mut px = page(600, 900, &[tall, r(180, 40, 560, 440), r(180, 460, 560, 860)]);
    // Close the straight cut between the columns, so only the crossing check protects the panel.
    fill(&mut px, 600, &r(150, 200, 200, 240), 30);
    let m = detect(600, 900, px, LTR);
    assert_panels(&m, 600, 900, &[tall, r(180, 40, 560, 440), r(180, 460, 560, 860)]);
}

#[test]
fn panels_joined_by_a_balloon_are_doubted() {
    // Slanted gutter, bridged in the middle: one connected shape with a full outer frame.
    let mut px = page(600, 900, &[r(40, 40, 560, 860)]);
    for x in 40..560usize {
        let y = 400 + x / 6;
        fill(&mut px, 600, &r(x, y, x + 1, y + 26), 0);
        fill(&mut px, 600, &r(x, y + 3, x + 1, y + 23), 255);
    }
    fill(&mut px, 600, &r(260, 420, 330, 500), 30);
    let m = detect(600, 900, px, LTR);
    assert!(m.panels.iter().any(|p| p.confidence < 0.5), "{m:?}");
}

#[test]
fn an_inset_is_read_after_the_panel_that_holds_it() {
    let host = r(40, 40, 560, 500);
    let below = r(40, 520, 560, 860);
    let inset = r(330, 60, 540, 220);
    let mut px = page(600, 900, &[below]);
    fill(&mut px, 600, &host, 120);
    fill(&mut px, 600, &r(inset.x0 - 8, inset.y0 - 8, inset.x1 + 8, inset.y1 + 8), 255);
    fill(&mut px, 600, &inset, 60);
    let m = detect(600, 900, px, LTR);
    assert_panels(&m, 600, 900, &[host, inset, below]);
    assert!(m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
}

#[test]
fn pages_without_clear_panels_never_auto_activate() {
    let falls_back = |px: Vec<u8>, why: &str| {
        let m = detect(600, 900, px, LTR);
        assert!(!m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE), "{why}: {m:?}");
    };
    falls_back(vec![255; 540_000], "blank page");
    falls_back(page(600, 900, &[r(40, 40, 560, 860)]), "single panel");
    falls_back((0..540_000).map(|i| (i % 251) as u8).collect(), "full-bleed art has no paper colour");

    let mut borderless = vec![255; 540_000];
    for (x, y) in [(60, 60), (330, 90), (100, 480), (350, 520)] {
        for step in 0..150 {
            fill(&mut borderless, 600, &r(x + step / 2, y + step, x + 60 + step, y + step + 1), 40);
        }
    }
    falls_back(borderless, "borderless figures");

    let mut lettering = page(600, 900, &GRID[2..]);
    for line in 0..6 {
        for word in 0..8 {
            fill(&mut lettering, 600, &r(80 + word * 55, 120 + line * 40, 120 + word * 55, 135 + line * 40), 0);
        }
    }
    falls_back(lettering, "lettering outside every panel");
}

#[test]
fn margin_page_numbers_are_ignored() {
    let mut px = page(600, 900, &GRID);
    fill(&mut px, 600, &r(290, 875, 310, 888), 0);
    let m = detect(600, 900, px, LTR);
    assert_panels(&m, 600, 900, &GRID);
    assert!(m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE));
}

#[test]
fn tall_panel_reads_before_the_stack_beside_it() {
    let frames = [r(0, 0, 100, 300), r(110, 0, 210, 140), r(110, 150, 210, 300)];
    assert_eq!(solve_order(&frames, LTR), OrderSolution { order: vec![0, 1, 2], confidence: 1.0 });
    // Right to left the stack comes first.
    assert_eq!(solve_order(&frames, RTL), OrderSolution { order: vec![1, 2, 0], confidence: 1.0 });
    assert_eq!(solve_order(&frames, ReadingDirection::VerticalRl).order, [1, 2, 0]);
}

#[test]
fn doubtful_layouts_lose_order_confidence() {
    let pinwheel =
        [r(0, 0, 200, 100), r(210, 0, 300, 200), r(100, 210, 300, 300), r(0, 110, 90, 300), r(100, 110, 200, 200)];
    assert!(solve_order(&pinwheel, LTR).confidence <= 0.3);

    // Second row starts slightly before the first row's neighbour ends: rows or columns?
    let staggered = [r(0, 0, 100, 100), r(110, 0, 210, 140), r(0, 110, 100, 260), r(110, 150, 210, 260)];
    assert!(solve_order(&staggered, LTR).confidence < 0.5);

    let strips = |column_gutter: usize| {
        let x = 200 + column_gutter;
        [r(0, 0, 200, 100), r(x, 0, x + 200, 100), r(0, 110, 200, 210), r(x, 110, x + 200, 210)]
    };
    assert_eq!(solve_order(&strips(10), LTR), OrderSolution { order: vec![0, 1, 2, 3], confidence: 1.0 });
    assert_eq!(solve_order(&strips(20), LTR).confidence, 0.0, "wide middle gutter suggests strips");
}

#[test]
fn several_insets_follow_reading_direction() {
    let frames = [r(0, 0, 300, 300), r(20, 20, 80, 80), r(200, 20, 280, 80), r(0, 310, 300, 400)];
    assert_eq!(solve_order(&frames, LTR), OrderSolution { order: vec![0, 1, 2, 3], confidence: 1.0 });
    assert_eq!(solve_order(&frames, RTL), OrderSolution { order: vec![0, 2, 1, 3], confidence: 1.0 });
}

#[test]
fn overlapping_frames_are_kept_but_not_trusted() {
    let twins = [r(0, 0, 100, 100), r(0, 0, 100, 100)];
    let solution = solve_order(&twins, LTR);
    assert_eq!((solution.order.len(), solution.confidence), (2, 0.0));
    let half_covered = [r(0, 0, 200, 200), r(100, 100, 250, 250)];
    assert_eq!(solve_order(&half_covered, LTR), OrderSolution { order: vec![0, 1], confidence: 0.0 });
}

#[test]
fn overlap_thresholds_decide_row_or_column() {
    // Pairs that no straight line separates are capped at 0.3; 0.0 means the boxes contradict.
    let solve = |b: Rect, direction| solve_order(&[r(0, 0, 100, 100), b], direction);
    assert_eq!(solve(r(80, 70, 180, 170), LTR).confidence, 0.3, "a fifth across is still beside");
    assert_eq!(solve(r(79, 70, 179, 170), LTR).confidence, 0.0, "more than a fifth both ways");
    assert_eq!(solve(r(50, 80, 150, 180), LTR).confidence, 0.3, "a fifth down is still below");
    assert_eq!(solve(r(90, 50, 190, 150), LTR).confidence, 0.3);
    // Exactly on the row threshold the higher panel goes first, with no confidence at all.
    let on_the_line = OrderSolution { order: vec![0, 1], confidence: 0.0 };
    assert_eq!(solve(r(110, 80, 210, 180), RTL), on_the_line);
    assert_eq!(solve(r(110, 60, 210, 160), RTL), OrderSolution { order: vec![1, 0], confidence: 1.0 });
}

#[test]
fn gutters_are_measured_per_gap_and_wherever_the_page_starts() {
    let grid = |col_gutter: usize| -> Vec<Rect> {
        let x = 1200 + col_gutter;
        (0..3).flat_map(|i| [(1000, i), (x, i)]).map(|(x, i)| r(x, 500 + i * 110, x + 200, 600 + i * 110)).collect()
    };
    assert_eq!(solve_order(&grid(10), LTR), OrderSolution { order: vec![0, 1, 2, 3, 4, 5], confidence: 1.0 });
    assert_eq!(solve_order(&grid(17), LTR).confidence, 0.0);
    // Ten pixels of overlap is a real overlap here, however far from the origin.
    assert_eq!(solve_order(&[r(1000, 0, 1100, 100), r(1090, 0, 1190, 100)], LTR).confidence, 0.3);
}

#[test]
fn shrinking_averages_and_never_enlarges() {
    let img = LumaImage::new(4, 2, vec![0, 100, 200, 200, 100, 200, 200, 200]).unwrap();
    assert_eq!(img.shrink_to(2), LumaImage::new(2, 1, vec![100, 200]).unwrap());
    assert_eq!(img.shrink_to(10), img);
    assert!(LumaImage::new(3, 3, vec![0; 8]).is_none());
    assert!(LumaImage::new(0, 3, vec![]).is_none());
}

#[test]
fn slivers_and_tiny_pages_do_not_panic() {
    for (w, h) in [(32, 32), (33, 900), (900, 33), (1, 1), (2, 5000)] {
        for step in [2, 3, 7, 11] {
            let px = (0..w * h).map(|i| if i % step == 0 || i % w == w / 2 { 0 } else { 255 }).collect();
            detect(w, h, px, RTL);
        }
    }
    let mut px = page(600, 900, &GRID);
    fill(&mut px, 600, &r(299, 100, 300, 800), 0);
    fill(&mut px, 600, &r(10, 449, 590, 450), 0);
    detect(600, 900, px, LTR);
}

#[test]
fn one_pixel_rules_on_aged_paper_with_a_title_and_short_final_panel() {
    let (w, h) = (600, 900);
    // Cream paper, framed colour washes, no clean three-pixel gutter.
    let mut px = vec![224; w * h];
    let mut frames = vec![r(4, 4, 596, 147)];
    for (y, end) in [(149, 397), (399, 896)] {
        for (x, right) in [(4, 199), (201, 399), (401, 596)] {
            if y == 399 && x == 401 {
                frames.extend([r(x, y, right, 672), r(x, 674, right, end)]);
            } else {
                frames.push(r(x, y, right, end));
            }
        }
    }
    for frame in &frames {
        fill(&mut px, 600, frame, 55);
        fill(
            &mut px,
            600,
            &r(frame.x0 + 1, frame.y0 + 1, frame.x1 - 1, frame.y1 - 1),
            194,
        );
    }
    let m = detect(600, 900, px.clone(), LTR);
    assert!(m.supports_auto_guided_view(AUTO_GUIDED_MIN_CONFIDENCE), "{m:?}");
    assert_eq!(m.panels.len(), frames.len());
    for (panel, expected) in m.panels.iter().zip(frames) {
        let f = panel.rect;
        assert!(f.is_valid());
        assert!(f.x * 600. <= expected.x0 as f32 + 0.001 && f.y * 900. <= expected.y0 as f32 + 0.001);
        assert!(
            (f.x + f.w) * 600. + 0.001 >= expected.x1 as f32 && (f.y + f.h) * 900. + 0.001 >= expected.y1 as f32,
            "{f:?} {expected:?}"
        );
    }
    // Broken column evidence must not be guessed from the other row.
    fill(&mut px, 600, &r(180, 162, 222, 389), 194);
    let image = LumaImage::new(600, 900, px).unwrap();
    assert!(newsprint::detect(&image, LTR).is_none());
}
