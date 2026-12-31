//! The words the catalogue is written in. Each enum is stored as its snake_case name.

use serde::{Deserialize, Serialize};

macro_rules! names {
    ($(#[$meta:meta])* $name:ident { $($(#[$note:meta])* $variant:ident = $text:literal),+ $(,)? }) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, sqlx::Type)]
        #[serde(rename_all = "snake_case")]
        #[sqlx(rename_all = "snake_case")]
        pub enum $name { $($(#[$note])* $variant),+ }

        impl $name {
            pub const ALL: &'static [Self] = &[$(Self::$variant),+];

            /// The name used in the database and in JSON.
            pub const fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }
        }
    };
}

names!(FormatFamily { Book = "book", Manga = "manga", Webtoon = "webtoon", Comic = "comic" });

names!(WorkStatus {
    Ongoing = "ongoing",
    Completed = "completed",
    Hiatus = "hiatus",
    Unknown = "unknown",
});

names!(Direction { Ltr = "ltr", Rtl = "rtl", Vertical = "vertical" });

names!(
    /// Where a cached catalogue record came from.
    Provider {
        OpenLibrary = "open_library",
        Hardcover = "hardcover",
        #[serde(rename = "mangaupdates")]
        #[sqlx(rename = "mangaupdates")]
        MangaUpdates = "mangaupdates",
        #[serde(rename = "anilist")]
        #[sqlx(rename = "anilist")]
        AniList = "anilist",
        Metron = "metron",
        ComicVine = "comic_vine",
        Gcd = "gcd",
        AppleBooks = "apple_books",
        #[serde(rename = "mangadex")]
        #[sqlx(rename = "mangadex")]
        MangaDex = "mangadex",
    }
);

names!(EditionKind {
    SingleBook = "single_book",
    Chapter = "chapter",
    Volume = "volume",
    Tankobon = "tankobon",
    Omnibus = "omnibus",
    Issue = "issue",
    Tpb = "tpb",
    Hardcover = "hardcover",
});

names!(
    /// What the numbers of a span count.
    UnitKind { Book = "book", Volume = "volume", Chapter = "chapter", Issue = "issue" }
);

names!(FollowPolicy {
    /// The first unit at once, then the next ones as the reader gets near the end of each.
    PilotRolling = "pilot_rolling",
    /// Everything that is out.
    AllReleased = "all_released",
    /// Only what comes out from now on.
    OngoingOnly = "ongoing_only",
});

names!(
    /// Where one request stands. [`crate::rules::transitions`] says which moves are legal.
    State {
        Requested = "requested",
        Approved = "approved",
        Searching = "searching",
        Queued = "queued",
        Downloading = "downloading",
        Verifying = "verifying",
        Imported = "imported",
        Quarantined = "quarantined",
        FailedRetryable = "failed_retryable",
        NeedsManual = "needs_manual",
        Cancelled = "cancelled",
    }
);

impl FormatFamily {
    /// What a series of this kind is counted in when nothing says otherwise.
    pub const fn default_unit(self) -> UnitKind {
        match self {
            Self::Book => UnitKind::Book,
            Self::Manga => UnitKind::Volume,
            Self::Webtoon => UnitKind::Chapter,
            Self::Comic => UnitKind::Issue,
        }
    }

    pub const fn default_direction(self) -> Direction {
        match self {
            Self::Book | Self::Comic => Direction::Ltr,
            Self::Manga => Direction::Rtl,
            Self::Webtoon => Direction::Vertical,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The hand-written names, JSON and the database must agree.
    #[test]
    fn names_match_json() {
        fn check<T: Serialize + Copy>(all: &[T], name: fn(T) -> &'static str) {
            for value in all {
                assert_eq!(serde_json::to_value(value).unwrap(), name(*value));
            }
        }
        check(FormatFamily::ALL, FormatFamily::as_str);
        check(WorkStatus::ALL, WorkStatus::as_str);
        check(Direction::ALL, Direction::as_str);
        check(Provider::ALL, Provider::as_str);
        check(EditionKind::ALL, EditionKind::as_str);
        check(UnitKind::ALL, UnitKind::as_str);
        check(FollowPolicy::ALL, FollowPolicy::as_str);
        check(State::ALL, State::as_str);
    }

    #[test]
    fn each_family_has_its_own_defaults() {
        let defaults = FormatFamily::ALL
            .iter()
            .map(|f| (f.default_unit(), f.default_direction()));
        assert_eq!(
            defaults.collect::<Vec<_>>(),
            [
                (UnitKind::Book, Direction::Ltr),
                (UnitKind::Volume, Direction::Rtl),
                (UnitKind::Chapter, Direction::Vertical),
                (UnitKind::Issue, Direction::Ltr),
            ]
        );
    }
}
