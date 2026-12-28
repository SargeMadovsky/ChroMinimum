# Выпуск ChroMinimum alpha.17

[Предварительный выпуск для Windows x64, Linux x64 и macOS ARM64](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.17), 28 декабря 2026 года. Все три сборки относятся к [коммиту 45ca196](https://github.com/SargeMadovsky/ChroMinimum/commit/45ca19660b0c2fa086527766008f2f77654ce003). Обновление устанавливается вручную. Автоматическое распространение ядра не запускалось.

## Изменения Windows

- В [меню расширений](extensions-panel160.md) доступны переключатель активности и булавка. При выключении запоминается закрепление.
- [Переход к списку](extensions-link160.md) из настроек и меню, `chrome:/extensions` и `chrome://extensions` открывают одну вкладку.
- Исправлена [задержка кадра в полностью перекрытом окне](occlusion160.md). Активная страница под другим окном может продолжать работу и занимать больше памяти.

В комплект вошли CEF 160.1.0 beta и Chromium 160.0.8195.19. По сравнению с D093 из 236 файлов заменена только оболочка. Обновлены [хеши установщика](../../installer/seed-baseline.json) и [манифест](../../scripts/integrated160.json). В нём 15 патчей расширений после 35 основных. Патч 0044 предназначен для испытаний виртуального дисплея и в ядре D093 не использовался.

## Приёмка

Сверены 32 файла для обеих сборок Inno Setup. Обычный установщик без подписи издателя занимает 172 388 813 байт, на 3628 больше, чем в [alpha.16](release16.md). Для установки использовался вариант TestInstall с отдельной регистрацией, SHA-256 `8318d48f34fc8676a56fb647444698452704c7d1646bfb5d445fe3156eca75f2`. Рабочая установка и реальные профили не использовались.

| Проверка | Результат |
| --- | --- |
| Сборка | Форматирование, строгий Clippy, 103 теста библиотеки и 5 тестов упаковки прошли. |
| TestInstall | Обновление с alpha.16 без русской локали заняло 407 581 424 байта, чистая установка с русской локалью 408 775 055 байт. Проверены отказ при более высоком пороге безопасности, хеши, HTML, PDF, сетевой AppContainer, мультимедиа и удаление с сохранением тестовых данных. |
| Меню | Семь проверок состояний, переход из карточки к списку и перезапуск прошли. В первом прогоне при установке третьего тестового пакета не найден системный диалог. Повтор в новом профиле прошёл полностью. Причина единичного сбоя не установлена. |
| Интерфейс | Первый общий прогон 17/18. В shell-reset потерян сигнал открытия вкладки до сброса. Два отдельных повтора без изменения таймаутов прошли полностью. Дополнительно проверены ссылка из настроек и меню без расширений. |

В тесте панели использованы только инертные MV3. Сторонние расширения в комплект не входят. Результаты [более ранних проверок](integrated160.md) нельзя переносить на все версии пакетов.

## Как повторить

Используйте исходники тега `v0.0.1-alpha.17`, [сборку Windows](../WINDOWS_INSTALLER.md#windows-x64-alpha17) и [подготовку комплекта](extensions-panel160.md#повтор-на-windows) с хешами из `scripts/integrated160.json`. Для TestInstall соберите через `scripts/build-installer.ps1` вариант с `-TestInstall`, для публикации без этого флага. В `$inspection` укажите путь к payload-inspection.json тестовой сборки, в `$fixtures` каталог media/test/data из Chromium, в `$out` новый каталог и в `$runtime` проверенный каталог браузера. В `$test17` и `$test16` передавайте только TestInstall соответствующих версий.

```powershell
cargo fmt --all --check
cargo clippy --locked --features windows-platform-codecs --lib --bin bundle -- -D warnings
cargo test --locked --features windows-platform-codecs --lib
python -B scripts/verify-integrated160.py --runtime $runtime
python -B scripts/test-package-release.py
New-Item -ItemType Directory -Path $out
$exe = Join-Path $runtime chrominimum.exe
node scripts/test-extensions160.cjs $exe "$out/panel" $out signed-mv3 --check-extensions-panel --ru --check-position
python -B scripts/test-windows-installer.py --installer $test17 --previous-installer $test16 --payload-inspection $inspection --media-fixtures $fixtures --output "$out/install"
node scripts/run-cm160-checks.cjs all --exe $exe --out "$out/ui"
node scripts/test-shell-reset.cjs $exe "$out/reset1"
node scripts/test-shell-reset.cjs $exe "$out/reset2"
node scripts/test-settings-section.cjs $exe "$out/manager" --check-redesign-toolbar --extensions-lab --check-extensions-link --ru
```

## Публикация

Архивы Linux и macOS на стандартном CEF 160 получены из [GitHub Actions](https://github.com/SargeMadovsky/ChroMinimum/actions/runs/52248811336) после проверок запуска и навигации. Прототип Windows из Actions не распространяется. Для Windows используется локально собранный установщик с модифицированным ядром.

Архивы проверены по архитектуре, составу, лицензиям, отсутствию профиля и контрольным суммам. Размеры и SHA-256 сверены с GitHub в черновике и после публикации. Для повтора скачайте файлы выпуска и выполните `sha256sum -c SHA256SUMS.txt`. [Журнал попыток](../RESEARCH.md#28-декабря--выпуск-alpha17).

| Файл | Байт | SHA-256 |
| --- | ---: | --- |
| ChroMinimum-0.0.1-alpha.17-linux-x64.tar.gz | 385462314 | `7c472715f37ecb8465ae60f9836c598afcb8e3abb0fb6feb17614df37c877297` |
| ChroMinimum-0.0.1-alpha.17-linux-x64.tar.gz.sha256 | 110 | `f49d924cc4920665f35005d9a18d79094cf56b5706a0073b8b18196f0c5cc7e2` |
| ChroMinimum-0.0.1-alpha.17-macos-arm64.tar.gz | 161966886 | `92c4291f5dd8705fa699bae879b33c75be276f49b77bf33e60953047b5147e32` |
| ChroMinimum-0.0.1-alpha.17-macos-arm64.tar.gz.sha256 | 112 | `3485011b5fc7771e2352d844e291ee2cb7c9338f078d39aea2edc39df24d5d50` |
| ChroMinimum-0.0.1-alpha.17-setup-x64.exe | 172388813 | `707799f5bc3be3b43b5b712f5103f50fa1707594864af6de483a720895ede6f8` |
| LICENSE | 1070 | `120cb3af52cf849444e405e467cd05f5bbca44fce4073f124e8d0a5fc599776d` |
| LICENSES-RUST.html | 133429 | `5dd73c6f141e8a6f78900ab95ec4e1faa20adceda3d41ae034a07ffb8632addd` |
| LICENSES-UPDATER.html | 84458 | `5b2c3489d2e6bfe325ce6e0b26da0454d42ad85f75c74976517df20f898e57b2` |
| SHA256SUMS.txt | 1126 | `329fee62f8f31c0654e657593bbcb34f3a70182377b0d8847f9438dc230bbd5f` |
| THIRD_PARTY.md | 3566 | `086765e4bda6bc2f0d3beb2e2ec50afa7cbf26a94da0543593a3ae6830a774a0` |
| cef-2ac1e63c992fa2987abb5eb247cd9a2c794cd526.zip | 5368382 | `d2ae74efb14cb31e8f2fb5c01ff45c647ee2b87a18408bc313b3a491e74231a3` |
| ffmpeg-69fcec9338cdd9f1c48ee80851c2edbb337328b7.zip | 25749181 | `d1a5cb6a8e4b5c2370dd572ecf27a96cac659d8b2e94a06d84a404f43c6d837d` |
