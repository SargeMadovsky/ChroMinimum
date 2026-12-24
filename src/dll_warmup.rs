//! Loads the Windows DLLs that CEF needs on its UI thread, ahead of time and on
//! a helper thread, while the engine initializes. The engine loads every one of
//! them during a normal start; here only the thread and the moment change.

/// In the order the engine asks for them (CEF 160.1.0, Windows 10 22H2).
#[rustfmt::skip]
const DLLS: &[&str] = &[
    "combase", "shcore", "uxtheme", "oleaut32", "msctf", "powrprof", "umpdc", "shlwapi", "wkscli",
    "netutils", "comctl32", "iphlpapi", "nlaapi", "nsi", "dhcpcsvc6", "dhcpcsvc", "clbcatq",
    "coremessaging", "wintypes", "coreuicomponents", "textinputframework", "shell32", "wldp",
    "windows.storage", "wtsapi32", "winsta", "twinapi.appcore", "twinapi", "dnsapi",
    "windowmanagementapi", "propsys", "inputhost", "windows.ui", "profapi", "mmdevapi", "tbs",
    "windows.ui.immersive", "windows.media", "iconcodecservice", "windowscodecs", "dwmapi", "dxgi",
    "d3d11", "dcomp", "dataexchange", "secur32", "sspicli", "netapi32", "samcli", "samlib", "oleacc",
    "directmanipulation", "sxs", "mswsock",
];

/// Browser process only: sandboxed children must not map these.
pub fn start() {
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(name: *const u16, file: isize, flags: u32) -> isize;
    }
    const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x800;
    // Best effort: without the thread, or on a missing DLL, the engine loads it itself.
    let _ = std::thread::Builder::new().spawn(|| {
        for dll in DLLS {
            let name: Vec<u16> = format!("{dll}.dll\0").encode_utf16().collect();
            unsafe { LoadLibraryExW(name.as_ptr(), 0, LOAD_LIBRARY_SEARCH_SYSTEM32) };
        }
    });
}
