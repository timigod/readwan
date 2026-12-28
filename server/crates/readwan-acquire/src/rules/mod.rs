//! Every decision the engine makes, as plain functions of their arguments. Nothing here reads a
//! clock, a file, a database or the network, so the same facts always give the same answer.

pub mod containment;
pub mod discover;
pub mod pack;
pub mod prefetch;
pub mod quality;
pub mod release;
pub mod scoring;
pub mod stages;
pub mod title;
pub mod transitions;
