use crate::rules::containment::Span;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(i8)]
pub enum Priority {
    High = 1,
    Normal = 0,
    Low = -1,
}

impl Priority {
    pub fn for_request(span: Span, backfill: bool) -> Self {
        if backfill {
            Self::Low
        } else if span.start() <= 1.0 {
            Self::High
        } else {
            Self::Normal
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::UnitKind;
    #[test]
    fn lead_and_rolling_and_bulk() {
        assert_eq!(Priority::for_request(Span::BOOK, false), Priority::High);
        for (n, p) in [
            (0., Priority::High),
            (1., Priority::High),
            (2., Priority::Normal),
        ] {
            let span = Span::one(UnitKind::Volume, n).unwrap();
            assert_eq!(Priority::for_request(span, false), p);
            assert_eq!(Priority::for_request(span, true), Priority::Low);
        }
    }
}
