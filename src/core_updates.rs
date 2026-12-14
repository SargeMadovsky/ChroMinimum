//! Launcher lease, `--prewarm` path lookup, and startup readiness handshake
//! (no update UI, background timers, or networking).
use std::{
    path::PathBuf,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
};

static CONTEXT: OnceLock<(PathBuf, PathBuf)> = OnceLock::new();
static HEALTHY: AtomicBool = AtomicBool::new(false);

pub fn runtime_lease() -> std::io::Result<Option<std::fs::File>> {
    if CONTEXT.get().is_none() && std::env::var_os("CHROMINIMUM_LAUNCHER").is_none() {
        return Ok(None);
    }
    let executable = std::env::current_exe()?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(
            executable
                .parent()
                .ok_or_else(|| std::io::Error::other("No core directory"))?
                .join("core-running.lock"),
        )?;
    file.try_lock_shared().map_err(std::io::Error::other)?;
    if let Some(signal) = std::env::var_os("CHROMINIMUM_STARTED") {
        std::fs::write(signal, b"ready")?;
    }
    Ok(Some(file))
}

pub fn configure(directory: PathBuf) {
    let directory = std::env::var_os("CHROMINIMUM_CORE_ROOT")
        .map(PathBuf::from)
        .unwrap_or(directory);
    if let Some(launcher) = std::env::var_os("CHROMINIMUM_LAUNCHER") {
        let _ = CONTEXT.set((PathBuf::from(launcher), directory));
    }
}

pub fn healthy() {
    if HEALTHY.swap(true, Ordering::Relaxed) {
        return;
    }
    if let (Ok(id), Ok(ready)) = (
        std::env::var("CHROMINIMUM_COMPONENT_ID"),
        std::env::var("CHROMINIMUM_COMPONENT_READY"),
    ) {
        if super::component_ready::send(std::io::stdout(), &id, &ready).is_ok() {
            super::smoke_event("component_readiness_reported");
        }
        return;
    }
    if let (Some((_, directory)), Ok(sequence)) =
        (CONTEXT.get(), std::env::var("CHROMINIMUM_CORE_SEQUENCE"))
        && sequence.parse::<u64>().is_ok()
    {
        let _ = std::fs::write(directory.join("core-health"), sequence);
    }
}

/// The launcher that started this core, if any (the login prewarm target).
pub fn launcher() -> Option<&'static std::path::Path> {
    CONTEXT.get().map(|(launcher, _)| launcher.as_path())
}
