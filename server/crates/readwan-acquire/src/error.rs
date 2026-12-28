use crate::types::State;

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the remote service could not be reached or the transfer was interrupted")]
    Transport,
    #[error("the service returned HTTP {0}")]
    Status(u16),
    #[error("the service sent an invalid response")]
    Response,
    #[error("the service asked to retry later")]
    Busy,
    #[error("the response exceeded the size limit")]
    Oversize,
    #[error("invalid or unsafe address")]
    Address,
    #[error("the transfer would leave too little free space")]
    DiskFloor,
    #[error("the download is encrypted or password protected")]
    Encrypted,
    #[error("the transfer failed or is incomplete")]
    Failed,
    #[error("Found a multi-book pack without a clear single volume.")]
    AmbiguousPack,
    #[error("unsafe staging path")]
    UnsafePath,
    #[error("the local file could not be read or written")]
    Storage,
    #[error("the edition has no unique reader. Specify an account")]
    ReaderRequired,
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

impl From<std::io::Error> for Error {
    fn from(_: std::io::Error) -> Self {
        Self::Storage
    }
}
