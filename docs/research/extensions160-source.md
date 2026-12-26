# Полный uBlock Origin и Manifest V2 в Chromium 160

Проверены исходники [сборки Windows x64](../../patches/chromium/cef160/recipe.json) на CEF 160.1.0 и Chromium 160.0.8195.19.
Карта показывает, где принимаются решения и какие реализации сохранились. Совместимость требует отдельного запуска.

## Где Chromium останавливает MV2

1. [Парсер манифеста](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/common/extension.cc#98) принимает версии 2 и 3.
   При загрузке распакованного MV2 он добавляет предупреждение об устаревании.
2. [При загрузке из каталога](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/unpacked_installer.cc#239) Chromium запускает
   [PolicyCheck](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/policy_check.cc#18). Вызов `UserMayInstall` доходит до
   [StandardManagementPolicyProvider](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/chrome/browser/extensions/standard_management_policy_provider.cc#228).
   При положительном ответе `ShouldBlockExtensionEnable` установка заканчивается ошибкой `IDS_EXTENSIONS_CANT_INSTALL_MV2_EXTENSION`.
3. [ManifestV2Handler](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/manifest_v2_handler.cc#111) применяет запрет по умолчанию.
   [IsExtensionAffected](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/manifest_v2_util.cc#20) учитывает версию, тип и источник.
   Обычное расширение MV2 из каталога подпадает под запрет. Компоненты Chromium исключены.
4. При повторной проверке [MustRemainDisabled](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/chrome/browser/extensions/standard_management_policy_provider.cc#296)
   возвращает причину `DISABLE_UNSUPPORTED_MANIFEST_VERSION`. При [старте системы расширений](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/manifest_v2_handler.cc#196)
   Chromium пересматривает прежние отключения, затем отключает подходящие под запрет активные расширения.
   После обновления [MaybeReEnableExtension](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/manifest_v2_handler.cc#321) пересматривает ту же причину.
   Изменение одной функции `ShouldBlockExtensionInstallation` не затронет загрузку из каталога и повторные проверки.

## Что требуется uBlock Origin 1.78.2 для Chromium

| В пакете полного uBO | Что осталось в Chromium 160 |
|---|---|
| `background.html` без явного `persistent` | [По умолчанию фон постоянный](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/common/manifest_handlers/background_info.cc#58). [ProcessManager](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/process_manager.cc#113) создаёт для него отдельный контекст. |
| `webRequest`, `webRequestBlocking`, `<all_urls>` | [Описание разрешений](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/common/api/_permission_features.json#846) допускает блокировку у MV2. У MV3 она доступна только при установке через политику. |
| Обработчики запросов и заголовков в `js/traffic.js` | [Регистрация](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/api/web_request/web_request_api.cc#575) проверяет разрешение блокировки и наличие прав на сайты. При [отмене запроса](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/extensions/browser/api/web_request/extension_web_request_event_router.cc#3346) возвращается `ERR_BLOCKED_BY_CLIENT`. |
| Скрипты на `document_start`, вызовы из `js/vapi-background.js` | [tabs.executeScript, insertCSS и removeCSS](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/chrome/common/extensions/api/_api_features.json#785) объявлены для версий до MV2 включительно. |
| `browser_action` с `popup-fenix.html` и настройки `dashboard.html` | [browserAction](https://chromium.googlesource.com/chromium/src/+/5a8465c2f0d8a642643ed08b19b7070c354b5cad/chrome/common/extensions/api/_api_features.json#173) зависит от ключа манифеста. Отдельно проверяется открытие интерфейса из оболочки. |

## Границы эксперимента и переноса на следующий движок

В `ManifestV2Handler` проверить единое правило допуска для `ShouldBlockExtensionEnable`,
`DisableAffectedExtensions` и `MaybeReEnableExtension`. Последние две функции вызывают `manifest_v2_util` напрямую.
Для лабораторной сборки ограничить допуск тестовым профилем и проверенным пакетом MV2 с явным согласием.
Одного ID распакованного расширения недостаточно для подтверждения источника. Сохранить проверку целостности,
прав на сайты, режима разработчика, корпоративных ограничений и всех остальных причин отключения.

При переносе повторить установку и перезапуск, обновление с новыми правами, отзыв прав, отключение и удаление.
Проверить блокировку и разрешение запросов на локальном сервере, изменение заголовков, скрытие элементов и работу скриптлетов.
В контроле посторонний MV2 должен остаться запрещённым, отключённый пользователем пакет не должен запуститься,
а обычный MV3 должен сохранить декларативную фильтрацию без доступа к блокирующему `webRequest`.
