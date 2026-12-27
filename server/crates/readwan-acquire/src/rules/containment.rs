//! Which editions hold which parts of a series.
//!
//! An omnibus of volumes 1 to 3 is volumes 1, 2 and 3. A tankobon that says it collects chapters
//! 1 to 8 is those chapters as well as its own volume. Everything that asks "do we have this?"
//! or "what comes next?" asks here.

use serde::{Deserialize, Serialize};

use crate::types::UnitKind;

/// A run of units of one kind, both ends included. Bonus chapters sit between whole numbers
/// (10.5), and a run that passes over one contains it.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(try_from = "RawSpan")]
pub struct Span {
    kind: UnitKind,
    start: f64,
    end: f64,
}

#[derive(Deserialize)]
struct RawSpan {
    kind: UnitKind,
    start: f64,
    end: f64,
}

impl TryFrom<RawSpan> for Span {
    type Error = &'static str;

    fn try_from(raw: RawSpan) -> Result<Self, Self::Error> {
        Self::new(raw.kind, raw.start, raw.end).ok_or("a span needs two ordered, positive numbers")
    }
}

impl Span {
    /// `None` when the numbers cannot be a run: negative, not finite, or the wrong way round.
    /// Numbers are kept to three decimals, so 10.1 from a sum and 10.1 from a file name are equal.
    pub fn new(kind: UnitKind, start: f64, end: f64) -> Option<Self> {
        let [start, end] = [start, end].map(|n| (n * 1000.0).round() / 1000.0);
        (start.is_sign_positive() && end.is_finite() && start <= end).then_some(Self {
            kind,
            start,
            end,
        })
    }

    pub fn one(kind: UnitKind, number: f64) -> Option<Self> {
        Self::new(kind, number, number)
    }

    /// A book that stands alone.
    pub const BOOK: Self = Self {
        kind: UnitKind::Book,
        start: 1.0,
        end: 1.0,
    };

    pub const fn kind(&self) -> UnitKind {
        self.kind
    }

    pub const fn start(&self) -> f64 {
        self.start
    }

    pub const fn end(&self) -> f64 {
        self.end
    }

    pub fn has(&self, kind: UnitKind, number: f64) -> bool {
        self.kind == kind && self.start <= number && number <= self.end
    }

    /// Whole units inside, so 1 to 8 is eight and a lone 10.5 is none.
    pub fn whole_units(&self) -> f64 {
        (self.end.floor() - self.start.ceil() + 1.0).max(0.0)
    }
}

/// The first unit of `start..=end` that nothing in `held` contains. The units asked about are
/// `start`, every whole number after it, and `end`: a bonus chapter in the middle is only
/// missed when it is asked for by number.
fn first_gap(kind: UnitKind, start: f64, end: f64, held: &[Span]) -> Option<f64> {
    let mut at = start;
    loop {
        let reach = held
            .iter()
            .filter(|span| span.has(kind, at))
            .map(|span| span.end)
            .reduce(f64::max);
        let Some(reach) = reach else { return Some(at) };
        if reach >= end {
            return None;
        }
        at = (reach.floor() + 1.0).min(end);
    }
}

/// Whether what is held adds up to all of `wanted`, from one edition or from several.
pub fn satisfied(wanted: &Span, held: &[Span]) -> bool {
    first_gap(wanted.kind, wanted.start, wanted.end, held).is_none()
}

/// The first unit at or after `from` that is not held. Holding volumes 1 to 3 gives 4.
pub fn next_missing(kind: UnitKind, from: f64, held: &[Span]) -> f64 {
    first_gap(kind, from, f64::INFINITY, held).unwrap_or(from)
}

/// An edition as the catalogue knows it: the units it is sold as, and the smaller units it says
/// it collects.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Collected {
    pub span: Span,
    pub contents: Vec<Span>,
}

impl Collected {
    /// Everything holding this edition counts as holding.
    pub fn spans(&self) -> impl Iterator<Item = Span> + '_ {
        std::iter::once(self.span).chain(self.contents.iter().copied())
    }
}

