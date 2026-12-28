# D094. Установка из интернет-магазина Chrome

28 декабря 2026 года. Windows x64, CEF 160.1.0, Chromium 160.0.8195.19. Переносимый комплект с оболочкой alpha.17 и новым ядром. Проверяли русскую [карточку Tab Session Manager](https://chromewebstore.google.com/detail/tab-session-manager/iaiomicjabeggjcfkbimgmglanimpnae?hl=ru&utm_source=ext_sidebar) без входа в аккаунт, в одноразовых профилях.

На странице нажмите «Установить» рядом с названием расширения и проверьте права. Сайт может отдельно предлагать скачать Chrome. Эта плашка остаётся даже после успешной установки.

![Запрос прав на историю и управление скачанными файлами](webstore160-store-consent-1.png)

![После установки на карточке видна кнопка удаления и новая вкладка в ChroMinimum](webstore160-store-finished.png)

![Tab Session Manager в меню после перезапуска](webstore160-panel-initial-1.png)

## Результаты

| Комплект | Что произошло после согласия |
| --- | --- |
| alpha.17 | Загрузка дошла до 99 %. Затем остались пустая полоса с «ОК» и индикатор магазина. В повторном тесте за 45 с расширение не появилось. |
| w1 | Установилась версия 7.4.0, но уведомление об успехе открыло отдельное окно Chromium. Повторная проверка зафиксировала оба посторонних окна. |
| w2 | Индикатор сменился кнопкой «Удалить из Chrome». Посторонних окон нет. Страница расширения открылась в соседней вкладке ChroMinimum. |

В w2 сначала отменили запрос и убедились, что расширений нет. После повторного нажатия и согласия в `chrome://extensions/` обнаружено одно расширение с ID из адреса магазина, состоянием ENABLED и источником FROM_STORE. Режим разработчика остался выключен. После перезапуска версия, источник и состояние сохранились. Семь проверок панели сопоставили положение кнопок, состояние в Chromium и видимость значка. Проверили отсутствие команды замены из CRX и удаление через меню с подтверждением.

В отдельном профиле проверили локальный импорт, запрос новых прав, смену версии и ключа, отказ при откате, возврат к списку и три строки меню. Ещё в одном профиле ядро отклонило испорченный CRX и изменённую папку. [Журнал попыток](../RESEARCH.md#28-декабря--установка-из-интернет-магазина-chrome) и [обезличенные данные](webstore160.json).

Из 236 файлов поставки изменилась только libcef.dll. Размер вырос на 512 байт до 309 120 000 байт. Хеши 18 файлов исходников совпали с результатом применения 16 патчей расширений. Время запуска, CPU и память браузера не измеряли. Изменение не добавляет новых служб или зависимостей. Магазин загружает пакет после согласия. Сами расширения могут обращаться к сети и выполнять фоновую работу.

Ограничения [D094](../DECISIONS.md#d094--установка-mv3-из-интернет-магазина-chrome-28-декабря-2026-года) распространяются на первую установку MV3. Автообновлений из магазина нет. Опыты с сайтом проводились через тестовый запуск с CDP и настоящие элементы управления Windows. Функции сохранения и восстановления сессий, другие расширения магазина, корпоративные политики, Linux и macOS не проверяли.

## Как повторить

Используйте Windows x64, PowerShell 7, Python с cryptography и Node с WebSocket. Подготовьте [ядро с патчем 0051](../../patches/chromium/cef160/experimental/README.md#интернет-магазин-chrome-d094). Для сопоставления с этими измерениями берите [снимок alpha.17](https://github.com/SargeMadovsky/ChroMinimum/tree/d86b58e) как основу, поверх серии расширений до 0050 примените 0051. В отдельной папке `$baseline` нужны исходники того снимка с его скриптами, в `$control` чистый комплект alpha.17 без профиля. Путь к пересобранной DLL передайте в `$engine`. Для другой сборки отдельно сверьте хеши. Выполняйте из корня текущей ревизии. Каталоги `$runtime` и `$out` должны быть новыми.

```powershell
python -B "$baseline/scripts/verify-integrated160.py" --runtime $control
if ($LASTEXITCODE) { throw 'Не совпал контроль' }
$pins = Get-Content -Raw docs/research/webstore160.json | ConvertFrom-Json
if ((Get-FileHash $engine).Hash -ne $pins.engine) { throw 'Проверьте хеш своего ядра' }
New-Item -ItemType Directory -Path $out -ErrorAction Stop
Copy-Item -LiteralPath $control -Destination $runtime -Recurse -ErrorAction Stop
Copy-Item -LiteralPath $engine -Destination "$runtime/libcef.dll" -Force -ErrorAction Stop
icacls.exe $runtime /grant '*S-1-15-2-1:(RX)' '*S-1-15-2-2:(RX)' /T /Q
if ($LASTEXITCODE) { throw 'Ошибка назначения прав AppContainer' }
$exe = Join-Path $runtime chrominimum.exe
node scripts/test-extensions160.cjs "$control/chrominimum.exe" "$out/control" $out webstore-install --ru --check-position
# В alpha.17 ожидается Timeout: enabled Tab Session Manager
node scripts/test-extensions160.cjs $exe "$out/store" $out webstore-install --ru --check-position
node scripts/test-extensions160.cjs $exe "$out/local" $out signed-mv3 --check-extensions-panel --ru --check-position
node scripts/test-extensions160.cjs $exe "$out/reject" $packages signed-reject --ru --check-position
```

Онлайн-сценарий устанавливает настоящее расширение в новом временном профиле и позволяет ему работать с заявленными правами. Потребуется доступ к текущей русской карточке магазина. Изменение карточки, текста кнопок или манифеста может повлиять на повтор. Последняя проверка использует локальный пакет uBlock Origin из [набора D080](extensions-signed160.md) в каталоге `$packages`. В репозитории пакетов расширений и пользовательских данных нет.
