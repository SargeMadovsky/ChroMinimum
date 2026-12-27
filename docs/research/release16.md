# D090. Выпуск ChroMinimum alpha.16

[Предварительный выпуск](https://github.com/SargeMadovsky/ChroMinimum/releases/tag/v0.0.1-alpha.16). Сборки 27 декабря 2026 года. Windows и macOS используют 67c080f, Linux и тег — 22e88f3. Коммиты отличаются только кодом и проверкой линковки для Linux. Автоматическое распространение ядра не запускалось.

## Windows x64

По сравнению с [D089](integrated160.md) в переносимом комплекте из 236 файлов заменилась только оболочка. CEF 160.1.0 и Chromium 160.0.8195.19 остались прежними. Встроенные снимки CERT Polska и URLhaus от 27 декабря, 129 474 и 2 588 записей до исключения пересечений. Гарантий полноты и актуальности после выпуска нет.

Установщик 172 385 185 байт против 170 842 282 в alpha.15. Inno Setup использовал один каталог из 32 файлов для двух режимов. На TestInstall с отдельной регистрацией проверены обновление с alpha.15 без русской локали (407 567 088 байт) и чистая установка с ней (408 760 719 байт), открытие HTML и PDF, запуск через загрузчик, sandbox сетевой службы, H.264, AAC, WebM и удаление без потери тестовых данных. Рабочую установку пользователя не трогали. В поставке нет ключа Google и самих расширений.

| Проверка | Результат |
| --- | --- |
| Форматирование, clippy, библиотечные тесты | Прошли, 101 тест |
| Повторная упаковка | Два сбоя с синтетической меткой из local-protection до исправления, 5 из 5 после |
| Интерфейс | Сразу 17 из 18. В startup-session таймаут close_window. Три попытки с недоставленным кликом, в диагностической перед кликом complete, hidden, hasFocus=true. Отдельный recovery1 5/5. Полный session-last прошёл со всеми пятью проверками восстановления. |
| Защита без согласия | Два раза 13 блокировок, 0 запросов за списками, 0 обращений к Safe Browsing, 0 утечек тестовых адресов. Карточка не стала видна в первом прогоне, показана во втором. В обоих было событие clients2.google.com. |
| Расширение | Подписанный uBO 1.78.0 → 1.78.2, два заблокированных ресурса, повторный запуск и переключение защиты. Предупреждение видно в окне и вкладке, запросов к blocked.localhost нет. Расширение загружало свои фильтры. |

Известное ограничение — нестабильность видимости полностью перекрытого окна. Этот прогон не доказывает надёжность первого кадра. Повторы и результаты сохранены в [журнале](../RESEARCH.md).

## Повтор

Используйте команды [сборки D089](integrated160.md#повтор-на-windows) и [проверки установщика](../WINDOWS_INSTALLER.md#windows-x64-alpha16) на отдельном профиле. Для проверки установщика нужны тестовые EXE обеих версий и файлы мультимедиа из media/test/data. Параметры $exe, $runtime, $trials и $packages определены в D089.

```powershell
python -B scripts/test-package-release.py
python -B scripts/verify-integrated160.py --runtime $runtime
node scripts/run-cm160-checks.cjs all --exe $exe --out "$trials/ui"
node scripts/test-startup-session.cjs $exe "$trials/recovery" --recovery-only
node scripts/test-startup-session.cjs $exe "$trials/session"
node scripts/test-local-protection.cjs $exe "$trials/guard" --settings
node scripts/test-extensions160.cjs $exe "$trials/ubo" $packages ubo-toolbar-install-crx --signed --ru --check-shell --check-position --manage --check-extension-tabs --check-local-protection
```

## Архивы и проверка публикации

На стандартном CEF 160 прошли запуск, локальная страница, навигация и штатное закрытие в Actions для [macOS ARM64](https://github.com/SargeMadovsky/ChroMinimum/actions/runs/52154160161/job/161271825220) и [Linux x64](https://github.com/SargeMadovsky/ChroMinimum/actions/runs/52154947290/job/161274351101). Две предыдущие попытки Linux завершились с кодом 133 при cef_initialize. После исправления D090 проверка через readelf и запуск с sandbox прошли. Функциональность Windows на других ОС не переносим по результатам этих тестов.

Перед публикацией проверены архитектура, исполнимые файлы, лицензии, отсутствие профиля и контрольные суммы архивов. SHA-256 и размеры всех файлов сверены с GitHub. Для повтора скачайте файлы выпуска и выполните `sha256sum -c SHA256SUMS.txt` в их каталоге.

| Файл | Байт | SHA-256 |
| --- | ---: | --- |
| ChroMinimum-0.0.1-alpha.16-linux-x64.tar.gz | 385451618 | `6cb1bdab56c89619001fcf55c129986f8baa60c45ff37fe7dcd5dd5bfab9de68` |
| ChroMinimum-0.0.1-alpha.16-linux-x64.tar.gz.sha256 | 110 | `f2d99e003d3b7b440ed870b6d0834b1c83b1b40f27b64e698bbc022681189d64` |
| ChroMinimum-0.0.1-alpha.16-macos-arm64.tar.gz | 161965853 | `87c6b4b41e6888c64c828e9f68cf3f70fe48632e21670b189ee8bdfe27e4ceb4` |
| ChroMinimum-0.0.1-alpha.16-macos-arm64.tar.gz.sha256 | 112 | `d9bb28abe8df0862433cf05d4a600fef2ce70931320fba7fa448fc40063c484a` |
| ChroMinimum-0.0.1-alpha.16-setup-x64.exe | 172385185 | `2171b9f52ebd3b284e5f172b1fae2770644d93f0a904079b0f02c961ef7e3456` |
| LICENSE | 1070 | `120cb3af52cf849444e405e467cd05f5bbca44fce4073f124e8d0a5fc599776d` |
| LICENSES-RUST.html | 133429 | `f5eca1da582377a75ecc594a7448c1a3862e1277c394e927cea6cd3ee8ba115c` |
| LICENSES-UPDATER.html | 84458 | `5b2c3489d2e6bfe325ce6e0b26da0454d42ad85f75c74976517df20f898e57b2` |
| SHA256SUMS.txt | 1126 | `e7a773955e0d40c0534715eb6fc0b1902718f87d8aba8521181ee68e7cd9c931` |
| THIRD_PARTY.md | 3566 | `086765e4bda6bc2f0d3beb2e2ec50afa7cbf26a94da0543593a3ae6830a774a0` |
| cef-2ac1e63c992fa2987abb5eb247cd9a2c794cd526.zip | 5368382 | `d2ae74efb14cb31e8f2fb5c01ff45c647ee2b87a18408bc313b3a491e74231a3` |
| ffmpeg-69fcec9338cdd9f1c48ee80851c2edbb337328b7.zip | 25749181 | `d1a5cb6a8e4b5c2370dd572ecf27a96cac659d8b2e94a06d84a404f43c6d837d` |
