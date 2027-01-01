//! What to fetch next for someone who follows a series.
//!
//! Someone starting an eighty-volume run gets volume 1, and volume 2 when they are well into
//! it. The planner is asked again after every step of progress and answers with whatever is
//! missing at that moment, so asking twice changes nothing.

use crate::{
    rules::containment::{Collected, ReadPoint, Span, satisfied, upgrades},
    types::{FollowPolicy, UnitKind},
};

/// How far through a unit a reader is when the next one is fetched.
pub const DEFAULT_THRESHOLD: f64 = 0.60;

/// The most one plan asks for. What is left comes with the next plan.
pub const MAX_PER_PLAN: usize = 50;

#[derive(Debug, Clone, Copy)]
pub struct FollowRule {
    pub policy: FollowPolicy,
    /// How many units to keep ready beyond the one being read.
    pub lookahead: u32,
    pub threshold: f64,
    pub upgrade_to_volumes: bool,
    pub paused: bool,
    /// The last unit that was out when the follow began. New releases come after it.
    pub began_after: Option<f64>,
}

/// What is known about the series right now.
#[derive(Debug, Clone, Copy)]
pub struct Series<'a> {
    pub unit: UnitKind,
    /// The highest number that is out, when the catalogue knows it.
    pub latest: Option<f64>,
    /// Explicit catalogue numbers for this unit, independent of library ownership.
    pub numbers: &'a [f64],
    /// Known collected editions, with the chapters or issues they hold.
    pub collected: &'a [Collected],
    /// What the library has.
    pub held: &'a [Span],
    /// What is already asked for and not finished.
    pub active: &'a [Span],
}

impl crate::db::Work {
    pub fn latest_for(&self, unit: UnitKind) -> Option<f64> {
        self.latest_unit.filter(|_| {
            self.default_unit
                .unwrap_or(self.format_family.default_unit())
                == unit
        })
    }
}

/// Sort once per plan. A count-only catalogue can be large, so enumerate it lazily.
fn units(series: &Series) -> impl Iterator<Item = f64> + Clone + use<> {
    let mut numbers = series.numbers.to_vec();
    numbers.sort_by(f64::total_cmp);
    numbers.dedup();
    let count = if numbers.is_empty() {
        series.latest.unwrap_or(1.) as u32
    } else {
        0
    };
    numbers.into_iter().chain((1..=count).map(f64::from))
}

/// Skip neighbouring units already on the shelf. An active request still occupies a slot.
pub fn rolling_start(series: &Series, current: f64) -> f64 {
    units(series)
        .filter(|n| *n > current)
        .take_while(|n| series.held.iter().any(|s| s.has(series.unit, *n)))
        .last()
        .unwrap_or(current)
}

