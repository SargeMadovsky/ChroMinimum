// Shared by the standalone settings window and the Windows settings WebUI.
// The core checks the initiator, main frame and exact operation again.
(async () => {
  'use strict';
  const webui = location.protocol === 'chrome:' && location.host === 'settings' &&
      ['/chrominimum', '/chrominimum/'].includes(location.pathname);
  if (window !== window.top ||
      (!webui && location.href !== 'chrominimum://settings/')) return;

  // api/state is issued by the shell component's connectedCallback. Wait
  // for its initial Lit render before inserting a sibling of its first card.
  function shellPage(root) {
    const page = root.querySelector('settings-chrominimum-page');
    if (page) return page;
    for (const node of root.querySelectorAll('*')) {
      if (!node.shadowRoot) continue;
      const nested = shellPage(node.shadowRoot);
      if (nested) return nested;
    }
  }
  const page = webui ? shellPage(document) : null;
  if (webui) await page?.updateComplete;
  const root = webui ? page?.shadowRoot : document;
  const first = root?.querySelector(webui ? 'settings-section' : '.group');
  if (!first || root.getElementById('protectionSection')) return;

  function add(parent, tag, classes = '', id = '') {
    const child = document.createElement(tag);
    if (id) child.id = id;
    if (classes) child.className = classes;
    parent.append(child);
    return child;
  }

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
  first.after(section);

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
    if (!section.isConnected) {
      document.removeEventListener('chrominimum-protection', refresh);
      window.removeEventListener('focus', refresh);
      return;
    }
    if (busy) { pending = true; return; }
    busy = consent.disabled = update.disabled = true;
    try {
      const result = await fetch('chrominimum://settings/api/protection' + path,
                                 {method: 'POST', cache: 'no-store'});
      if (!result.ok) throw new Error();
      render(await result.json());
    } catch {
      render(null);
      if (path !== '/state') pending = true;
    } finally {
      busy = false;
      if (pending) { pending = false; refresh(); }
    }
  }
  const refresh = () => request();
  document.addEventListener('chrominimum-protection', refresh);
  window.addEventListener('focus', refresh);
  consent.addEventListener('change', () => request(consent.checked ? '?on=1' : '?on=0'));
  update.addEventListener('click', () => request('/update'));
  refresh();
})();