/// A place in a series: how far through which unit.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ReadPoint {
    pub kind: UnitKind,
    pub number: f64,
    pub fraction: f64,
}

/// Where a reader stands in `edition` when they reach `at` in another one. The unit and the
/// fraction within it stay true as they are; this gives how far through the new file that is.
/// `None` when the edition does not contain the place.
///
/// The units of an edition are taken as equally long, because page counts are not known before
/// the file is. A bonus chapter counts as the end of the chapter before it.
pub fn carry_progress(at: ReadPoint, edition: &Collected) -> Option<f64> {
    let span = edition.spans().find(|span| span.has(at.kind, at.number))?;
    let units = span.whole_units();
    if units == 0.0 {
        return Some(at.fraction);
    }
    let first = span.start.ceil();
    let within = if at.number.fract() == 0.0 {
        at.fraction
    } else {
        0.0
    };
    let before = (at.number.ceil() - first).min(units);
    Some((before + within) / units)
}

/// The reverse of [`carry_progress`] for the units an edition is sold as: halfway through an
/// omnibus of volumes 1 to 3 is halfway through volume 2.
pub fn locate(span: &Span, fraction: f64) -> ReadPoint {
    let units = span.whole_units();
    if units == 0.0 {
        return ReadPoint {
            kind: span.kind,
            number: span.start,
            fraction,
        };
    }
    let passed = fraction * units;
    let whole = passed.floor().min(units - 1.0);
    ReadPoint {
        kind: span.kind,
        number: span.start.ceil() + whole,
        fraction: passed - whole,
    }
}

