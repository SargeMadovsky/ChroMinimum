# ChroMinimum

The [Windows development build on `main`](docs/research/integrated160.md) checks sites locally using two bundled lists. To refresh them and download three more, open **Settings → Privacy and security → Local protection against unsafe sites**. The first-launch speedup is under **Performance** and requires the Windows launcher. These changes came after alpha.15.

**A minimal Rust and Chromium browser. Free, with no ads in the browser shell.**

[Русский](README.md) · English · [Project website](https://chrominimum.download/en/) · [Author — Sarge Madovsky](https://madovsky.com/)

ChroMinimum opens websites and PDFs in a simple shell. **Windows alpha.15** includes tabs, address-bar search and lazy session restore. Most of the shell is written in Rust. All three alpha.15 builds use **CEF 160.1.0 beta / Chromium 160.0.8195.19**. The Windows build includes project patches.

[Download alpha.15 for Windows, Linux and macOS](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.15) · [All releases and checksums](https://github.com/SargeMadovsky/ChroMinimum/releases) · [Build from source](#build)

*Historical alpha.7 screenshot. Windows alpha.15 supports tabs. This image shows an older interface.*

![Historical ChroMinimum alpha.7 screenshot on Windows](assets/readme/browser.png)

## Why another browser?

Keep a modern web engine and reduce clutter around the page. ChroMinimum began with one website in one window; multiple pages can now live in tabs. Restored background tabs wait until you open them instead of loading all at once.

This is a free hobby project by [Sarge Madovsky](https://madovsky.com/). The shell has no ads, built-in AI or mandatory browser account. Optional donations do not unlock paid features. An ad-free shell does not mean website ads are blocked.

Chromium is still a substantial engine. **An overall memory or speed advantage has not been demonstrated**, and suitability for old computers remains untested. Security protections are not disabled to improve benchmark numbers.

## Windows alpha.15 features

- Tabs with pinning, reordering, muting and lazy session restore. The 64-tab restore cap has been removed; available resources still impose limits.
- Per-tab address drafts, custom search templates and a choice of search engine on the first query. Typing does not request online suggestions.
- Find in page, zoom, printing, settings and an EN/RU interface. Ctrl+L selects the address; F5 reloads.
- PDFs, local HTML/HTM, Chromium download UI and fullscreen. H.264/AAC use Windows system decoders; availability depends on OS and GPU. DRM support is not claimed.
- Alpha.15 improves tab-strip scrolling and switching between visible tabs, and preserves muting after background navigation. [D069 and limitations](docs/DECISIONS.md).

**Extensions:** **Manifest V2 and V3** WebExtensions support is planned, including installation without a mandatory store. Working MV2, uBlock Origin and Firefox API compatibility have not yet been demonstrated by reproducible tests. [Policy and target matrix](docs/EXTENSIONS_POLICY.md). The module system remains a development goal.

## Download and update

| Platform | Published build |
|---|---|
| Windows x64 | [alpha.15 installer, licences and SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.15) |
| Linux x64 | [alpha.15 for Linux (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-linux-x64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-linux-x64.tar.gz.sha256) |
| macOS Apple Silicon (ARM64) | [alpha.15 for macOS (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-macos-arm64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-macos-arm64.tar.gz.sha256) |

Windows installs per user, stores its profile separately in LocalAppData, offers language selection and registers HTML/PDF file support. The installer is **not Authenticode-signed**. [Packaging and limitations](docs/WINDOWS_INSTALLER.md).

On Windows, opening About requests GitHub Releases and offers a newer version. Update **manually with the full package**; checks do not run on a background schedule. [Network requests and stored data](docs/PRIVACY.md).

The experimental **Linux and macOS** builds use stock CEF 160. Tabs and session restore are unverified on these platforms. Extract the entire archive. On Linux, run `./run.sh` with the system GTK, NSS and GBM libraries and a working sandbox. On macOS, open `chrominimum.app`. The app is not notarised by Apple.

This is an alpha release on a beta engine without an independent security audit. Do not use it for important accounts. There is no ready automation API or headless interface for parsers and crawlers.

## Measurements and limitations

The **24 October 2026** comparison used early alpha.8 on Chromium 154, before tabs and CEF 160: 75 accepted startup, idle, video and game runs on one Windows PC. Alpha.8 started faster and allocated fewer private bytes at idle and in the game; video private bytes were higher, and game CPU usage exceeded ungoogled-chromium.

<details>
<summary>Historical alpha.8 chart</summary>

[![Historical alpha.8, ungoogled-chromium and Chrome measurements from 24 October 2026; chart labels in Russian](assets/benchmarks/2026-10-24/browser-comparison-2026-10-24.png)](assets/benchmarks/2026-10-24/browser-comparison-2026-10-24.png)

</details>

**These are not current alpha.15 figures.** The 312 ms result measured the test core directly, without the installed launcher. Engine versions differed, the OS cache was warm, and private bytes do not represent total physical RAM. Real websites and old hardware were not included. [Results and method](docs/RESOURCE_RESULTS_20261024.md). The [additional-page cost study](docs/TABS_PERFORMANCE.md) preceded tab implementation. [Startup research](docs/STARTUP.md) also includes experiments that have not all shipped. Most technical documents are in Russian.

## Build

Requires Rust **1.99.1**, CMake and Ninja. The Windows script and its CI job build a prototype with prebuilt CEF 154. Reproducing Windows alpha.15 requires the [tagged CEF 160 recipe and patches](https://github.com/SargeMadovsky/ChroMinimum/blob/v0.0.1-alpha.15/patches/chromium/cef160/README.md), matching resources and `windows-platform-codecs`. See [build differences](docs/DEVELOPMENT.md) and [changes since alpha.15](docs/CEF160_AFTER_ALPHA15.md).

Windows: install MSVC and Windows SDK using the [setup guide](docs/SETUP_WINDOWS.md), then:

```powershell
.\scripts\build.ps1 -Release
```

On Linux x64 and macOS ARM64 the command below bundles prebuilt CEF 160. The published alpha.15 builds used [commit 866903f](https://github.com/SargeMadovsky/ChroMinimum/commit/866903f4f6341fc5bf110fd1f803186447461aeb).

```sh
bash scripts/build.sh
```

Output: `target/release-bundle/`. [CI](.github/workflows/build.yml) · [Development](docs/DEVELOPMENT.md) · [Tasks](docs/TASKS.md).

## Licence and author

Project code is [MIT](LICENSE). Chromium, CEF and Rust libraries have their own licences: see [THIRD_PARTY.md](THIRD_PARTY.md), `CREDITS.html` and `LICENSES-RUST.html` in the distribution.

[Sarge Madovsky — madovsky.com](https://madovsky.com/) · [ChroMinimum website](https://chrominimum.download/en/)
