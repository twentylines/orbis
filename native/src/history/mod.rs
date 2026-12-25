//! The history: earlier states of this server and of every app, kept in a directory that Orbis shares with nobody.
//!
//! It is a restic repository, version 2. Whoever has the recovery key can read it without Orbis.

pub mod chunks;
pub mod keeper;
pub mod moment;
pub mod repository;
pub mod tree;

pub use repository::{Id, Repository, Snapshot};

#[cfg(test)]
mod tests;