/// The collected editions that can replace loose chapters or issues: not held themselves, and
/// every part they say they collect is.
pub fn upgrades<'a>(
    editions: &'a [Collected],
    held: &'a [Span],
) -> impl Iterator<Item = &'a Collected> {
    editions.iter().filter(|edition| {
        !satisfied(&edition.span, held)
            && !edition.contents.is_empty()
            && edition.contents.iter().all(|part| satisfied(part, held))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use UnitKind::*;

    fn span(kind: UnitKind, start: f64, end: f64) -> Span {
        Span::new(kind, start, end).unwrap()
    }

    fn at(kind: UnitKind, number: f64, fraction: f64) -> ReadPoint {
        ReadPoint {
            kind,
            number,
            fraction,
        }
    }

    #[test]
    fn a_span_is_two_ordered_positive_numbers() {
        for (start, end) in [
            (2.0, 1.0),
            (-1.0, 1.0),
            (-0.0, 1.0),
            (f64::NAN, 1.0),
            (1.0, f64::NAN),
            (1.0, f64::INFINITY),
            (f64::INFINITY, f64::INFINITY),
        ] {
            assert_eq!(Span::new(Volume, start, end), None, "{start}..={end}");
        }
        let prologue = span(Chapter, 0.0, 0.0);
        assert_eq!(
            (prologue.kind(), prologue.start(), prologue.end()),
            (Chapter, 0.0, 0.0)
        );
        assert_eq!(span(Volume, 1.0, 3.0).start(), 1.0);
        assert_eq!(span(Volume, 1.0, 3.0).end(), 3.0);
        assert_eq!(Span::one(Issue, 7.0), Some(span(Issue, 7.0, 7.0)));
        assert_eq!(Span::BOOK, span(Book, 1.0, 1.0));
        // Sums that miss 10.3 by a rounding error still mean chapter 10.3.
        assert_eq!(
            Span::one(Chapter, 10.1 + 0.2).unwrap().start().to_bits(),
            10.3_f64.to_bits()
        );
    }

    #[test]
    fn json_cannot_make_an_impossible_span() {
        let text = serde_json::to_string(&span(Volume, 1.0, 3.0)).unwrap();
        assert_eq!(
            serde_json::from_str::<Span>(&text).unwrap(),
            span(Volume, 1.0, 3.0)
        );
        assert!(serde_json::from_str::<Span>(r#"{"kind":"volume","start":3,"end":1}"#).is_err());
    }

    #[test]
    fn an_omnibus_is_each_of_its_volumes() {
        let deluxe = [span(Volume, 1.0, 3.0)];
        for volume in [1.0, 2.0, 3.0] {
            assert!(satisfied(&Span::one(Volume, volume).unwrap(), &deluxe));
        }
        assert!(!satisfied(&Span::one(Volume, 4.0).unwrap(), &deluxe));
        assert!(!satisfied(&Span::one(Chapter, 2.0).unwrap(), &deluxe));
        assert_eq!(next_missing(Volume, 1.0, &deluxe), 4.0);
        assert_eq!(next_missing(Chapter, 1.0, &deluxe), 1.0);
        assert_eq!(next_missing(Volume, 9.0, &deluxe), 9.0);
    }

    #[test]
    fn collections_satisfy_their_chapters_and_issues() {
        assert!(satisfied(
            &span(Chapter, 1.0, 8.0),
            &[span(Chapter, 1.0, 8.0)]
        ));
        assert!(satisfied(&span(Issue, 2.0, 5.0), &[span(Issue, 1.0, 6.0)]));
        assert!(!satisfied(&span(Issue, 2.0, 7.0), &[span(Issue, 1.0, 6.0)]));
    }

    #[test]
    fn several_editions_add_up() {
        let singles = [
            span(Volume, 3.0, 3.0),
            span(Volume, 1.0, 1.0),
            span(Volume, 2.0, 2.0),
        ];
        assert!(satisfied(&span(Volume, 1.0, 3.0), &singles));
        assert_eq!(next_missing(Volume, 1.0, &singles), 4.0);
        // A hole in the middle is found even though both ends are held.
        let holed = [span(Volume, 1.0, 2.0), span(Volume, 4.0, 6.0)];
        assert!(!satisfied(&span(Volume, 1.0, 6.0), &holed));
        assert_eq!(next_missing(Volume, 1.0, &holed), 3.0);
        assert_eq!(next_missing(Volume, 4.0, &holed), 7.0);
        // Overlaps are no trouble, and the longest one counts.
        let overlapping = [
            span(Volume, 1.0, 5.0),
            span(Volume, 1.0, 2.0),
            span(Volume, 4.0, 8.0),
        ];
        assert!(satisfied(&span(Volume, 1.0, 8.0), &overlapping));
        assert_eq!(next_missing(Volume, 1.0, &overlapping), 9.0);
    }

    #[test]
    fn bonus_chapters_are_only_missed_when_asked_for() {
        let singles = [span(Chapter, 10.0, 10.0), span(Chapter, 11.0, 11.0)];
        assert!(satisfied(&span(Chapter, 10.0, 11.0), &singles));
        assert!(!satisfied(&Span::one(Chapter, 10.5).unwrap(), &singles));
        assert!(satisfied(
            &Span::one(Chapter, 10.5).unwrap(),
            &[span(Chapter, 10.0, 11.0)]
        ));
        // 1 to 8.5 names the bonus chapter as its end.
        assert!(!satisfied(
            &span(Chapter, 1.0, 8.5),
            &[span(Chapter, 1.0, 8.0)]
        ));
        assert!(satisfied(
            &span(Chapter, 1.0, 8.5),
            &[span(Chapter, 1.0, 8.0), span(Chapter, 8.5, 8.5)]
        ));
        assert_eq!(next_missing(Chapter, 1.0, &[span(Chapter, 1.0, 8.5)]), 9.0);
    }

    #[test]
    fn whole_units_leave_out_bonus_chapters() {
        assert_eq!(span(Chapter, 1.0, 8.0).whole_units(), 8.0);
        assert_eq!(span(Chapter, 0.5, 8.5).whole_units(), 8.0);
        assert_eq!(span(Chapter, 10.5, 10.5).whole_units(), 0.0);
        assert_eq!(span(Chapter, 10.2, 10.8).whole_units(), 0.0);
    }

    fn tankobon() -> Collected {
        Collected {
            span: span(Volume, 1.0, 1.0),
            contents: vec![span(Chapter, 1.0, 8.0)],
        }
    }

    #[test]
    fn a_reader_keeps_their_place_when_chapters_become_a_volume() {
        let volume = tankobon();
        assert_eq!(
            volume.spans().collect::<Vec<_>>(),
            [span(Volume, 1.0, 1.0), span(Chapter, 1.0, 8.0)]
        );
        assert_eq!(carry_progress(at(Chapter, 1.0, 0.0), &volume), Some(0.0));
        assert_eq!(
            carry_progress(at(Chapter, 5.0, 0.5), &volume),
            Some(4.5 / 8.0)
        );
        assert_eq!(carry_progress(at(Chapter, 8.0, 1.0), &volume), Some(1.0));
        // The bonus chapter follows chapter 5 and never runs past the start of 6.
        assert_eq!(
            carry_progress(at(Chapter, 5.5, 0.9), &volume),
            Some(5.0 / 8.0)
        );
        assert_eq!(carry_progress(at(Chapter, 9.0, 0.1), &volume), None);
        assert_eq!(carry_progress(at(Issue, 5.0, 0.5), &volume), None);
        // The same volume in another edition keeps its fraction exactly.
        assert_eq!(carry_progress(at(Volume, 1.0, 0.37), &volume), Some(0.37));
    }

    #[test]
    fn progress_carries_into_ranges_that_start_or_end_on_a_bonus_chapter() {
        let odd = |start, end| Collected {
            span: span(Chapter, start, end),
            contents: vec![],
        };
        assert_eq!(
            carry_progress(at(Chapter, 10.5, 0.4), &odd(10.5, 10.5)),
            Some(0.4)
        );
        assert_eq!(
            carry_progress(at(Chapter, 0.5, 0.4), &odd(0.5, 4.0)),
            Some(0.0)
        );
        assert_eq!(
            carry_progress(at(Chapter, 8.5, 0.4), &odd(1.0, 8.5)),
            Some(1.0)
        );
        assert_eq!(
            carry_progress(at(Chapter, 3.0, 0.0), &odd(2.0, 5.0)),
            Some(0.25)
        );
    }

    #[test]
    fn a_fraction_of_an_omnibus_is_a_place_in_one_volume() {
        let deluxe = span(Volume, 4.0, 6.0);
        assert_eq!(locate(&deluxe, 0.0), at(Volume, 4.0, 0.0));
        assert_eq!(locate(&deluxe, 0.5), at(Volume, 5.0, 0.5));
        assert_eq!(locate(&deluxe, 1.0), at(Volume, 6.0, 1.0));
        assert_eq!(locate(&span(Volume, 1.0, 1.0), 0.6), at(Volume, 1.0, 0.6));
        assert_eq!(
            locate(&span(Chapter, 10.5, 10.5), 0.3),
            at(Chapter, 10.5, 0.3)
        );
        assert_eq!(
            locate(&span(Chapter, 0.5, 2.0), 0.75),
            at(Chapter, 2.0, 0.5)
        );
        for fraction in [0.0, 0.25, 0.6, 1.0] {
            let edition = Collected {
                span: deluxe,
                contents: vec![],
            };
            let back = carry_progress(locate(&deluxe, fraction), &edition).unwrap();
            assert!((back - fraction).abs() < 1e-12);
        }
    }

    #[test]
    fn a_volume_replaces_chapters_only_when_all_of_them_are_held() {
        let editions = [
            tankobon(),
            Collected {
                span: span(Volume, 2.0, 2.0),
                contents: vec![span(Chapter, 9.0, 17.0)],
            },
            Collected {
                span: span(Volume, 3.0, 3.0),
                contents: vec![],
            },
        ];
        let ready = |held: &[Span]| {
            upgrades(&editions, held)
                .map(|e| e.span.start)
                .collect::<Vec<_>>()
        };
        assert_eq!(ready(&[span(Chapter, 1.0, 8.0)]), [1.0]);
        assert_eq!(ready(&[span(Chapter, 1.0, 7.0)]), [0.0; 0]);
        assert_eq!(ready(&[span(Chapter, 1.0, 20.0)]), [1.0, 2.0]);
        assert_eq!(
            ready(&[span(Chapter, 1.0, 20.0), span(Volume, 1.0, 1.0)]),
            [2.0]
        );
    }
}
