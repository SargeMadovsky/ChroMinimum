# Порт патчей на CEF 158 (кандидат)

База: CEF `158.0.3+g8c29be2+chromium-158.0.8127.18`, Chromium
`6449d9f9a6a906edff724b7b220199b3fde4615c`, CEF
`8c29be240971eebee960ac92114d3efccb5780ff`.

Порядок применения: 0001, 0002, 0003, 0004, 0005-windows-aac-adts-input,
0006–0013, 0005-download-bubble-anchor, 0014, 0015, 0016, 0017, 0018, 0019, 0020. Патчи
накладываются поверх дерева с уже применёнными патчами CEF.

Рецепт сборки 154 не менялся. Закреплённые SHA-256 всех 21 патча, `args.gn` и
локального кандидата `cm158-tabs` находятся в `recipe.json` (проверка:
`python scripts/verify-cef158-patches.py --runtime <dir>`). Папка пока не
подключена к скриптам сборки и релиза. Результаты проверки: docs/DECISIONS.md,
D048, D051–D056.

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
