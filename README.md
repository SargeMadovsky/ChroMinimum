# ChroMinimum

**Минималистичный браузер на Rust и Chromium. Бесплатно, без рекламы в оболочке.**

Русский · [English](README.en.md) · [Сайт проекта](https://chrominimum.download/) · [Автор — Сардж Мадовски](https://madovsky.ru/)

ChroMinimum открывает сайты и PDF в простой оболочке. В **Windows alpha.15** есть вкладки, поиск из адресной строки и ленивое восстановление сессии. Оболочка написана преимущественно на Rust. Все три сборки alpha.15 используют **CEF 160.1.0 beta / Chromium 160.0.8195.19**. В Windows применены патчи проекта.

[Скачать alpha.15 для Windows, Linux и macOS](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.15) · [Все релизы и контрольные суммы](https://github.com/SargeMadovsky/ChroMinimum/releases) · [Сборка из исходников](#собрать)

В [сборке Windows из `main`](docs/research/integrated160.md) локальная защита работает сразу по двум встроенным спискам. Включить их обновление и загрузку трёх дополнительных списков можно в **Настройки → Конфиденциальность и безопасность → Локальная защита от опасных сайтов**. Ускорение первого запуска после входа в Windows находится в **Производительности** и требует запуска через загрузчик. Эти изменения появились после alpha.15.

*Архивный скриншот alpha.7. В Windows alpha.15 уже есть вкладки. Снимок показывает старый интерфейс.*

![Архивный скриншот ChroMinimum alpha.7 на Windows](assets/readme/browser.png)

## Зачем ещё один браузер

Оставить современный веб-движок и сократить лишнее вокруг страницы. ChroMinimum начинался с одного сайта в одном окне; теперь несколько страниц можно держать во вкладках. Восстановленные фоновые вкладки ждут открытия и не загружаются все сразу.

Это бесплатный хобби-проект [Сарджа Мадовски](https://madovsky.ru/). В оболочке нет рекламы, встроенного AI и обязательного аккаунта браузера. Добровольная поддержка не открывает платные функции. Отсутствие рекламы в оболочке не означает блокировку рекламы на сайтах.

Chromium остаётся полноценным тяжёлым движком. **Общее преимущество по памяти и скорости не доказано**, а пригодность для старых компьютеров ещё предстоит проверить. Защита не отключается ради красивых цифр.

## Возможности Windows alpha.15

- Вкладки: закрепление, перемещение, отключение звука и восстановление сессии с ленивой загрузкой. Лимит восстановления в 64 вкладки снят; доступные ресурсы по-прежнему ограничены.
- Адресная строка с черновиком для каждой вкладки, пользовательскими поисковыми шаблонами и выбором поисковика при первом запросе. Сетевых подсказок при вводе нет.
- Поиск по странице, масштаб, печать, настройки и интерфейс EN/RU. Ctrl+L выделяет адрес, F5 обновляет страницу.
- PDF и локальные HTML/HTM, загрузки через интерфейс Chromium, полноэкранный режим. H.264/AAC используют системные декодеры Windows; доступность зависит от ОС и GPU. Поддержка DRM не заявлена.
- В alpha.15 ускорены прокрутка панели и переключение видимых вкладок; отключённый звук сохраняется после фоновой навигации. [Решение и границы D069](docs/DECISIONS.md).

**Расширения.** Планируется поддержка WebExtensions с Manifest V2 и V3 и установкой без обязательного магазина. В отдельной экспериментальной сборке CEF 160 для Windows проверены [полный uBlock Origin 1.78.2](docs/research/ubo160.md) с [кнопкой на панели](docs/research/ubo-toolbar160.md) и [меню расширений](docs/research/extensions-menu160.md). На том же стенде проверена [установка uBlock Origin и Tampermonkey из CRX3 и папок](docs/research/extensions-install160.md) с подтверждением разрешений. В [следующей экспериментальной версии](docs/research/extensions-signed160.md) установка и обновление подписанных CRX3 сохраняют ID без режима разработчика. В [переносимой сборке D085 для Windows](docs/research/extensions-regular160.md) расширения доступны при запуске `chrominimum.exe` без аргументов. В [D086](docs/research/extension-tabs160.md) приветствие Tampermonkey открывается во вкладке ChroMinimum. В [D087](docs/research/extension-windows160.md) отдельные окна `windows.create` получают панель ChroMinimum. В опубликованный установщик эти возможности не входят. [Политика и матрица целей](docs/EXTENSIONS_POLICY.md). Модульная система остаётся направлением разработки.

## Скачать и обновить

| Платформа | Опубликованная сборка |
|---|---|
| Windows x64 | [alpha.15: установщик, лицензии и SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.15) |
| Linux x64 | [alpha.15 для Linux (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-linux-x64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-linux-x64.tar.gz.sha256) |
| macOS Apple Silicon (ARM64) | [alpha.15 для macOS (tar.gz)](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-macos-arm64.tar.gz) · [SHA-256](https://github.com/SargeMadovsky/ChroMinimum/releases/download/v0.0.1-alpha.15/ChroMinimum-0.0.1-alpha.15-macos-arm64.tar.gz.sha256) |

Windows: установка для текущего пользователя, отдельный профиль в LocalAppData, выбор языка и регистрация HTML/PDF. Установщик **без подписи Authenticode**. [Состав и ограничения](docs/WINDOWS_INSTALLER.md).

В Windows окно «О программе» запрашивает GitHub Releases и предлагает более новую версию. Обновление выполняется **вручную полным пакетом**, без фонового расписания проверки. [Сетевые обращения и данные](docs/PRIVACY.md).

Сборки для **Linux и macOS** экспериментальные. Они используют стандартный CEF 160. Работа вкладок и восстановления сессии на этих платформах не подтверждена. Распакуйте архив целиком. В Linux запустите `./run.sh` с системными библиотеками GTK, NSS, GBM и доступной песочницей. На macOS откройте `chrominimum.app`. Сборка без нотарификации Apple.

Это альфа-версия на бета-движке. Независимого аудита безопасности не было. Не используйте прототип для важных аккаунтов. Готового API автоматизации и headless-интерфейса для парсеров и кроулеров нет.

## Измерения и их границы

Сравнение **24 октября 2026 года** относится к ранней alpha.8 на Chromium 154, до вкладок и CEF 160: 75 принятых попыток запуска, простоя, видео и игры на одном Windows-ПК. Alpha.8 быстрее запускалась и выделяла меньше private bytes в простое и игре; при видео private bytes были выше, а игровой CPU — выше ungoogled-chromium.

<details>
<summary>Архивная диаграмма alpha.8</summary>

[![Архивные замеры alpha.8, ungoogled-chromium и Chrome от 24 октября 2026](assets/benchmarks/2026-10-24/browser-comparison-2026-10-24.png)](assets/benchmarks/2026-10-24/browser-comparison-2026-10-24.png)

</details>

**Это не показатели текущей alpha.15.** 312 мс измерены при прямом запуске тестового ядра без установленного launcher. Разные версии движка, прогретый кэш ОС, private bytes вместо полного физического расхода RAM; реальные сайты и старое железо в серию не входили. [Результаты и методика](docs/RESOURCE_RESULTS_20261024.md). [Исследование стоимости дополнительных страниц](docs/TABS_PERFORMANCE.md) выполнено отдельно до внедрения вкладок. [Замеры запуска](docs/STARTUP.md) также содержат эксперименты, не все из которых приняты в выпуск.

## Собрать

Требуются Rust **1.99.1**, CMake и Ninja. Скрипт Windows и соответствующее задание CI собирают прототип на готовом CEF 154. Для воспроизведения Windows alpha.15 нужны [рецепт и патчи CEF 160 из тега](https://github.com/SargeMadovsky/ChroMinimum/blob/v0.0.1-alpha.15/patches/chromium/cef160/README.md), соответствующие ресурсы и `windows-platform-codecs`. [Различия сборок](docs/DEVELOPMENT.md) и [изменения после alpha.15](docs/CEF160_AFTER_ALPHA15.md).

Windows: установите MSVC и Windows SDK по [инструкции](docs/SETUP_WINDOWS.md), затем:

```powershell
.\scripts\build.ps1 -Release
```

Для Linux x64 и macOS ARM64 команда ниже упаковывает готовый CEF 160. Опубликованные версии alpha.15 собраны из [исходников 866903f](https://github.com/SargeMadovsky/ChroMinimum/commit/866903f4f6341fc5bf110fd1f803186447461aeb).

```sh
bash scripts/build.sh
```

Результат: `target/release-bundle/`. [CI](.github/workflows/build.yml) · [Разработка](docs/DEVELOPMENT.md) · [Задачи](docs/TASKS.md).

## Лицензия и автор

Собственный код — [MIT](LICENSE). Chromium, CEF и Rust-библиотеки имеют собственные лицензии: [THIRD_PARTY.md](THIRD_PARTY.md), `CREDITS.html` и `LICENSES-RUST.html` в поставке.

[Сардж Мадовски — madovsky.ru](https://madovsky.ru/) · [Сайт ChroMinimum](https://chrominimum.download/)
