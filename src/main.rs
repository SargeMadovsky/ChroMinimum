// Chromium forwards close() via RTLD_NEXT. Link CEF directly so it precedes
// libc even when a transitive Rust dependency pulls libc in before cef-rs.
#[cfg(target_os = "linux")]
#[link(name = "cef")]
unsafe extern "C" {}

#[cfg(not(target_os = "windows"))]
fn main() {
    std::process::exit(chrominimum::main_process());
}

#[cfg(target_os = "windows")]
fn main() {
    eprintln!("Launch the bundled chrominimum.exe sandbox bootstrap, not this build target.");
    std::process::exit(1);
}
