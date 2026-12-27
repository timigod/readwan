//! Which moves a request may make, and where a restart leaves it.

use crate::types::State;

/// A request interrupted this many times in a row goes to a person. A file that brings the
/// server down must not do it for ever.
pub const MAX_INTERRUPTIONS: i64 = 3;

/// Whether a request in `from` may become `to`.
pub fn allowed(from: State, to: State) -> bool {
    use State::*;
    match from {
        Requested => matches!(to, Approved | Cancelled),
        Approved => matches!(to, Searching | Cancelled),
        Searching => matches!(to, Queued | FailedRetryable | NeedsManual | Cancelled),
        Queued => matches!(to, Downloading | FailedRetryable | NeedsManual | Cancelled),
        Downloading => matches!(to, Verifying | FailedRetryable | NeedsManual | Cancelled),
        Verifying => matches!(
            to,
            Imported | Quarantined | FailedRetryable | NeedsManual | Cancelled
        ),
        // Each of these can look for another copy.
        Quarantined | FailedRetryable | NeedsManual => {
            matches!(to, Searching | NeedsManual | Cancelled) && from != to
        }
        Imported | Cancelled => false,
    }
}

/// Still being worked on or waited for, so a second request for the same thing joins this one.
pub fn is_active(state: State) -> bool {
    !matches!(state, State::Imported | State::Cancelled)
}

/// A worker holds the request right now, so an attempt is open.
pub fn is_in_flight(state: State) -> bool {
    matches!(
        state,
        State::Searching | State::Queued | State::Downloading | State::Verifying
    )
}

/// Where a request goes when the server starts and finds it in `state`. `None` leaves it alone:
/// a transfer client carries on with a queued or running download by itself.
pub fn after_restart(state: State, interruptions: i64) -> Option<State> {
    let resumed = match state {
        // Nothing outside this server has happened yet, so the search starts again.
        State::Searching => State::Approved,
        // The file is here. Going back one step checks it again without fetching it again.
        State::Verifying => State::Downloading,
        _ => return None,
    };
    Some(if interruptions >= MAX_INTERRUPTIONS {
        State::NeedsManual
    } else {
        resumed
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use State::*;

    #[test]
    fn the_whole_matrix() {
        // One row per state, one column per state in the same order.
        let legal = [
            (Requested, vec![Approved, Cancelled]),
            (Approved, vec![Searching, Cancelled]),
            (
                Searching,
                vec![Queued, FailedRetryable, NeedsManual, Cancelled],
            ),
            (
                Queued,
                vec![Downloading, FailedRetryable, NeedsManual, Cancelled],
            ),
            (
                Downloading,
                vec![Verifying, FailedRetryable, NeedsManual, Cancelled],
            ),
            (
                Verifying,
                vec![
                    Imported,
                    Quarantined,
                    FailedRetryable,
                    NeedsManual,
                    Cancelled,
                ],
            ),
            (Imported, vec![]),
            (Quarantined, vec![Searching, NeedsManual, Cancelled]),
            (FailedRetryable, vec![Searching, NeedsManual, Cancelled]),
            (NeedsManual, vec![Searching, Cancelled]),
            (Cancelled, vec![]),
        ];
        assert_eq!(legal.len(), State::ALL.len());
        for (from, targets) in legal {
            for to in State::ALL {
                assert_eq!(
                    allowed(from, *to),
                    targets.contains(to),
                    "{from:?} to {to:?}"
                );
            }
        }
    }

    #[test]
    fn finished_requests_are_not_active() {
        let settled: Vec<_> = State::ALL.iter().filter(|s| !is_active(**s)).collect();
        assert_eq!(settled, [&Imported, &Cancelled]);
        let working: Vec<_> = State::ALL.iter().filter(|s| is_in_flight(**s)).collect();
        assert_eq!(working, [&Searching, &Queued, &Downloading, &Verifying]);
    }

    #[test]
    fn a_restart_moves_only_what_it_interrupted() {
        for state in State::ALL {
            let expected = match state {
                Searching => Some(Approved),
                Verifying => Some(Downloading),
                _ => None,
            };
            assert_eq!(after_restart(*state, 0), expected);
            assert_eq!(after_restart(*state, 2), expected);
            assert_eq!(after_restart(*state, 3), expected.map(|_| NeedsManual));
            assert_eq!(after_restart(*state, 4), expected.map(|_| NeedsManual));
        }
    }
}
