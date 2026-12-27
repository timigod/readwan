use crate::types::State;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("there is no such {0}")]
    NotFound(&'static str),
    /// Someone else moved the request first. Read it again before deciding anything.
    #[error("the request has moved on: it is {state:?} at generation {generation}")]
    Stale { state: State, generation: i64 },
    #[error("a request that is {from:?} cannot become {to:?}")]
    Illegal { from: State, to: State },
    #[error(
        "the acquisition database was made by a newer version of Readwan (schema {found}, this one knows {known})"
    )]
    NewerSchema { found: i64, known: i64 },
    #[error("the acquisition database must be opened with foreign keys on")]
    ForeignKeysOff,
    #[error("the acquisition database failed")]
    Database(#[from] sqlx::Error),
    #[error("the acquisition database holds something unreadable")]
    Corrupt(#[from] serde_json::Error),
}
