# Выпуск ChroMinimum alpha.18

28 декабря 2026 года. [Предварительный выпуск](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.18) собран из [090e0ec](https://github.com/SargeMadovsky/ChroMinimum/commit/090e0ec45ee8343d0e44ce621398b888f47182b9). В коммит входят изменения окна и настроек из [8550317](https://github.com/SargeMadovsky/ChroMinimum/commit/8550317) и [6ace09f](https://github.com/SargeMadovsky/ChroMinimum/commit/6ace09f) и [установка расширений MV3 из магазина](webstore160.md). CEF 160.1.0 beta, Chromium 160.0.8195.19.

## Windows x64

В сравнении с [alpha.17](release17.md) обновлены три файла переносимого комплекта. Ядро взято из D094. Оболочка содержит новые вкладки и скруглённую адресную строку. В resources.pak изменился только ресурс 18437. Все четыре исходника после применения 0035 совпали с результатом препроцессора. Модуль JS совпал с распакованным ресурсом. Из исходного брендированного пакета повторно получена та же сумма. [Хеши сборки](release18.json).

![Карточка магазина и вкладка Tab Session Manager в обновлённом окне](release18-store.png)

![Страница настроек ChroMinimum alpha.18](release18-settings.png)

| Проверка | Результат |
| --- | --- |
| Сборка | Форматирование, строгий Clippy, 105 тестов библиотеки и пять тестов упаковки прошли. Сверены 35 основных и 16 дополнительных патчей, 236 файлов комплекта и 32 файла установщика. |
| Установка | TestInstall с отдельной регистрацией. Проверены обновление с alpha.17 с английской локалью, чистая установка с русской, отказ до копирования при более высоком пороге безопасности, хеши, HTML, PDF, сетевой AppContainer, мультимедиа, удаление и сохранение данных. |
| Магазин | После отмены список пуст. При повторной попытке установлена версия 7.4.0 Tab Session Manager. После перезапуска подтверждены источник FROM_STORE, статус ENABLED, семь состояний панели и удаление. В первом прогоне UI Automation посчитала край адресной строки кнопкой расширения. В тесте уточнили геометрию, двоичные файлы не менялись. |
| Интерфейс | Общая серия 18/18. В русских настройках и меню проверены открытие и повторное использование вкладки списка. При 150 % с английской локалью прошла проверка локальных MV3, переключателей, закрепления и трёх строк панели. |

Размер обычного EXE увеличился на 15 384 байта относительно alpha.17. Установщик без подписи издателя. Устанавливали тестовую сборку из того же набора файлов с SHA-256 `cd271cadfe184acce25a04cc7b9bc40cd1d2e27c1e8ea86067ffeb6ec7c57017`. Рабочую установку и профили не трогали. Изменение потребления памяти, CPU и скорости запуска в этой серии не измеряли. Автоматическую раздачу обновлений ядра не запускали. Для магазинных расширений автообновлений нет.

## Как повторить на Windows

Для проверки используйте исходники выпуска. Для драйвера UI Automation возьмите [уточнение после тега](../../scripts/ubo-toolbar-window.ps1), которое различает декоративные края 8 × 32 DIP и кнопки расширений. Настройте среду сборки по [описанию установщика](../WINDOWS_INSTALLER.md#windows-x64-alpha18). В командах ниже переменные указывают на исходники Chromium, исходный брендированный пакет, settings_resources.pak после патча 0035, новый файл ресурсов, чистый комплект, два установщика TestInstall, payload-inspection.json, каталог media/test/data из Chromium и новую папку для результатов. Сценарий магазина скачивает реальное расширение и запускает его в отдельном профиле.

```powershell
cargo fmt --all --check
cargo clippy --locked --features windows-platform-codecs --lib --bin bundle -- -D warnings
cargo test --locked --features windows-platform-codecs --lib
python -B scripts/prepare-redesign-resources160.py $src $base $settings $pak --alpha18
python -B scripts/verify-integrated160.py --runtime $runtime
python -B scripts/test-package-release.py
New-Item -ItemType Directory -Path $out
$exe = Join-Path $runtime chrominimum.exe
python -B scripts/test-windows-installer.py --installer $test18 --previous-installer $test17 --payload-inspection $inspection --media-fixtures $fixtures --output "$out/install"
node scripts/test-extensions160.cjs $exe "$out/store" $out webstore-install --ru --check-position
node scripts/run-cm160-checks.cjs all --exe $exe --out "$out/ui"
node scripts/test-settings-section.cjs $exe "$out/manager" --check-redesign-toolbar --extensions-lab --check-extensions-link --ru
node scripts/test-extensions160.cjs $exe "$out/panel150" $out signed-mv3 --check-extensions-panel --check-position --test-ui-scale=150
```

## Публикация

Архив Linux x64 получен из [основного запуска](https://github.com/SargeMadovsky/ChroMinimum/actions/runs/52267212569). Для macOS ARM64 использован [резервный запуск](https://github.com/SargeMadovsky/ChroMinimum/actions/runs/52268825014) на macOS 26 с явным checkout и проверкой ревизии 090e0ec. В обоих случаях прошли проверки запуска и навигации. Это стандартный CEF, без модификаций ядра Windows. Для Windows опубликован локальный установщик. Прототип Windows из Actions не распространяется.

Архивы сверены по архитектуре, составу, лицензиям, отсутствию профилей и контрольным суммам. До и после публикации сверены тег, размеры и SHA-256 вложений. Для повторной проверки скачайте файлы выпуска и выполните `sha256sum -c SHA256SUMS.txt`. [Журнал попыток](../RESEARCH.md#28-декабря--выпуск-alpha18).

[Результаты проверок](release18-tests.json)

| Файл | Байт | SHA-256 |
| --- | ---: | --- |
| ChroMinimum-0.0.1-alpha.18-linux-x64.tar.gz | 385473844 | `9cd8b032589b905be31e5563e10ee221ce09c87a863df9c1e1ba30b3250a5c87` |
| ChroMinimum-0.0.1-alpha.18-linux-x64.tar.gz.sha256 | 110 | `107648456f4c0ecc0193547e5e7f527d8019f347bae456b6026ac9d58f443973` |
| ChroMinimum-0.0.1-alpha.18-macos-arm64.tar.gz | 161982870 | `f658828373692ae00e40c6d5c6b4894ae911cd5dd48bde0279a0f44d55054a79` |
| ChroMinimum-0.0.1-alpha.18-macos-arm64.tar.gz.sha256 | 112 | `fc0d73dc0c0d980b15ddaf2ed481e8c0dcd953604d93de108567d387171acfcf` |
| ChroMinimum-0.0.1-alpha.18-setup-x64.exe | 172404197 | `4a70403b9a9b5a8c79c8a7e782fe7c20e6117723160508c4ae7a8ef2b59f0145` |
| LICENSE | 1070 | `120cb3af52cf849444e405e467cd05f5bbca44fce4073f124e8d0a5fc599776d` |
| LICENSES-RUST.html | 133429 | `5624495556f06e156ed86987825b4982a92ab8c7b77cfa5a49943d2ab07031ca` |
| LICENSES-UPDATER.html | 84458 | `5b2c3489d2e6bfe325ce6e0b26da0454d42ad85f75c74976517df20f898e57b2` |
| SHA256SUMS.txt | 1126 | `3aca2962eb68de12b1954887bf45c1effd4bc07ad5ffaf1b6b62c271924e49e8` |
| THIRD_PARTY.md | 3566 | `086765e4bda6bc2f0d3beb2e2ec50afa7cbf26a94da0543593a3ae6830a774a0` |
| cef-2ac1e63c992fa2987abb5eb247cd9a2c794cd526.zip | 5368382 | `d2ae74efb14cb31e8f2fb5c01ff45c647ee2b87a18408bc313b3a491e74231a3` |
| ffmpeg-69fcec9338cdd9f1c48ee80851c2edbb337328b7.zip | 25749181 | `d1a5cb6a8e4b5c2370dd572ecf27a96cac659d8b2e94a06d84a404f43c6d837d` |
