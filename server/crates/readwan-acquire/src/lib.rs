//! Finds what to read next for Readwan.
//!
//! - [`rules`] decides, and does nothing else: what holds what, which release fits, what to fetch
//!   next, which moves are legal and what readers are told.
//! - [`db`] keeps the catalogue: works, editions, follows, and what providers said.
//! - [`metadata`] asks the services that keep catalogues, no faster than they allow.
//! - [`state`] keeps requests moving, through races and restarts.
//!
//! Downloads stay in per-job staging until verification succeeds.

pub mod clock;
pub mod db;
pub mod error;
pub mod feeds;
pub mod metadata;
pub mod rules;
pub mod selector;
pub mod source_provider;
pub mod state;
pub mod transfers;
mod transport;
pub mod types;
pub mod verifier;
pub mod worker;

pub use clock::{Clock, SystemClock};
pub use db::Store;
pub use error::{Error, Result};