/// The units to ask for now, most useful first. `room` is how many more requests the account
/// may have open. `None` means no limit.
pub fn plan(
    follow: &FollowRule,
    series: &Series,
    reading: Option<ReadPoint>,
    room: Option<u32>,
) -> Vec<Span> {
    if follow.paused {
        return Vec::new();
    }
    let limit = room.map_or(MAX_PER_PLAN, |room| MAX_PER_PLAN.min(room as usize));
    let covered = [series.held, series.active].concat();
    let missing = |units: &mut dyn Iterator<Item = f64>| -> Vec<Span> {
        units
            .filter_map(|number| Span::one(series.unit, number))
            .filter(|unit| !satisfied(unit, &covered))
            .take(limit)
            .collect()
    };
    let ahead = follow.lookahead as usize;
    let place = reading.filter(|at| at.kind == series.unit);
    let known = units(series);
    let mut plan = match (follow.policy, place) {
        // Nothing read yet: only the first one.
        (FollowPolicy::PilotRolling, None) => missing(&mut known.take(1)),
        (FollowPolicy::PilotRolling, Some(at)) if at.fraction >= follow.threshold => {
            missing(&mut known.filter(|n| *n > at.number).take(ahead))
        }
        (FollowPolicy::PilotRolling, Some(_)) => Vec::new(),
        // From where the reader is to the end, then what they skipped.
        (FollowPolicy::AllReleased, _) => {
            let from = place.map_or(0.0, |at| at.number);
            missing(
                &mut known
                    .clone()
                    .filter(|number| *number >= from)
                    .chain(known.filter(|number| *number < from)),
            )
        }
        // New ones as they come out, but no more than the reader keeps up with.
        (FollowPolicy::OngoingOnly, _) => {
            let from = follow
                .began_after
                .into_iter()
                .chain(place.map(|at| at.number))
                .reduce(f64::max);
            match from {
                Some(from) => missing(
                    &mut known
                        .filter(|n| {
                            *n > from && !series.held.iter().any(|s| s.has(series.unit, *n))
                        })
                        .take(ahead),
                ),
                None => Vec::new(),
            }
        }
    };
    if follow.upgrade_to_volumes {
        let ready = upgrades(series.collected, series.held).map(|edition| edition.span);
        plan.extend(ready.filter(|volume| !satisfied(volume, series.active)));
        plan.truncate(limit);
    }
    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use FollowPolicy::*;
    use UnitKind::*;

    const NONE: [f64; 0] = [];
    const FOLLOW: FollowRule = FollowRule {
        policy: PilotRolling,
        lookahead: 1,
        threshold: DEFAULT_THRESHOLD,
        upgrade_to_volumes: false,
        paused: false,
        began_after: None,
    };
    const MANGA: Series = Series {
        unit: Volume,
        latest: Some(42.0),
        numbers: &[],
        collected: &[],
        held: &[],
        active: &[],
    };

    fn span(kind: UnitKind, start: f64, end: f64) -> Span {
        Span::new(kind, start, end).unwrap()
    }

    fn at(number: f64, fraction: f64) -> Option<ReadPoint> {
        Some(ReadPoint {
            kind: Volume,
            number,
            fraction,
        })
    }

    fn numbers(plan: Vec<Span>) -> Vec<f64> {
        assert!(plan.iter().all(|span| span.start() == span.end()));
        plan.iter().map(Span::start).collect()
    }

    fn planned(follow: FollowRule, series: Series, reading: Option<ReadPoint>) -> Vec<f64> {
        numbers(plan(&follow, &series, reading, None))
    }

    #[test]
    fn rolling_from_a_collected_edition_preserves_bonus_chapters_and_active_slots() {
        let series = Series {
            held: &[
                span(Volume, 2., 4.),
                span(Volume, 4.2, 4.2),
                span(Volume, 6., 6.),
            ],
            numbers: &[6., 5., 4.2, 4., 2., 1., 0.5],
            active: &[span(Volume, 5., 5.)],
            ..MANGA
        };
        assert_eq!(rolling_start(&series, 1.), 4.2);
        assert_eq!(rolling_start(&series, 4.2), 4.2);
        assert_eq!(rolling_start(&series, 4.5), 4.5);
        assert_eq!(rolling_start(&series, 5.), 6.);
        assert!(planned(FOLLOW, series, at(4.2, 0.9)).is_empty());
        assert_eq!(
            rolling_start(
                &Series {
                    numbers: &[],
                    ..series
                },
                1.
            ),
            4.
        );
    }

    #[test]
    fn catalogue_numbers_determine_every_policy_even_with_gaps_and_variants() {
        let all = FollowRule {
            policy: AllReleased,
            ..FOLLOW
        };
        let new = FollowRule {
            policy: OngoingOnly,
            ..FOLLOW
        };
        for numbers in [
            &[0.][..],
            &[0., 0.5, 1.],
            &[7., 8., 9.],
            &[2., 3.],
            &[1., 2., 3.],
            &[1., 4., 5.5],
        ] {
            let variants: Vec<_> = numbers.iter().rev().chain(numbers).copied().collect();
            let series = Series {
                numbers: &variants,
                ..MANGA
            };
            assert_eq!(planned(FOLLOW, series, None), numbers[..1]);
            assert_eq!(planned(all, series, None), numbers);
            for (i, &n) in numbers.iter().enumerate() {
                let next: Vec<_> = numbers.get(i + 1).copied().into_iter().collect();
                assert_eq!(planned(FOLLOW, series, at(n, 0.6)), next);
                assert_eq!(
                    planned(
                        FollowRule {
                            began_after: Some(n),
                            ..new
                        },
                        series,
                        None
                    ),
                    next
                );
            }
        }
        let series = Series {
            numbers: &[0., 0.5, 1., 3., 5.],
            held: &[span(Volume, 0., 0.5)],
            active: &[span(Volume, 1., 1.)],
            ..MANGA
        };
        assert_eq!(numbers(plan(&all, &series, None, Some(1))), [3.]);
        assert_eq!(
            planned(
                FollowRule {
                    lookahead: 2,
                    ..FOLLOW
                },
                series,
                at(0.5, 1.)
            ),
            [3.]
        );
        assert_eq!(
            planned(
                FollowRule {
                    began_after: Some(0.),
                    ..new
                },
                Series {
                    active: &[],
                    ..series
                },
                None
            ),
            [1.]
        );
        let single = Series {
            latest: None,
            ..MANGA
        };
        assert_eq!(planned(all, single, None), [1.]);
        assert_eq!(planned(FOLLOW, single, at(1., 1.)), NONE);
        assert_eq!(
            planned(
                all,
                Series {
                    latest: Some(0.5),
                    ..MANGA
                },
                None
            ),
            NONE
        );
    }

    #[test]
    fn a_new_series_starts_with_its_first_volume() {
        assert_eq!(planned(FOLLOW, MANGA, None), [1.0]);
        assert_eq!(
            planned(
                FOLLOW,
                Series {
                    held: &[span(Volume, 1.0, 1.0)],
                    ..MANGA
                },
                None
            ),
            NONE
        );
        assert_eq!(
            planned(
                FOLLOW,
                Series {
                    active: &[span(Volume, 1.0, 1.0)],
                    ..MANGA
                },
                None
            ),
            NONE
        );
        assert_eq!(
            planned(
                FOLLOW,
                Series {
                    latest: Some(0.0),
                    ..MANGA
                },
                None
            ),
            NONE
        );
        assert_eq!(
            planned(
                FOLLOW,
                Series {
                    latest: None,
                    ..MANGA
                },
                None
            ),
            [1.0]
        );
    }

    #[test]
    fn the_next_volume_comes_at_sixty_per_cent() {
        let series = Series {
            held: &[span(Volume, 1.0, 1.0)],
            ..MANGA
        };
        assert_eq!(planned(FOLLOW, series, at(1.0, 0.0)), NONE);
        assert_eq!(planned(FOLLOW, series, at(1.0, 0.59)), NONE);
        assert_eq!(planned(FOLLOW, series, at(1.0, 0.60)), [2.0]);
        assert_eq!(planned(FOLLOW, series, at(1.0, 1.0)), [2.0]);
        assert_eq!(planned(FOLLOW, series, at(1.0, f64::NAN)), NONE);
        let eager = FollowRule {
            threshold: 0.2,
            lookahead: 3,
            ..FOLLOW
        };
        assert_eq!(planned(eager, series, at(1.0, 0.2)), [2.0, 3.0, 4.0]);
        assert_eq!(
            planned(
                FollowRule {
                    lookahead: 0,
                    ..FOLLOW
                },
                series,
                at(1.0, 0.9)
            ),
            NONE
        );
    }

    #[test]
    fn what_is_held_or_on_its_way_is_not_asked_for_again() {
        let deluxe = [span(Volume, 1.0, 3.0)];
        let series = Series {
            held: &deluxe,
            ..MANGA
        };
        assert_eq!(planned(FOLLOW, series, at(1.0, 0.9)), NONE);
        assert_eq!(planned(FOLLOW, series, at(3.0, 0.9)), [4.0]);
        let ahead = FollowRule {
            lookahead: 4,
            ..FOLLOW
        };
        let coming = Series {
            active: &[span(Volume, 5.0, 5.0)],
            ..series
        };
        assert_eq!(planned(ahead, coming, at(3.0, 0.9)), [4.0, 6.0, 7.0]);
    }

    #[test]
    fn nothing_is_asked_for_past_the_end() {
        assert_eq!(planned(FOLLOW, MANGA, at(41.0, 0.9)), [42.0]);
        assert_eq!(planned(FOLLOW, MANGA, at(42.0, 0.9)), NONE);
        assert_eq!(
            planned(
                FOLLOW,
                Series {
                    latest: None,
                    ..MANGA
                },
                at(42.0, 0.9)
            ),
            NONE
        );
    }

    #[test]
    fn a_paused_follow_asks_for_nothing() {
        for policy in FollowPolicy::ALL {
            let follow = FollowRule {
                policy: *policy,
                paused: true,
                began_after: Some(1.0),
                ..FOLLOW
            };
            assert_eq!(planned(follow, MANGA, at(1.0, 1.0)), NONE);
        }
    }

    #[test]
    fn the_cap_limits_a_plan() {
        let all = FollowRule {
            policy: AllReleased,
            ..FOLLOW
        };
        let within = |room| numbers(plan(&all, &MANGA, None, room));
        assert_eq!(within(Some(0)), NONE);
        assert_eq!(within(Some(2)), [1.0, 2.0]);
        assert_eq!(within(None).len(), 42);
        assert_eq!(within(Some(1000)).len(), 42);
        let long = Series {
            latest: Some(400.0),
            ..MANGA
        };
        assert_eq!(planned(all, long, None).len(), MAX_PER_PLAN);
        assert_eq!(
            numbers(plan(&all, &long, None, Some(1000))).len(),
            MAX_PER_PLAN
        );
    }

    #[test]
    fn all_released_goes_on_from_the_reader_and_then_fills_in() {
        let all = FollowRule {
            policy: AllReleased,
            ..FOLLOW
        };
        let series = Series {
            latest: Some(6.0),
            held: &[span(Volume, 4.0, 4.0)],
            ..MANGA
        };
        assert_eq!(planned(all, series, None), [1.0, 2.0, 3.0, 5.0, 6.0]);
        assert_eq!(
            planned(all, series, at(4.0, 0.1)),
            [5.0, 6.0, 1.0, 2.0, 3.0]
        );
        assert_eq!(
            planned(all, series, at(5.0, 0.1)),
            [5.0, 6.0, 1.0, 2.0, 3.0]
        );
        assert_eq!(
            planned(
                all,
                Series {
                    latest: None,
                    ..series
                },
                None
            ),
            [1.]
        );
    }

    #[test]
    fn ongoing_only_takes_what_comes_out_after_the_follow_began() {
        let ongoing = FollowRule {
            policy: OngoingOnly,
            began_after: Some(40.0),
            lookahead: 5,
            ..FOLLOW
        };
        assert_eq!(planned(ongoing, MANGA, None), [41.0, 42.0]);
        assert_eq!(planned(ongoing, MANGA, at(41.0, 0.1)), [42.0]);
        assert_eq!(planned(ongoing, MANGA, at(3.0, 0.1)), [41.0, 42.0]);
        assert_eq!(
            planned(
                FollowRule {
                    lookahead: 1,
                    ..ongoing
                },
                MANGA,
                None
            ),
            [41.0]
        );
        assert_eq!(
            planned(
                ongoing,
                Series {
                    latest: None,
                    ..MANGA
                },
                None
            ),
            NONE
        );
        let unknown = FollowRule {
            began_after: None,
            ..ongoing
        };
        assert_eq!(planned(unknown, MANGA, None), NONE);
        assert_eq!(planned(unknown, MANGA, at(41.0, 0.1)), [42.0]);
    }

    #[test]
    fn bonus_chapters_come_in_their_place() {
        let extras = [2.5, 1., 2., 0.5, 2.5, 3., 4.];
        let series = Series {
            unit: Chapter,
            latest: Some(4.0),
            numbers: &extras,
            ..MANGA
        };
        let all = FollowRule {
            policy: AllReleased,
            ..FOLLOW
        };
        assert_eq!(planned(all, series, None), [0.5, 1.0, 2.0, 2.5, 3.0, 4.0]);
        let reading = |number| {
            Some(ReadPoint {
                kind: Chapter,
                number,
                fraction: 0.9,
            })
        };
        assert_eq!(planned(FOLLOW, series, reading(2.0)), [2.5]);
        assert_eq!(planned(FOLLOW, series, reading(2.5)), [3.0]);
        // Held as part of a run, so there is nothing to ask for.
        let held = Series {
            held: &[span(Chapter, 1.0, 3.0)],
            ..series
        };
        assert_eq!(planned(FOLLOW, held, reading(2.0)), NONE);
    }

    #[test]
    fn progress_in_another_unit_does_not_count() {
        let chapters = Some(ReadPoint {
            kind: Chapter,
            number: 30.0,
            fraction: 0.9,
        });
        assert_eq!(planned(FOLLOW, MANGA, chapters), [1.0]);
    }

    #[test]
    fn finished_volumes_replace_loose_chapters_when_asked() {
        let volume = |n: f64, from, to| Collected {
            span: span(Volume, n, n),
            contents: vec![span(Chapter, from, to)],
        };
        let collected = [
            volume(1.0, 1.0, 8.0),
            volume(2.0, 9.0, 17.0),
            volume(3.0, 18.0, 26.0),
        ];
        let held = [span(Chapter, 1.0, 20.0)];
        let series = Series {
            unit: Chapter,
            latest: Some(21.0),
            collected: &collected,
            held: &held,
            ..MANGA
        };
        let reading = Some(ReadPoint {
            kind: Chapter,
            number: 20.0,
            fraction: 0.9,
        });
        let follow = FollowRule {
            upgrade_to_volumes: true,
            ..FOLLOW
        };
        let next = span(Chapter, 21.0, 21.0);
        let (first, second) = (span(Volume, 1.0, 1.0), span(Volume, 2.0, 2.0));
        assert_eq!(plan(&FOLLOW, &series, reading, None), [next]);
        assert_eq!(plan(&follow, &series, reading, None), [next, first, second]);
        assert_eq!(plan(&follow, &series, reading, Some(2)), [next, first]);
        assert_eq!(
            plan(
                &follow,
                &Series {
                    active: &[first],
                    ..series
                },
                reading,
                None
            ),
            [next, second]
        );
    }
}
