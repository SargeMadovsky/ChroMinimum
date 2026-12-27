// The native Windows WebUI loads pages lazily and switches them without a
// document load. The standalone window already owns its prewarm control.
(async () => {
  'use strict';
  if (window !== window.top) return;
  const webui = location.protocol === 'chrome:' && location.host === 'settings';
  if (!webui && location.href !== 'chrominimum://settings/') return;

  function add(parent, tag, classes = '', id = '') {
    const child = document.createElement(tag);
    if (id) child.id = id;
    if (classes) child.className = classes;
    parent.append(child);
    return child;
  }

  // Wait for a single lazy view, including its first Lit render. Cancel
  // pending observers and handlers when navigating away from the section.
  async function view(root, name, signal) {
    await customElements.whenDefined(name);
    if (signal.aborted || !root) return;
    const node = root.querySelector(name) || await new Promise(resolve => {
      const done = value => { observer.disconnect(); resolve(value); };
      const observer = new MutationObserver(() => {
        const found = root.querySelector(name);
        if (found) done(found);
      });
      signal.addEventListener('abort', () => done(null), {once: true});
      observer.observe(root, {childList: true, subtree: true});
    });
    await node?.updateComplete;
    if (!signal.aborted) return node?.shadowRoot;
  }

  async function post(path) {
    const result = await fetch('chrominimum://settings/api/' + path,
                               {method: 'POST', cache: 'no-store'});
    if (!result.ok) throw new Error();
    return result.json();
  }

  function prewarm(first, signal) {
    const section = document.createElement('settings-section');
    section.setAttribute('page-title', 'ChroMinimum');
    const row = add(section, 'div', 'cr-row first');
    const label = add(row, 'div', 'flex cr-padded-text', 'prewarmLabel');
    const title = add(label, 'div');
    const hint = add(label, 'div', 'secondary');
    const status = add(label, 'div');
    status.setAttribute('role', 'status');
    const toggle = add(row, 'cr-toggle', '', 'prewarm');
    toggle.setAttribute('aria-labelledby', label.id);
    toggle.disabled = true;
    first.before(section);
    signal.addEventListener('abort', () => section.remove(), {once: true});

    let en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    let busy = false;
    async function refresh(wanted) {
      if (busy || !section.isConnected) return;
      busy = toggle.disabled = true;
      try {
        const state = await post(wanted === undefined ? 'state' : 'prewarm?on=' + Number(wanted));
        en = state.uiLocaleActive === 'en-US';
        title.textContent = t('Ускорять первый запуск после входа в Windows',
                              'Speed up first launch after signing in to Windows');
        hint.textContent = state.prewarmAvailable ? t(
            'После входа в Windows загрузчик один раз читает файлы ядра с диска с низким приоритетом и завершается. Окно не открывается, сеть и профиль не используются.',
            'After Windows sign-in, the launcher reads core files once with low priority and exits. No window, network, or profile is used.') : t(
            'Доступно в Windows, когда браузер запущен через загрузчик ChroMinimum.',
            'Available on Windows when launched via the ChroMinimum launcher.');
        toggle.checked = state.prewarmOn;
        toggle.disabled = !state.prewarmAvailable;
        status.textContent = wanted !== undefined && wanted !== state.prewarmOn ?
            t('Не удалось сохранить настройку.', 'Failed to save setting.') : '';
      } catch {
        if (wanted !== undefined) toggle.checked = !wanted;
        status.textContent = t('Не удалось получить настройку запуска.', 'Could not read the launch setting.');
      } finally {
        busy = false;
      }
    }
    toggle.addEventListener('change', () => refresh(toggle.checked));
    window.addEventListener('focus', () => refresh(), {signal});
    refresh();
  }

  function protection(first, signal) {

    const section = document.createElement(webui ? 'settings-section' : 'div');
    section.id = 'protectionSection';
    if (!webui) section.className = 'group';
    const heading = webui ? null : add(section, 'h3');
    const row = add(section, 'div', webui ? 'cr-row first' : 'row');
    const textClass = webui ? 'flex cr-padded-text' : 'text';
    const noteClass = webui ? 'secondary' : 'hint';
    const label = add(row, 'div', textClass);
    const title = add(label, webui ? 'div' : 'label', '', 'protectionLabel');
    const hint = add(label, 'div', noteClass, 'protectionHint');
    const consent = add(row, webui ? 'cr-toggle' : 'input', '', 'protectionConsent');
    if (!webui) {
      title.htmlFor = consent.id;
      consent.type = 'checkbox';
      consent.setAttribute('role', 'switch');
    }
    consent.setAttribute('aria-labelledby', title.id);
    consent.setAttribute('aria-describedby', hint.id);
    consent.disabled = true;
    const list = add(section, 'div', webui ? 'cr-row' : 'row');
    const details = add(list, 'div', textClass);
    const status = add(details, 'div', '', 'protectionStatus');
    status.setAttribute('role', 'status');
    const privacy = add(details, 'div', noteClass);
    const sources = add(details, 'div', noteClass, 'protectionSources');
    const update = add(list, webui ? 'cr-button' : 'button', '', 'protectionUpdate');
    update.disabled = true;
    if (webui) first.before(section);
    else first.after(section);
    signal.addEventListener('abort', () => section.remove(), {once: true});

    let en = document.documentElement.lang.startsWith('en');
    const t = (ru, english) => en ? english : ru;
    function render(state) {
      if (state) en = state.locale === 'en-US';
      const name = t('Локальная защита от опасных сайтов', 'Local protection against unsafe sites');
      if (webui) section.setAttribute('page-title', name);
      else heading.textContent = name;
      title.textContent = t('Автоматически обновлять списки', 'Update lists automatically');
      hint.textContent = t(
        'Браузер скачает списки напрямую сразу и будет обновлять их каждые 12 часов, пока открыт. Поставщики увидят ваш IP-адрес и время запроса. Фильтр не отправляет им адреса посещённых сайтов.',
        'The browser downloads lists directly now and every 12 hours while open. Providers see your IP address and the time of the request. The filter never sends them visited addresses.');
      update.textContent = t('Обновить сейчас', 'Update now');
      if (!state) {
        status.dataset.state = 'error';
        status.textContent = t('Не удалось прочитать настройки защиты.', 'Could not read protection settings.');
        return;
      }
      consent.checked = state.consent || state.revocationFailed;
      consent.disabled = false;
      update.disabled = !state.consent || state.updating;
      privacy.textContent = state.googleChecksOff ? t(
        'ChroMinimum сверяет адреса со списками на устройстве. Онлайн-проверки сайтов и репутации файлов через Google отключены.',
        'ChroMinimum checks addresses against lists on your device. Google’s online checks for sites and file reputation are off.') : t(
        'Не удалось отключить онлайн-проверки Google. Чтобы не передавать адреса сайтов, ChroMinimum приостановил переходы.',
        'Google’s online checks could not be disabled. ChroMinimum has paused navigation to protect your browsing data.');
      privacy.classList.toggle('status-error', !state.googleChecksOff);
      sources.replaceChildren();
      const date = new Intl.DateTimeFormat(state.locale, {dateStyle: 'medium', timeStyle: 'short'});
      for (const source of state.sources) {
        const when = source.timestamp ? date.format(source.timestamp * 1000)
                                      : t('Не загружен', 'Not downloaded');
        const stale = source.timestamp && Date.now() - source.timestamp * 1000 > 7 * 86400000;
        const error = source.failed ? t(' · ошибка обновления', ' · update failed') :
            stale ? t(' · старше недели', ' · over a week old') : '';
        add(sources, 'div').textContent = `${source.name} (${source.host}) · ${when}${error}`;
      }
      const failed = state.sources.some(source => source.failed);
      const current = !state.ok ? 'error' : !state.consent ? 'offline' :
          state.updating ? 'updating' : failed ? 'error' : 'ready';
      status.dataset.state = current;
      status.textContent = {
        offline: t('Проверка включена. Списки не обновляются.', 'Protection is on. List updates are off.'),
        ready: t('Проверка и автообновление включены.', 'Protection and automatic updates are on.'),
        updating: t('Обновляем списки…', 'Updating lists…'),
        error: state.ok ? t('Не все списки обновлены. Используются доступные версии.',
                            'Some updates failed. Available versions are still in use.')
                        : t('Не удалось выполнить действие.', 'Could not complete the request.'),
      }[current];
      if (state.revocationFailed) {
        status.dataset.state = 'error';
        status.textContent = t(
          'Обновления остановлены до перезапуска. Не удалось сохранить отказ. Проверьте доступ к папке профиля и выключите настройку ещё раз.',
          'Updates stopped for this session. Could not save your choice. Check profile access and turn the switch off again.');
      }
    }

    // Serialize changes and coalesce notifications that arrive during a POST.
    let busy = false;
    let pending = false;
    async function request(path = '/state') {
      if (!section.isConnected) return;
      if (busy) { pending = true; return; }
      busy = consent.disabled = update.disabled = true;
      try {
        render(await post('protection' + path));
      } catch {
        render(null);
        if (path !== '/state') pending = true;
      } finally {
        busy = false;
        if (pending) { pending = false; refresh(); }
      }
    }
    const refresh = () => request();
    document.addEventListener('chrominimum-protection', refresh, {signal});
    window.addEventListener('focus', refresh, {signal});
    consent.addEventListener('change', () => request(consent.checked ? '?on=1' : '?on=0'));
    update.addEventListener('click', () => request('/update'));
    refresh();
  }

  if (!webui) {
    protection(document.querySelector('.group'), new AbortController().signal);
    return;
  }

  // The pinned D084 bundle still generates the old launch row. Remove
  // only that row, even if the shell page is created for settings search.
  const lifetime = new AbortController();
  const ui = await view(document, 'settings-ui', lifetime.signal);
  const main = await view(ui, 'settings-main', lifetime.signal);
  if (!main) return;
  const shell = main.querySelector('#chrominimum');
  async function trimShell() {
    const page = shell.querySelector('settings-chrominimum-page');
    if (!page) return;
    await customElements.whenDefined(page.localName);
    await page.updateComplete;
    const root = page.shadowRoot;
    root?.getElementById('prewarm')?.closest('.cr-row')?.remove();
    root?.getElementById('version')?.closest('.cr-row')?.classList.add('first');
  }
  if (shell) {
    new MutationObserver(trimShell).observe(shell, {childList: true});
    trimShell();
  }

  let active;
  async function route() {
    active?.abort();
    active = new AbortController();
    const {signal} = active;
    const key = location.pathname.replace(/\/$/, '').slice(1);
    if (key !== 'privacy' && key !== 'performance') return;
    const name = 'settings-' + key + '-page';
    const index = await view(main, name + '-index', signal);
    const root = await view(index, name, signal);
    const first = root?.querySelector('settings-section');
    if (!first || signal.aborted) return;
    if (key === 'privacy') protection(first, signal);
    else prewarm(first, signal);
  }
  // The main process confirms same-document navigations after the URL
  // used by its settings handler has changed.
  document.addEventListener('chrominimum-route', route);
  route();
})();
