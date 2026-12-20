# Порт патчей на CEF 158 (кандидат)

База: CEF `158.0.3+g8c29be2+chromium-158.0.8127.18`, Chromium
`6449d9f9a6a906edff724b7b220199b3fde4615c`, CEF
`8c29be240971eebee960ac92114d3efccb5780ff`.

Порядок применения: 0001, 0002, 0003, 0004, 0005-windows-aac-adts-input,
0006–0013, 0005-download-bubble-anchor, 0014, 0015, 0016, 0017, 0018, 0019, 0020, 0021, 0022, 0023, 0024, 0025, 0026, 0027, 0028, 0029. Патчи
накладываются поверх дерева с уже применёнными патчами CEF.

Рецепт сборки 154 не менялся. Закреплённые SHA-256 всех 30 патчей, `args.gn` и
локальной alpha.14 `cm-alpha14/runtime` находятся в `recipe.json` (проверка:
`python scripts/verify-cef158-patches.py --runtime <dir>`). Сборка по умолчанию через Cargo не применяет эти патчи.
Для Windows требуется отдельная сборка CEF с профилем оптимизации.
Параметр `chrome_pgo_phase=2` требует соответствующего win64-профиля.
Для воспроизведения проверить `pgo_profile` в `recipe.json` и доступность этого файла
в дереве Chromium перед генерацией GN. Компилятор должен получить
`-fprofile-use` с выбранным профилем. См. [D068](../../../docs/DECISIONS.md).

0018-views-hosted-tabs — вкладки в одном окне Views (D051): дополнительные
вкладки не перепривязывают CefBrowserView, при закрытии основной вкладки
вид передаётся соседней; приватная команда 0x434d5304 открывает about:blank
вкладкой без New Tab Page. Накладывается после 0013 (общий файл
chrome_browser_host_impl.cc).

0019-shell-settings-section — раздел настроек оболочки в chrome://settings
(D052): пункт меню «ChroMinimum» первым, маршрут /chrominimum, раздел из
родных компонентов и connect-src chrominimum://settings. Данные отдаёт ядро.

0020-views-tab-strip-wheel — колесо мыши над полосой вкладок оболочки (вид
id 2002): pre-target обработчик окна Views передаёт его делегату окна как
приватную клавишу 0x434d, дельта — в native_key_code. API CEF не меняется.

0021-hide-inapplicable-settings — скрытие неработающих в ChroMinimum разделов и
пунктов chrome://settings (D057), а также всех Google/AI-настроек; корень
chrome://settings/ открывает раздел ChroMinimum. Меняет только WebUI-шаблоны и
маршруты (`resources.pak`), перелинковка `libcef.dll` не требуется.

0022-shell-settings-startup — блок «При запуске» в разделе ChroMinimum
(`chrome://settings/chrominimum`, D058): выбор режима (пустая страница /
ранее открытые вкладки / заданные страницы) и управление списком стартовых URL.
Меняет только `chrominimum_page/*` (`resources.pak`).

0023-shell-settings-search — блок «Поиск из адресной строки» в разделе ChroMinimum
(`chrome://settings/chrominimum`, D050, D059): выбор поисковой системы
(по умолчанию не выбрана), 4 предустановленных движка и добавление/удаление
пользовательских шаблонов и алиасов. Меняет только `chrominimum_page/*` (`resources.pak`).

0024-shell-settings-default-browser — блок «Браузер по умолчанию» в разделе
ChroMinimum (`chrome://settings/chrominimum`, D060): статус регистрации `http`/`https`
в Windows HKCU и кнопка открытия системных «Приложений по умолчанию». Меняет
только `chrominimum_page/*` (`resources.pak`).

0025-shell-settings-language — локализация EN/RU раздела ChroMinimum и блок
«Язык интерфейса» (`chrome://settings/chrominimum`, D062): переключатель
`auto` / `ru` / `en-US`, проверка установленных `.pak` и подсказка о перезапуске.
Меняет только `chrominimum_page/*` (`resources.pak`).

0026-shell-settings-new-tab-position — блок «Вкладки» в разделе ChroMinimum
(`chrome://settings/chrominimum`, D063): выбор порядка открытия новых вкладок
«в самом конце» (`end`) или «после активной» (`after_active`). Меняет только
`chrominimum_page/*` (`resources.pak`).

0027-shell-settings-reset — блок «Сброс настроек оболочки» и диалог подтверждения
`<cr-dialog>` в разделе ChroMinimum (`chrome://settings/chrominimum`, D064): явный
сброс `shell-settings`, `last-session`, `window-size` и прогрева запуска без
удаления профиля Chromium. Меняет только `chrominimum_page/*` (`resources.pak`).

0028-shell-settings-remove-core-updates — удаление строки и кнопки «Проверить
обновления ядра» из `chrome://settings/chrominimum` (D065; проверка обновлений
перенесена в окно «О программе», прогрев старта сохранён). Меняет только
`chrominimum_page/*` (`resources.pak`).

0029-background-web-tab — приватная Windows-функция `cm_open_background_web_tab`
для обычных фоновых HTTP(S)-ссылок. При создании вкладки Chromium получает
SiteInstance с учётом адреса. Первую навигацию запускает Rust. Патч сохраняет
прежнюю команду 0018 для пустых вкладок, служебных адресов и запасного пути.
Функция не выбирает конкретный процесс и не отключает изоляцию сайтов.
