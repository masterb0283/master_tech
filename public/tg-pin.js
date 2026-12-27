// The PIN page that opens inside Telegram (a mini app). Telegram puts its signed launch data in the address
// (#tgWebAppData=...); the server checks that signature, so only the Telegram account that started the order can pay it.
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const hash = new URLSearchParams(location.hash.slice(1));
  const initData = hash.get('tgWebAppData') || '';
  const orderId = new URLSearchParams(location.search).get('o') || '';

  // Telegram's theme colours, so the page matches the chat.
  try {
    const th = JSON.parse(hash.get('tgWebAppThemeParams') || '{}');
    const set = (v, c) => { if (/^#[0-9a-f]{3,8}$/i.test(c || '')) document.documentElement.style.setProperty(v, c); };
    set('--bg', th.bg_color); set('--fg', th.text_color); set('--muted', th.hint_color);
    set('--btn', th.button_color); set('--btn-fg', th.button_text_color); set('--card', th.secondary_bg_color);
  } catch (_) { /* keep our colours */ }

  const post = (event, data) => {
    const body = JSON.stringify(data || {});
    try {
      if (window.TelegramWebviewProxy) return window.TelegramWebviewProxy.postEvent(event, body);
      if (window.external && window.external.notify) return window.external.notify(JSON.stringify({ eventType: event, eventData: data || {} }));
      window.parent.postMessage(JSON.stringify({ eventType: event, eventData: data || {} }), 'https://web.telegram.org');
    } catch (_) { /* not inside Telegram */ }
  };
  post('web_app_ready'); post('web_app_expand');

  const api = (path, body) => fetch('/api' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-MT-Client': 'web' }, body: JSON.stringify(body),
  }).then(r => r.json().catch(() => ({})).then(j => { if (!r.ok) throw new Error(j.error || 'Something went wrong. Please try again.'); return j; }));

  const naira = n => '₦' + Number(n).toLocaleString('en-NG', { maximumFractionDigits: 2 });
  const finish = (ok, msg) => { $('pay').hidden = true; $('load').hidden = true; $('end').hidden = false; $('endIcon').textContent = ok ? '✅' : '⚠️'; $('endMsg').textContent = msg; };
  $('close').onclick = () => post('web_app_close');

  let pin = '', busy = false;
  const draw = () => {
    [...$('dots').children].forEach((s, i) => { s.textContent = i < pin.length ? '•' : ''; s.className = i < pin.length ? 'on' : ''; });
    $('go').disabled = pin.length !== 4 || busy;
  };
  const key = k => {
    if (busy) return;
    $('err').textContent = '';
    if (k === 'x') pin = pin.slice(0, -1); else if (k === 'c') pin = ''; else if (/^\d$/.test(k) && pin.length < 4) pin += k;
    draw();
  };
  $('pad').addEventListener('click', e => { const b = e.target.closest('button'); if (b) key(b.dataset.k || b.textContent.trim()); });
  document.addEventListener('keydown', e => { if (/^\d$/.test(e.key)) key(e.key); else if (e.key === 'Backspace') key('x'); else if (e.key === 'Enter' && pin.length === 4) pay(); });
  $('go').onclick = () => pay();

  function pay() {
    if (busy || pin.length !== 4) return;
    busy = true; $('go').textContent = 'Paying…'; draw();
    api('/tg/pay', { initData, id: orderId, pin })
      .then(r => { post('web_app_close'); finish(true, r.message || 'Done'); })
      .catch(err => { pin = ''; $('err').textContent = err.message; })
      .finally(() => { busy = false; $('go').textContent = 'Pay'; draw(); });
  }

  if (!initData || !orderId) { finish(false, 'Open this page from the button in the Telegram chat.'); return; }
  api('/tg/order', { initData, id: orderId })
    .then(o => {
      if (o.status !== 'open') return finish(false, o.status === 'expired' ? 'This payment expired. Start again in the chat to get a fresh price.' : 'This payment was already used or cancelled.');
      $('title').textContent = o.title; $('amt').textContent = naira(o.amount); $('brand').textContent = o.brand;
      $('load').hidden = true; $('pay').hidden = false; draw();
    })
    .catch(err => finish(false, err.message));
})();
