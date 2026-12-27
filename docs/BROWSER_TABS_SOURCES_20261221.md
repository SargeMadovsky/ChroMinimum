# Браузеры, вкладки, память и ускорение Chromium: аннотированная библиография

Составлено 21.12.2026. Подборка широкая, но не исчерпывающая: собрать буквально все публикации по этим темам невозможно.

**Как читать**

- ⚠ – страница не открылась автоматически (защита от ботов, таймаут или ошибка сервера). Источник найден через поиск, сведения взяты из поисковой выдачи, аннотации или копии. В обычном браузере ссылка, скорее всего, откроется, но перед цитированием текст нужно проверить. Ссылки DOI на работы ACM тоже ведут на сайт с такой защитой и отдельно не помечены.
- **[Р]** – рецензируемая публикация; **[П]** – препринт или отчёт без подтверждённого рецензирования; **[В]** – материал разработчика браузера; **[С]** – статья в блоге, СМИ или на Хабре.
- Цифры в материалах **[В]** – собственные измерения разработчиков. Они сняты на разных устройствах и версиях, сравнивать их между собой нельзя.

## С чего начать

1. [Inside look at modern web browser](https://developer.chrome.com/blog/inside-browser-part1) – процессы браузера простым языком, четыре части.
2. [A Study of Tabbed Browsing Among Mozilla Firefox Users](https://www.dgp.toronto.edu/public_user/ravin/papers/chi2010_tabbedbrowsing.pdf) и [When the Tab Comes Due](https://doi.org/10.1145/3411764.3445585) – зачем люди открывают вкладки и почему не закрывают.
3. [Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) – состояния фоновой вкладки, включая заморозку и выгрузку.
4. [Optimal Heap Limits for Reducing Browser Memory Use](https://arxiv.org/abs/2204.10455) – как делить память между кучами нескольких вкладок.
5. [Pointer Compression in V8](https://v8.dev/blog/pointer-compression) – один из крупнейших шагов по экономии памяти в Chromium.
6. [Chromium: Speed](https://chromium.googlesource.com/chromium/src/+/main/docs/speed/README.md) – вход в документацию проекта по производительности.

---

## 1. Современные браузеры: архитектура и безопасность

### Научные работы и книги

- **[Р]** Reis C., Gribble S. *Isolating Web Programs in Modern Browser Architectures.* EuroSys, 2009. [DOI](https://doi.org/10.1145/1519065.1519090) · [страница Google Research](https://research.google/pubs/isolating-web-programs-in-modern-browser-architectures/). Обоснование многопроцессной архитектуры: веб-программы разделяются по процессам ОС.
- **[П]** Barth A., Jackson C., Reis C. *The Security Architecture of the Chromium Browser.* Технический отчёт, 2008. [PDF](https://css.csail.mit.edu/6.858/2018/readings/chromium.pdf). Разделение на «ядро браузера» и движок отрисовки в песочнице; оценка на прошлых уязвимостях.
- **[Р]** Reis C., Moshchuk A., Oskov N. *Site Isolation: Process Separation for Web Sites within the Browser.* USENIX Security, 2019, с. 1661–1678. [Страница и PDF](https://www.usenix.org/conference/usenixsecurity19/presentation/reis). Отдельный процесс для каждого сайта и цена этого решения. Ключевой источник для объяснения, почему Chromium расходует много памяти.
- **[П]** Lim J. и др. *SoK: On the Analysis of Web Browser Security.* 2021. [arXiv:2112.15561](https://arxiv.org/abs/2112.15561). Обзор защитных механизмов основных браузеров.
- **[П]** Zheng, Wang, Liu, Payer. *SoK: Taxonomizing the Low-Level Attack Surface of Modern Web Browsers.* 2026. [arXiv:2606.16646](https://arxiv.org/abs/2606.16646). Свежая систематизация низкоуровневых поверхностей атаки.
- Panchekha P., Harrelson C. *Web Browser Engineering.* Oxford University Press. [Бесплатная онлайн-версия](https://browser.engineering). Учебник: браузер пишется с нуля на Python.
- Grigorik I. *High Performance Browser Networking.* O'Reilly. [Бесплатная онлайн-версия](https://hpbn.co). Сетевой стек браузера и его влияние на скорость.

### Документация и материалы разработчиков

- **[В]** [Multi-process Architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/) – исходный проектный документ Chromium.
- **[В]** [Process Model and Site Isolation](https://chromium.googlesource.com/chromium/src/+/main/docs/process_model_and_site_isolation.md) – актуальная модель процессов: когда вкладки делят процесс, а когда нет.
- **[В]** [Site Isolation](https://www.chromium.org/Home/chromium-security/site-isolation/) – накладные расходы памяти: 10–13 % на десктопе (Chrome 67) и 3–5 % на Android (Chrome 77).
- **[В]** Kosaka M. [Inside look at modern web browser](https://developer.chrome.com/blog/inside-browser-part1) – иллюстрированное введение.
- **[В]** Harrelson C. [RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture) – современный конвейер отрисовки.
- [How browsers work](https://web.dev/articles/howbrowserswork) – классическая статья о разборе HTML, раскладке и отрисовке.
- **[В]** ⚠ Mozilla. [Project Fission](https://wiki.mozilla.org/Project_Fission) и [Introducing Firefox's new Site Isolation Security Architecture](https://hacks.mozilla.org/2021/05/introducing-firefox-new-site-isolation-security-architecture/), 2021 – изоляция сайтов в Firefox.
- **[В]** [Speedometer 3](https://browserbench.org/announcements/speedometer3/), 11.03.2024 – общий тест скорости, созданный командами Blink, Gecko и WebKit.

### На русском языке

- ⚠ [Принципы работы современных веб-браузеров](https://cyberleninka.ru/article/n/printsipy-raboty-sovremennyh-veb-brauzerov), КиберЛенинка.
- ⚠ [Анализ функциональных свойств современных браузеров](https://cyberleninka.ru/article/n/analiz-funktsionalnyh-svoystv-sovremennyh-brauzerov), КиберЛенинка. Работе около десяти лет, годится для исторического сравнения.
- **[С]** ⚠ [Google Chrome исполнилось 17 лет](https://habr.com/ru/articles/944858/), Хабр – история браузера.

---

## 2. Управление вкладками браузера

### Как люди пользуются вкладками

- **[Р]** Weinreich H., Obendorf H., Herder E., Mayer M. *Not Quite the Average: An Empirical Study of Web Use.* ACM TWEB, 2008. [DOI](https://doi.org/10.1145/1326561.1326566) · [PDF](https://www.makinggood.ac.nz/media/1279/weinreich_2008_empirical_study_of_web_use.pdf). Длительное наблюдение за 25 участниками: окна и вкладки частично вытеснили кнопку «Назад».
- **[Р]** Dubroy P., Balakrishnan R. *A Study of Tabbed Browsing Among Mozilla Firefox Users.* CHI, 2010. [DOI](https://doi.org/10.1145/1753326.1753426) · [PDF](https://www.dgp.toronto.edu/public_user/ravin/papers/chi2010_tabbedbrowsing.pdf). 21 участник, 13–21 день записи. Переключение вкладок – второй по важности способ навигации после перехода по ссылкам.
- **[Р]** Huang J., White R. *Parallel Browsing Behavior on the Web.* Hypertext, 2010. [DOI](https://doi.org/10.1145/1810617.1810622) · [PDF](https://jeffhuang.com/papers/ParallelBrowsing_HT10.pdf). Журналы миллионов пользователей: вкладки распределяют активность, а не увеличивают её.
- **[П]** von der Weth C., Hauswirth M. *Analysing Parallel and Passive Web Browsing Behavior…* 2014. [arXiv:1402.5255](https://arxiv.org/abs/1402.5255). Проект DOBBS: данные о параллельном и пассивном просмотре.
- **[Р]** Chang J. C. и др. *When the Tab Comes Due: Challenges in the Cost Structure of Browser Tab Usage.* CHI, 2021. [DOI](https://doi.org/10.1145/3411764.3445585) · [пересказ CMU](https://www.cmu.edu/news/stories/archives/2021/may/overcoming-tab-overload.html). Почему вкладки копятся. В одной из частей исследования около 25 % участников сообщили о сбоях браузера или компьютера из-за их числа.
- **[Р]** Ma R., Lassila H., Nurgalieva L., Lindqvist J. *When Browsing Gets Cluttered: Exploring and Modeling Interactions of Browsing Clutter, Browsing Habits, and Coping.* CHI, 2023. [DOI](https://doi.org/10.1145/3544548.3580690) · ⚠ [Aalto](https://aaltodoc.aalto.fi/items/caa81f3e-5e2a-4e36-956e-082b9b10829f). 16 интервью и опрос 400 человек о «захламлении» браузера.
- **[С]** Nielsen Norman Group. [Page Parking: Multi-Tab Mania](https://www.nngroup.com/articles/multi-tab-page-parking/), 2015 – приём «открыть сейчас, просмотреть потом».

### Новые интерфейсы и автоматическая группировка

- **[Р]** Hahn N., Chang J. C., Kittur A. *Bento Browser: Complex Mobile Search Without Tabs.* CHI, 2018. [DOI](https://doi.org/10.1145/3173574.3173825). Замена вкладок для сложного поиска на телефоне.
- **[Р]** Chang J. C. и др. *Tabs.do: Task-Centric Browser Tab Management.* UIST, 2021. [DOI](https://doi.org/10.1145/3472749.3474777) · [PDF](https://par.nsf.gov/servlets/purl/10358962). Вкладки как задачи, а не как список страниц.
- **[П]** Kuznetsov A. и др. *Fuse: In-Situ Sensemaking Support in the Browser.* 2022. [arXiv:2208.14861](https://arxiv.org/abs/2208.14861). Боковая панель для сбора материалов; 22 месяца реального использования.
- **[Р]** Muñoz Martinez, Shepherd. *Optimising Tab Management with Machine Learning to Improve User Experience.* Springer LNCS, 2025. [Страница](https://link.springer.com/chapter/10.1007/978-3-031-93412-4_24). Сравнение K-means и DBSCAN; в итоговом опросе (n = 41) значимой разницы в предпочтениях не найдено.
- **[П]** Jiang, Xia. *Orca: Browsing at Scale…* 2025. [arXiv:2505.22831](https://arxiv.org/abs/2505.22831). Работа сразу со множеством страниц с помощью ИИ.
- **[П]** Hu и др. *ITO: Real-time Browser Tab Orchestration Through Intent Detection.* 2026. [arXiv:2608.09107](https://arxiv.org/abs/2608.09107). Группировка по намерению пользователя; лабораторная проверка (12 человек) и две недели в реальных условиях (11 человек).

Найдены только в списке литературы ITO, сами работы я не открывал: Hisatomi, Tajima – группировка вкладок по структуре графа (UIST Adjunct, 2025); Dipin K P, Bose, Pal – *User Friendly Tab Management in Web Browsers* (CCNC, 2019).

### Возможности браузеров и API

- **[В]** [chrome.tabs](https://developer.chrome.com/docs/extensions/reference/api/tabs) – API для расширений: `discard()`, `autoDiscardable`, `frozen` (с Chrome 132). [chrome.tabGroups](https://developer.chrome.com/docs/extensions/reference/api/tabGroups) – группы вкладок.
- **[В]** [Вертикальные вкладки в Chrome](https://blog.google/products-and-platforms/products/chrome/new-chrome-productivity-features/), 07.04.2026.
- **[С]** ⚠ [Split View в Chrome](https://www.techcrunch.com/2026/02/19/as-browser-wars-heat-up-chrome-adds-new-productivity-features/), TechCrunch, 19.02.2026 – две страницы в одной вкладке.
- **[В]** ⚠ Mozilla. [Группы вкладок в Firefox](https://blog.mozilla.org/en/firefox/tab-groups-community/), 2025, и [группировка локальной ИИ-моделью](https://blog.mozilla.org/en/firefox/ai-tab-groups/), 05.11.2025 – во второй статье модель для заголовков уменьшена с 1 ГБ до 57 МБ.
- **[С]** ⚠ [В поисках идеального группировщика вкладок](https://habr.com/en/post/538378/), Хабр – обзор расширений.

---

## 3. Распределение памяти при работе с вкладками

### Научные работы

- **[Р]** Degenbaev U. и др. *Idle Time Garbage Collection Scheduling.* PLDI, 2016. [DOI](https://doi.org/10.1145/2908080.2908106) · [Google Research](https://research.google/pubs/idle-time-garbage-collection-scheduling/) · ⚠ [версия для ACM Queue](https://queue.acm.org/detail.cfm?id=2977741). Сборка мусора в паузах между кадрами.
- **[Р]** Boroumand A. и др. *Google Workloads for Consumer Devices: Mitigating Data Movement Bottlenecks.* ASPLOS, 2018. [DOI](https://doi.org/10.1145/3173162.3173177) · [PDF](https://rausavar.github.io/pubs/asplos18-pim-final.pdf). 62,7 % энергии системы уходит на перемещение данных; отдельно разобраны переключение вкладок в Chrome и сжатие памяти (ZRAM).
- **[Р]** Vilk J., Berger E. *BLeak: Automatically Debugging Memory Leaks in Web Applications.* PLDI, 2018. [DOI](https://doi.org/10.1145/3192366.3192376) · [код](https://github.com/plasma-umass/BLeak) · ⚠ [версия в CACM](https://cacm.acm.org/research/bleak). Устранение найденных утечек сократило рост кучи в среднем на 94 %.
- **[Р]** Qazi I. A. и др. *Mobile Web Browsing Under Memory Pressure.* ACM SIGCOMM CCR 50(4), 2020. [DOI](https://doi.org/10.1145/3431832.3431837) · [PDF](https://cs.brown.edu/~tab/papers/CCR20.pdf). Сколько памяти занимают страницы, как она делится между компонентами браузера и что происходит при её нехватке.
- **[Р]** Kirisame M., Shenoy P., Panchekha P. *Optimal Heap Limits for Reducing Browser Memory Use.* OOPSLA, 2022. [DOI](https://doi.org/10.1145/3563323) · [arXiv:2204.10455](https://arxiv.org/abs/2204.10455). «Правило квадратного корня» для размера кучи; прототип MemBalancer для V8 экономит около 16 % памяти при том же времени сборки мусора. Подробнее – в разделе 5.
- **[Р]** Oliveira G. F. и др. *Extending Memory Capacity…* IEEE Access, 2023. Энергонезависимая память как подкачка для Chrome; память и задержка переключения вкладок измерены вместе. Ссылки и цифры – в разделе 5.
- **[П]** *SWAM*, 2023, [arXiv:2306.08345](https://arxiv.org/abs/2306.08345), и *Ariadne*, 2025, [arXiv:2502.12826](https://arxiv.org/abs/2502.12826). Смежная тема: подкачка и сжатие памяти на мобильных устройствах.
- **[П]** Napper и др. *Memory Management Using Tab Discard and Reload Prediction.* Technical Disclosure Commons, 2020. [Страница](https://www.tdcommons.org/dpubs_series/3035). Прогноз возврата к вкладке перед её выгрузкой. Не рецензировалась.

### Заморозка и выгрузка вкладок

- **[В]** [Page Lifecycle API](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) и [спецификация WICG](https://wicg.github.io/page-lifecycle/) – состояния страницы от активной до выгруженной.
- **[В]** [Tab Discarding in Chrome](https://developer.chrome.com/blog/tab-discarding) и [проектный документ ChromeOS](https://www.chromium.org/chromium-os/chromiumos-design-docs/tab-discarding-and-reloading/) – исходный механизм выгрузки.
- **[В]** [Memory Saver и Energy Saver для разработчиков](https://developer.chrome.com/blog/memory-and-energy-saver-mode); [новые настройки, 29.10.2024](https://blog.google/products/chrome/google-chrome-performance-controls-october-2024/) – три уровня экономии; [справка на русском](https://support.google.com/chrome/answer/12929150?hl=ru).
- **[В]** [Freezing on Energy Saver](https://developer.chrome.com/blog/freezing-on-energy-saver), 20.01.2025 – с Chrome 133 замораживаются скрытые беззвучные вкладки, которые сильно нагружают процессор.
- **[В]** Исходный код Chromium: [Performance Manager](https://chromium.googlesource.com/chromium/src/+/main/components/performance_manager/README.md) и [page_discarding_helper.cc](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/performance_manager/policies/page_discarding_helper.cc) – по каким правилам выбирается вкладка для выгрузки.
- **[В]** ⚠ Microsoft Edge, «спящие вкладки»: [09.12.2020](https://blogs.windows.com/msedgedev/2020/12/09/sleeping-tabs-beta-performance/) – в среднем на 32 % меньше памяти; [16.12.2026](https://blogs.windows.com/msedgedev/2026/12/16/edge-makes-the-most-of-your-memory-with-improved-sleeping-tabs/) – таймер по умолчанию сокращён с 2 часов до 15 минут. Экономия около 138 МБ относится к устройствам с самым высоким расходом памяти, это не среднее значение (⚠ [разбор Help Desk Geek](https://helpdeskgeek.com/edge-improves-sleeping-tabs-reclaim-more-memory/)).
- **[В]** ⚠ [Tab Unloading in Firefox 93](https://hacks.mozilla.org/2021/10/tab-unloading-in-firefox-93/), 2021, и открытая [документация](https://firefox-source-docs.mozilla.org/browser/tabunloader/index.html) – выгрузка при нехватке памяти.
- **[С]** [How Safari's tab groups consume memory](https://eclecticlight.co/2021/11/12/how-safaris-tab-groups-consume-memory/), 12.11.2021 – независимый замер: в среднем более 120 МБ на вкладку.

### Аллокаторы, кучи и сборка мусора

- **[В]** [PartitionAlloc Design](https://chromium.googlesource.com/chromium/src/+/main/base/allocator/partition_allocator/PartitionAlloc.md) – собственный аллокатор Chromium.
- **[В]** [Advanced memory management and more](https://blog.chromium.org/2021/03/advanced-memory-management-and-more.html), 11.03.2021 – Chrome 89 на Windows: до 22 % меньше памяти в процессе браузера и до 8 % в процессе отрисовки. [Продолжение](https://blog.chromium.org/2021/04/efficient-and-safe-allocations-everywhere.html), 12.04.2021.
- **[В]** [Pointer Compression in V8](https://v8.dev/blog/pointer-compression), 30.03.2020, и [Pointer compression in Oilpan](https://v8.dev/blog/oilpan-pointer-compression), 28.11.2022 – сжатие указателей в кучах JavaScript и C++.
- **[В]** [Optimizing V8 memory consumption](https://v8.dev/blog/optimizing-v8-memory), 07.10.2016 – около 50 % снижения средней кучи на выбранном наборе мобильных страниц.
- **[В]** [A lighter V8](https://v8.dev/blog/v8-lite), 12.09.2019 – в среднем на 18 % меньше кучи на типичных сайтах.
- **[В]** [Trash talk: the Orinoco garbage collector](https://v8.dev/blog/trash-talk), 03.01.2019, и [High-performance garbage collection for C++](https://v8.dev/blog/high-performance-cpp-gc), 26.05.2020 – устройство сборщиков мусора.
- **[В]** [MiraclePtr](https://security.googleblog.com/2024/01/miracleptr-protecting-users-from-use.html), 11.01.2024 – обратная сторона: защита добавила процессу браузера 5,5–8 % памяти на десктопе.
- **[В]** ⚠ [Improving memory usage in Microsoft Edge](https://blogs.windows.com/msedgedev/2020/06/17/improving-memory-usage/), 17.06.2020 – новая куча Windows, до 27 % экономии во внутреннем тесте.

### Чем измерять

- **[В]** Chromium: [MemoryInfra](https://chromium.googlesource.com/chromium/src/+/main/docs/memory-infra/README.md), [Key Concepts](https://chromium.googlesource.com/chromium/src/+/main/docs/memory/key_concepts.md), [Memory tools](https://chromium.googlesource.com/chromium/src/+/main/docs/memory/tools.md). Второй документ стоит прочитать до любых замеров: показатели памяти легко спутать.
- **[В]** [Fix memory problems](https://developer.chrome.com/docs/devtools/memory-problems) – поиск утечек в Chrome DevTools.
- **[В]** [measureUserAgentSpecificMemory()](https://web.dev/articles/monitor-total-page-memory-usage) и [спецификация](https://wicg.github.io/performance-measure-memory/) – измерение памяти страницы из кода.
- [MemLab](https://engineering.fb.com/2022/09/12/open-source/memlab/), Meta, 12.09.2022 – автоматический поиск утечек JavaScript.

### На русском языке

- **[С]** [Hibernate в Яндекс.Браузере](https://habr.com/ru/companies/yandex/articles/423507/), 2018 – состояние вкладки сохраняется на диск и восстанавливается без перезагрузки страницы, когда свободной памяти меньше 600 МБ; у пользователей с большим числом вкладок экономия более 330 МБ.
- **[С]** [Доклад команды Яндекс.Браузера](https://habr.com/ru/company/yandex/blog/442456) об экономии ресурсов.
- **[С]** Логвинов. [История одной проблемы со Speedometer, или Как Chromium управляет памятью](https://habr.com/ru/post/436154).
- **[С]** [Девять вопросов о работе с памятью в V8](https://habr.com/ru/companies/ruvds/articles/350240/).
- **[С]** [27-байтный ответ телеметрии… подвешивает Claude Desktop](https://habr.com/ru/articles/1113476/) – разбор утечки файловых дескрипторов в приложении на Chromium 152. По теме памяти полезен раздел об адресном пространстве: 1,5 ТиБ зарезервировано, но реально занято около 1,5 ГиБ.

---

## 4. Оптимизация и ускорение Chromium

### Движок, сборка и графика

- **[В]** Компиляторы V8: [Sparkplug](https://v8.dev/blog/sparkplug), 27.05.2021 (+5–15 % в реальных тестах); [Maglev](https://v8.dev/blog/maglev), 05.12.2023; [Leaving the Sea of Nodes](https://v8.dev/blog/leaving-the-sea-of-nodes), 25.03.2025.
- **[В]** [Profile Guided Optimization и Tab Throttling](https://blog.chromium.org/2020/08/chrome-just-got-faster-with-profile.html), 25.08.2020 – страницы загружаются до 10 % быстрее.
- **[В]** Документация сборки: [PGO](https://chromium.googlesource.com/chromium/src/+/main/docs/pgo.md), [Orderfile](https://chromium.googlesource.com/chromium/src/+/main/docs/orderfile.md), [Speed](https://chromium.googlesource.com/chromium/src/+/main/docs/speed/README.md). Нужна тем, кто собирает Chromium сам.
- **[В]** [Skia Graphite](https://blog.google/chromium/introducing-skia-graphite-chromes/), 08.07.2025 – новый графический движок, около +15 % в MotionMark 1.3 на MacBook Pro M3.
- **[В]** Результаты тестов по годам: [март 2022](https://blog.chromium.org/2022/03/how-chrome-became-highest-scoring.html) (+83 % в Speedometer за годы работы), [Android, 04.12.2024](https://blog.google/chromium/doubling-speedometer-scores-android/), [05.06.2025](https://blog.google/chromium/chrome-achieves-highest-score-ever-on/) (+22 % с августа 2024), [04.06.2026](https://blog.google/chromium/a-double-victory-for-web-speed-chrome-breaks-records-again-on-speedometer-31-and-jetstream-3/) (+5 % в Speedometer 3.1, +10 % в JetStream 3).

### Навигация и фоновые вкладки

- **[В]** [Back/forward cache](https://web.dev/articles/bfcache) – мгновенный возврат на предыдущую страницу; [отказ от события unload](https://developer.chrome.com/docs/web-platform/deprecating-unload), которое этому мешает.
- **[В]** [Prerender pages](https://developer.chrome.com/docs/web-platform/prerender-pages) – предварительная отрисовка через Speculation Rules. Ускоряет переход, но расходует память.
- **[В]** Ограничение фоновых таймеров: [Chrome 57](https://blog.chromium.org/2017/03/reducing-power-consumption-for.html), 14.03.2017 (в среднем 1 % ядра на вкладку), и [Chrome 88](https://developer.chrome.com/blog/timer-throttling-in-chrome-88).

### Научные работы

- **[Р]** Wang X. S. и др. *Demystifying Page Load Performance with WProf.* NSDI, 2013. [PDF](https://homes.cs.washington.edu/~arvind/papers/wprof.pdf). 350 страниц: вычисления занимают до 35 % критического пути загрузки.
- **[Р]** *WProf-M*, продолжение для мобильных браузеров. ⚠ [PDF](https://www.cs.stonybrook.edu/~arunab/papers/wprofm.pdf) – сервер вернул ошибку, выходные данные не проверены.
- **[Р]** Netravali R. и др. *Polaris: Faster Page Loads Using Fine-grained Dependency Tracking.* NSDI, 2016. [PDF](https://www.cs.princeton.edu/~ravian/publications/polaris_nsdi16.pdf). Планировщик загрузки по точному графу зависимостей; работает в обычных браузерах.
- **[П]** Gonçalves N. и др. *Energy Efficiency of Web Browsers in the Android Ecosystem.* 2022. [arXiv:2205.11399](https://arxiv.org/abs/2205.11399). Самого экономичного браузера на все случаи нет: результат зависит от сценария.

### На русском языке

- **[С]** [Выжимаем все соки из Chromium на Linux](https://habr.com/ru/articles/339238/), 2017 – флаги запуска. Многое устарело: проверяйте каждый флаг в своей версии.

---

## 5. Дополнение: память и задержка при возврате на вкладку

Второй поиск, тоже 21.12.2026: размер кучи V8 и паузы сборки мусора, MemBalancer, PartitionAlloc. Первыми стоят работы, где расход памяти и задержка измерены вместе.

### Память и задержка вместе: браузеры

- **[Р]** Oliveira G. F. и др. *Extending Memory Capacity in Modern Consumer Systems With Emerging Non-Volatile Memory.* IEEE Access, 2023. ⚠ [DOI](https://doi.org/10.1109/ACCESS.2023.3317884) · [arXiv:2111.02325](https://arxiv.org/abs/2111.02325). **Самое близкое к теме.** Метрики: сколько вкладок открывается до первой выгрузки и сколько длится переключение.
  - Пользователи: 114 человек, 3 месяца, 62 243 переключения; 67,3 % из них быстрее 250 мс (порог, который авторы считают приемлемым).
  - Лаборатория: 4 ГБ DRAM с подкачкой на Optane против 8 ГБ DRAM с ZRAM. Вкладок помещается на 24 % больше, но при 21–40 вкладках доля переключений дольше 250 мс растёт с 2 до 5,5 % (с Zswap – 3 %).
  - Ограничение: измерено время до появления кадра у открытых вкладок, а не перезагрузка выгруженной и не отклик на первое действие.
- **[С]** cmux. [RFC: keep memory flat as tabs, terminals and chats grow](https://github.com/manaflow-ai/cmux/issues/20856), 15.10.2026. Инженерный отчёт, без рецензирования, один Mac mini M4 с 16 ГБ.
  - Память на вкладку: Chrome 155 – 116 МБ, Firefox 158 – 112 МБ, Safari 27 – около 124 МБ. 60 вкладок в Chrome – 7,4 ГБ.
  - Возврат в самом cmux (не в Chrome): тёплая вкладка видна через ~160 мс, выгруженная – через 0,7–1,1 с, ещё 0,3–0,8 с до первой отрисовки.
  - Ограничение: реальная нехватка памяти не воспроизводилась.
- **[Р]** Qazi I. A. и др., CCR 2020 (ссылки в разделе 3). При критической нехватке памяти среднее время загрузки страницы растёт на 28,2 %, а 6,3 % страниц аварийно закрываются. Это загрузка, а не возврат на вкладку.
- **[В]** Zhao Y. [Multigenerational LRU Framework](https://lwn.net/Articles/849415/), 2021; [обзор LWN](https://lwn.net/Articles/851184/), [документация ядра](https://www.kernel.org/doc/html/latest/admin-guide/mm/multigen_lru.html). Вытеснение страниц памяти в Linux; проверено в ChromeOS: на 96 % меньше выгрузок вкладок из-за нехватки памяти и на 59 % меньше аварийных завершений. Время переключения вкладок не приведено.
- **[Р]** Habib и др. *System Design and Evaluation of a Tab Management Extension.* IJCA, 03.2026. [DOI](https://doi.org/10.5120/ijca2026926613). Тема совпадает точно, но опираться на работу не стоит: аннотация обещает экономию памяти и малую задержку восстановления, а в разделе результатов чисел для них нет.

### Память и задержка вместе: мобильные системы

Здесь измеряют возврат в приложение, а не на вкладку, зато методика почти та же. Chrome и Firefox есть среди тестовых приложений Fleet и SWAM.

- **[Р]** Huang и др. *More Apps, Faster Hot-Launch on Mobile Devices via Fore/Background-aware GC-Swap Co-design* (Fleet). ASPLOS, 2024. [DOI](https://doi.org/10.1145/3620666.3651377) · [PDF](http://liqingan.cn/doc/asplos24_gc_swap_codesign.pdf). Сборщик мусора и подкачка мешают друг другу; согласование даёт возврат в 1,59 раза быстрее и в 1,21 раза больше приложений в памяти.
- **[Р]** Challa, Song, Jiang. *MemSaver.* ICPE, 2024. [DOI](https://doi.org/10.1145/3629526.3645050). До 60 % памяти приложения высвобождается, а время переключения, по аннотации, остаётся приемлемым.
- **[Р]** Son и др. *ASAP.* USENIX ATC, 2021. [PDF](https://www.usenix.org/system/files/atc21-son.pdf). При нехватке памяти переключение длится до 4 раз дольше; упреждающая загрузка страниц памяти сокращает его в среднем на 22–28 %.
- *SWAM* и *Ariadne* (ссылки в разделе 3). SWAM: запуск на 36 % и отклик на 41 % быстрее. Ariadne: повторный запуск примерно вдвое быстрее.

### Размер кучи V8, MemBalancer и паузы сборки мусора

- **MemBalancer, сверка по полному тексту** ([arXiv:2204.10455](https://arxiv.org/abs/2204.10455)). Сайты проверяли по одному, парами и тройками вкладок. Средняя куча меньше на 16,0 % при равном времени сборки, либо время сборки меньше до 49 % при равной памяти. Паузы, фрагментация и приоритет фоновых вкладок **не оценивались**: авторы относят это к будущей работе.
- **[С]** Panchekha P. [Optimal Heap Limits for Generational GCs](https://pavpanchekha.com/blog/membalancer-generational.html), 05.11.2023. Один из авторов переносит правило на сборщик с поколениями, как в V8. Только теория.
- **[С]** Wingo A. [Three approaches to heap sizing](https://wingolog.org/archives/2023/01/27/three-approaches-to-heap-sizing), 27.01.2023, и [Whippet progress update](https://wingolog.org/archives/2024/09/18/whippet-progress-update-feature-complete), 18.09.2024. Независимая реализация MemBalancer и критика: частая смена размера кучи и неясность графиков статьи.
- **[Р]** Tavakolisomeh и др. *Heap Size Adjustment with CPU Control.* MPLR, 2023. [DOI](https://doi.org/10.1145/3617651.3622988). Размер кучи подбирается по доле процессора, отданной сборщику; измерены память, задержка и энергия. Java, не браузер.
- **[Р]** *FlexHeap.* PACMPL, 06.2026. [DOI](https://doi.org/10.1145/3808247). Динамическое деление памяти между кучей и кешем ввода-вывода. Серверная Java, ссылается на MemBalancer.
- **[Р]** Naseer U., Benson T. *JS Capsules.* POMACS, 2023. [DOI](https://doi.org/10.1145/3579327). Память JavaScript на тысяче популярных сайтов в Android: заметная часть расхода лежит вне кучи V8, в DOM и отрисовке.
- **[Р]** Wagner G. и др. *Compartmental Memory Management in a Modern Web Browser.* ISMM, 2011. [PDF](http://www.christianwimmer.at/Publications/Wagner11a/Wagner11a.pdf). Отдельные кучи по источникам в Firefox: при 50 открытых вкладках пауза сборки сократилась примерно на 80 %. Старая, но редкая работа именно о паузах и числе вкладок.
- **[В]** [One small step for Chrome, one giant heap for V8](https://v8.dev/blog/heap-size-limit), 09.02.2017 – как V8 ведёт себя у предела кучи.

### PartitionAlloc, кеш потока и фрагментация

- **[Р]** Upadhyay, Venkat. *Shiny Objects: Object-Centric Characterization of Chromium.* POMACS 10(1), 03.2026. [DOI](https://doi.org/10.1145/3788102) · [PDF](https://www.cs.virginia.edu/venkat/papers/sigmetrics2026.pdf). **Лучшее по этой теме.** 12 нагрузок: мелкие «зомби-объекты» удерживают целые страницы памяти и не дают их вернуть системе. Авторы предлагают размещать объекты с учётом срока жизни. Кеш потока отдельно не сравнивается.
- **[В]** [thread_cache.h](https://chromium.googlesource.com/chromium/src/base/allocator/partition_allocator/+/a6fd7d15807e10a2c17e9854bc28e714ad43ce4b/src/partition_alloc/thread_cache.h) – исходный код кеша потока: периодическая очистка с интервалом от 1 секунды до 1 минуты, порог – 500 КБ.
- **[В]** ⚠ [Issue 40642257](https://issues.chromium.org/issues/40642257) – обсуждение PartitionAlloc в многопоточной среде. По поисковой выдаче: чем крупнее пакет заполнения кеша, тем больше попаданий и тем больше памяти.
- **[В]** [raw_ptr.md](https://chromium.googlesource.com/chromium/src/+/main/base/memory/raw_ptr.md) – цена защиты указателей: дополнительные 4 байта иногда переводят объект в более крупный размерный класс.
- **[Р]** Powers B. и др. *Mesh: Compacting Memory Management for C/C++ Applications.* PLDI, 2019. [DOI](https://doi.org/10.1145/3314221.3314582) · [arXiv:1902.04738](https://arxiv.org/abs/1902.04738). Уплотнение без перемещения объектов: память Firefox в Speedometer 2.0 меньше на 16 %.
- **[П]** Lamprakos C. и др. *Viewing Allocators as Bin Packing Solvers Demystifies Fragmentation.* 2023. [arXiv:2304.10862](https://arxiv.org/abs/2304.10862). Как измерять фрагментацию корректно. Продолжение: **[Р]** *Beyond RSS*, MPLR, 2023, [DOI](https://doi.org/10.1145/3617651.3622989).

### Что найти не удалось

- Публикацию, где для Chrome вместе измерены память и задержка **первого действия** (например, INP) после возврата на замороженную или выгруженную вкладку.
- Рецензируемую оценку того, как кеш потока PartitionAlloc влияет на фрагментацию.
- Продолжение MemBalancer для V8 и подтверждение, что метод включён в V8.

---

## Чего не хватает

- **Сравнение браузеров по памяти.** Рецензируемой работы, которая сравнивала бы настольные браузеры по расходу памяти, я не нашёл. Популярные тесты в СМИ противоречат друг другу и сделаны по разным методикам, поэтому сюда не включены.
- **Русскоязычная наука.** Исследований о памяти вкладок на КиберЛенинке найти не удалось; русская часть – в основном инженерные статьи с Хабра.
- **Safari и WebKit** представлены слабо.
- **Chrome и память в 2026 году.** Официальной публикации с замерами я не нашёл. В блогах встречаются цифры вроде «Chrome 138 экономит 15–20 %» – первоисточника у них нет.
- **Платный доступ.** Полные тексты ACM закрыты от автоматической проверки. Для них сверены название, авторы и год по базе Crossref, а содержание – по аннотациям, открытым копиям и пересказам.
- Поиск выполнялся через американскую версию поисковика, поэтому европейские и азиатские источники могли выпасть.
