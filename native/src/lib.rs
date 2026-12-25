#[cfg(not(target_os = "linux"))]
compile_error!("Orbis runs on Linux");

pub mod archive;
pub mod auth;
pub mod backup;
mod base64;
pub mod change;
pub mod cli;
pub mod command;
pub mod config;
pub mod containers;
pub mod disk;
pub mod docker;
pub mod entrance;
#[cfg(test)]
mod fake;
pub mod files;
pub mod fresh;
pub mod guard;
pub mod hold;
pub mod host;
pub mod http;
pub mod install;
pub mod json;
pub mod launch;
pub mod mirror;
#[cfg(test)]
mod moving;
pub mod observer;
pub mod operate;
pub mod package;
pub mod partial;
pub mod passage;
pub mod passkey;
pub mod pause;
pub mod place;
mod ports;
pub mod power;
pub mod prerequisites;
pub mod releases;
pub mod relocate;
pub mod restore;
pub mod saved;
pub mod seal;
pub mod sentinel;
pub mod setup;
pub mod status;
pub mod systemd;
pub mod tailnet;
pub mod telemetry;
pub mod tls;
pub mod units;
pub mod update;
pub mod web;
#[cfg(test)]
mod whole;
