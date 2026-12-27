# Сторонний код

## Списки защиты сайтов в D088

Включены отдельные производные индексы [Warning List CERT Polska](https://cert.pl/en/warning-list/) и [Online Malicious Domains Blocklist от malware-filter на данных URLhaus](https://gitlab.com/malware-filter/urlhaus-filter#license) (CC0). Имена доменов приведены к нижнему регистру и заменены 16-байтовыми префиксами SHA-256. [Даты, источники и контрольные суммы](src/local_protection/sources.json), [скрипт подготовки](scripts/pack-local-protection.py). Указание источников не означает одобрения или партнёрства. Поставщики не гарантируют полноту и точность.

По запросу пользователя браузер получает дополнительные данные непосредственно у издателей. В пакет они не входят. [uAssets Badware](https://github.com/uBlockOrigin/uAssets/blob/master/LICENSE) и [HaGeZi DNS Blocklists](https://github.com/hagezi/dns-blocklists/blob/main/LICENSE) распространяются под GPL-3.0. [Phishing URL Blocklist](https://gitlab.com/malware-filter/phishing-filter#license) публикуется под [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Результаты местного отбора правил сохраняются только на устройстве. Условия поставщиков применяются к их данным.

Начальная интеграция CEF основана на примере cefsimple из [cef-rs](https://github.com/tauri-apps/cef-rs/tree/163744c8286d5f593d89202c7807751a7898db28/examples/cefsimple), распространяемого по Apache-2.0 OR MIT.

Copyright (c) 2023 Wu Yuwei (уведомление MIT upstream).

Собственный код ChroMinimum — MIT (LICENSE). Точные тексты лицензий cef-rs хранятся в third_party/cef-rs, BSD-лицензия CEF — в third_party/cef/LICENSE. Сборка macOS также использует адаптированный NSApplication из cef-rs cefsimple.

В каждом релизном архиве CREDITS.html из бинарного дистрибутива CEF содержит уведомления Chromium и его сторонних компонентов, включая PDF. LICENSES-RUST.html формируется cargo-about по Cargo.lock и содержит лицензии Rust-зависимостей. Эти условия сохраняются независимо от MIT-лицензии оболочки. Профили пользователей, кеши и диагностические логи не являются частью поставки.

В Windows отдельный Rust-обновлятор использует ring (Ed25519/SHA-256), ureq/rustls (HTTPS), serde/serde_json, tar и flate2. Его зависимости закреплены в updater/Cargo.lock, лицензии отдельно включаются в LICENSES-UPDATER.html. Эти библиотеки не добавлены в процесс браузера. Нативный загрузчик адаптирован по cefclient_win.cc закреплённого CEF, с сохранением BSD-уведомления.
