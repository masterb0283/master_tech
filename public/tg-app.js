// Opens an app page inside Telegram: signs in the customer whose Telegram is connected (Telegram's signed launch
// data, checked by the server), then goes to the page. Not connected: the normal login page.
(function () {
  'use strict';
  const hash = new URLSearchParams(location.hash.slice(1));
  const initData = hash.get('tgWebAppData') || '';
  const to = new URLSearchParams(location.search).get('to') || 'app';
  const safe = /^app(?:\/[\w-]+)?(?:\?[\w=&%.-]*)?$/.test(to) ? to : 'app';
  try { if (window.TelegramWebviewProxy) { window.TelegramWebviewProxy.postEvent('web_app_ready', '{}'); window.TelegramWebviewProxy.postEvent('web_app_expand', '{}'); } } catch (_) { /* not inside Telegram */ }
  const go = route => location.replace('/#' + route);
  if (!initData) return go(safe);
  fetch('/api/tg/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Client': 'web' }, body: JSON.stringify({ initData, to: safe }) })
    .then(r => r.json().then(j => (r.ok ? go(j.to || safe) : go(safe))))
    .catch(() => go(safe));
})();
