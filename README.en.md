# ChroMinimum

**A minimal Rust and Chromium browser. Free, with no ads in the browser shell.**

[Русский](README.md) · English · [Project website](https://chrominimum.download/en/) · [Author — Sarge Madovsky](https://madovsky.com/)

[Project status](progress.md) · [Roadmap](roadmap.md) (both in Russian)

ChroMinimum opens websites and PDFs in a simple shell. **Windows alpha.19** includes tabs, search, lazy session restore, extension installation and local protection against unsafe sites. Most of the shell is written in Rust. All three alpha.19 builds use **CEF 160.1.0 beta / Chromium 160.0.8195.19**. The Windows build includes project patches.

[Download alpha.19 for Windows, Linux and macOS](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.19) · [All releases and checksums](https://github.com/SargeMadovsky/ChroMinimum/releases) · [Build from source](#build)

![ChroMinimum interface with full uBlock Origin](docs/research/extensions-redesign160-ubo.png)

*Full uBlock Origin on a local ChroMinimum test page. Windows acceptance-test screenshot; the extension is installed separately. The screenshot UI is in Russian.*

## New in Windows alpha.19

- **Restore a damaged extension.** Open the puzzle menu, select the extension and choose “Repair from CRX…”. Select a signed package from the same publisher, at the same version or newer, and review the permissions.
- **Save errors.** If the browser cannot save an installation or update, it reports the failure. Revoking access takes effect immediately. If both settings files are unwritable, permissions can return after a restart. Repeat the revocation once the browser can save again.
- **uBlock Origin crashes.** While the background page is down, the browser blocks new page loads and new HTTP(S) requests from web workers. You can restore uBO or explicitly disable it.

![Repair command in the Windows extensions menu, shown in Russian](docs/research/release19-repair.png)

## Also on Windows

- **Chrome Web Store installs.** Select Install next to an MV3 extension and review the permissions. Tested with [Tab Session Manager 7.4.0](docs/research/release19.md#chrome-web-store) and [Tampermonkey 5.5.1](docs/research/release19.md#chrome-web-store). For [Tampermonkey from the store](https://chromewebstore.google.com/detail/tampermonkey/dhdgffkkebhmkfjojejmpbldmpobfkfo), enable user scripts separately on the extension’s details page. Store extensions do not receive automatic updates yet.
- **Full uBlock Origin.** Select the author’s signed CRX3 file in the extensions menu. You can also install from a verified folder, pin toolbar buttons, manage site access, disable or remove the extension. Signed-package updates are manual, preserve the extension ID and require permission confirmation.
- **Local protection against unsafe sites.** Bundled CERT Polska and URLhaus lists work from the first launch. Addresses are checked on the device; this component does not send visited URLs or their hashes. List updates are off until you opt in. Enabling them downloads five lists, then refreshes them every 12 hours while the browser runs. Lists can be outdated or incorrect; file scanning and cloud download reputation are not provided.
- **Redesigned settings.** Protection is under Privacy and security. Optional first-launch prewarming after Windows sign-in is under Performance and requires the installed launcher. Its effect depends on the system; a speedup is not guaranteed.

![Local protection settings on the Windows acceptance-test build; interface shown in Russian](docs/research/integrated160-privacy.png)

*List updates require separate consent. Extensions manage their own filter downloads; this switch does not control extension network requests.*

[Alpha.19 build and tests](docs/research/release19.md) · [Crash recovery tests](docs/research/extension-integrity160.md) · [Write failures and load tests](docs/research/extension-writes160.md) · [Privacy](docs/PRIVACY.md)

## Why another browser?

Keep a modern web engine and reduce clutter around the page. ChroMinimum began with one website in one window; multiple pages can now live in tabs. Restored background tabs wait until you open them instead of loading all at once.

This is a free hobby project by [Sarge Madovsky](https://madovsky.com/). The shell has no ads, built-in AI or mandatory browser account. Optional donations do not unlock paid features. For website ad blocking, you can separately install the tested full uBlock Origin.

Chromium is still a substantial engine. **An overall memory or speed advantage has not been demonstrated**, and suitability for old computers remains untested. Security protections are not disabled to improve benchmark numbers.

## Windows alpha.19 features

- Tabs with pinning, reordering, muting and lazy session restore. The 64-tab restore cap has been removed; available resources still impose limits.
- Per-tab address drafts, custom search templates and a choice of search engine on the first query. Typing does not request online suggestions.
- Find in page, zoom, printing, settings and an EN/RU interface. Ctrl+L selects the address; F5 reloads.
- PDFs, local HTML/HTM, Chromium download UI and fullscreen. H.264/AAC use Windows system decoders; availability depends on OS and GPU. DRM support is not claimed.
- Alpha.15 improved tab-strip scrolling and switching between visible tabs, and preserved muting after background navigation. [D069 and limitations](docs/DECISIONS.md).

**Extensions on Windows.** Tests covered full **uBlock Origin 1.78.2** from the [author’s signed package](https://github.com/gorhill/uBlock/releases/tag/1.78.2) and **Tampermonkey 5.5.1** from the store. Manifest V2 support is limited to signed uBlock Origin with its original ID. Extensions are not preinstalled. Check the source and requested permissions. uBO 1.78.2 has a [known limitation when switching sites](docs/research/ubo-trust160.md). [Compatibility matrix](docs/EXTENSIONS_POLICY.md).

## Download and update

| Platform | Published build |
|---|---|
| Windows x64 | [alpha.19 installer (EXE)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/ChroMinimum-0.0.1-alpha.19-setup-x64.exe) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/SHA256SUMS.txt) · [Licences](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.19) |
| Linux x64 | [alpha.19 for Linux (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/ChroMinimum-0.0.1-alpha.19-linux-x64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/ChroMinimum-0.0.1-alpha.19-linux-x64.tar.gz.sha256) |
| macOS Apple Silicon (ARM64) | [alpha.19 for macOS (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/ChroMinimum-0.0.1-alpha.19-macos-arm64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.19/ChroMinimum-0.0.1-alpha.19-macos-arm64.tar.gz.sha256) |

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

**These are not current alpha.19 figures.** The 312 ms result measured the test core directly, without the installed launcher. Engine versions differed, the OS cache was warm, and private bytes do not represent total physical RAM. Real websites and old hardware were not included. [Results and method](docs/RESOURCE_RESULTS_20261024.md). The [additional-page cost study](docs/TABS_PERFORMANCE.md) preceded tab implementation. [Startup research](docs/STARTUP.md) also includes experiments that have not all shipped. Most technical documents are in Russian.

## Build

Requires Rust **1.99.1**, CMake and Ninja. The Windows script and its CI job build a prototype with prebuilt CEF 154. Reproducing Windows alpha.19 requires the [Windows CEF 160 recipe and patches](docs/WINDOWS_INSTALLER.md#windows-x64-alpha19), matching resources and `windows-platform-codecs`. See [build differences](docs/DEVELOPMENT.md) and [changes since alpha.15](docs/CEF160_AFTER_ALPHA15.md).

Windows: install MSVC and Windows SDK using the [setup guide](docs/SETUP_WINDOWS.md), then:

```powershell
.\scripts\build.ps1 -Release
```

This command bundles stock CEF 160 on Linux x64 and macOS ARM64. The [Linux](https://github.com/SargeMadovsky/ChroMinimum/commit/22e88f3995bc32e2c80aecadbeff8731a388c5e0) and [macOS](https://github.com/SargeMadovsky/ChroMinimum/commit/67c080fceae64d3bed650c832850f56d0f692a61) commits differ only in Linux linking and its build check.

```sh
bash scripts/build.sh
```

Output: `target/release-bundle/`. [CI](.github/workflows/build.yml) · [Development](docs/DEVELOPMENT.md) · [Tasks](docs/TASKS.md).

## Licence and author

Project code is [MIT](LICENSE). Chromium, CEF and Rust libraries have their own licences: see [THIRD_PARTY.md](THIRD_PARTY.md), `CREDITS.html` and `LICENSES-RUST.html` in the distribution.

[Sarge Madovsky — madovsky.com](https://madovsky.com/) · [ChroMinimum website](https://chrominimum.download/en/)
