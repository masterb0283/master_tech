'use strict';
/* =====================================================================
   Master VTU — frontend (talks to the Node.js API under /api)
   ===================================================================== */

let CFG = null;        // public config from the server
let CAT = null;        // catalog: plans, discos, cable, exams, networks
let me = null;         // signed-in user (or null)
let nextRoute = null;  // where to go after login
let renderSeq = 0;     // guards against stale async renders
let pendingVerification = null; // { email, devCode? } from sign-up / resend
let ADMIN_UNTIL = null;         // when the admin unlock expires (ISO)
const TXN_CACHE = new Map();

const NET_STYLE = {
  MTN:       { short: 'MTN', color: 'var(--mtn)',    ink: 'var(--mtn-ink)', logo: '/images/networks/mtn.svg' },
  Airtel:    { short: 'A',   color: 'var(--airtel)', ink: '#fff',           logo: '/images/networks/airtel.png' },
  Glo:       { short: 'G',   color: 'var(--glo)',    ink: '#fff',           logo: '/images/networks/glo.png' },
  '9mobile': { short: '9m',  color: 'var(--nine)',   ink: '#fff',           logo: '/images/networks/9mobile.svg' },
};
const NET_KEYS = Object.keys(NET_STYLE);
const CABLE_COLOR = { DStv: '#0072CE', GOtv: '#00864A', StarTimes: '#B45F06' };
const EXAM_COLOR = { waec: '#1D4ED8', neco: '#047857', nabteb: '#B45309', jamb: '#5B3BF0', jambmock: '#7C3AED' };
const SVC = {
  data:        { label: 'Data',           icon: 'fa-wifi',                 color: '#5B3BF0', route: 'app/data' },
  airtime:     { label: 'Airtime',        icon: 'fa-mobile-screen-button', color: '#2563EB', route: 'app/airtime' },
  electricity: { label: 'Electricity',    icon: 'fa-bolt',                 color: '#D97706', route: 'app/electricity' },
  cable:       { label: 'Cable TV',       icon: 'fa-tv',                   color: '#DB2777', route: 'app/cable' },
  exam:        { label: 'Exam PINs',      icon: 'fa-graduation-cap',       color: '#059669', route: 'app/exam' },
  betting:     { label: 'Fund betting',   icon: 'fa-futbol',               color: '#16A34A', route: 'app/betting' },
  internet:    { label: 'Internet',       icon: 'fa-globe',                color: '#E4007C', route: 'app/internet' },
  recharge:    { label: 'Print recharge card', icon: 'fa-print',                color: '#0891B2', route: 'app/recharge' },
  sms:         { label: 'Bulk SMS',       icon: 'fa-comment-sms',          color: '#7C3AED', route: 'app/sms' },
  otp:         { label: 'Virtual numbers', icon: 'fa-sim-card',            color: '#0EA5E9', route: 'app/numbers' },
  boost:       { label: 'Social Boost',   icon: 'fa-heart',                color: '#E11D48', route: 'app/boost' },
  accounts:    { label: 'Buy accounts',   icon: 'fa-user-plus',            color: '#7C3AED', route: 'app/accounts' },
  games:       { label: 'Game top-up',    icon: 'fa-gamepad',              color: '#DB2777', route: 'app/games' },
  giftcards:   { label: 'Gift cards',     icon: 'fa-gift',                 color: '#D97706', route: 'app/giftcards' },
  transfer:    { label: 'Send money',     icon: 'fa-paper-plane',          color: '#4F2BD9', route: 'app/send' },
  withdrawal:  { label: 'Withdraw to bank', icon: 'fa-building-columns',   color: '#0F766E', route: 'app/withdraw' },
  funding:     { label: 'Wallet funding', icon: 'fa-arrow-down',           color: '#059669' },
  bonus:       { label: 'Bonus',          icon: 'fa-gift',                 color: '#FF6A3D' },
  referral:    { label: 'Referral',       icon: 'fa-user-group',           color: '#FF6A3D' },
  refund:      { label: 'Refund',         icon: 'fa-rotate-left',          color: '#B45309' },
  admin:       { label: 'Adjustment',     icon: 'fa-user-shield',          color: '#64748B' },
  sellairtime: { label: 'Airtime to cash', icon: 'fa-money-bill-transfer', color: '#0D9488', route: 'app/sell' },
  savings:     { label: 'Invest & Earn',     icon: 'fa-piggy-bank',          color: '#16A34A', route: 'app/savings' },
  reserve:     { label: 'Emergency data (ended)', icon: 'fa-life-ring',    color: '#64748B' },
  storefee:    { label: 'Store fee',      icon: 'fa-store',                color: '#0EA5E9', route: 'app/store' },
  siteprofit:  { label: 'Store earnings', icon: 'fa-store',                color: '#059669', route: 'app/store' },
};
// Opened from the Google Play app (a Trusted Web Activity): Android sets this referrer on the first page.
// Kept for the tab's session only, so the same phone's normal browser still shows everything.
const PLAY_APP = (() => { try { if (/^android-app:\/\//.test(document.referrer)) sessionStorage.setItem('mt-play', '1'); return sessionStorage.getItem('mt-play') === '1'; } catch { return false; } })();
const STORE = () => CFG?.site || null; // on an agent's store (its own name, colour and services)
const STORE_SVCS = ['data', 'airtime', 'electricity', 'cable', 'internet', 'exam'];
const BUY_SERVICES = ['data', 'airtime', 'electricity', 'cable', 'internet', 'exam', 'betting', 'recharge', 'games', 'giftcards', 'sms', 'boost', 'otp', 'accounts'];
// What customers see in menus: Bulk SMS only once the SMS account is connected.
const shownServices = () => BUY_SERVICES.filter(k => (!STORE() || STORE_SVCS.includes(k)) && (k !== 'sms' || CFG.smsReady) && (k !== 'boost' || CFG.boostReady) && (k !== 'otp' || CFG.otpReady) && (k !== 'accounts' || CFG.accountsReady) && (k !== 'games' || CFG.gamesReady) && (k !== 'giftcards' || CFG.giftcardsReady) && (k !== 'internet' || (CFG.internetReady && CAT.internet)));

/* =====================================================================
   API CLIENT
   ===================================================================== */
/* Bad or no internet: clear messages instead of "can't connect".
   A request that takes too long is stopped, and a slow one shows "still trying". */
const API_TIMEOUT_MS = 30_000, API_TIMEOUT_WRITE_MS = 150_000, SLOW_NOTICE_MS = 10_000;
let lastSlowNotice = 0;
function networkError(path, method, timedOut) {
  let msg;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) msg = 'You’re not connected to the internet. Turn on your mobile data or Wi-Fi, then try again.';
  else if (path.startsWith('/auth/login') || path.startsWith('/auth/passkey/')) msg = 'You can’t log in right now because your network is weak or unstable. Check your data or Wi-Fi and try again.';
  else if (path.startsWith('/auth/')) msg = 'We couldn’t reach Master VTU because your network is weak or unstable. Check your data or Wi-Fi and try again.';
  else if (method !== 'GET') msg = `Your network is weak or unstable, so we couldn’t confirm this${timedOut ? ' in time' : ''}. Please check Transactions or your balance before trying again, so you don’t pay twice.`;
  else msg = 'Your network is weak or unstable, so we couldn’t load this. Check your data or Wi-Fi and try again.';
  const e = new Error(msg); e.code = 'NETWORK'; e.timedOut = !!timedOut; return e;
}
/* A weak signal often drops one request while the next one works (other apps retry quietly too). Reads (GET) are
   tried again by themselves, a few seconds apart, before the customer sees "network is weak". Payments and other
   writes are never repeated by themselves, so nothing can be paid twice. */
const RETRY_GET_MS = [900, 2500, 5000];
async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  for (let i = 0; ; i++) {
    try { return await apiOnce(path, opts); }
    catch (err) {
      const again = method === 'GET' && err.code === 'NETWORK' && i < (opts.retries ?? RETRY_GET_MS.length) && navigator.onLine !== false;
      if (!again) throw err;
      await new Promise(r => setTimeout(r, RETRY_GET_MS[Math.min(i, RETRY_GET_MS.length - 1)]));
    }
  }
}
async function apiOnce(path, { method = 'GET', body, quiet = false } = {}) {
  let res, timedOut = false;
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const stopTimer = setTimeout(() => { timedOut = true; ctrl?.abort(); }, method === 'GET' ? (path === '/bootstrap' ? 15_000 : API_TIMEOUT_MS) : API_TIMEOUT_WRITE_MS);
  // Background checks (quiet) never show the notice.
  const slowTimer = quiet ? null : setTimeout(() => {
    if (Date.now() - lastSlowNotice < 20_000) return;
    lastSlowNotice = Date.now();
    toast(method === 'GET' ? 'Your network seems slow. Still trying…' : 'This is taking longer than usual. Please wait — don’t pay again.', 'info');
  }, SLOW_NOTICE_MS);
  try {
    res = await fetch('/api' + path, {
      method, credentials: 'same-origin', signal: ctrl?.signal,
      headers: { 'X-MT-Client': 'web', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw networkError(path, method, timedOut);
  } finally {
    clearTimeout(stopTimer); clearTimeout(slowTimer);
  }
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  // The server is restarting (a new update going live) or briefly unreachable behind the host.
  if (!data && [502, 503, 504].includes(res.status)) {
    const e = new Error('Master VTU is updating or busy right now. Please try again in a minute.'); e.code = 'NETWORK'; e.status = res.status; throw e;
  }
  const adminUntil = res.headers.get('X-Admin-Until');
  if (adminUntil) ADMIN_UNTIL = adminUntil;
  if (!res.ok) {
    if (data?.code === 'ADMIN_LOCKED') { ADMIN_UNTIL = null; if (parseHash().parts[0] === 'admin' && !path.startsWith('/admin-auth')) setTimeout(render, 0); }
    if (data?.code === 'UNVERIFIED' && me && !path.startsWith('/admin-auth')) { me.emailVerified = false; nextRoute = location.hash.slice(1); setTimeout(() => go('verify'), 0); }
    const e = new Error(data?.error || `Request failed (${res.status})`);
    Object.assign(e, { status: res.status, code: data?.code, field: data?.field, data });
    if (res.status === 401 && data?.code === 'AUTH' && me) {
      me = null; nextRoute = location.hash.slice(1);
      toast('Your session has expired. Please log in again.', 'info');
      location.hash = 'login';
    }
    throw e;
  }
  return data;
}
function showFormError(form, err) {
  if (err.field && form?.elements?.[err.field]) fieldError(form, err.field, err.message);
  else if (err.code !== 'AUTH') toast(err.message, 'error');
}

/* =====================================================================
   HELPERS
   ===================================================================== */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => '₦' + Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const fmt2 = n => '₦' + Number(n || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const round2 = n => Math.round(n * 100) / 100;
/** Airtime discount for this amount and network (small top-ups get a smaller one; see airtimeSmall). */
const airDisc = (a, net) => { const d = CFG.fees?.airtimeDiscount || 0, s = CFG.airtimeSmall; return s && a < s.below ? Math.min(d, net ? s.maxDiscount?.[net] ?? d : Math.min(d, ...Object.values(s.maxDiscount || {}))) : d; };
const airPay = (a, net) => round2(a * (1 - airDisc(a, net)));
const delay = ms => new Promise(r => setTimeout(r, ms));
const initials = name => String(name || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]?.toUpperCase() || '').join('') || '?';
const firstName = name => String(name || '').trim().split(/\s+/)[0] || 'there';
const fmtDate = iso => new Date(iso).toLocaleString('en-NG', { dateStyle: 'medium', timeStyle: 'short' });
const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const isPhone = v => /^0[789][01]\d{8}$/.test(v);
/** 0803 123 4567, +2348031234567, 2348031234567 → 08031234567 (same rule as the server). */
function normalizePhone(v) {
  let d = String(v ?? '').trim().replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (/^234[789][01]\d{8}$/.test(d)) d = '0' + d.slice(3);
  return d;
}
const brandHTML = () => (STORE() ? esc(STORE().name) : 'Master <b>VTU</b>');
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
function timeAgo(iso) {
  const s = Math.floor((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return 'Just now';
  if (s < 3600) return Math.floor(s / 60) + 'm ago';
  if (s < 86400) return Math.floor(s / 3600) + 'h ago';
  if (s < 604800) return Math.floor(s / 86400) + 'd ago';
  return new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
}
function dayLabel(iso) {
  const d = new Date(iso); d.setHours(0, 0, 0, 0);
  const t = new Date(); t.setHours(0, 0, 0, 0);
  const diff = Math.round((t - d) / 86400000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  return d.toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'short', year: d.getFullYear() === t.getFullYear() ? undefined : 'numeric' });
}
function detectNetwork(phone) {
  if (!phone || phone.length < 4) return null;
  const nets = CAT.networks;
  for (const [k, pre] of Object.entries(nets)) if (pre.some(p => p.length === 5 && phone.startsWith(p))) return k;
  for (const [k, pre] of Object.entries(nets)) if (pre.includes(phone.slice(0, 4))) return k;
  return null;
}
/** The network’s real logo (its colour and initials sit underneath while the image loads). */
function netLogo(n, size = '') {
  const x = NET_STYLE[n]; if (!x) return '';
  return `<span class="net-logo net-img ${size}" style="background:${x.color};color:${x.ink}" title="${esc(n)}"><img src="${x.logo}" alt="${esc(n)}" loading="lazy" decoding="async"><b>${esc(x.short)}</b></span>`;
}
function svcIcon(key, cls = 'txn-ic') { const s = SVC[key] || SVC.admin; return `<span class="${cls}" style="--c:${s.color}"><i class="fa-solid ${s.icon}"></i></span>`; }
// "an MTN line", "a Glo line"
const anNet = n => `${/^(MTN|Airtel)/.test(n) ? 'an' : 'a'} ${esc(n)}`;
function statusLabel(s) { return { success: 'Successful', refunded: 'Refunded', failed: 'Failed', pending: 'Pending', held: 'Not claimed yet' }[s] || s; }
// Plans with the same data for the same days at least 25% cheaper elsewhere ("dear") are left out of the lists; they
// still open from a direct link. A plan with today's deal always shows.
function activePlans(net) { return CAT.plans.filter(p => p.network === net && (!p.dear || liveDeals('data').some(d => d.planId === p.id))).sort((a, b) => CAT.planTypes.indexOf(a.type) - CAT.planTypes.indexOf(b.type) || a.price - b.price); }
function copyText(text, msg = 'Copied to clipboard') {
  const done = () => toast(msg, 'success');
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
  else fallbackCopy(text, done);
}
function fallbackCopy(text, done) {
  const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); done(); } catch { toast('Couldn’t copy — select and copy manually.', 'error'); }
  ta.remove();
}
function setBusy(btn, busy, label = 'Processing…') {
  if (!btn) return;
  if (busy) { btn.dataset.html = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span>${esc(label)}`; }
  else { btn.disabled = false; if (btn.dataset.html) btn.innerHTML = btn.dataset.html; }
}
function fieldError(form, name, msg) {
  const input = form.elements[name]; const f = (input?.closest ? input : input?.[0])?.closest('.field'); if (!f) return;
  f.classList.toggle('invalid', !!msg);
  const e = f.querySelector('.err'); if (e) e.textContent = msg || '';
  if (msg && readAloudOn()) speak(msg);
  if (msg) scrollToFirstError();
}
/* When a form is sent with a box empty or wrong, bring the first such box into view and put the cursor in it.
   Only right after the customer pressed a button (Continue, Submit…), never while they are typing. */
let submitIntent = 0, scrollQueued = false;
document.addEventListener('submit', () => { submitIntent = Date.now(); }, true);
document.addEventListener('click', e => { if (e.target.closest?.('button, [type=submit]')) submitIntent = Date.now(); }, true);
document.addEventListener('input', () => { submitIntent = 0; }, true);
const smoothScroll = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
function scrollToFirstError() {
  if (scrollQueued || !submitIntent || Date.now() - submitIntent > 20_000) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const f = [...$$('.field.invalid')].find(x => x.offsetParent !== null); // the first one on the page, top to bottom
    if (!f) return;
    submitIntent = 0; // once per press
    f.scrollIntoView({ behavior: smoothScroll(), block: 'center' });
    const input = f.querySelector('input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled])');
    if (input && document.activeElement !== input) input.focus({ preventScroll: true });
  });
}
/** A choice the customer hasn't made yet (a plan, a package…): bring it into view and make it blink once. */
function pointTo(el, msg) {
  if (msg) toast(msg, 'error');
  if (!el) return;
  el.scrollIntoView({ behavior: smoothScroll(), block: 'center' });
  el.classList.remove('need-pick'); void el.offsetWidth; el.classList.add('need-pick');
  setTimeout(() => el.classList.remove('need-pick'), 1600);
}
function clearErrors(form) { $$('.field.invalid', form).forEach(f => f.classList.remove('invalid')); }
function downloadFile(url) { const a = document.createElement('a'); a.href = url; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); }
function loadingView() { return `<div class="loading-page" aria-busy="true"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>`; }
function errorView(err, retryRoute) {
  const net = err.code === 'NETWORK';
  return emptyState(net ? 'fa-signal' : 'fa-triangle-exclamation', net ? (navigator.onLine === false ? 'No internet connection' : 'Your network is weak or unstable') : 'Couldn’t load this page', err.message, `<button class="btn btn-primary btn-sm" data-go="${esc(retryRoute)}">Try again</button>`);
}
function cacheTxns(list) { for (const t of list) TXN_CACHE.set(t.id, t); return list; }

/* =====================================================================
   TOAST + MODAL
   ===================================================================== */
function toast(msg, type = 'success') {
  const icons = { success: 'fa-circle-check', error: 'fa-circle-exclamation', info: 'fa-circle-info' };
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.setAttribute('role', type === 'error' ? 'alert' : 'status');
  el.innerHTML = `<i class="fa-solid ${icons[type] || icons.info}"></i><span>${esc(msg)}</span>`;
  if (type === 'error' && readAloudOn()) speak(msg);
  $('#toasts').appendChild(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, 4000);
}
let modalOnClose = null, lastFocus = null;
function openModal(html, { onClose = null, wide = false } = {}) {
  const box = $('#modalBox');
  if ($('#modalRoot').hidden) lastFocus = document.activeElement;
  box.className = 'modal' + (wide ? ' wide' : '');
  box.innerHTML = `<button class="modal-x no-print" data-close aria-label="Close"><i class="fa-solid fa-xmark"></i></button>${html}`;
  modalOnClose = onClose;
  $('#modalRoot').hidden = false;
  document.body.classList.add('modal-open');
  box.scrollTop = 0;
  setTimeout(() => (box.querySelector('[autofocus]') || box.querySelector('input:not([type=hidden]):not([disabled]):not([type=checkbox])') || box.querySelector('.modal-x'))?.focus(), 60);
  return box;
}
function closeModal() {
  if ($('#modalRoot').hidden) return;
  $('#modalRoot').hidden = true;
  stopSpeaking();
  $('#modalBox').innerHTML = '';
  document.body.classList.remove('modal-open');
  const cb = modalOnClose; modalOnClose = null;
  if (cb) cb();
  lastFocus?.focus?.();
}
function confirmDialog({ title, message, okText = 'Confirm', danger = false }) {
  return new Promise(res => {
    let answered = false;
    const box = openModal(`<h3>${esc(title)}</h3><p class="m-sub">${esc(message)}</p>
      <div class="row2"><button class="btn btn-outline" data-close>Cancel</button><button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="cfOk">${esc(okText)}</button></div>`,
      { onClose: () => { if (!answered) res(false); } });
    $('#cfOk', box).addEventListener('click', () => { answered = true; closeModal(); res(true); });
  });
}

/* =====================================================================
   THEME + LOCAL PREFS (per device only)
   ===================================================================== */
const pref = {
  get(k, d) { try { const v = localStorage.getItem('mt:' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('mt:' + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

/* ---------------- Read aloud ----------------
   Off by default (Profile → Preferences). Uses the phone's own voice: free, no data.
   Prefers a Nigerian English voice. Never reads the balance. */
const speechOK = typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
const readAloudOn = () => speechOK && pref.get('readAloud', false) === true;
if (speechOK) { try { speechSynthesis.getVoices(); speechSynthesis.addEventListener?.('voiceschanged', () => speechSynthesis.getVoices()); } catch { /* ignore */ } }
function pickVoice() {
  const vs = speechSynthesis.getVoices() || [];
  const by = re => vs.find(v => re.test(v.lang));
  return by(/^en[-_]NG/i) || by(/^en[-_]GB/i) || by(/^en[-_]US/i) || by(/^en/i) || null;
}
/** Money for the ear: "1175 naira 50 kobo". */
function sayMoney(n) {
  const v = Math.round(Math.abs(Number(n) || 0) * 100);
  const naira = Math.floor(v / 100), kobo = v % 100;
  return naira + ' naira' + (kobo ? ' ' + kobo + ' kobo' : '');
}
/** Long numbers one digit at a time, in small groups, so they can be typed while listening. */
function sayDigits(str) {
  const d = String(str).replace(/[^0-9]/g, '');
  const sizes = d.length === 11 ? [4, 3, 4] : [];
  const groups = []; let i = 0;
  for (const n of sizes) { groups.push(d.slice(i, i + n)); i += n; }
  for (; i < d.length; i += 4) groups.push(d.slice(i, i + 4));
  return groups.map(g => g.split('').join(' ')).join(', ');
}
/** A label value for the ear: naira amounts, long numbers digit by digit, GB/MB in words. */
function sayValue(v) {
  const t = String(v ?? '').trim();
  if (/^[-−+]?₦/.test(t)) return sayMoney(t.replace(/[^0-9.]/g, ''));
  if (/^[0-9][0-9 -]{5,}$/.test(t)) return sayDigits(t);
  return t.replace(/(\d+(?:\.\d+)?)\s?GB\b/gi, '$1 gigabyte').replace(/(\d+(?:\.\d+)?)\s?MB\b/gi, '$1 megabyte').replace(/\bkWh\b/g, 'kilowatt hours').replace(/₦\s?([0-9,]+(?:\.\d+)?)/g, (m, x) => sayMoney(x.replace(/,/g, '')));
}
/** Speaks text sentence by sentence (long single utterances get cut off on some Android phones). */
function speak(text, { slow = false } = {}) {
  if (!speechOK || !text) return;
  try {
    speechSynthesis.cancel();
    const voice = pickVoice();
    const pieces = Array.isArray(text) ? text : [[text, slow]];
    for (const [chunk, isSlow] of pieces) {
      for (const part of String(chunk || '').split(/(?<=[.!?:])\s+/).filter(Boolean)) {
        const u = new SpeechSynthesisUtterance(part);
        if (voice) u.voice = voice;
        u.lang = voice?.lang || 'en-NG';
        u.rate = isSlow ? 0.75 : 0.95;
        speechSynthesis.speak(u);
      }
    }
  } catch { /* the phone has no voice: stay quiet */ }
}
function stopSpeaking() { if (speechOK) { try { speechSynthesis.cancel(); } catch { /* ignore */ } } }

/* ---------------- Language ----------------
   The app is written in English. When the customer picks another language, the labels on the main screens
   (menus, dashboard, profile, services, common buttons) are swapped for the words below as they appear.
   Words not in the list stay in English. Order of each row: Pidgin, Yorùbá, Hausa, Igbo. */
const LANGS = [
  { code: 'en', name: 'English' },
  { code: 'pcm', name: 'Pidgin' },
  { code: 'yo', name: 'Yorùbá' },
  { code: 'ha', name: 'Hausa' },
  { code: 'ig', name: 'Igbo' },
];
const I18N_ROWS = {
  'Dashboard': ['Dashboard', 'Ojú-ìwé àkọ́kọ́', 'Babban shafi', 'Ihu mbụ'],
  'Home': ['Home', 'Ilé', 'Gida', 'Ụlọ'],
  'History': ['History', 'Ìtàn', 'Tarihi', 'Akụkọ'],
  'Wallet': ['Wallet', 'Àpò owó', 'Jaka', 'Akpa ego'],
  'Profile': ['Profile', 'Profaili', 'Bayananka', 'Profaịlụ'],
  'Pay': ['Pay', 'Sanwó', 'Biya', 'Kwụọ'],
  'Bills': ['Bills', 'Owó ìsanwó', 'Kuɗaɗen biya', 'Ụgwọ'],
  'Transactions': ['Transactions', 'Àwọn ìsanwó', 'Ma’amaloli', 'Azụmahịa'],
  'Send money': ['Send money', 'Fi owó ránṣẹ́', 'Aika kuɗi', 'Zipu ego'],
  'Withdraw': ['Comot money', 'Gba owó jáde', 'Cire kuɗi', 'Wepụta ego'],
  'Bulk buy': ['Buy plenty', 'Rà lọ́pọ̀', 'Saya da yawa', 'Zụta ọtụtụ'],
  'Services': ['Services', 'Àwọn iṣẹ́', 'Ayyuka', 'Ọrụ'],
  'Buy data': ['Buy data', 'Ra data', 'Sayi data', 'Zụta data'],
  'Electricity': ['Light bill', 'Owó iná', 'Wutar lantarki', 'Ọkụ eletrik'],
  'Exam PINs': ['Exam PIN', 'PIN ìdánwò', 'PIN jarrabawa', 'PIN ule'],
  'Fund betting': ['Fund betting', 'Fowó sí betting', 'Saka kuɗi a betting', 'Tinye ego na betting'],
  'Print recharge card': ['Print recharge card', 'Tẹ káàdì ìpè jáde', 'Buga katin caji', 'Bipụta kaadị oku'],
  'Sell airtime': ['Sell airtime', 'Ta airtime', 'Sayar da airtime', 'Ree airtime'],
  'Earn & rewards': ['Earn & rewards', 'Èrè àti ẹ̀bùn', 'Riba da kyauta', 'Uru na onyinye'],
  'Refer & earn': ['Refer & earn', 'Pe ọ̀rẹ́, jèrè', 'Gayyata ka samu', 'Kpọọ enyi, nweta'],
  'Refer': ['Refer', 'Pe ọ̀rẹ́', 'Gayyata', 'Kpọọ enyi'],
  'Settings': ['Settings', 'Ètò', 'Saituna', 'Ntọala'],
  'Help & support': ['Help & support', 'Ìrànlọ́wọ́', 'Taimako', 'Enyemaka'],
  'About us': ['About us', 'Nípa wa', 'Game da mu', 'Maka anyị'],
  'Account': ['Account', 'Àkáǹtì', 'Asusu', 'Akaụntụ'],
  'Personal': ['Personal', 'Ti ara ẹni', 'Na kai', 'Nke onwe'],
  'My Business': ['My Business', 'Iṣẹ́ mi', 'Kasuwancina', 'Azụmahịa m'],
  'Hello': ['How far', 'Ẹ n lẹ́', 'Sannu', 'Ndewo'],
  'What would you like to pay for today?': ['Wetin you wan pay for today?', 'Kí lo fẹ́ sanwó fún lónìí?', 'Me kake so ka biya yau?', 'Gịnị ka ị chọrọ ịkwụ ụgwọ taa?'],
  'Balance': ['Balance', 'Owó tó kù', 'Ragowar kuɗi', 'Ego fọdụrụ'],
  'Fund wallet': ['Put money', 'Fowó sí àpò', 'Saka kuɗi', 'Tinye ego'],
  'Send': ['Send', 'Fi ránṣẹ́', 'Aika', 'Zipu'],
  'Borrow': ['Borrow', 'Yá owó', 'Aro', 'Gbazite'],
  'Request': ['Request', 'Béèrè owó', 'Nemi kuɗi', 'Rịọ ego'],
  'More': ['More', 'Síwájú sí i', 'Ƙari', 'Ndị ọzọ'],
  'View all': ['See all', 'Wo gbogbo', 'Duba duka', 'Hụ ha niile'],
  'What do you want to pay for?': ['Wetin you wan pay for?', 'Kí lo fẹ́ sanwó fún?', 'Me kake so ka biya?', 'Gịnị ka ị chọrọ ịkwụ ụgwọ?'],
  'See all services': ['See all services', 'Wo gbogbo iṣẹ́', 'Duba duk ayyuka', 'Hụ ọrụ niile'],
  'Daily check-in': ['Daily check-in', 'Wọlé ojoojúmọ́', 'Shiga kullum', 'Nbanye kwa ụbọchị'],
  'This month': ['This month', 'Oṣù yìí', 'Wannan wata', 'Ọnwa a'],
  'Profile & settings': ['Profile & settings', 'Profaili àti ètò', 'Bayananka da saituna', 'Profaịlụ na ntọala'],
  'Preferences': ['Wetin you like', 'Àwọn àṣàyàn', 'Zaɓuɓɓuka', 'Nhọrọ'],
  'Customer support': ['Customer support', 'Ìrànlọ́wọ́ oníbàárà', 'Taimakon abokan ciniki', 'Enyemaka ndị ahịa'],
  'Personal information': ['Your details', 'Àlàyé nípa rẹ', 'Bayananka', 'Ozi gbasara gị'],
  'Change password': ['Change password', 'Yí ọ̀rọ̀ aṣínà padà', 'Canza kalmar sirri', 'Gbanwee okwuntughe'],
  'Transaction PIN': ['Transaction PIN', 'PIN ìsanwó', 'PIN biya', 'PIN ịkwụ ụgwọ'],
  'Saved beneficiaries': ['Saved numbers', 'Àwọn nọ́mbà tí o fipamọ́', 'Lambobin da ka ajiye', 'Nọmba ị chekwara'],
  'Notifications': ['Notifications', 'Ìfitónilétí', 'Sanarwa', 'Ọkwa'],
  'Email receipts': ['Email receipts', 'Ìwé ìsanwó lórí ímeèlì', 'Rasit ta imel', 'Akwụkwọ nnata n’email'],
  'Reminder emails': ['Reminder emails', 'Ímeèlì ìránnilétí', 'Imel tunatarwa', 'Email ncheta'],
  'Dark mode': ['Dark mode', 'Àwọ̀ dúdú', 'Yanayin duhu', 'Agba ọchịchịrị'],
  'Hide balance': ['Hide balance', 'Fi owó tó kù pamọ́', 'Ɓoye ragowar kuɗi', 'Zoo ego fọdụrụ'],
  'Help centre': ['Help centre', 'Ibùdó ìrànlọ́wọ́', 'Cibiyar taimako', 'Ebe enyemaka'],
  'Contact us': ['Contact us', 'Kàn sí wa', 'Tuntuɓe mu', 'Kpọtụrụ anyị'],
  'Privacy notice': ['Privacy notice', 'Ìkéde àṣírí', 'Sanarwar sirri', 'Ọkwa nzuzo'],
  'Log out': ['Log out', 'Jáde', 'Fita', 'Pụọ'],
  'Sign out': ['Sign out', 'Jáde', 'Fita', 'Pụọ'],
  'Language': ['Language', 'Èdè', 'Harshe', 'Asụsụ'],
  'Switch account': ['Change account', 'Yí àkáǹtì padà', 'Canza asusu', 'Gbanwee akaụntụ'],
  'Save changes': ['Save am', 'Fi pamọ́', 'Ajiye', 'Chekwaa'],
  'Cancel': ['Cancel', 'Fagilé', 'Soke', 'Kagbuo'],
  'Continue': ['Continue', 'Tẹ̀síwájú', 'Ci gaba', 'Gaa n’ihu'],
  'Phone number': ['Phone number', 'Nọ́mbà fóònù', 'Lambar waya', 'Nọmba ekwentị'],
  'Amount': ['Amount', 'Iye owó', 'Adadin kuɗi', 'Ego ole'],
  'Network': ['Network', 'Nẹ́tíwọ̀ọ̀kì', 'Layin sadarwa', 'Netwọk'],
  // network messages (exact text)
  "No internet connection": ["Internet no dey","Kò sí íntánẹ́ẹ̀tì","Babu intanet","Enweghị ịntanetị"],
  "Your network is weak or unstable": ["Your network weak or no dey steady","Nẹ́tíwọ̀ọ̀kì rẹ kò lágbára tàbí kò dúró","Layin sadarwarka ba shi da ƙarfi","Netwọk gị adịghị ike"],
  "You can’t log in right now because your network is weak or unstable. Check your data or Wi-Fi and try again.": ["You no fit login now because your network weak or no dey steady. Check your data or Wi-Fi come try again.","O ò lè wọlé báyìí nítorí pé nẹ́tíwọ̀ọ̀kì rẹ kò lágbára tàbí kò dúró ṣinṣin. Ṣàyẹ̀wò dátà tàbí Wi-Fi rẹ kí o sì tún gbìyànjú.","Ba za ka iya shiga yanzu ba saboda layin sadarwarka ba shi da ƙarfi ko ba ya tsayawa. Duba data ko Wi-Fi ɗinka sannan ka sake gwadawa.","Ị nweghị ike ịbanye ugbu a n’ihi na netwọk gị adịghị ike ma ọ bụ na ọ naghị akwụsi ike. Lelee data ma ọ bụ Wi-Fi gị wee nwaa ọzọ."],
  "You’re not connected to the internet. Turn on your mobile data or Wi-Fi, then try again.": ["Your phone no dey connect to internet. On your data or Wi-Fi, then try again.","O kò sí lórí íntánẹ́ẹ̀tì. Tan dátà tàbí Wi-Fi rẹ, lẹ́yìn náà tún gbìyànjú.","Ba ka da haɗin intanet. Kunna data ko Wi-Fi ɗinka, sannan ka sake gwadawa.","Ị jikọghị n’ịntanetị. Gbanye data ma ọ bụ Wi-Fi gị, wee nwaa ọzọ."],
  "No internet connection. Turn on your data or Wi-Fi — we’ll reconnect by ourselves.": ["Internet no dey. On your data or Wi-Fi — we go reconnect by ourself.","Kò sí íntánẹ́ẹ̀tì. Tan dátà tàbí Wi-Fi rẹ — a ó tún so pọ̀ fúnra wa.","Babu intanet. Kunna data ko Wi-Fi — za mu sake haɗawa da kanmu.","Enweghị ịntanetị. Gbanye data ma ọ bụ Wi-Fi — anyị ga-ejikọ ọzọ n’onwe anyị."],
  "Your network seems slow. Still trying…": ["Your network dey slow. We still dey try…","Nẹ́tíwọ̀ọ̀kì rẹ dàbí pé ó lọ́ra. À ń gbìyànjú síbẹ̀…","Layin sadarwarka kamar yana da jinkiri. Muna ci gaba da ƙoƙari…","Netwọk gị dị ka ọ na-adị nwayọ. Anyị ka na-anwa…"],
  "This is taking longer than usual. Please wait — don’t pay again.": ["E dey take time pass as e suppose. Abeg wait — no pay again.","Èyí ń pẹ́ ju ti tẹ́lẹ̀ lọ. Jọ̀wọ́ dúró — má ṣe sanwó lẹ́ẹ̀kan sí i.","Wannan yana ɗaukar lokaci fiye da yadda aka saba. Don Allah ka jira — kada ka sake biya.","Nke a na-ewe oge karịa ka ọ na-adị. Biko chere — akwụla ụgwọ ọzọ."],
  "Owe your network borrowed airtime or data? Pay it back first — the network may take your new data to clear the debt.": ["You owe your network borrow airtime or data? Pay am back first — network fit collect your new data take clear the debt.","Ṣé o jẹ nẹ́tíwọ̀ọ̀kì rẹ ní gbèsè káàdì tàbí dátà? Kọ́kọ́ san án padà — nẹ́tíwọ̀ọ̀kì lè gba dátà tuntun rẹ láti san gbèsè náà.","Kana da bashin kati ko data na layinka? Ka fara biya — layin zai iya ɗaukar sabuwar data ɗinka don biyan bashin.","Ị ji netwọk gị ụgwọ airtime ma ọ bụ data i gbaziri? Buru ụzọ kwụọ ya — netwọk nwere ike were data ọhụrụ gị kwụọ ụgwọ ahụ."],
  // read aloud
  "Read aloud": ["Read am out","Kà á sókè","Karanta da murya","Gụpụta ya n’olu"],
  "A speaker button reads your order, receipt and token out loud (in English)": ["Speaker button go read your order, receipt and token out loud (for English)","Bọ́tìnì agbóhùnsókè yóò ka àṣẹ, ìwé-ẹ̀rí àti tókìnì rẹ sókè (ní èdè Gẹ̀ẹ́sì)","Maɓallin lasifika zai karanta odarka, rasit da token da murya (da Turanci)","Bọtịnụ ọkà okwu ga-agụpụta ọda gị, rịsịtị na tokin n’olu (n’asụsụ Bekee)"],
  "Listen": ["Hear am","Gbọ́","Saurara","Gee ntị"],
  "Read aloud is on.": ["Read am out don on.","Kíkà sókè ti tàn.","An kunna karantawa da murya.","Ịgụpụta n’olu agbanyela."],
  "Read aloud is off.": ["Read am out don off.","Kíkà sókè ti pa.","An kashe karantawa da murya.","Ịgụpụta n’olu agbanyụọla."],
  // WhatsApp channel and home figures
  "Orders delivered": ["Orders wey we don deliver","Àwọn àṣẹ tí a ti fi ránṣẹ́","Odar da aka kai","Ọda ezitere"],
  "Happy customers": ["Happy customers","Àwọn oníbàárà aláyọ̀","Abokan ciniki masu farin ciki","Ndị ahịa nwere obi ụtọ"],
  "Get deals first on WhatsApp": ["Hear about deals first for WhatsApp","Gbọ́ nípa àwọn ìpèsè kọ́kọ́ lórí WhatsApp","Samu tayi da farko a WhatsApp","Nụrụ maka onyinye mbụ na WhatsApp"],
  "Join our channel for price drops, giveaways and service updates.": ["Join our channel for price drop, giveaway and update.","Darapọ̀ mọ́ ikanni wa fún ìdínkù owó, ẹ̀bùn àti ìròyìn iṣẹ́.","Shiga tasharmu don rangwamen farashi, kyaututtuka da sabbin labarai.","Sonye na ọwa anyị maka mbelata ọnụahịa, onyinye na mmelite ọrụ."],
  "Join channel": ["Join channel","Darapọ̀","Shiga","Sonye"],
  "WhatsApp channel": ["WhatsApp channel","Ikanni WhatsApp","Tashar WhatsApp","Ọwa WhatsApp"],
  "Deals, giveaways and updates": ["Deals, giveaway and update","Ìpèsè, ẹ̀bùn àti ìròyìn","Tayi, kyaututtuka da labarai","Onyinye, ihe nrite na mmelite"],
  // Bulk SMS
  "Bulk SMS": ["Bulk SMS","SMS lọ́pọ̀","SMS da yawa","SMS n’ọtụtụ"],
  "Sender name": ["Sender name","Orúkọ olùfiránṣẹ́","Sunan mai aikawa","Aha onye na-eziga"],
  "Ask for your own name": ["Ask for your own name","Béèrè fún orúkọ tìrẹ","Nemi sunanka","Rịọ maka aha nke gị"],
  "My sender names": ["My sender names","Àwọn orúkọ olùfiránṣẹ́ mi","Sunayen aikawa na","Aha m ji eziga"],
  "Recent messages": ["Recent messages","Àwọn ìfiránṣẹ́ àìpẹ́","Saƙonni na kwanan nan","Ozi ndị na-adịbeghị anya"],
  "Delivery report": ["Delivery report","Ìròyìn ìfijíṣẹ́","Rahoton isarwa","Akụkọ nnyefe"],
  "Ask for a sender name": ["Ask for sender name","Béèrè fún orúkọ olùfiránṣẹ́","Nemi sunan mai aikawa","Rịọ maka aha onye na-eziga"],
  "Send request": ["Send request","Fi ìbéèrè ránṣẹ́","Aika buƙata","Ziga arịrịọ"],
  // Bulk SMS dashboard
  "Compose SMS": ["Write SMS","Kọ SMS","Rubuta SMS","Dee SMS"],
  "Phone groups": ["Phone groups","Àwọn ẹgbẹ́ nọ́ńbà","Rukunin lambobi","Otu nọmba"],
  "Templates": ["Templates","Àwọn àpẹẹrẹ ọ̀rọ̀","Samfura","Ụdị ozi"],
  "Sent & delivery reports": ["Sent & delivery report","Èyí tí a fi ránṣẹ́ àti ìròyìn","Aikakku da rahoto","Ndị e zigara na akụkọ"],
  "Sender names": ["Sender names","Orúkọ olùfiránṣẹ́","Sunayen mai aikawa","Aha onye na-eziga"],
  "Saved drafts": ["Saved drafts","Àwọn àkọsílẹ̀ tí a fi pamọ́","Rubuce-rubucen da aka ajiye","Ozi echekwara"],
  "Quick actions": ["Quick actions","Àwọn ìgbésẹ̀ kíákíá","Ayyuka cikin sauri","Omume ngwa ngwa"],
  "Send SMS": ["Send SMS","Fi SMS ránṣẹ́","Aika SMS","Ziga SMS"],
  "Wallet balance": ["Wallet balance","Owó inú àpò","Kuɗin walat","Ego dị na walet"],
  "Sent this month": ["Sent this month","Tí a fi ránṣẹ́ lóṣù yìí","Aikakku a wannan wata","E zigara n’ọnwa a"],
  "Spent this month": ["Spent this month","Owó tí a ná lóṣù yìí","Kashewa a wannan wata","Ego e mefuru n’ọnwa a"],
  "Price per page": ["Price per page","Owó fún ojú ewé kan","Farashin kowane shafi","Ọnụahịa otu peeji"],
  "Sent messages": ["Sent messages","Àwọn ìfiránṣẹ́ tí a fi ránṣẹ́","Saƙonnin da aka aika","Ozi e zigara"],
  "See all": ["See all","Wo gbogbo rẹ̀","Duba duka","Lee ha niile"],
  // Help sheet
  "How can we help?": ["How we fit help you?","Báwo la ṣe lè ràn ọ́ lọ́wọ́?","Ta yaya za mu taimaka?","Kedu ka anyị ga-esi nyere gị aka?"],
  "We usually reply within minutes.": ["We dey reply within few minutes.","A sábà máa ń dáhùn láàrin ìṣẹ́jú díẹ̀.","Yawanci muna amsawa cikin mintuna.","Anyị na-azakarị n’ime nkeji ole na ole."],
  "Chat on WhatsApp": ["Chat us for WhatsApp","Bá wa sọ̀rọ̀ lórí WhatsApp","Yi hira a WhatsApp","Kparịta ụka na WhatsApp"],
  "Fastest for failed orders and payments": ["Fastest for order or payment wey fail","Ó yára jù fún àṣẹ tàbí ìsanwó tí kò lọ","Mafi sauri don odar ko biyan da ya kasa","Ọ kachasị ọsọ maka ọda ma ọ bụ ịkwụ ụgwọ dara ada"],
  "Ask our assistant": ["Ask our assistant","Béèrè lọ́wọ́ olùrànlọ́wọ́ wa","Tambayi mataimakinmu","Jụọ onye inyeaka anyị"],
  "Instant answers, any time": ["Quick answer, any time","Ìdáhùn kíákíá, nígbàkúgbà","Amsa nan take, kowane lokaci","Azịza ozugbo, oge ọ bụla"],
  "Call us": ["Call us","Pè wá","Kira mu","Kpọọ anyị"],
  "Report a problem": ["Report problem","Sọ ìṣòro kan","Bayar da rahoton matsala","Kọọ nsogbu"],
  "Open a support request about an order": ["Tell us about order wey get problem","Ṣí ìbéèrè ìrànlọ́wọ́ nípa àṣẹ kan","Buɗe buƙatar tallafi game da odar","Mepee arịrịọ enyemaka maka ọda"],
  "How to buy, fund, withdraw and more": ["How to buy, fund, withdraw and more","Bí o ṣe lè rà, fowó sí, gba owó jáde àti bẹ́ẹ̀ bẹ́ẹ̀ lọ","Yadda ake saya, saka kuɗi, cire kuɗi da sauransu","Otu esi azụ, tinye ego, wepụ ego na ndị ọzọ"],
  "Help?": ["Help?", "Ìrànlọ́wọ́?", "Taimako?", "Enyemaka?"],
  'Refresh balance': ['Refresh balance', 'Sọ ìwọ̀ntúnwọ̀nsì dọ̀tun', 'Sabunta ma’auni', 'Mee ka ego dị ọhụrụ'],
  'Balance updated': ['Balance don update', 'A ti ṣe ìwọ̀ntúnwọ̀nsì dọ̀tun', 'An sabunta ma’auni', 'Emelitere ego'],
  'You are up to date': ['Everything dey up to date', 'Ohun gbogbo ti wà ní ìbámu', 'Komai ya dace', 'Ihe niile dị ọhụrụ'],
  'Create a new account': ['Create new account', 'Ṣí àkọọ́lẹ̀ tuntun', 'Bude sabon asusu', 'Mepụta akaụntụ ọhụrụ'],
  'Contact support': ['Contact support', 'Kàn sí ìrànlọ́wọ́', 'Tuntuɓi tallafi', 'Kpọtụrụ ndị nkwado'],
  'Try again': ['Try again', 'Gbìyànjú lẹ́ẹ̀kan sí i', 'Sake gwadawa', 'Nwaa ọzọ'],
  'Become an agent and buy cheaper': ['Become agent make you dey buy cheaper', 'Di aṣojú kí o máa rà ní owó pọ́ọ́kú', 'Zama wakili ka riƙa saye da araha', 'Bụrụ onye nnọchi ka ị na-azụ ọnụ ala'],
  'Resell to your customers and keep the profit': ['Sell am to your customers, keep the gain', 'Tà á fún àwọn oníbàárà rẹ kí o jẹ èrè', 'Sayar wa abokan cinikinka ka ci riba', 'Ree ndị ahịa gị ma debe uru ya'],
  'You are an agent: you buy at agent prices': ['You be agent: you dey buy for agent price', 'Aṣojú ni ọ́: o ń rà ní iye aṣojú', 'Kai wakili ne: kana saye a farashin wakili', 'Ị bụ onye nnọchi: ị na-azụ n’ọnụ ahịa nnọchi'],
  'Share your price list from My Business': ['Share your price list from My Business', 'Pín àtòjọ iye rẹ láti My Business', 'Raba jerin farashinka daga My Business', 'Kekọrịta ndepụta ọnụ ahịa gị site na My Business'],
  'Free upgrade': ['Upgrade na free', 'Ìgbéga ọ̀fẹ́', 'Haɓakawa kyauta', 'Nkwalite n’efu'],
  'Upgrade': ['Upgrade', 'Gbéga', 'Haɓaka', 'Kwalite'],
  'My groups': ['My groups', 'Àwọn ẹgbẹ́ mi', 'Ƙungiyoyina', 'Otu m'],
  'Save as group': ['Save am as group', 'Fi pamọ́ bí ẹgbẹ́', 'Ajiye a matsayin ƙungiya', 'Chekwaa dị ka otu'],
  'My phone groups': ['My phone groups', 'Àwọn ẹgbẹ́ nọ́mbà mi', 'Ƙungiyoyin lambobina', 'Otu nọmba m'],
  'New group': ['New group', 'Ẹgbẹ́ tuntun', 'Sabuwar ƙungiya', 'Otu ọhụrụ'],
  'Follow us': ['Follow us', 'Tẹ̀lé wa', 'Bi mu', 'Soro anyị'],
  'Follow us for deals and updates': ['Follow us for deals and updates', 'Tẹ̀lé wa fún ẹ̀dínwó àti ìròyìn tuntun', 'Bi mu don samun rangwame da sabbin labarai', 'Soro anyị maka mbelata ọnụ ahịa na ozi ọhụrụ'],
};
const LANG = (() => { const c = pref.get('lang', 'en'); return LANGS.some(l => l.code === c) ? c : 'en'; })();
const I18N = (() => {
  const col = ['pcm', 'yo', 'ha', 'ig'].indexOf(LANG);
  if (col < 0) return null;
  const m = new Map();
  for (const [en, row] of Object.entries(I18N_ROWS)) if (row[col] && row[col] !== en) m.set(en, row[col]);
  return m;
})();
function translateNode(root) {
  if (!I18N || !root) return;
  if (root.nodeType === 3) { swapText(root); return; }
  if (root.nodeType !== 1 || root.closest?.('input,textarea,script,style,[data-no-i18n]')) return;
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) swapText(n);
}
function swapText(n) {
  const raw = n.nodeValue; if (!raw || raw.length > 200) return;
  const key = raw.trim(); if (!key) return;
  const to = I18N.get(key); if (to == null) return;
  if (n.parentElement?.closest('[data-no-i18n]')) return;
  n.nodeValue = raw.replace(key, to);
}
function startTranslating() {
  document.documentElement.lang = LANG === 'pcm' ? 'pcm' : LANG;
  if (!I18N) return;
  translateNode(document.body);
  new MutationObserver(list => {
    for (const m of list) {
      if (m.type === 'characterData') swapText(m.target);
      else m.addedNodes.forEach(translateNode);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}
function languageModal() {
  openModal(`<h3 style="margin-top:0">Language</h3><p class="muted" style="font-size:.88rem">Choose the language for the app’s menus and buttons on this phone.</p>
    <div class="pf-list lang-list" data-no-i18n>${LANGS.map(l => `<button type="button" class="pf-row" data-lang="${l.code}"><span class="pf-txt"><strong>${esc(l.name)}</strong></span>${l.code === LANG ? '<i class="fa-solid fa-circle-check" style="color:var(--brand)"></i>' : ''}</button>`).join('')}</div>`);
  $$('[data-lang]').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.lang === LANG) { closeModal(); return; }
    pref.set('lang', b.dataset.lang);
    location.reload();
  }));
}
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  $$('[data-theme-toggle] i').forEach(i => { i.className = 'fa-solid ' + (t === 'dark' ? 'fa-sun' : 'fa-moon'); });
  const m = $('meta[name=theme-color]'); if (m) m.content = t === 'dark' ? '#0C0A14' : '#4F2BD9';
}
function toggleTheme() {
  const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  pref.set('theme', t); applyTheme(t);
  const sw = $('#themeSwitch'); if (sw) sw.checked = t === 'dark';
}

/* =====================================================================
   ROUTER
   ===================================================================== */
function parseHash() {
  const raw = location.hash.slice(1);
  const [path, q] = raw.split('?');
  return { parts: decodeURIComponent(path).split('/').filter(Boolean), params: new URLSearchParams(q || '') };
}
function go(h) { if (location.hash.slice(1) === h) render(); else location.hash = h; }
const TITLES = { app: 'Dashboard', deals: 'Today’s deals', business: 'My Business', services: 'All services', data: 'Buy data', airtime: 'Buy airtime', electricity: 'Electricity', cable: 'Cable TV', exam: 'Exam PINs', betting: 'Fund betting', internet: 'Internet', gift: 'Gift by link', paylinks: 'Payment links', recharge: 'Print recharge card', sms: 'Bulk SMS', boost: 'Social Boost', accounts: 'Buy accounts', games: 'Game top-up', giftcards: 'Gift cards', numbers: 'Virtual numbers', about: 'About us', send: 'Send money', withdraw: 'Withdraw', developer: 'Developer API', auto: 'Auto top-ups', bulk: 'Bulk buy', support: 'Help & support', sell: 'Sell airtime', savings: 'Invest & Earn', earn: 'Earn', fund: 'Wallet', history: 'Transactions', referrals: 'Refer & earn', profile: 'Profile & settings' };

// Page views for the owner's Analytics tab: our own server only, no cookies, no third parties.
let trackedOnce = false, lastTracked = null;
function trackView(parts) {
  if (parts[0] === 'admin') return;
  const p = (parts[0] === 'app' ? ['app', parts[1]].filter(Boolean).join('/') : parts[0]) || '/';
  if (p === lastTracked) return;
  lastTracked = p;
  const entry = !trackedOnce; trackedOnce = true;
  try { fetch('/api/t', { method: 'POST', keepalive: true, credentials: 'same-origin', headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' }, body: JSON.stringify({ path: p, entry, ref: entry ? document.referrer : '' }) }).catch(() => {}); } catch { /* ignore */ }
}

/** This release's fingerprint ("?v=…" on app.js's own address), reused for admin.js. */
const ASSET_V = (() => { try { const v = new URL(document.currentScript?.src || '', location.href).searchParams.get('v'); return v ? `?v=${encodeURIComponent(v)}` : ''; } catch { return ''; } })();
/** The admin panel lives in /admin.js, loaded the first time an admin opens it (customers never download it). */
let adminJs = null;
const loadAdminJs = () => adminJs ||= new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = '/admin.js' + ASSET_V; // same release fingerprint as app.js, so a cached old admin.js is never used
  s.onload = resolve;
  s.onerror = () => { adminJs = null; s.remove(); reject(new Error('Couldn’t open the admin panel. Check your connection and try again.')); };
  document.head.append(s);
});
async function pageAdmin(tab, isStale) {
  if (typeof adminPage !== 'function') { $('#appMain').innerHTML = loadingView(); await loadAdminJs(); }
  if (isStale()) return;
  return adminPage(tab, isStale);
}
async function render() {
  const seq = ++renderSeq;
  closeDrawer();
  const { parts, params } = parseHash();
  const r = parts[0] || '';
  trackView(parts);
  $('#boot').hidden = true;
  if (CFG._for !== pricingKey()) { await refreshConfig(); if (seq !== renderSeq) return; } // prices depend on who is signed in (agents pay less)

  if (me) localStorage.setItem('mt_known', '1'); // this phone has an account: next time, "Log in" rather than "Create account"
  if (r === 'app' || r === 'admin') {
    if (!me) {
      nextRoute = location.hash.slice(1);
      const known = localStorage.getItem('mt_known') === '1' || r === 'admin';
      toast(known ? 'Log in to continue.' : 'Create a free account to continue. It takes less than a minute.', 'info');
      location.replace(known ? '#login' : '#signup'); return;
    }
    if (needsVerification()) { nextRoute = location.hash.slice(1); location.replace('#verify'); return; }
    if (r === 'admin' && STORE()) { location.replace('#app'); return; }
    if (r === 'admin' && me.role !== 'admin') { toast('Admin access only.', 'error'); location.replace('#app'); return; }
    show('shell');
    renderShell(parts);
    const main = $('#appMain');
    main.classList.remove('fade-in'); void main.offsetWidth; main.classList.add('fade-in');
    window.scrollTo({ top: 0, behavior: 'instant' });
    const isStale = () => seq !== renderSeq;
    try {
      if (r === 'admin') await pageAdmin(parts[1] || 'overview', isStale);
      else {
        const pages = { '': pageDashboard, deals: pageDeals, business: pageBusiness, services: pageServices, data: pageData, airtime: pageAirtime, electricity: pageElectricity, cable: pageCable, exam: pageExam, betting: pageBetting, internet: pageInternet, gift: pageGift, paylinks: pagePayLinks, recharge: pageRecharge, sms: pageSms, boost: pageBoost, accounts: pageAccounts, games: p => pageShop('games', p), giftcards: p => pageShop('giftcards', p), numbers: pageNumbers, about: pageAbout, send: pageSend, withdraw: pageWithdraw, auto: pageAuto, bulk: pageBulk, developer: pageDeveloper, support: pageSupport, sell: pageSell, savings: pageSavings, earn: pageEarn, fund: pageFund, history: pageHistory, referrals: pageReferrals, profile: pageProfile };
        pages.store = pageMyStore;
        if (STORE()) { pages[''] = pageStoreDashboard; delete pages.store; }
        const page = STORE() && !STORE_PAGES.includes(parts[1] || '') ? pageStoreDashboard : pages[parts[1] || ''] || pageDashboard;
        await page(params, isStale);
        if (STORE()) return;
        if (!isStale() && BUY_SERVICES.includes(parts[1])) serviceStatusBanner(parts[1]);
        const dsvc = ROUTE_SVC[parts[1]] || parts[1];
        if (!isStale() && DEAL_SVCS.includes(dsvc)) dealStrip(dsvc, isStale).catch(() => {});
        if (!isStale() && !parts[1]) { bindCheckin(); fillDashDeals(isStale).catch(() => {}); }
      }
    } catch (err) {
      if (!isStale() && err.code !== 'AUTH') $('#appMain').innerHTML = errorView(err, location.hash.slice(1));
    }
  } else if (r === 'pay' && parts[1]) {
    show('authView');
    await pagePayLink(parts[1], params, () => seq !== renderSeq);
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else if (r === 'gift' && parts[1]) {
    show('authView');
    await pageClaimGift(parts[1], () => seq !== renderSeq);
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else if (r === 'verify-link') {
    show('authView');
    $('#authView').innerHTML = `<div class="unlock-wrap fade-in" style="min-height:100vh;display:grid;place-items:center;padding:16px"><div class="card pad unlock-card" style="text-align:center"><div class="verify-ic"><i class="fa-solid fa-envelope-circle-check"></i></div><h1 style="font-size:1.3rem">Verifying your email…</h1><p class="muted" id="vlMsg">One moment.</p></div></div>`;
    const k = params.get('k') || '', c = params.get('c') || '';
    history.replaceState(null, '', location.pathname + '#verify-link'); // don't leave the code in the address bar
    try {
      const res = await api('/auth/verify/link', { method: 'POST', body: { k, c } });
      if (seq !== renderSeq) return;
      if (res.signedIn) {
        me = (await api('/me')).user; pendingVerification = null;
        toast(res.already ? 'Your email is already verified.' : 'Email verified. Welcome to Master VTU!');
        location.replace('#' + (nextRoute || 'app')); return;
      }
      toast(res.already ? 'Your email is already verified. Log in to continue.' : 'Email verified. Log in to continue.');
      location.replace('#login'); return;
    } catch (err) {
      if (seq !== renderSeq) return;
      if (err.code === 'ALREADY') { toast(err.message, 'info'); location.replace(me ? '#app' : '#login'); return; }
      $('#vlMsg').innerHTML = `${esc(err.message)}<br><br><button class="btn btn-primary" data-go="${me ? 'verify' : 'login'}">${me ? 'Enter the code instead' : 'Log in'}</button>`;
      return;
    }
  } else if (r === 'verify') {
    if (!pendingVerification?.signup) {   // a sign-up waiting for its code in this browser (e.g. after a page reload)?
      try {
        const st = await api('/auth/signup/pending');
        if (st.pending) pendingVerification = { email: st.pending.email, phone: st.pending.phone, via: st.pending.via, signup: true, resumed: true };
        else if (st.completed) {   // verified from the email link meanwhile
          try { me = (await api('/me')).user; } catch { me = null; }
          if (seq !== renderSeq) return;
          toast(me ? 'Email verified. Welcome to Master VTU!' : 'Your email is verified. Log in to continue.', me ? 'success' : 'info');
          location.replace(me ? '#' + (nextRoute || 'app') : '#login'); return;
        }
      } catch { /* offline */ }
      if (seq !== renderSeq) return;
    }
    if (!pendingVerification?.signup) {
      if (!me) { location.replace('#signup'); return; }
      if (!needsVerification()) { location.replace('#' + (nextRoute || 'app')); nextRoute = null; return; }
    }
    show('authView');
    pageVerify();
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else if (r === 'google-finish') {
    if (me) { location.replace('#app'); return; }
    let st = null;
    try { st = await api('/auth/google/pending'); } catch { /* offline */ }
    if (seq !== renderSeq) return;
    if (!st?.pending) { toast('Your Google sign-in expired. Please try again.', 'info'); location.replace('#signup'); return; }
    show('authView');
    pageGoogleFinish(st.pending);
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else if (['login', 'signup', 'forgot', 'reset'].includes(r)) {
    if (me && r !== 'reset') { location.replace('#app'); return; }
    show('authView');
    pageAuth(r, params);
    if (STORE()) $$('#refOpen,#refField,#pkLogin,#authView .or-line').forEach(e => e.remove()); // no referral codes or passkeys on stores
    window.scrollTo({ top: 0, behavior: 'instant' });
  } else {
    show('site');
    renderSiteActions();
    joinBar();
    if (STORE()) pageStoreHome(); else if (r === 'pricing') pagePricing(); else pageHome();
    document.title = 'Master VTU — Data, Airtime & Bills';
    window.scrollTo({ top: 0, behavior: 'instant' });
  }
}
/** "Create free account / Log in" bar fixed at the bottom of the public pages, for visitors who aren't signed in. */
function joinBar() {
  let bar = $('#joinBar');
  if (!bar) {
    $('#site').insertAdjacentHTML('beforeend', '<div class="join-bar" id="joinBar" role="region" aria-label="Create an account"></div>');
    bar = $('#joinBar');
  }
  const bonus = CFG.fees?.firstBuyBonus > 0 ? ` · ${fmt(CFG.fees.firstBuyBonus)} first-order bonus` : CFG.fees?.welcomeBonus > 0 && CFG.fees.welcomeReferrals === 0 ? ` · ${fmt(CFG.fees.welcomeBonus)} welcome gift` : '';
  bar.innerHTML = `<div class="jb-txt"><strong>New here?</strong><span>Free account in 1 minute${esc(bonus)}</span></div>
    <button class="btn btn-ghost jb-login" data-go="login">Log in</button><button class="btn btn-primary jb-go" data-go="signup">Create free account</button>`;
  bar.hidden = !!me;
  document.body.classList.toggle('has-joinbar', !me);
}
function show(which) {
  ['site', 'authView', 'shell'].forEach(id => { $('#' + id).hidden = id !== which; });
  if (which !== 'site') document.body.classList.remove('has-joinbar');
  document.body.dataset.view = which;
  if (which !== 'site') closeSiteMenu();
  aiSync();
}

/* =====================================================================
   PUBLIC SITE
   ===================================================================== */
function renderSiteActions() {
  const menuRow = $('#siteMenu .row2');
  if (menuRow) menuRow.innerHTML = me
    ? '<button class="btn btn-primary" data-go="app" style="grid-column:1/-1">Open dashboard <i class="fa-solid fa-arrow-right"></i></button>'
    : '<button class="btn btn-outline" data-go="login">Log in</button><button class="btn btn-primary" data-go="signup">Create account</button>';
  // Install the app: an icon in the header (hidden inside the installed app)
  const inst = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true ? '' : '<button class="icon-btn site-install" data-install aria-label="Install the app" title="Install the app"><i class="fa-solid fa-download"></i></button>';
  $('#siteActions').innerHTML = me
    ? `${inst}<button class="icon-btn" data-theme-toggle aria-label="Toggle theme"><i class="fa-solid fa-moon"></i></button><button class="btn btn-primary" data-go="app">Dashboard <i class="fa-solid fa-arrow-right"></i></button>`
    : `${inst}<button class="icon-btn" data-theme-toggle aria-label="Toggle theme"><i class="fa-solid fa-moon"></i></button><button class="btn btn-ghost hide-sm" data-go="login">Log in</button><button class="btn btn-primary" data-go="signup">Get started</button>`;
  applyTheme(document.documentElement.dataset.theme);
}
/* ---------- pricing helpers ---------- */
function sizeGB(s) {
  const m = /^([\d.]+)\s*(MB|GB|TB)$/i.exec(String(s || '').trim());
  if (!m) return 0;
  const v = parseFloat(m[1]), u = m[2].toUpperCase();
  return u === 'MB' ? v / 1000 : u === 'TB' ? v * 1000 : v;
}
function perGB(p) { const g = sizeGB(p.size); return g ? p.price / g : Infinity; }
function planName(p) { return p.providerName || p.size; }
function cheapestPerGB(list) { return list.reduce((b, p) => (!b || perGB(p) < perGB(b) ? p : b), null); }
/** The best ₦/GB plan of every network + plan type, used for "Best value" badges. */
function bestValueIds() {
  const ids = new Set();
  for (const n of NET_KEYS) for (const t of CAT.planTypes) {
    const b = cheapestPerGB(CAT.plans.filter(p => p.network === n && p.type === t));
    if (b) ids.add(b.id);
  }
  return ids;
}
/** Send the visitor to a purchase page; strangers sign up first and land on it afterwards. */
function startOrder(route) {
  if (me) return go(route);
  nextRoute = route;
  toast('Create a free account to finish your order. It takes 30 seconds.', 'info');
  go('signup');
}

/* ---------- price explorer (home + pricing page) ---------- */
function priceExplorer(id) {
  return `<div class="px" id="${id}">
    <div class="px-bar">
      <div class="seg" data-px="net"><button type="button" data-v="all" class="active" aria-label="All networks"><i class="fa-solid fa-layer-group"></i> All</button>${NET_KEYS.map(n => `<button type="button" data-v="${esc(n)}">${netLogo(n, 'xs')}${esc(n)}</button>`).join('')}</div>
      <div class="px-tools">
        <div class="chips" data-px="type">${['All', ...CAT.planTypes].map((t, i) => `<button type="button" class="chip ${i === 0 ? 'active' : ''}" data-v="${esc(t)}">${esc(t)}</button>`).join('')}</div>
        <select class="select" data-px-sort aria-label="Sort plans"><option value="price">Lowest price</option><option value="gb">Best value (₦/GB)</option><option value="size">Biggest bundle</option></select>
      </div>
    </div>
    <div class="px-list" data-px-list></div>
    <p class="px-note"><i class="fa-solid fa-circle-info"></i> Prices come straight from our store and update the moment they change. No hidden charges.</p>
  </div>`;
}
function bindExplorer(id) {
  const root = $('#' + id); if (!root) return;
  const st = { net: 'all', type: 'All', sort: 'price' };
  const best = bestValueIds();
  const draw = () => {
    $$('[data-px="net"] [data-v]', root).forEach(b => b.classList.toggle('active', b.dataset.v === st.net));
    $$('[data-px="type"] [data-v]', root).forEach(b => b.classList.toggle('active', b.dataset.v === st.type));
    const by = { price: (a, b) => a.price - b.price, gb: (a, b) => perGB(a) - perGB(b), size: (a, b) => sizeGB(b.size) - sizeGB(a.size) }[st.sort];
    const pick = n => CAT.plans.filter(p => p.network === n && (st.type === 'All' || p.type === st.type)).sort(by);
    let list;
    if (st.net === 'all') { // all networks: take turns (MTN, Airtel, Glo, 9mobile, MTN…), each in the chosen order, so every network shows
      const lists = NET_KEYS.map(pick); list = [];
      for (let i = 0; lists.some(l => i < l.length); i++) for (const l of lists) if (i < l.length) list.push(l[i]);
    } else list = pick(st.net);
    $('[data-px-list]', root).innerHTML = list.length
      ? `<div class="px-row px-head"><span>Bundle</span><span>Value</span><span style="text-align:right">Price</span><span></span></div>` + list.map(p => `
        <div class="px-row">
          <div class="px-plan">${netLogo(p.network, 'sm')}<div><strong>${esc(planName(p))}</strong>${best.has(p.id) ? '<span class="badge-best">Best value</span>' : ''}<small>${esc(p.type)} · ${esc(p.validity)}</small></div></div>
          <div class="px-gb mono">${Number.isFinite(perGB(p)) ? fmt(Math.round(perGB(p))) + '<small>/GB</small>' : '—'}</div>
          <div class="px-price mono">${fmt(p.price)}</div>
          <button type="button" class="btn btn-soft btn-sm" data-buy="app/data?plan=${encodeURIComponent(p.id)}">Buy</button>
        </div>`).join('')
      : emptyState('fa-wifi', 'No plans here yet', `There are no ${st.type === 'All' ? '' : st.type + ' '}plans for ${st.net === 'all' ? 'any network' : st.net} right now.`);
  };
  root.addEventListener('click', e => {
    const b = e.target.closest('[data-v]'); if (!b) return;
    st[b.closest('[data-px]').dataset.px] = b.dataset.v; draw();
  });
  $('[data-px-sort]', root).addEventListener('change', e => { st.sort = e.target.value; draw(); });
  draw();
}

/* ---------- hero quick-buy widget ---------- */
function quickBuyCard() {
  return `<div class="qb" id="qb">
    <div class="qb-head">
      <div class="seg" id="qbTabs"><button type="button" data-mode="data" class="active"><i class="fa-solid fa-wifi"></i> Data</button><button type="button" data-mode="airtime"><i class="fa-solid fa-mobile-screen-button"></i> Airtime</button></div>
      <span class="live">Live prices</span>
    </div>
    <label class="label" for="qbPhone">Phone number</label>
    <div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input mono" id="qbPhone" data-digits maxlength="11" inputmode="numeric" placeholder="0803 123 4567" autocomplete="tel"></div>
    <div class="qb-hint" id="qbHint">We’ll detect the network as you type.</div>
    <div class="qb-nets" id="qbNets"></div>
    <div id="qbBody"></div>
    <button type="button" class="btn btn-primary btn-lg btn-block" id="qbGo">Continue</button>
    <p class="qb-foot"><i class="fa-solid fa-lock"></i> Approved with your PIN · automatic refund if delivery fails</p>
  </div>`;
}
function bindQuickBuy() {
  const root = $('#qb'); if (!root) return;
  const disc = CFG.fees.airtimeDiscount;
  const st = { mode: 'data', net: 'MTN', manual: false, plan: null, amount: 1000 };
  const phone = $('#qbPhone');
  const plansFor = net => {
    const bySize = new Map();
    for (const p of CAT.plans.filter(x => x.network === net)) {
      const k = p.providerName || p.size; if (!bySize.has(k) || p.price < bySize.get(k).price) bySize.set(k, p);
    }
    return [...bySize.values()].sort((a, b) => sizeGB(a.size) - sizeGB(b.size)).slice(0, 6);
  };
  const draw = () => {
    $$('#qbTabs [data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === st.mode));
    $('#qbNets').innerHTML = NET_KEYS.map(n => `<button type="button" class="qb-net ${st.net === n ? 'active' : ''}" data-net="${esc(n)}" aria-pressed="${st.net === n}">${netLogo(n, 'sm')}<span>${esc(n)}</span></button>`).join('');
    const go = $('#qbGo');
    if (st.mode === 'data') {
      const plans = plansFor(st.net);
      if (!plans.some(p => p.id === st.plan?.id)) st.plan = plans.find(p => sizeGB(p.size) >= 1) || plans[0] || null;
      $('#qbBody').innerHTML = plans.length
        ? `<div class="qb-plans">${plans.map(p => `<button type="button" class="qb-plan ${st.plan?.id === p.id ? 'active' : ''}" data-qplan="${esc(p.id)}"><strong>${esc(planName(p))}</strong><span>${esc(p.type)} · ${esc(p.validity)}</span><em class="mono">${fmt(p.price)}</em></button>`).join('')}</div>
           <button type="button" class="qb-more" data-scroll="pricing" data-net="${esc(st.net)}">See all ${CAT.plans.filter(p => p.network === st.net).length} ${esc(st.net)} plans <i class="fa-solid fa-arrow-down"></i></button>`
        : `<p class="muted" style="font-size:.86rem;margin-bottom:1rem">No ${esc(st.net)} plans available right now.</p>`;
      go.disabled = !st.plan;
      go.innerHTML = st.plan ? `Buy ${esc(st.net)} ${esc(planName(st.plan))} · ${fmt(st.plan.price)} <i class="fa-solid fa-arrow-right"></i>` : 'No plans available';
    } else {
      const pay = airPay(st.amount, st.net);
      $('#qbBody').innerHTML = `<div class="qb-amts">${[50, 100, 200, 500, 1000, 2000].map(v => `<button type="button" class="qb-plan qb-amt ${st.amount === v ? 'active' : ''}" data-qamt="${v}"><strong class="mono">${fmt(v)}</strong></button>`).join('')}</div>
        <div class="qb-pay"><span>You pay <strong class="mono">${fmt2(pay)}</strong></span>${disc > 0 ? `<span class="pill success">Save ${fmt2(st.amount - pay)}</span>` : ''}</div>`;
      go.disabled = false;
      go.innerHTML = `Recharge ${esc(st.net)} ${fmt(st.amount)} <i class="fa-solid fa-arrow-right"></i>`;
    }
  };
  const hint = (html, cls = '') => { const h = $('#qbHint'); h.className = 'qb-hint ' + cls; h.innerHTML = html; };
  phone.addEventListener('input', () => {
    const v = phone.value, det = detectNetwork(v);
    if (det && !st.manual && det !== st.net) { st.net = det; draw(); }
    if (!v) hint('We’ll detect the network as you type.');
    else if (det) hint(`<i class="fa-solid fa-circle-check"></i> ${esc(det)} number detected`, 'ok');
    else if (v.length >= 4) hint('<i class="fa-solid fa-circle-question"></i> Network not recognised. Pick it below.', 'warn');
    if (st.waitPhone && isPhone(v) && (st.mode !== 'data' || st.plan)) { st.waitPhone = false; phone.blur(); setTimeout(() => { if (phone.isConnected) $('#qbGo')?.click(); }, 250); }
  });
  root.addEventListener('click', e => {
    const m = e.target.closest('[data-mode]'); if (m) { st.mode = m.dataset.mode; return draw(); }
    const n = e.target.closest('[data-net]'); if (n) { st.net = n.dataset.net; st.manual = true; return draw(); }
    const p = e.target.closest('[data-qplan]'); if (p) { st.plan = CAT.plans.find(x => x.id === p.dataset.qplan); return draw(); }
    const a = e.target.closest('[data-qamt]'); if (a) { st.amount = +a.dataset.qamt; return draw(); }
  });
  $('#qbGo').addEventListener('click', () => {
    const v = phone.value;
    if (!isPhone(v)) {
      st.waitPhone = true;
      hint('<i class="fa-solid fa-triangle-exclamation"></i> Enter a valid 11-digit number, e.g. 08031234567. We’ll continue as soon as it’s complete.', 'bad');
      phone.classList.remove('shake'); void phone.offsetWidth; phone.classList.add('shake'); phone.focus();
      return;
    }
    const q = `net=${encodeURIComponent(st.net)}&phone=${v}`;
    startOrder(st.mode === 'data' ? `app/data?plan=${encodeURIComponent(st.plan.id)}&${q}&go=1` : `app/airtime?amount=${st.amount}&${q}&go=1`);
  });
  draw();
}

/* ---------- small landing helpers ---------- */
function countUp(root) {
  $$('[data-count]', root).forEach(el => {
    const end = +el.dataset.count, pre = el.dataset.pre || '', suf = el.dataset.suf || '';
    const show = v => { el.textContent = pre + Math.round(v).toLocaleString('en-NG') + suf; };
    if (matchMedia('(prefers-reduced-motion: reduce)').matches || !end) return show(end);
    const t0 = performance.now(), dur = 1100;
    const step = t => { const k = Math.min(1, (t - t0) / dur); show(end * (1 - Math.pow(1 - k, 3))); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}
let revealObserver = null;
function revealOnScroll(root) {
  const els = $$('.reveal', root);
  if (!('IntersectionObserver' in window)) { els.forEach(el => el.classList.add('in')); return; }
  revealObserver?.disconnect();
  revealObserver = new IntersectionObserver(entries => entries.forEach(en => {
    if (!en.isIntersecting) return;
    // A tall block (like the full price list) can never be 12% on screen on a phone, so also count it once a good slice of the screen shows it.
    if (en.intersectionRatio < 0.12 && en.intersectionRect.height < Math.min(200, innerHeight * 0.25)) return;
    const el = en.target;
    el.classList.add('in'); countUp(el); revealObserver.unobserve(el);
    // Drop the reveal classes once the animation ends so hover effects and their timings work normally.
    setTimeout(() => el.classList.remove('reveal', 'in'), 1100);
  }), { threshold: [0, 0.02, 0.05, 0.12], rootMargin: '0px 0px -40px 0px' });
  els.forEach(el => revealObserver.observe(el));
}
function faqs() {
  return [
    ['How fast is delivery?', 'Most data, airtime and bill orders complete within seconds of confirming with your transaction PIN. Your receipt, token or PIN appears on screen straight away.'],
    ['What’s the difference between SME, Corporate and Gifting data?', 'They are different bundle types sold by the networks. SME and Corporate data are usually the cheapest and last 30 days. Gifting plans are bundles the network sends directly, with their own validity. Every price and validity is shown before you pay.'],
    ['Can I see prices before signing up?', 'Yes. Every plan and price is listed on this page and on the Pricing page. What you see is exactly what you pay.'],
    ['How do I fund my wallet?', CFG.paystack
      ? 'Open Wallet, enter the amount and pay with your card, bank transfer or USSD through Paystack’s secure page. A small payment charge is shown before you pay, and your wallet is credited as soon as the payment is confirmed.'
      : 'Open Wallet in the app. If online funding isn’t available yet, contact our support team on WhatsApp and we’ll help you add money.'],
    ['What is a transaction PIN?', 'A 4-digit code you set once and enter to approve every purchase. It keeps your wallet safe even if someone gets into your account. Five wrong tries lock purchases for 15 minutes.'],
    ['What if an order fails?', 'If the network can’t complete your order, the full amount goes back to your wallet automatically and the order shows as failed in your history. If an order is still processing, we confirm it with the network and either complete it or refund you automatically within minutes. You don’t need to contact anyone.'],
    ['Can I buy for another number, meter or decoder?', 'Yes. Enter any Nigerian number, meter or smartcard. Tick “Save as beneficiary” to repeat the order with one tap next time.'],
    ['How does the referral programme work?', `Share your referral code. When a friend joins with it and buys at least ${fmt(CFG.fees.referralMinSpend)} on the app, ${fmt(CFG.fees.referralBonus)} lands in your wallet${CFG.rewards?.enabled && CFG.rewards.referralCommission > 0 ? `, and you earn ${Math.round(CFG.rewards.referralCommission * 1000) / 10}% of every purchase they make after that` : ''}.`],
    ...(CFG.rewards?.enabled && CFG.rewards.agent?.enabled ? [['Can I make money with Master VTU?', 'Yes. Become an agent from the Earn & rewards page to buy data, airtime, cable TV and exam PINs at lower prices, then resell to your friends and customers and keep the difference. Everyone also earns cashback on purchases.']] : []),
  ];
}

/* ---------- home page ---------- */
function pageHome() {
  setTimeout(() => fillHomeDeals().catch(() => {}));
  const disc = Math.round(CFG.fees.airtimeDiscount * 100);
  const best = NET_KEYS.map(n => ({ net: n, plan: cheapestPerGB(CAT.plans.filter(p => p.network === n)) })).filter(x => x.plan);
  const lowestGB = best.length ? Math.round(Math.min(...best.map(b => perGB(b.plan)))) : 0;
  const brands = [
    ...NET_KEYS.map(n => [n, NET_STYLE[n].color]),
    ['DStv', CABLE_COLOR.DStv], ['GOtv', CABLE_COLOR.GOtv], ['StarTimes', CABLE_COLOR.StarTimes],
    ...CAT.discos.map(d => [d.short, '#D97706']),
    ['WAEC', EXAM_COLOR.waec], ['NECO', EXAM_COLOR.neco], ['NABTEB', EXAM_COLOR.nabteb], ['JAMB', EXAM_COLOR.jamb],
  ];
  const mq = brands.map(([t, c]) => `<span class="mq-item"><span class="mq-dot" style="background:${c}"></span>${esc(t)}</span>`).join('');
  const wa = `https://wa.me/${encodeURIComponent(CFG.support.whatsapp)}`;
  const svcOn = k => shownServices().includes(k);
  // The extra services, each shown only when it is switched on (and its supplier is set up).
  const more = [
    svcOn('sms') && ['sms', 'fa-comment-sms', 'Bulk SMS with your own name', 'Send one message to hundreds of customers, church members or parents, with your business name as the sender. See a live phone preview and a delivery report for every number.', 'Send SMS'],
    svcOn('boost') && ['boost', 'fa-heart', 'Social Boost', 'Followers, likes and views for Instagram, TikTok, YouTube, Facebook and X. Paste your link, pick a package and watch it grow.', 'Grow my page'],
    svcOn('otp') && ['otp', 'fa-sim-card', 'Virtual numbers', 'Get a number for WhatsApp, Telegram and other verification codes in minutes. No code? You’re refunded automatically.', 'Get a number'],
    svcOn('accounts') && ['accounts', 'fa-user-plus', 'Buy social media accounts', 'Ready-made Instagram, Facebook, TikTok, X and more, delivered to your screen right after payment.', 'Browse accounts'],
    svcOn('internet') && ['internet', 'fa-globe', 'Renew your Smile internet', 'Smile data plans, voice bundles and airtime for your home or office. We check the account name before you pay.', 'Renew internet'],
    svcOn('betting') && ['betting', 'fa-futbol', 'Fund your betting wallet', 'Top up Bet9ja, SportyBet, 1xBet and more instantly. We confirm the customer ID before you pay.', 'Fund betting'],
    svcOn('recharge') && ['recharge', 'fa-print', 'Print recharge cards', 'Generate MTN, Airtel, Glo and 9mobile recharge PINs in bulk and print them to resell in your shop.', 'Print cards'],
  ].filter(Boolean);
  const listAnd = a => a.length > 1 ? a.slice(0, -1).join(', ') + ' and ' + a.at(-1) : a.join('');
  // Three cards to a row on wide screens: the referral card fills the last gap when there is one, otherwise spans the row.
  const smallCards = more.length + 1 + (CFG.rewards?.enabled ? 1 : 0);

  $('#siteMain').innerHTML = `
  <section class="hero2"><div class="container hero2-grid">
    <div class="hero2-copy fade-in">
      <div class="eyebrow-glass"><span>ACTIVE</span> Data, airtime, bills, bulk SMS & more</div>
      <h1>Cheap data. Instant bills. <span class="grad-text">Zero stress.</span></h1>
      <p class="lead">${lowestGB ? `Data from <strong>${fmt(lowestGB)}/GB</strong>, ` : ''}${disc ? `${disc}% off every airtime top-up, ` : ''}electricity, cable TV and exam PINs${more.length ? ', plus ' + listAnd(more.slice(0, 3).map(m => m[2].replace(/ with your own name$/, '').toLowerCase().replace('sms', 'SMS'))) : ''}, all from one PIN-protected wallet. Use it right here in your browser, or install the app in one tap.</p>
      <div class="hero-ctas">
        <button class="btn btn-accent btn-lg" data-go="${me ? 'app' : 'signup'}">${me ? 'Open dashboard' : 'Create free account'} <i class="fa-solid fa-arrow-right"></i></button>
        <button class="btn btn-glass btn-lg" data-scroll="pricing"><i class="fa-solid fa-tags"></i> See all prices</button>
      </div>
      ${isInstalled() ? '' : `<button type="button" class="hero-install" data-install><img src="/icons/icon-192.png" alt="" width="28" height="28"><span><strong>${/iphone|ipad|ipod/i.test(navigator.userAgent) ? 'Add the app to your home screen' : 'Install the app'}</strong><small>Free · one tap from your home screen</small></span><i class="fa-solid fa-download"></i></button>`}
      <div class="hero-checks"><span><i class="fa-solid fa-circle-check"></i>Delivered in seconds</span><span><i class="fa-solid fa-circle-check"></i>Auto-refund on failure</span><span><i class="fa-solid fa-circle-check"></i>${firstBuyLine() ? esc(firstBuyLine()) : CFG.fees.welcomeBonus > 0 ? (CFG.fees.welcomeReferrals > 0 ? 'Welcome gift for inviting friends' : 'Welcome gift on sign-up') : 'Free to join'}</span></div>
    </div>
    <div class="qb-wrap">
      ${quickBuyCard()}
      <div class="float-card fc-1" aria-hidden="true"><span class="fc-ic" style="background:var(--success-50);color:var(--success)"><i class="fa-solid fa-check"></i></span><div>Data delivered<small>MTN · 2GB · 3s</small></div></div>
      <div class="float-card fc-2" aria-hidden="true"><span class="fc-ic" style="background:#FEF1DC;color:#D97706"><i class="fa-solid fa-bolt"></i></span><div>Token ready<small>4521 •••• •••• 0938</small></div></div>
    </div>
  </div></section>

  <div class="container">
    <div class="stat-strip reveal">
      <div class="ss"><b data-count="${CAT.plans.length}">${CAT.plans.length}</b><span>Data plans, priced live</span></div>
      ${CFG.stats?.orders ? `<div class="ss"><b data-count="${CFG.stats.orders}" data-suf="+">${CFG.stats.orders.toLocaleString()}+</b><span>Orders delivered</span></div>` : `<div class="ss"><b data-count="${NET_KEYS.length}">${NET_KEYS.length}</b><span>Mobile networks</span></div>`}
      ${CFG.stats?.customers ? `<div class="ss"><b data-count="${CFG.stats.customers}" data-suf="+">${CFG.stats.customers.toLocaleString()}+</b><span>Happy customers</span></div>` : `<div class="ss"><b data-count="${CAT.discos.length}">${CAT.discos.length}</b><span>Electricity DisCos</span></div>`}
      <div class="ss"><b data-count="${lowestGB}" data-pre="₦">${fmt(lowestGB)}</b><span>Lowest price per GB</span></div>
    </div>
  </div>

  <div id="homeDeals"></div>
  <div class="marquee" aria-label="Supported networks and billers"><div class="mq-track">${mq}<span aria-hidden="true" style="display:contents">${mq}</span></div></div>

  <section class="section family"><div class="container family-grid">
    <figure class="family-photo reveal">
      <img src="/poster-picture?v=${encodeURIComponent(CFG.poster?.picture || 'family')}" width="1000" height="1000" loading="lazy" decoding="async" alt="A happy Nigerian family in traditional attire using ${esc(CFG.brand || 'Master VTU')} on a phone">
    </figure>
    <div class="family-copy reveal">
      <span class="eyebrow">Made for Nigerian families</span>
      <h2>Keep the whole family connected and smiling</h2>
      <p>Data for the children’s school work, airtime for mummy and daddy, light for the house and DStv or GOtv for movie night, all paid from one wallet in seconds.</p>
      <ul class="family-points">
        <li><i class="fa-solid fa-circle-check"></i>Save numbers and buy for the whole family in one tap</li>
        <li><i class="fa-solid fa-circle-check"></i>Earn cashback every time you buy</li>
        <li><i class="fa-solid fa-circle-check"></i>Become an agent and earn by reselling to friends and neighbours</li>
      </ul>
      <button class="btn btn-primary btn-lg" data-go="${me ? 'app' : 'signup'}">${me ? 'Go to my dashboard' : 'Create free account'} <i class="fa-solid fa-arrow-right"></i></button>
    </div>
  </div></section>

  <section class="section" id="services"><div class="container">
    <div class="sec-head reveal"><div class="kicker">Services</div><h2>One wallet. Every service.</h2><p>Stop juggling USSD codes, bank apps and kiosks. Data, bills, bulk SMS, social media growth and more live here.</p></div>
    <div class="bento">
      <button class="bx bx-lg reveal" data-go="app/data" style="--c:${SVC.data.color}">
        <span class="bx-ic"><i class="fa-solid fa-wifi"></i></span>
        <h3>Cheap data on every network</h3>
        <p>SME, Corporate and Gifting bundles on MTN, Airtel, Glo and 9mobile. These are today’s best deals:</p>
        <div class="mini-prices">${best.map(b => `<div class="mp">${netLogo(b.net, 'sm')}<span>${esc(b.plan.size)} <small class="faint">${esc(b.plan.type)}</small></span><span class="mono">${fmt(b.plan.price)}</span></div>`).join('')}</div>
        <span class="go">Buy data <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      <button class="bx reveal" data-go="app/airtime" style="--c:${SVC.airtime.color}">
        <span class="bx-ic"><i class="fa-solid fa-mobile-screen-button"></i></span>
        <h3>Airtime${disc ? `, ${disc}% cheaper` : ''}</h3>
        <p>Recharge any number from ₦50. ${disc ? `Pay ₦${(1000 * (1 - CFG.fees.airtimeDiscount)).toLocaleString('en-NG')} for ₦1,000 airtime.` : ''}</p>
        <span class="go">Top up <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      <button class="bx reveal" data-go="app/electricity" style="--c:${SVC.electricity.color}">
        <span class="bx-ic"><i class="fa-solid fa-bolt"></i></span>
        <h3>Electricity tokens</h3>
        <p>Prepaid and postpaid for all ${CAT.discos.length} DisCos. Meter verified before you pay.</p>
        <div class="token-mock">4521 8890 1276 3345 0938</div>
        <span class="go">Pay electricity <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      <button class="bx reveal" data-go="app/cable" style="--c:${SVC.cable.color}">
        <span class="bx-ic"><i class="fa-solid fa-tv"></i></span>
        <h3>Cable TV</h3>
        <p>Renew DStv, GOtv and StarTimes in seconds. We confirm the decoder name first.</p>
        <span class="go">Renew now <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      <button class="bx reveal" data-go="app/exam" style="--c:${SVC.exam.color}">
        <span class="bx-ic"><i class="fa-solid fa-graduation-cap"></i></span>
        <h3>Exam PINs</h3>
        <p>WAEC, NECO and NABTEB result checkers and JAMB e-PINs, shown on screen instantly.</p>
        <span class="go">Get PINs <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      ${CFG.sellAirtime?.enabled ? `<button class="bx bx-wide reveal" data-go="app/sell" style="--c:${SVC.sellairtime.color}">
        <span class="bx-ic"><i class="fa-solid fa-money-bill-transfer"></i></span>
        <h3>Sell airtime for cash, up to ${Math.round(CFG.sellAirtime.bestRate * 100)}% back</h3>
        <p>Got airtime you don’t need? Send it to us and get paid into your wallet or your bank account.</p>
        <span class="go">Sell airtime <i class="fa-solid fa-arrow-right"></i></span>
      </button>` : ''}
      ${more.map(([k, ic, h, p, go]) => `<button class="bx reveal" data-go="${SVC[k].route}" style="--c:${SVC[k].color}">
        <span class="bx-ic"><i class="fa-solid ${ic}"></i></span>
        <h3>${esc(h)}</h3>
        <p>${esc(p)}</p>
        <span class="go">${esc(go)} <i class="fa-solid fa-arrow-right"></i></span>
      </button>`).join('')}
      <button class="bx reveal" data-go="app/bulk" style="--c:#7C3AED">
        <span class="bx-ic"><i class="fa-solid fa-layer-group"></i></span>
        <h3>Bulk buy and auto top-ups</h3>
        <p>Send data or airtime to many numbers at once, save them as groups, and set automatic renewals so nobody runs out.</p>
        <span class="go">Buy in bulk <i class="fa-solid fa-arrow-right"></i></span>
      </button>
      ${CFG.rewards?.enabled ? `<button class="bx reveal" data-go="app/earn" style="--c:#F59E0B">
        <span class="bx-ic"><i class="fa-solid fa-coins"></i></span>
        <h3>Daily points, cashback${CFG.rewards.agent?.enabled ? ' and agent prices' : ''}</h3>
        <p>Check in daily for points, earn cashback on purchases${CFG.rewards.agent?.enabled ? ', or upgrade to agent to buy cheaper and resell for profit' : ''}.</p>
        <span class="go">Start earning <i class="fa-solid fa-arrow-right"></i></span>
      </button>` : ''}
      <button class="bx ${smallCards % 3 === 2 ? '' : 'bx-wide'} reveal" data-go="app/referrals" style="--c:#FF6A3D">
        <span class="bx-ic"><i class="fa-solid fa-gift"></i></span>
        <h3>Refer friends, earn ${fmt(CFG.fees.referralBonus)} each</h3>
        <p>Share your link. When a friend joins with your code, the bonus lands in your wallet. There’s no limit.</p>
        <span class="go">Start earning <i class="fa-solid fa-arrow-right"></i></span>
      </button>
    </div>
  </div></section>

  <section class="section alt" id="pricing"><div class="container">
    <div class="sec-head reveal"><div class="kicker">Pricing</div><h2>Every price, out in the open</h2><p>Compare every plan before you sign up. The cheapest price per GB on each network is shown below.</p></div>
    <div class="deals reveal">${best.map(b => `<div class="deal"><div class="d-top">${netLogo(b.net, 'sm')}${esc(b.net)}</div><div class="d-gb">${fmt(Math.round(perGB(b.plan)))}<small>/GB</small></div><div class="d-sub">${esc(b.plan.size)} ${esc(b.plan.type)} · ${esc(b.plan.validity)} · ${fmt(b.plan.price)}</div><button type="button" class="btn btn-primary btn-sm" data-buy="app/data?plan=${encodeURIComponent(b.plan.id)}">Buy this deal</button></div>`).join('')}</div>
    <div>${priceExplorer('homePx')}</div>
  </div></section>

  ${disc > 0 ? `<section class="section"><div class="container">
    <div class="calc card reveal">
      <div>
        <div class="kicker" style="color:var(--brand);font-size:.78rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;margin-bottom:.6rem">Savings calculator</div>
        <h2 style="font-size:clamp(1.5rem,3vw,2rem);margin-bottom:.6rem">How much could you save on airtime?</h2>
        <p class="muted" style="margin-bottom:1.4rem">Drag to set what your household spends on airtime each month.</p>
        <label class="label" for="calcRange">Monthly airtime spend: <strong class="mono" id="calcSpend"></strong></label>
        <input type="range" class="range" id="calcRange" min="500" max="50000" step="500" value="5000">
        <div class="calc-scale"><span>₦500</span><span>₦50,000</span></div>
      </div>
      <div class="calc-out"><small>You’d save every year</small><b id="calcYear"></b><span id="calcMonth"></span>
        <button class="btn btn-white btn-block" style="margin-top:1.2rem" data-go="${me ? 'app/airtime' : 'signup'}">${me ? 'Buy airtime' : 'Start saving'} <i class="fa-solid fa-arrow-right"></i></button></div>
    </div>
  </div></section>` : ''}

  <section class="section ${disc > 0 ? 'alt' : ''}" id="how"><div class="container">
    <div class="sec-head reveal"><div class="kicker">How it works</div><h2>From sign-up to delivered in under a minute</h2></div>
    <div class="steps2">
      <div class="st2 reveal"><div class="st2-ic"><i class="fa-solid fa-user-plus"></i><em>1</em></div><h4>Create a free account</h4><p>Your name, email and phone number. No documents, no fees.</p></div>
      <div class="st2 reveal"><div class="st2-ic"><i class="fa-solid fa-building-columns"></i><em>2</em></div><h4>Fund your wallet</h4><p>Pay by card, bank transfer or USSD through Paystack, and your wallet is credited automatically.</p></div>
      <div class="st2 reveal"><div class="st2-ic"><i class="fa-solid fa-paper-plane"></i><em>3</em></div><h4>Pay and it’s delivered</h4><p>Pick a service, enter your PIN, and the receipt and token appear instantly.</p></div>
    </div>
  </div></section>

  <section class="section"><div class="container">
    <div class="sec-head reveal"><div class="kicker">Why ${brandHTML()}</div><h2>Built so your money is never stuck</h2></div>
    <div class="why">
      <div class="sec-panel reveal">
        <span class="pill" style="background:rgba(255,255,255,.12);color:#fff"><i class="fa-solid fa-shield-halved"></i> Security</span>
        <h3>Your wallet, locked down</h3>
        <ul class="sec-list">
          <li><i class="fa-solid fa-fingerprint"></i><div><strong>PIN on every purchase</strong><small>Five wrong tries lock purchases for 15 minutes.</small></div></li>
          <li><i class="fa-solid fa-key"></i><div><strong>Passwords never stored in plain text</strong><small>Passwords and PINs are salted and hashed with scrypt.</small></div></li>
          <li><i class="fa-solid fa-cookie-bite"></i><div><strong>Secure sessions</strong><small>Sign-in cookies that scripts can’t read, plus protection against cross-site attacks.</small></div></li>
          <li><i class="fa-solid fa-scale-balanced"></i><div><strong>Exact accounting</strong><small>Every naira is recorded to the kobo, and your balance can never go below zero.</small></div></li>
        </ul>
      </div>
      <div class="why-grid">
        <div class="card feat reveal"><i class="fa-solid fa-rotate-left"></i><h4>Automatic refunds</h4><p>If a provider can’t deliver, your money returns to your wallet instantly.</p></div>
        <div class="card feat reveal"><i class="fa-solid fa-address-book"></i><h4>Saved beneficiaries</h4><p>Numbers, meters and decoders saved. Repeat any order in one tap.</p></div>
        <div class="card feat reveal"><i class="fa-solid fa-receipt"></i><h4>Receipts you can share</h4><p>Print, save or share any receipt. Download your full history as CSV.</p></div>
        <div class="card feat reveal"><i class="fa-solid fa-mobile-screen"></i><h4>Install it like an app</h4><p>Add ${brandHTML()} to your home screen. No Play Store needed.</p></div>
      </div>
    </div>
  </div></section>

  <section class="section alt"><div class="container">
    <div class="sec-head reveal"><div class="kicker">Made for you</div><h2>Whoever you are, it just works</h2></div>
    <div class="personas">
      <div class="persona reveal"><span class="ps-ic" style="--c:#5B3BF0"><i class="fa-solid fa-user"></i></span><h4>Everyday users</h4><p>Cheaper data and airtime than buying from your network directly, on your schedule.</p></div>
      <div class="persona reveal"><span class="ps-ic" style="--c:#059669"><i class="fa-solid fa-graduation-cap"></i></span><h4>Students</h4><p>Exam PINs, result checkers and data bundles that last the whole month.</p></div>
      <div class="persona reveal"><span class="ps-ic" style="--c:#D97706"><i class="fa-solid fa-house-chimney"></i></span><h4>Families</h4><p>Keep the lights on and the decoder running for everyone at home.</p></div>
      <div class="persona reveal"><span class="ps-ic" style="--c:#DB2777"><i class="fa-solid fa-store"></i></span><h4>Small businesses</h4><p>Resell data and airtime as an agent, send bulk SMS to your customers, grow your social pages and export statements for your records.</p></div>
    </div>
  </div></section>

  ${CAT.reviews?.length ? `<section class="section alt" id="reviews"><div class="container">
    <div class="sec-head reveal"><div class="kicker">Reviews</div><h2>What our customers say</h2></div>
    <div class="review-grid">${CAT.reviews.map(v => `<figure class="card review reveal"><div class="stars" aria-label="${v.rating} out of 5">${'★'.repeat(v.rating)}<span>${'★'.repeat(5 - v.rating)}</span></div>
      <blockquote>“${esc(v.text)}”</blockquote><figcaption><span class="avatar" style="width:34px;height:34px;font-size:.75rem">${esc(initials(v.name))}</span><div><strong>${esc(v.name)}</strong>${v.location ? `<small>${esc(v.location)}</small>` : ''}</div></figcaption></figure>`).join('')}</div>
  </div></section>` : ''}
  <section class="section" id="about"><div class="container about-grid">${aboutContent()}</div></section>

  <section class="section" id="faq"><div class="container faq2">
    <div class="faq2-side reveal">
      <div class="kicker" style="color:var(--brand);font-size:.78rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;margin-bottom:.7rem">FAQ</div>
      <h2 style="font-size:clamp(1.7rem,3.4vw,2.4rem);margin-bottom:.7rem">Questions? Answered.</h2>
      <p class="muted">Can’t find what you need? A real person will help.</p>
      <div class="help-card">
        <a class="btn btn-block wa-btn" href="${esc(wa)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Chat on WhatsApp</a>
        <a class="btn btn-outline btn-block" style="margin-top:.5rem" href="mailto:${esc(CFG.support.email)}"><i class="fa-solid fa-envelope"></i> ${esc(CFG.support.email)}</a>
      </div>
    </div>
    <div class="faq-list reveal">${faqs().map(([q, a], i) => `<details class="faq" ${i === 0 ? 'open' : ''}><summary>${esc(q)}<i class="fa-solid fa-chevron-down"></i></summary><p>${esc(a)}</p></details>`).join('')}</div>
  </div></section>

  ${CFG.support.waChannel ? `<section class="section" style="padding-top:0"><div class="container">
    <a class="wa-band reveal" href="${esc(CFG.support.waChannel)}" target="_blank" rel="noopener"><span class="wa-ic"><i class="fa-brands fa-whatsapp"></i></span><span class="wa-txt"><strong>Get deals first on WhatsApp</strong><small>Join our channel for price drops, giveaways and service updates.</small></span><span class="btn btn-sm wa-btn">Join channel <i class="fa-solid fa-arrow-right"></i></span></a>
  </div></section>` : ''}
  <section class="section" style="padding-top:0"><div class="container">
    <div class="cta-band reveal"><div style="position:relative"><h2>Ready to stop overpaying?</h2><p>Join ${brandHTML()} in seconds${CFG.fees.firstBuyBonus > 0 ? ` and get ${fmt(CFG.fees.firstBuyBonus)} back on your first purchase` : CFG.fees.welcomeBonus > 0 ? ' and get a welcome gift' : ''}. Install it on your phone too.</p></div>
      <div class="cta-actions">
        <button class="btn btn-white btn-lg" data-go="${me ? 'app' : 'signup'}">${me ? 'Open dashboard' : 'Create free account'} <i class="fa-solid fa-arrow-right"></i></button>
        <button class="btn btn-glass btn-lg" data-install><i class="fa-solid fa-download"></i> Install app</button>
      </div>
    </div>
  </div></section>`;

  bindQuickBuy();
  bindExplorer('homePx');
  const range = $('#calcRange');
  if (range) {
    const upd = () => {
      const m = +range.value, save = m * CFG.fees.airtimeDiscount;
      $('#calcSpend').textContent = fmt(m);
      $('#calcYear').textContent = fmt(Math.round(save * 12));
      $('#calcMonth').textContent = `That’s ${fmt(Math.round(save))} back every month`;
      range.style.setProperty('--p', ((m - range.min) / (range.max - range.min) * 100) + '%');
    };
    range.addEventListener('input', upd); upd();
  }
  revealOnScroll($('#siteMain'));
}
function pagePricing() {
  $('#siteMain').innerHTML = `<section class="section"><div class="container">
    <div class="sec-head"><div class="kicker">Pricing</div><h2>Data plan prices</h2><p>Live prices for every network. ${CFG.fees.airtimeDiscount > 0 ? `Airtime comes with ${Math.round(CFG.fees.airtimeDiscount * 100)}% off.` : ''}</p></div>
    ${priceExplorer('pp')}
    <div style="text-align:center; margin-top:2rem;"><button class="btn btn-primary btn-lg" data-buy="app/data">Buy data now <i class="fa-solid fa-arrow-right"></i></button></div>
  </div></section>`;
  bindExplorer('pp');
}

/* ---------- install as an app (PWA) ---------- */
let installEvt = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvt = e; });
window.addEventListener('appinstalled', () => { installEvt = null; $('#instCard')?.remove(); toast('Master VTU installed. Find it on your home screen.'); markInstalled(); });
/** Tells the server this customer has the app installed (ticks the Get started step), once per device. */
function markInstalled() {
  if (!me || pref.get('instMarked-' + me.id, false)) return;
  api('/me/installed', { method: 'POST', body: {}, quiet: true }).then(() => pref.set('instMarked-' + me.id, true)).catch(() => {});
}
/* The app is installed on this phone, but this page is open in the browser (Android Chrome can tell us). */
let appOnDevice = false;
async function detectApp() {
  if (isInstalled() || !navigator.getInstalledRelatedApps) return;
  let apps = [];
  try { apps = await navigator.getInstalledRelatedApps(); } catch { return; }
  if (!apps.length) return;
  appOnDevice = true;
  document.documentElement.classList.add('has-app'); // hides every "Install the app" button (styles.css)
  if (me) markInstalled();
  try { if (sessionStorage.getItem('mt_openbar_hide')) return; } catch { /* private mode */ }
  if ($('#openAppBar')) return;
  const bar = document.createElement('div');
  bar.id = 'openAppBar'; bar.className = 'open-app-bar no-print';
  bar.innerHTML = `<img src="/icons/icon-192.png" alt="" width="30" height="30"><span><strong>You have the ${esc(CFG?.brand || 'Master VTU')} app</strong><small>It’s faster and full screen.</small></span>
    <button type="button" class="btn btn-sm" id="openAppGo">Open app</button><button type="button" class="oab-x" id="openAppX" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>`;
  document.body.prepend(bar);
  $('#openAppGo').addEventListener('click', openAppHelp);
  $('#openAppX').addEventListener('click', () => { bar.remove(); try { sessionStorage.setItem('mt_openbar_hide', '1'); } catch { /* private mode */ } });
}
function openAppHelp() {
  openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><img src="/icons/icon-192.png" alt="" width="26" height="26" style="border-radius:7px"></span><div><h3>Open the app</h3><p>It’s already on your phone.</p></div></div>
    <ol class="install-steps"><li>Tap the menu <i class="fa-solid fa-ellipsis-vertical"></i> at the top right of Chrome.</li><li>Choose <strong>Open in ${esc(CFG?.brand || 'Master VTU')}</strong>.</li></ol>
    <p class="muted" style="font-size:.88rem">Or tap the <strong>${esc(CFG?.brand || 'Master VTU')}</strong> icon on your home screen. Links we send you on WhatsApp or SMS open in the app by themselves.</p>
    <button class="btn btn-primary btn-block" data-close>Got it</button>`);
}
async function installApp() {
  if (appOnDevice) return openAppHelp();
  if (installEvt) {
    const evt = installEvt; installEvt = null;
    try { await evt.prompt(); await evt.userChoice; return; } catch { /* browser refused the prompt: show the manual steps below */ }
  }
  if (isInstalled()) return toast('You’re already using the installed app.', 'info');
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac: a Mac with a touch screen is an iPad.
  const ios = /iphone|ipad|ipod/i.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  // On iPhone only Safari installs reliably. Chrome/Firefox/Edge for iPhone and the browsers inside Instagram,
  // Facebook, TikTok, Snapchat etc. get an "Open in Safari" button (x-safari-https:// opens Safari on iOS 17+),
  // which lands on ?install=1, so the steps are already showing in Safari.
  const safari = ios && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA\/|FBAN|FBAV|FB_IAB|Instagram|TikTok|musical_ly|Snapchat|Line\/|Twitter|LinkedInApp|Pinterest/i.test(ua);
  const link = location.origin + '/?install=1';
  const head = `<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-mobile-screen"></i></span><div><h3>Install ${brandHTML()}</h3><p>Get one-tap access from your home screen. It’s free.</p></div></div>`;
  if (ios && !safari) {
    const box = openModal(`${head}
      <p class="muted" style="font-size:.9rem;margin:0 0 1rem">On iPhone, the app installs from <strong>Safari</strong>. Tap below to open Master VTU in Safari, then follow the steps there.</p>
      <a class="btn btn-primary btn-block" href="${esc('x-safari-' + link)}" id="iosSafari"><i class="fa-brands fa-safari"></i> Open in Safari</a>
      <button class="btn btn-ghost btn-block" type="button" id="iosCopy" style="margin-top:.5rem"><i class="fa-regular fa-copy"></i> Copy link</button>
      <p class="faint" style="font-size:.8rem;margin-top:.7rem;text-align:center">Nothing happened? Tap <strong>Copy link</strong>, open <strong>Safari</strong> and paste it in the address bar.</p>`);
    box.querySelector('#iosCopy').addEventListener('click', () => copyText(link, 'Link copied. Now open Safari and paste it.'));
    return;
  }
  openModal(`${head}
    <ol class="install-steps">${ios
      ? '<li>Tap <strong>•••</strong> at the bottom right of Safari, then <strong>Share</strong> <i class="fa-solid fa-arrow-up-from-bracket"></i>. (Older iPhones: tap the Share button at the bottom.)</li><li>Scroll down and choose <strong>Add to Home Screen</strong> <i class="fa-regular fa-square-plus"></i>. Don’t see it? Tap <strong>View More</strong> first.</li><li>Keep <strong>Open as Web App</strong> on, then tap <strong>Add</strong>. Master VTU is now on your home screen.</li>'
      : '<li>Open this site in <strong>Chrome</strong> or <strong>Edge</strong>.</li><li>Tap the menu <i class="fa-solid fa-ellipsis-vertical"></i> at the top right.</li><li>Choose <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>'}</ol>
    <button class="btn btn-primary btn-block" data-close>Got it</button>`);
}
function openLegal(type) {
  const terms = type === 'terms';
  openModal(`<h3>${terms ? 'Terms of use' : 'Privacy policy'}</h3><div class="muted" id="legalBody" style="font-size:.9rem; display:flex; flex-direction:column; gap:.8rem; margin-top:1rem;"><p>Loading…</p></div><button class="btn btn-primary btn-block" style="margin-top:1.4rem;" data-close>Got it</button>`);
  api('/legal/' + (terms ? 'terms' : 'privacy')).then(r => { const el = $('#legalBody'); if (el) el.innerHTML = r.html; })
    .catch(() => { const el = $('#legalBody'); if (el) el.innerHTML = `<p>Couldn’t load it just now. <a href="/${terms ? 'terms' : 'privacy'}" target="_blank" rel="noopener">Open the page</a>.</p>`; });
}

/* =====================================================================
   AUTH
   ===================================================================== */
/** New customer back from Google: just the phone number (and a referral code) to finish. */
function pageGoogleFinish(p) {
  const top = `<div class="auth-top"><button class="brand" data-go=""><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span class="brand-name">${brandHTML()}</span></button></div>`;
  $('#authView').innerHTML = `<div class="auth"><div class="auth-form-side" style="grid-column:1/-1">${top}<div class="auth-box fade-in">
    <h1>One last step, ${esc(firstName(p.name))}</h1>
    <p class="muted">You’re signing up with Google as <strong>${esc(p.email)}</strong>. Add your phone number to finish.</p>
    <form id="authForm" novalidate>
      <div class="field"><label>Phone number</label><div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input" name="phone" type="tel" maxlength="18" inputmode="tel" placeholder="08012345678" autocomplete="tel"></div><div class="err"></div></div>
      ${p.ref ? '' : '<button type="button" class="promo-link" id="refOpen" style="margin:-.2rem 0 .6rem"><i class="fa-solid fa-gift"></i> Have a referral code?</button>'}
      <div class="field" id="refField" ${p.ref ? '' : 'hidden'}><label>Referral code <span class="faint">(optional)</span></label><div class="input-wrap"><i class="fa-solid fa-gift lead"></i><input class="input" name="ref" placeholder="e.g. ADA4K9" value="${esc(p.ref)}" style="text-transform:uppercase"></div><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit" style="margin-top:.6rem">Create free account</button>
      <p class="faint" style="font-size:.78rem;text-align:center;margin:.7rem 0 0">By creating an account you agree to our <a href="#terms" data-legal="terms">Terms</a> and <a href="#privacy" data-legal="privacy">Privacy policy</a>.</p>
    </form>
    <p class="auth-alt">Not you? <a href="#signup"><strong>Sign up another way</strong></a></p>
  </div></div></div>`;
  document.title = 'Finish sign-up · Master VTU';
  applyTheme(document.documentElement.dataset.theme);
  $('#refOpen')?.addEventListener('click', e => { e.currentTarget.remove(); $('#refField').hidden = false; $('#authForm [name=ref]').focus(); });
  const form = $('#authForm');
  form.elements.phone.focus();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const btn = form.querySelector('[type=submit]');
    const phone = normalizePhone(form.elements.phone.value), ref = form.elements.ref.value.trim();
    if (!isPhone(phone)) return fieldError(form, 'phone', 'Enter a valid 11-digit number.');
    setBusy(btn, true, 'Creating account…');
    try {
      const r = await api('/auth/google/finish', { method: 'POST', body: { phone, ref } });
      me = r.user; localStorage.setItem('mt_known', '1');
      toast(`Welcome to Master VTU, ${firstName(me.name)}!`);
      go(nextRoute || 'app'); nextRoute = null;
    } catch (err) {
      setBusy(btn, false);
      if (err.code === 'SIGNUP_EXPIRED') { toast(err.message, 'error'); go('signup'); return; }
      showFormError(form, err);
    }
  });
}

/** "Continue with Google": a plain link to our server, which hands over to Google (no Google script on our pages). */
const G_LOGO = '<svg class="g-logo" viewBox="0 0 48 48" width="20" height="20" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
const googleButton = (ref = '') => CFG.google ? `<a class="btn btn-outline btn-lg btn-block g-btn" href="/api/auth/google/start${ref ? '?ref=' + encodeURIComponent(ref) : ''}" data-gstart>${G_LOGO} Continue with Google</a><div class="or-line"><span>or</span></div>` : '';

/** "₦100 bonus on your first purchase" when the first purchase bonus is on, else ''. */
const firstBuyLine = () => CFG.fees?.firstBuyBonus > 0 ? `${fmt(CFG.fees.firstBuyBonus)} bonus on your first purchase${CFG.fees.firstBuyMinSpend > 0 ? ` of ${fmt(CFG.fees.firstBuyMinSpend)}+` : ''}` : '';

function pageAuth(mode, params) {
  const bonus = CFG.fees.welcomeBonus;
  const art = `<div class="auth-art">
    <button class="brand" data-go=""><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span class="brand-name">${brandHTML()}</span></button>
    <div style="position:relative"><h2>One wallet for data, airtime and every bill.</h2>
      <ul><li><i class="fa-solid fa-bolt-lightning"></i>Instant delivery, day or night</li><li><i class="fa-solid fa-fingerprint"></i>PIN-protected transactions</li><li><i class="fa-solid fa-rotate-left"></i>Automatic refunds on failed orders</li>${firstBuyLine() ? `<li><i class="fa-solid fa-gift"></i>${esc(firstBuyLine())}</li>` : bonus > 0 ? '<li><i class="fa-solid fa-gift"></i>A welcome gift for new members</li>' : ''}</ul></div>
    <small style="opacity:.6; position:relative">© ${new Date().getFullYear()} Master VTU</small></div>`;
  const top = `<div class="auth-top"><button class="brand" data-go=""><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span class="brand-name">${brandHTML()}</span></button><button class="icon-btn" data-theme-toggle aria-label="Toggle theme"><i class="fa-solid fa-moon"></i></button></div>`;
  const pw = (name, ph, ac) => `<div class="input-wrap"><i class="fa-solid fa-lock lead"></i><input class="input" type="password" name="${name}" placeholder="${ph}" autocomplete="${ac}"><span class="trail"><button type="button" class="pw-toggle" data-pw aria-label="Show password"><i class="fa-solid fa-eye"></i></button></span></div>`;
  let body = '';
  if (mode === 'login') body = `
    <h1>Welcome back</h1><p class="muted">Log in to your Master VTU wallet.</p>
    ${googleButton()}
    <form id="authForm" novalidate>
      <div class="field"><label>Email or phone number</label><div class="input-wrap"><i class="fa-solid fa-user lead"></i><input class="input" name="id" placeholder="you@example.com or 080…" autocomplete="username" value="${esc(params?.get?.('as') || '')}"></div><div class="err"></div></div>
      <div class="field"><label style="display:flex;justify-content:space-between;">Password <a href="#forgot" style="font-weight:700">Forgot?</a></label>${pw('password', 'Your password', 'current-password')}<div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Log in</button>
      ${passkeysSupported() ? '<div class="or-line"><span>or</span></div><button class="btn btn-outline btn-lg btn-block" type="button" id="pkLogin"><i class="fa-solid fa-fingerprint"></i> Log in with fingerprint / Face ID</button>' : ''}
    </form>
    <p class="auth-alt">New here? <a href="#signup"><strong>Create an account</strong></a></p>`;
  else if (mode === 'signup') body = `
    <h1>Create your account</h1>${firstBuyLine() ? `<div class="first-buy-pill"><i class="fa-solid fa-gift"></i> ${esc(firstBuyLine())}</div>` : ''}<p class="muted">Get started free${bonus > 0 ? (CFG.fees.welcomeReferrals > 0 ? ' — plus a welcome gift you unlock by inviting friends' : ' — plus a welcome gift once you verify your account') : ''}.</p>
    ${CFG.signupsOpen === false ? '<div class="notice" style="background:var(--warn-50);border-color:color-mix(in srgb,var(--warn) 25%,transparent)"><strong>New sign-ups are paused right now.</strong> Please check back soon.</div>' : ''}
    ${CFG.signupsOpen === false ? '' : googleButton(params.get('ref') || '')}
    <form id="authForm" novalidate>
      <div class="field"><label>Name / username</label><div class="input-wrap"><i class="fa-solid fa-user lead"></i><input class="input" name="name" placeholder="e.g. Ada, Ada Okafor or adaking" autocomplete="name"></div><div class="err"></div></div>
      <div class="row2">
        <div class="field"><label>Email</label><input class="input" name="email" type="email" placeholder="you@example.com" autocomplete="email"><div class="err"></div></div>
        <div class="field"><label>Phone number</label><input class="input" name="phone" type="tel" maxlength="18" inputmode="tel" placeholder="08012345678" autocomplete="tel"><div class="err"></div></div>
      </div>
      <div class="field"><label>Password</label>${pw('password', 'At least 8 characters', 'new-password')}<div class="hint" id="pwStrength"></div><div class="err"></div></div>
      ${CFG.signupSms && CFG.requireEmailVerification ? `<div class="field code-via"><label>Send my 6-digit code by</label><div class="via-pick" role="radiogroup">
        <label><input type="radio" name="via" value="email" checked><span><i class="fa-solid fa-envelope"></i> Email</span></label>
        <label><input type="radio" name="via" value="sms"><span><i class="fa-solid fa-comment-sms"></i> SMS</span></label></div></div>` : ''}
      ${params.get('ref') ? '' : '<button type="button" class="promo-link" id="refOpen" style="margin:-.2rem 0 .6rem"><i class="fa-solid fa-gift"></i> Have a referral code?</button>'}
      <div class="field" id="refField" ${params.get('ref') ? '' : 'hidden'}><label>Referral code <span class="faint">(optional)</span></label><div class="input-wrap"><i class="fa-solid fa-gift lead"></i><input class="input" name="ref" placeholder="e.g. ADA4K9" value="${esc((params.get('ref') || '').toUpperCase())}" style="text-transform:uppercase"></div><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit" style="margin-top:.6rem">Create free account</button>
      <p class="faint" style="font-size:.78rem;text-align:center;margin:.7rem 0 0">By creating an account you agree to our <a href="#terms" data-legal="terms">Terms</a> and <a href="#privacy" data-legal="privacy">Privacy policy</a>.</p>
    </form>
    <p class="auth-alt">Already have an account? <a href="#login"><strong>Log in</strong></a></p>`;
  else if (mode === 'forgot') body = `
    <h1>Reset password</h1><p class="muted">Enter the email or phone number on your account and we’ll send a reset link to your email.</p>
    <div id="resetNotice"></div>
    <form id="authForm" novalidate>
      <div class="field"><label>Email or phone number</label><div class="input-wrap"><i class="fa-solid fa-user lead"></i><input class="input" name="id" placeholder="you@example.com or 080…" autocomplete="username"></div><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Send reset link</button>
    </form>
    <p class="auth-alt"><a href="#login"><i class="fa-solid fa-arrow-left"></i> Back to log in</a></p>`;
  else body = `
    <h1>Choose a new password</h1><p class="muted">For your security, you’ll be signed out of all devices.</p>
    <form id="authForm" novalidate>
      <div class="field"><label>New password</label>${pw('password', 'At least 8 characters', 'new-password')}<div class="err"></div></div>
      <div class="field"><label>Confirm password</label>${pw('confirm', 'Repeat password', 'new-password')}<div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Update password</button>
    </form>
    <p class="auth-alt"><a href="#login"><i class="fa-solid fa-arrow-left"></i> Back to log in</a></p>`;

  $('#authView').innerHTML = `<div class="auth">${art}<div class="auth-form-side">${top}<div class="auth-box fade-in">${body}</div></div></div>`;
  document.title = { login: 'Log in', signup: 'Sign up', forgot: 'Reset password', reset: 'New password' }[mode] + ' · Master VTU';
  if (params?.get?.('gerr')) { toast(params.get('gerr'), 'error'); history.replaceState(null, '', location.pathname + '#' + mode); }
  $('[data-gstart]')?.addEventListener('click', e => { const ref = $('#authForm [name=ref]')?.value.trim(); if (ref) e.currentTarget.href = '/api/auth/google/start?ref=' + encodeURIComponent(ref); e.currentTarget.classList.add('busy'); });
  $('#refOpen')?.addEventListener('click', e => { e.currentTarget.remove(); $('#refField').hidden = false; $('#authForm [name=ref]').focus(); });
  applyTheme(document.documentElement.dataset.theme);
  const form = $('#authForm');
  form.elements[0]?.focus();
  if (mode === 'login' && params?.get?.('as')) setTimeout(() => $('#authForm [name=password]')?.focus(), 80);
  $('#pkLogin')?.addEventListener('click', async e => {
    const b = e.currentTarget; setBusy(b, true, 'Waiting for your fingerprint…');
    try {
      const u = await loginWithPasskey();
      if (!u) { setBusy(b, false); return; }
      me = u; toast(`Welcome back, ${firstName(me.name)}!`);
      const dest = nextRoute || 'app'; nextRoute = null; go(dest);
    } catch (err) { setBusy(b, false); toast(err.message, 'error'); }
  });
  $$('[data-pw]', form).forEach(b => b.addEventListener('click', () => {
    const inp = b.closest('.input-wrap').querySelector('input');
    inp.type = inp.type === 'password' ? 'text' : 'password';
    b.innerHTML = `<i class="fa-solid ${inp.type === 'password' ? 'fa-eye' : 'fa-eye-slash'}"></i>`;
  }));
  if (mode === 'signup') {
    // Coming from "Reset password" with an email/phone we couldn't find: carry it over so they don't type it twice.
    if (signupPrefill) { const k = signupPrefill.includes('@') ? 'email' : 'phone'; form.elements[k].value = signupPrefill; signupPrefill = null; }
    form.elements.password.addEventListener('input', e => {
      const v = e.target.value; let s = 0;
      if (v.length >= 8) s++; if (/[A-Z]/.test(v) && /[a-z]/.test(v)) s++; if (/\d/.test(v)) s++; if (/[^A-Za-z0-9]/.test(v)) s++;
      const lbl = ['Too weak', 'Weak', 'Fair', 'Good', 'Strong'][s]; const col = ['var(--danger)', 'var(--danger)', 'var(--warn)', 'var(--success)', 'var(--success)'][s];
      $('#pwStrength').innerHTML = v ? `Strength: <strong style="color:${col}">${lbl}</strong>` : '';
    });
  }
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const btn = form.querySelector('[type=submit]');
    const f = form.elements;
    try {
      if (mode === 'login') {
        const id = f.id.value.trim(), password = f.password.value;
        let ok = true;
        if (!id) { fieldError(form, 'id', 'Enter your email or phone number.'); ok = false; }
        if (!password) { fieldError(form, 'password', 'Enter your password.'); ok = false; }
        if (!ok) return;
        setBusy(btn, true, 'Logging in…');
        const r = await api('/auth/login', { method: 'POST', body: { id, password } });
        me = r.user; toast(`Welcome back, ${firstName(me.name)}!`);
        const dest = nextRoute || 'app'; nextRoute = null; go(dest);
      } else if (mode === 'signup') {
        const body = { name: f.name.value.trim(), email: f.email.value.trim(), phone: normalizePhone(f.phone.value), password: f.password.value, ref: f.ref.value.trim(), agree: true, via: f.via?.value || 'email' }; // agreeing = pressing "Create free account" (the line under it says so)
        let ok = true;
        if (body.name.length < 2 || !/[A-Za-z\u00C0-\u024F]/.test(body.name)) { fieldError(form, 'name', 'Enter your name or a username (at least 2 letters).'); ok = false; }
        if (!isEmail(body.email)) { fieldError(form, 'email', 'Enter a valid email address.'); ok = false; }
        if (!isPhone(body.phone)) { fieldError(form, 'phone', 'Enter a valid 11-digit number.'); ok = false; }
        if (body.password.length < 8) { fieldError(form, 'password', 'Use at least 8 characters.'); ok = false; }
        if (!ok) return;
        setBusy(btn, true, 'Creating account…');
        const r = await api('/auth/signup', { method: 'POST', body });
        if (r.pending) {   // no account yet: it is created when the emailed code is entered
          pendingVerification = { ...r.verification, signup: true };
          toast(`We sent a 6-digit code to ${codeDest(r.verification)}.`, 'info');
          go('verify');
        } else if (r.verification) {
          me = r.user;
          pendingVerification = r.verification;
          toast(`Account created. We sent a 6-digit code to ${r.verification.email}.`, 'info');
          go('verify');
        } else {
          me = r.user;
          toast(me.role === 'admin' ? 'Account created. You’re the admin of this store.' : `Welcome to Master VTU, ${firstName(me.name)}!`);
          const dest = nextRoute || 'app'; nextRoute = null; go(dest);
        }
      } else if (mode === 'forgot') {
        const id = f.id.value.trim();
        if (!isEmail(id.toLowerCase()) && !isPhone(normalizePhone(id))) return fieldError(form, 'id', 'Enter your account email or phone number.');
        setBusy(btn, true, 'Sending…');
        $('#resetNotice').innerHTML = '';
        let r;
        try { r = await api('/auth/forgot', { method: 'POST', body: { id } }); }
        catch (err) {
          if (err.code !== 'NO_ACCOUNT' && err.code !== 'ACCOUNT_HOLD') throw err;
          setBusy(btn, false);
          const none = err.code === 'NO_ACCOUNT';
          $('#resetNotice').innerHTML = `<div class="notice notice-warn"><strong>${esc(err.message)}</strong>
            <div class="notice-acts">${none ? '<button type="button" class="btn btn-primary btn-sm" id="fgSignup"><i class="fa-solid fa-user-plus"></i> Create a new account</button>' : ''}${CFG.support?.whatsapp ? `<a class="btn btn-soft btn-sm" href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Contact support</a>` : ''}</div></div>`;
          $('#fgSignup')?.addEventListener('click', () => { signupPrefill = isEmail(id.toLowerCase()) ? id.toLowerCase() : normalizePhone(id); go('signup'); });
          return;
        }
        setBusy(btn, false);
        $('#resetNotice').innerHTML = `<div class="notice"><strong>${esc(r.message)}</strong>${r.devResetLink ? `<br><span class="faint">Demo mode — no email is sent. Use this link:</span><br><a href="${esc(r.devResetLink)}">${esc(r.devResetLink)}</a>` : ''}</div>`;
      } else {
        const token = params.get('token') || '';
        if (f.password.value.length < 8) return fieldError(form, 'password', 'Use at least 8 characters.');
        if (f.password.value !== f.confirm.value) return fieldError(form, 'confirm', 'Passwords don’t match.');
        setBusy(btn, true, 'Updating…');
        await api('/auth/reset', { method: 'POST', body: { token, password: f.password.value } });
        me = null;
        toast('Password updated. Log in with your new password.');
        go('login');
      }
    } catch (err) {
      setBusy(btn, false);
      showFormError(form, err);
    }
  });
}
/* ---------------- Switch account ----------------
   Remembers the accounts used on this phone (name and email only, never passwords or sessions).
   Switching signs out of the current account and opens the login with the other account filled in. */
let signupPrefill = null; // email or phone carried from "Reset password" to "Create account"
const MAX_ACCOUNTS = 5;
const savedAccounts = () => (pref.get('accounts', []) || []).filter(a => a && a.email);
function rememberAccount(u) {
  if (!u?.email) return;
  const list = savedAccounts(), cur = list.find(a => a.email === u.email);
  if (cur && cur.name === u.name && list[0] === cur) return;
  pref.set('accounts', [{ email: u.email, name: u.name || u.email }, ...list.filter(a => a.email !== u.email)].slice(0, MAX_ACCOUNTS));
}
function forgetAccount(email) { pref.set('accounts', savedAccounts().filter(a => a.email !== email)); }
async function switchToAccount(email) {
  try { await api('/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  try { sessionStorage.removeItem(aiStoreKey()); } catch { /* private mode */ }
  if (AI.open) aiToggle(false);
  me = null; TXN_CACHE.clear(); closeModal();
  go(email ? 'login?as=' + encodeURIComponent(email) : 'login');
}
function switchAccountModal() {
  rememberAccount(me);
  const draw = () => {
    const list = savedAccounts();
    openModal(`<h3 style="margin-top:0">Switch account</h3><p class="muted" style="font-size:.88rem">Accounts used on this phone. You’ll confirm with your password or fingerprint.</p>
      <div class="pf-list acct-list" data-no-i18n>${list.map(a => `<div class="pf-row acct-row">
          ${avatarHTML(a.email === me.email ? me : { name: a.name }, 'acct-av')}
          <button type="button" class="acct-pick" data-acct="${esc(a.email)}"><strong>${esc(a.name)}</strong><small>${esc(a.email)}</small></button>
          ${a.email === me.email ? '<span class="pf-chip">Current</span>' : `<button type="button" class="icon-btn sm" data-forget="${esc(a.email)}" aria-label="Remove from this phone"><i class="fa-solid fa-xmark"></i></button>`}
        </div>`).join('')}</div>
      <button type="button" class="btn btn-outline btn-block" id="acctAdd" style="margin-top:1rem"><i class="fa-solid fa-plus"></i> Add another account</button>`);
    $$('[data-acct]').forEach(b => b.addEventListener('click', () => { if (b.dataset.acct === me.email) closeModal(); else switchToAccount(b.dataset.acct); }));
    $$('[data-forget]').forEach(b => b.addEventListener('click', () => { forgetAccount(b.dataset.forget); draw(); }));
    $('#acctAdd').addEventListener('click', () => switchToAccount(''));
  };
  draw();
}

async function logout() {
  try { await api('/auth/logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
  try { sessionStorage.removeItem(aiStoreKey()); } catch { /* private mode */ }
  if (AI.open) aiToggle(false);
  me = null; TXN_CACHE.clear(); closeModal();
  toast('You’ve been logged out.', 'info'); go('');
}

/* =====================================================================
   APP SHELL
   ===================================================================== */
/* In-app back button: steps back through pages visited in the app, or to the dashboard when there is nothing to go back to. */
const navStack = [];
function noteRoute() {
  const h = location.hash.slice(1); // keep ?filters so the stack matches the browser's own history
  if (navStack.length > 1 && navStack[navStack.length - 2] === h) navStack.pop();
  else if (navStack[navStack.length - 1] !== h) navStack.push(h);
}
function goBack() {
  if (navStack.length > 1) history.back();
  else location.hash = location.hash.startsWith('#admin/') ? '#admin' : '#app';
}
function renderShell(parts) {
  noteRoute();
  rememberAccount(me);
  const route = parts.slice(0, 2).join('/');
  const key = parts[0] === 'admin' ? 'admin' : (parts[1] || 'app');
  const title = parts[0] === 'admin' ? 'Admin' : (TITLES[key] || 'Dashboard');
  $('#topTitle').textContent = title;
  const onHome = parts[0] === 'app' && !parts[1];
  $('#backBtn').hidden = onHome;
  document.querySelector('.topbar').classList.toggle('has-back', !onHome);
  document.title = `${title} · Master VTU`;
  if (STORE()) {
    const l = (r, icon, label) => `<button class="side-link ${route === r ? 'active' : ''}" data-go="${r}"><i class="fa-solid ${icon}"></i>${label}</button>`;
    $('#sideNav').innerHTML = `${isInstalled() ? '' : '<button class="side-link side-install" data-install><i class="fa-solid fa-download"></i>Install the app<small>Free</small></button>'}
      ${l('app', 'fa-house', 'Dashboard')}${l('app/fund', 'fa-wallet', 'Wallet')}${l('app/history', 'fa-clock-rotate-left', 'Transactions')}
      <div class="side-label">Services</div>${shownServices().map(k => l(SVC[k].route, SVC[k].icon, esc(SVC[k].label))).join('')}
      <div class="side-label">Account</div>${l('app/profile', 'fa-gear', 'Settings')}${l('app/support', 'fa-headset', 'Help & support')}
      <button class="side-link" data-theme-toggle><i class="fa-solid fa-moon"></i>Toggle theme</button>`;
    $$('#bottomNav button').forEach(b => b.classList.toggle('active', b.dataset.r === route || (b.dataset.r === 'app/services' && BUY_SERVICES.some(s => route === 'app/' + s))));
    refreshChrome();
    return;
  }
  const link = (r, icon, label) => `<button class="side-link ${route === r || (r === 'admin' && parts[0] === 'admin') ? 'active' : ''}" data-go="${r}"><i class="fa-solid ${icon}"></i>${label}</button>`;
  $('#sideNav').innerHTML = `
    ${isInstalled() ? '' : '<button class="side-link side-install" data-install><i class="fa-solid fa-download"></i>Install the app<small>Free</small></button>'}
    ${link('app', 'fa-house', 'Dashboard')}
    ${link('app/fund', 'fa-wallet', 'Wallet')}
    ${link('app/history', 'fa-clock-rotate-left', 'Transactions')}
    ${link('app/send', 'fa-paper-plane', 'Send money')}
    ${link('app/withdraw', 'fa-building-columns', 'Withdraw')}
    ${link('app/auto', 'fa-rotate', 'Auto top-ups')}
    ${link('app/bulk', 'fa-layer-group', 'Bulk buy')}
    ${link('app/developer', 'fa-code', 'Developer API')}
    <div class="side-label">Services</div>
    ${link('app/data', 'fa-wifi', 'Buy data')}
    ${link('app/airtime', 'fa-mobile-screen-button', 'Airtime')}
    ${link('app/electricity', 'fa-bolt', 'Electricity')}
    ${link('app/cable', 'fa-tv', 'Cable TV')}
    ${shownServices().includes('internet') ? link('app/internet', 'fa-globe', 'Internet (Smile)') : ''}
    ${link('app/exam', 'fa-graduation-cap', 'Exam PINs')}
    ${link('app/betting', 'fa-futbol', 'Fund betting')}
    ${link('app/recharge', 'fa-print', 'Print recharge card')}
    ${link('app/gift', 'fa-gift', 'Gift by link')}
    ${CFG.smsReady ? link('app/sms', 'fa-comment-sms', 'Bulk SMS') : ''}
    ${CFG.boostReady ? link('app/boost', 'fa-heart', 'Social Boost') : ''}
    ${CFG.otpReady ? link('app/numbers', 'fa-sim-card', 'Virtual numbers') : ''}
    ${CFG.accountsReady ? link('app/accounts', 'fa-user-plus', 'Buy accounts') : ''}
    ${CFG.gamesReady ? link('app/games', 'fa-gamepad', 'Game top-up') : ''}
    ${CFG.giftcardsReady ? link('app/giftcards', 'fa-gift', 'Gift cards') : ''}
    ${CFG.sellAirtime?.enabled ? link('app/sell', 'fa-money-bill-transfer', 'Sell airtime') : ''}
    ${showSavings() ? link('app/savings', 'fa-chart-line', 'Invest & Earn') : ''}
    <div class="side-label">Account</div>
    ${CFG.rewards?.enabled ? link('app/earn', 'fa-coins', 'Earn & rewards') : ''}
    ${link('app/business', 'fa-store', 'My Business')}
    ${CFG.stores || me.tier === 'agent' ? link('app/store', 'fa-shop', 'Own a VTU website') : ''}
    ${link('app/paylinks', 'fa-link', 'Payment links')}
    ${link('app/referrals', 'fa-gift', 'Refer & earn')}
    ${link('app/profile', 'fa-gear', 'Settings')}
    ${link('app/support', 'fa-headset', 'Help & support')}
    <a class="side-link" href="/help"><i class="fa-solid fa-book-open"></i>Help articles</a>
    ${link('app/about', 'fa-circle-info', 'About us')}
    ${me.role === 'admin' ? link('admin', 'fa-shield-halved', 'Admin panel') : ''}
    <button class="side-link" data-theme-toggle><i class="fa-solid fa-moon"></i>Toggle theme</button>`;
  $$('#bottomNav button').forEach(b => b.classList.toggle('active', b.dataset.r === route || (b.dataset.r === 'app/services' && BUY_SERVICES.some(s => route === 'app/' + s))));
  refreshChrome();
}
/** A person's profile photo, or their initials when they haven't added one. */
function avatarHTML(u, cls = '', style = '') {
  if (u?.avatar) return `<span class="avatar has-photo ${cls}" style="${style}"><img src="${esc(u.avatar)}" alt="${esc(u.name || '')}" loading="lazy" decoding="async"></span>`;
  return `<span class="avatar ${cls}" style="${style}">${esc(initials(u?.name || '?'))}</span>`;
}
function squarePhoto(file, size = 320) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//.test(file.type)) return reject(new Error('Please choose a photo (JPG or PNG).'));
    if (file.size > 15 * 1024 * 1024) return reject(new Error('That photo is too large (over 15 MB).'));
    // Read as a data: URL (the site's security rules don't allow blob: images).
    const reader = new FileReader(), img = new Image();
    img.onload = () => {
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      const c = document.createElement('canvas'); c.width = c.height = size;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      let q = 0.86, out = c.toDataURL('image/jpeg', q);
      while (out.length > 90_000 && q > 0.4) { q -= 0.12; out = c.toDataURL('image/jpeg', q); }
      resolve(out);
    };
    img.onerror = () => reject(new Error('That file couldn’t be opened as a photo.'));
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = () => reject(new Error('That file couldn’t be read.'));
    reader.readAsDataURL(file);
  });
}

/* ---------- Fingerprint / Face ID login (passkeys) ---------- */
const b64u = {
  toBuf: s => { const p = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...raw].map(c => c.charCodeAt(0))).buffer; },
  from: buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
};
const passkeysSupported = () => !!window.PublicKeyCredential && !!navigator.credentials;
/** Adds this phone/computer as a fingerprint/Face ID login for the signed-in customer. */
async function addPasskey() {
  if (!passkeysSupported()) { toast('This browser doesn’t support fingerprint login. Try Chrome or Safari on your phone.', 'info'); return false; }
  try {
    const o = await api('/passkeys/register/options', { method: 'POST', body: {} });
    const cred = await navigator.credentials.create({ publicKey: {
      ...o, challenge: b64u.toBuf(o.challenge), user: { ...o.user, id: b64u.toBuf(o.user.id) },
      excludeCredentials: (o.excludeCredentials || []).map(c => ({ ...c, id: b64u.toBuf(c.id) })),
    } });
    const response = { id: cred.id, rawId: b64u.from(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults?.() || {}, authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: { clientDataJSON: b64u.from(cred.response.clientDataJSON), attestationObject: b64u.from(cred.response.attestationObject), transports: cred.response.getTransports?.() || [] } };
    await api('/passkeys/register/verify', { method: 'POST', body: { response } });
    toast('Fingerprint / Face ID login is on for this device.');
    return true;
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') toast('Cancelled.', 'info');
    else if (err?.name === 'InvalidStateError') toast('This device is already set up for fingerprint login.', 'info');
    else toast(err.message || 'Couldn’t set up fingerprint login.', 'error');
    return false;
  }
}
/** Logs in with a saved fingerprint/Face ID passkey. Resolves to the user, or null if cancelled. */
async function loginWithPasskey() {
  const o = await api('/auth/passkey/options', { method: 'POST', body: {} });
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: { challenge: b64u.toBuf(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification, allowCredentials: [] } });
  } catch (err) { if (err?.name === 'NotAllowedError' || err?.name === 'AbortError') return null; throw err; }
  const response = { id: cred.id, rawId: b64u.from(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults?.() || {}, authenticatorAttachment: cred.authenticatorAttachment || undefined,
    response: { clientDataJSON: b64u.from(cred.response.clientDataJSON), authenticatorData: b64u.from(cred.response.authenticatorData), signature: b64u.from(cred.response.signature), userHandle: cred.response.userHandle ? b64u.from(cred.response.userHandle) : undefined } };
  const r = await api('/auth/passkey/verify', { method: 'POST', body: { challengeKey: o.challengeKey, response } });
  return r.user;
}

/* ---------- Fingerprint / Face ID to approve payments (instead of the PIN) ---------- */
const bioKey = () => 'mt_bio_pay:' + (me?.id || '');
/** Shown when the customer has fingerprint login set up and hasn't switched it off for payments on this device. */
const bioPayOn = () => passkeysSupported() && (me?.passkeys || 0) > 0 && localStorage.getItem(bioKey()) !== 'off';
const BIO_PROOF = new WeakMap();
/** Adds "Use fingerprint / Face ID" above a PIN form. On success the form is sent with the approval instead of the PIN. */
function bioButton(form) {
  if (!form || !bioPayOn()) return;
  const field = form.querySelector('.field');
  field.insertAdjacentHTML('beforebegin', `<button type="button" class="btn btn-soft btn-lg btn-block bio-btn"><i class="fa-solid fa-fingerprint"></i> Use fingerprint / Face ID</button><div class="bio-or"><span>or</span></div>`);
  const b = form.querySelector('.bio-btn');
  // Ask the server for the challenge now, so the tap goes straight to the fingerprint prompt (iPhones require that).
  let pre = api('/passkeys/approve/options', { method: 'POST', body: {} }).catch(err => ({ error: err }));
  b.addEventListener('click', async () => {
    let o = await pre;
    pre = api('/passkeys/approve/options', { method: 'POST', body: {} }).catch(err => ({ error: err })); // a fresh one for a retry
    if (o?.error) { toast(o.error.code === 'NO_PASSKEY' ? 'Fingerprint isn’t set up on your account. Use your PIN.' : o.error.message, 'error'); return; }
    let cred;
    try {
      cred = await navigator.credentials.get({ publicKey: { challenge: b64u.toBuf(o.challenge), rpId: o.rpId, timeout: o.timeout, userVerification: o.userVerification,
        allowCredentials: (o.allowCredentials || []).map(c => ({ ...c, id: b64u.toBuf(c.id) })) } });
    } catch (err) {
      toast(err?.name === 'NotAllowedError' || err?.name === 'AbortError' ? 'Fingerprint cancelled. You can enter your PIN instead.' : 'This device couldn’t check your fingerprint. Use your PIN.', 'info');
      return;
    }
    BIO_PROOF.set(form, { passkey: { challengeKey: o.challengeKey, response: {
      id: cred.id, rawId: b64u.from(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults?.() || {}, authenticatorAttachment: cred.authenticatorAttachment || undefined,
      response: { clientDataJSON: b64u.from(cred.response.clientDataJSON), authenticatorData: b64u.from(cred.response.authenticatorData), signature: b64u.from(cred.response.signature), userHandle: cred.response.userHandle ? b64u.from(cred.response.userHandle) : undefined },
    } } });
    form.requestSubmit();
  });
}
/** The fingerprint approval waiting to be sent with this form (once), or null. */
function takeBio(form) { const p = BIO_PROOF.get(form) || null; BIO_PROOF.delete(form); return p; }

async function passkeyModal() {
  const d = await api('/passkeys');
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-fingerprint"></i></span><div><h3>Fingerprint / Face ID login</h3><p>Log in with your fingerprint, face or phone screen lock instead of your password.</p></div></div>
    <div class="txn-list" style="margin:.6rem 0 1rem">${d.passkeys.length ? d.passkeys.map(p => `<div class="txn" style="cursor:default"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-mobile-screen"></i></span><span class="txn-main"><span class="txn-title">${esc(p.name || 'Device')}</span><span class="txn-sub">Added ${esc(timeAgo(p.createdAt))}${p.lastUsedAt ? ' · last used ' + esc(timeAgo(p.lastUsedAt)) : ''}</span></span><button class="btn btn-ghost btn-sm" data-rm="${esc(p.id)}">Remove</button></div>`).join('')
      : '<p class="muted" style="font-size:.88rem">Not set up on any device yet.</p>'}</div>
    <button class="btn btn-primary btn-block" id="pkAdd"><i class="fa-solid fa-plus"></i> Set up on this device</button>
    <p class="faint" style="font-size:.78rem;margin-top:.7rem;text-align:center">Your fingerprint never leaves your phone. You can also use it to approve payments instead of your PIN.</p>
    ${d.passkeys.length && passkeysSupported() ? `<label class="check" style="justify-content:center;margin-top:.4rem"><input type="checkbox" id="pkPay" ${localStorage.getItem(bioKey()) !== 'off' ? 'checked' : ''}> Approve payments with fingerprint on this device</label>` : ''}`);
  $('#pkPay', box)?.addEventListener('change', e => { localStorage.setItem(bioKey(), e.target.checked ? 'on' : 'off'); toast(e.target.checked ? 'Payments can be approved with your fingerprint.' : 'Payments will ask for your PIN.'); });
  $('#pkAdd', box).addEventListener('click', async () => { if (await addPasskey()) { me.passkeys = (me.passkeys || 0) + 1; localStorage.setItem(bioKey(), 'on'); closeModal(); render(); } });
  box.addEventListener('click', async e => {
    const b = e.target.closest('[data-rm]'); if (!b) return;
    await api('/passkeys/' + encodeURIComponent(b.dataset.rm), { method: 'DELETE' }); me.passkeys = Math.max(0, (me.passkeys || 1) - 1); toast('Removed.'); closeModal(); render();
  });
}

/* ---------- Notifications: the bell, and phone/computer push ---------- */
const NOTE_ICON = { order: ['fa-circle-check', 'var(--success)'], deposit: ['fa-arrow-down', 'var(--success)'], support: ['fa-headset', 'var(--brand)'], sale: ['fa-money-bill-transfer', '#0D9488'],
  orderRefunded: ['fa-rotate-left', 'var(--warn)'], passwordChanged: ['fa-shield-halved', 'var(--danger)'], pinChanged: ['fa-shield-halved', 'var(--danger)'], accountStatus: ['fa-user-shield', 'var(--danger)'],
  referralBonus: ['fa-gift', '#FF6A3D'], giftUnlocked: ['fa-gift', '#FF6A3D'], transfer: ['fa-paper-plane', 'var(--brand)'], newDevice: ['fa-laptop', 'var(--danger)'], deal: ['fa-fire', '#F97316'] };
async function openNotifications() {
  let d;
  try { d = await api('/notifications'); } catch (err) { return toast(err.message, 'error'); }
  const pushOff = d.push.available && 'Notification' in window && 'serviceWorker' in navigator && Notification.permission !== 'denied' && !(await pushSubscription());
  const box = openModal(`<div class="card-head" style="margin-bottom:.6rem;padding-right:2.8rem"><h3><i class="fa-regular fa-bell"></i> Notifications</h3>${d.unread ? '<button class="btn btn-ghost btn-sm" id="noteAll">Mark all read</button>' : ''}</div>
    ${pushOff ? `<div class="banner" style="margin-bottom:.8rem"><span class="b-ic"><i class="fa-solid fa-mobile-screen"></i></span><div class="b-txt"><strong>Get these on your phone</strong>Know the moment your order is delivered or your wallet is funded.</div><button class="btn btn-primary btn-sm" id="notePush">Turn on</button></div>` : ''}
    <div class="note-list">${d.notifications.length ? d.notifications.map(n => { const [ic, c] = NOTE_ICON[n.kind] || ['fa-circle-info', 'var(--brand)']; return `<button class="note ${n.read ? '' : 'unread'}" data-note="${esc(n.id)}" data-link="${esc(n.link || 'app')}">
      <span class="txn-ic" style="--c:${c}"><i class="fa-solid ${ic}"></i></span><span class="note-main"><strong>${esc(n.title)}</strong>${n.body ? `<small>${esc(n.body)}</small>` : ''}<em>${esc(timeAgo(n.createdAt))}</em></span></button>`; }).join('')
      : emptyState('fa-bell', 'No notifications yet', 'Deliveries, top-ups, refunds and replies will show here.')}</div>`);
  $('#noteAll', box)?.addEventListener('click', async () => { const r = await api('/notifications/read', { method: 'POST', body: {} }); me.unread = r.unread; refreshChrome(); closeModal(); });
  $('#notePush', box)?.addEventListener('click', async e => { const ok = await enablePush(e.currentTarget); if (ok) e.target.closest('.banner')?.remove(); });
  $('.note-list', box).addEventListener('click', async e => {
    const b = e.target.closest('[data-note]'); if (!b) return;
    try { const r = await api('/notifications/read', { method: 'POST', body: { id: b.dataset.note } }); me.unread = r.unread; refreshChrome(); } catch { /* ignore */ }
    closeModal(); go(b.dataset.link);
  });
}
const urlB64ToUint8 = s => { const p = '='.repeat((4 - (s.length % 4)) % 4); const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from([...raw].map(c => c.charCodeAt(0))); };
async function pushSubscription() {
  try { const reg = await navigator.serviceWorker?.getRegistration(); return reg ? await reg.pushManager.getSubscription() : null; } catch { return null; }
}
/* Phone notifications are ON by default. Browsers only allow them after the customer says yes once, so on the dashboard:
   - permission already given (e.g. a new install, or the subscription was lost): this device is connected silently;
   - not asked yet: a short card asks once (again after 3 days if they tap "Not now");
   - the customer switched them off in Profile, or blocked them in the browser: left alone. */
async function autoPush() {
  if (!me || !('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return;
  if (pref.get('pushOff', false) || Notification.permission === 'denied') return;
  if (/iPhone|iPad/.test(navigator.userAgent) && !isInstalled()) return; // iPhone: only the installed app can get them
  if (await pushSubscription()) { pref.set('pushWanted', true); return; }
  // Reconnect silently only a device whose customer turned them on here before (pushWanted); otherwise ask.
  if (Notification.permission === 'granted' && pref.get('pushWanted', false)) return enablePush(null, { quiet: true });
  if (Date.now() - pref.get('pushAskedAt', 0) < 3 * 86_400_000) return;
  // Another card is open (e.g. today's greeting): wait until it closes, for up to a minute.
  for (let i = 0; i < 30 && !$('#modalRoot').hidden; i++) await new Promise(r => setTimeout(r, 2000));
  if (!$('#modalRoot').hidden) return;
  let d; try { d = await api('/notifications', { quiet: true }); } catch { return; }
  if (!d.push?.available || !$('#modalRoot').hidden || !location.hash.match(/^#app\/?$/)) return;
  pref.set('pushAskedAt', Date.now());
  const box = openModal(`<div style="text-align:center;padding:.4rem .2rem">
    <div class="verify-ic"><i class="fa-solid fa-bell"></i></div>
    <h3 style="margin:.2rem 0 .4rem">Turn on notifications</h3>
    <p class="muted" style="font-size:.9rem;margin-bottom:1rem">Know the moment your data or airtime is delivered, your wallet is funded, or a refund comes in.</p>
    <button class="btn btn-primary btn-lg btn-block" id="pushYes"><i class="fa-solid fa-bell"></i> Turn on</button>
    <button class="btn btn-ghost btn-block" data-close style="margin-top:.4rem">Not now</button></div>`);
  $('#pushYes', box).addEventListener('click', async e => { const ok = await enablePush(e.currentTarget); if (ok) closeModal(); });
}
/** Asks the browser for permission and registers this device for push notifications. */
async function enablePush(btn, { quiet = false } = {}) {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) { toast(/iPhone|iPad/.test(navigator.userAgent) ? 'On iPhone: tap ••• › Share › Add to Home Screen, open the app from there, then turn notifications on.' : 'This browser doesn’t support notifications. Try Chrome.', 'info'); return false; }
  const btnHtml = btn?.innerHTML; if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>'; }
  try {
    const d = await api('/notifications');
    if (!d.push.available) { if (!quiet) toast('Phone notifications aren’t switched on for this site yet.', 'info'); return false; }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { if (!quiet) toast('Notifications are blocked. Allow them in your browser’s site settings.', 'error'); return false; }
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8(d.push.key) });
    const j = sub.toJSON();
    await api('/push/subscribe', { method: 'POST', body: { endpoint: j.endpoint, keys: j.keys } });
    pref.set('pushOff', false); pref.set('pushWanted', true);
    if (quiet) return true;
    await api('/push/test', { method: 'POST', body: {} }).catch(() => {});
    toast('Notifications are on for this device.');
    return true;
  } catch (err) { if (!quiet) toast(err.message || 'Couldn’t turn notifications on.', 'error'); return false; }
  finally { if (btn) { btn.disabled = false; btn.innerHTML = btnHtml; } }
}
async function disablePush() {
  pref.set('pushOff', true); pref.set('pushWanted', false); // the customer chose off: don't switch them back on by themselves
  const sub = await pushSubscription(); if (!sub) return;
  try { await api('/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }); } catch { /* ignore */ }
  await sub.unsubscribe().catch(() => {});
  toast('Notifications are off for this device.', 'info');
}
let bellTimer = null;
function startBellPolling() {
  if (bellTimer) return;
  bellTimer = setInterval(async () => {
    if (!me || document.hidden) return;
    try { const r = await api('/me', { quiet: true }); if (r.user) { me = { ...me, unread: r.user.unread, wallet: r.user.wallet }; refreshChrome(); } } catch { /* offline */ }
  }, 60_000);
}

function refreshChrome() {
  if (!me) return;
  startBellPolling();
  $('#topBal').textContent = pref.get('hideBal', false) ? '₦ ••••' : fmt2(me.wallet);
  for (const id of ['#topAvatar', '#sideAvatar']) {
    const el = $(id); if (!el) continue;
    el.classList.toggle('has-photo', !!me.avatar);
    el.innerHTML = me.avatar ? `<img src="${esc(me.avatar)}" alt="">` : esc(initials(me.name));
  }
  const bc = $('#bellCount');
  if (bc) { bc.hidden = !me.unread; bc.textContent = me.unread > 9 ? '9+' : String(me.unread || ''); }
  $('#sideName').textContent = me.name;
  $('#sideEmail').textContent = me.email;
  applyTheme(document.documentElement.dataset.theme);
}
function openDrawer() { $('#sidebar').classList.add('open'); $('#scrim').classList.add('open'); }
function closeDrawer() { $('#sidebar').classList.remove('open'); $('#scrim').classList.remove('open'); }

/* =====================================================================
   SHARED: beneficiaries, PIN, checkout, receipts
   ===================================================================== */
function benefChips(kind) {
  const list = (me.beneficiaries || []).filter(b => b.kind === kind).slice(0, 8);
  if (!list.length) return '';
  return `<div class="label" style="margin-top:-.2rem">Saved beneficiaries</div><div class="chips" style="margin:0 0 1rem">${list.map(b => `<button type="button" class="chip benef-chip" data-benef="${esc(b.id)}">${b.network ? netLogo(b.network) : '<i class="fa-solid fa-bookmark"></i>'}${esc(b.label)}</button>`).join('')}</div>`;
}
function bindBenef(root, onPick) {
  $$('[data-benef]', root).forEach(c => c.addEventListener('click', () => { const b = me.beneficiaries.find(x => x.id === c.dataset.benef); if (b) onPick(b); }));
}
function needPinBanner() {
  return me.hasPin ? '' : `<div class="banner"><span class="b-ic"><i class="fa-solid fa-fingerprint"></i></span><div class="b-txt"><strong>Set your transaction PIN</strong>You’ll need a 4-digit PIN to approve purchases.</div><button class="btn btn-sm btn-primary" data-setpin>Set PIN</button></div>`;
}
function pinModal({ title, sub, needCurrent }) {
  return new Promise(res => {
    let done = false;
    const box = openModal(`
      <div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-fingerprint"></i></span><div><h3>${esc(title)}</h3><p>${esc(sub)}</p></div></div>
      <form id="pinForm" novalidate>
        ${needCurrent ? '<div class="field"><label>Current PIN or account password</label><input class="input" type="password" name="current" autocomplete="off"><div class="err"></div></div>' : ''}
        <div class="row2">
          <div class="field"><label>New PIN</label><input class="pin-input" name="pin" type="password" inputmode="numeric" maxlength="4" data-digits autocomplete="off"><div class="err"></div></div>
          <div class="field"><label>Confirm PIN</label><input class="pin-input" name="pin2" type="password" inputmode="numeric" maxlength="4" data-digits autocomplete="off"><div class="err"></div></div>
        </div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">Save PIN</button>
      </form>`, { onClose: () => { if (!done) res(false); } });
    const form = $('#pinForm', box);
    form.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(form);
      const pin = form.elements.pin.value, pin2 = form.elements.pin2.value;
      if (!/^\d{4}$/.test(pin)) return fieldError(form, 'pin', 'Enter 4 digits.');
      if (pin !== pin2) return fieldError(form, 'pin2', 'PINs don’t match.');
      const btn = form.querySelector('[type=submit]');
      setBusy(btn, true, 'Saving…');
      try {
        const r = await api('/me/pin', { method: 'POST', body: { pin, current: form.elements.current?.value || '' } });
        me = r.user; done = true; toast(needCurrent ? 'Transaction PIN updated.' : 'Transaction PIN set.');
        res(true); closeModal();
      } catch (err) { setBusy(btn, false); showFormError(form, err); }
    });
  });
}
const createPinFlow = () => pinModal({ title: 'Create transaction PIN', sub: 'You’ll use this to approve every purchase.', needCurrent: false });
const changePinFlow = () => pinModal({ title: 'Change transaction PIN', sub: 'Forgot your PIN? Use your account password instead.', needCurrent: true });

/** An order waiting for a wallet top-up: kept for 2 hours, then resumed after the payment is confirmed. */
const resumeOrder = {
  save(order) { pref.set('resumeOrder', { order, at: Date.now(), user: me?.id }); },
  take() {
    const x = pref.get('resumeOrder', null); pref.set('resumeOrder', null);
    return x && x.user === me?.id && Date.now() - x.at < 2 * 3600_000 ? x.order : null;
  },
  peek() { const x = pref.get('resumeOrder', null); return x && x.user === me?.id && Date.now() - x.at < 2 * 3600_000 ? x.order : null; },
};
function insufficientModal(total, order = null, ptsCut = 0) {
  if (order) resumeOrder.save(order);
  const short = round2(total - ptsCut - me.wallet);
  openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--danger)"><i class="fa-solid fa-wallet"></i></span><div><h3>Insufficient balance</h3><p>Top up to complete this order.</p></div></div>
    <div class="kv"><div><span>Order total</span><strong class="mono">${fmt2(total)}</strong></div>${ptsCut ? `<div><span><i class="fa-solid fa-fire" style="color:#F97316"></i> Your points</span><strong class="mono" style="color:var(--success)">−${fmt2(ptsCut)}</strong></div>` : ''}<div><span>Wallet balance</span><strong class="mono">${fmt2(me.wallet)}</strong></div><div><span>Shortfall</span><strong class="mono" style="color:var(--danger)">${fmt2(short)}</strong></div></div>
    <button class="btn btn-primary btn-lg btn-block" data-go="app/fund?amount=${Math.ceil(short)}">Fund wallet</button>
    ${order ? '<p class="faint" style="font-size:.8rem;text-align:center;margin-top:.7rem"><i class="fa-solid fa-rotate-right"></i> After you pay, we’ll bring you straight back to finish this order.</p>' : ''}`);
}

/** order: { service, title, amount, fee, saved, fields, payload } — the server re-prices everything. */
async function checkout(order) {
  // Today's deal: ask the server for the exact discount (it re-checks everything when you pay).
  let deal = null;
  const multi = order.payload?.times === 2; // two bundles: no deal, points, promo code or repeat
  if (DEAL_SVCS.includes(order.service) && !multi) {
    await loadDeals();
    if (liveDeals(order.service).length) { try { deal = (await api('/deal/check', { method: 'POST', body: { service: order.service, ...order.payload } })).deal; } catch { deal = null; } }
  }
  const total = round2(order.amount + (order.fee || 0) - (deal?.discount || 0));
  // Check-in points the customer can use on this order (the server works out the cap).
  let ptsOffer = null;
  if (DEAL_SVCS.includes(order.service) && !multi && (me.points || 0) > 0) {
    try { ptsOffer = (await api('/points/check', { method: 'POST', body: { service: order.service, ...order.payload } })).points; } catch { ptsOffer = null; }
  }
  // Points can make up a small shortfall: only "insufficient" when the wallet plus usable points isn't enough.
  const ptsCut = ptsOffer?.discount || 0;
  if (me.wallet < round2(total - ptsCut)) return insufficientModal(total, order, ptsCut);
  const needPts = me.wallet < total;
  if (!me.hasPin) { const ok = await createPinFlow(); if (!ok) return; }
  const s = SVC[order.service];
  const box = openModal(`
    <div class="sheet-head">${svcIcon(order.service)}<div><h3>Confirm ${esc(s.label.toLowerCase())}</h3><p>${esc(order.title)}</p></div>${readAloudOn() ? '<button type="button" class="icon-btn speak-btn" id="coSpeak" aria-label="Read this order aloud"><i class="fa-solid fa-volume-high"></i></button>' : ''}</div>
    <div class="kv">${order.fields.map(([k, v]) => `<div><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('')}
      <div><span>Amount</span><strong class="mono">${fmt2(order.amount)}</strong></div>
      ${order.fee ? `<div><span>Service fee</span><strong class="mono">${fmt2(order.fee)}</strong></div>` : ''}
      ${order.saved ? `<div><span>You save</span><strong class="mono" style="color:var(--success)">${fmt2(order.saved)}</strong></div>` : ''}
      ${deal ? `<div><span><i class="fa-solid fa-fire" style="color:#F97316"></i> ${esc(deal.title)}</span><strong class="mono" style="color:var(--success)">−${fmt2(deal.discount)}</strong></div>` : ''}
    </div>
    ${['data', 'airtime', 'cable', 'electricity'].includes(order.service) && !multi ? `<div class="repeat-row"><i class="fa-solid fa-rotate"></i><span>Repeat automatically</span><select class="select input" id="coRepeat"><option value="">No</option><option value="weekly">Every week</option><option value="monthly">Every month</option></select></div>` : ''}
    ${deal || multi || STORE() || !PROMO_SVCS.includes(order.service) ? '' : '<div class="promo-box" id="promoBox"><button type="button" class="promo-link" id="promoOpen"><i class="fa-solid fa-tag"></i> Have a promo code?</button></div>'}
    ${ptsOffer ? `<label class="pts-row"><input type="checkbox" id="coPts" ${needPts ? 'checked' : ''}><span><i class="fa-solid fa-fire" style="color:#F97316"></i> Use ${ptsOffer.points} point${ptsOffer.points === 1 ? '' : 's'}</span><b class="mono">−${fmt2(ptsOffer.discount)}</b></label>` : ''}
    <div class="total-row"><span>Total</span><strong id="coTotal">${fmt2(total)}</strong></div>
    <div class="after-note">Balance after: <span class="mono" id="coAfter">${fmt2(me.wallet - total)}</span></div>
    <form id="payForm" novalidate>
      <div class="field"><label style="text-align:center">Enter your 4-digit PIN</label><input class="pin-input" name="pin" type="password" inputmode="numeric" maxlength="4" data-digits autocomplete="off" autofocus><div class="err" style="text-align:center"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit" id="coPay"><i class="fa-solid fa-lock"></i> Pay ${fmt2(total)}</button>
      <p class="faint" style="text-align:center; font-size:.78rem; margin-top:.8rem;">Forgot PIN? Reset it in <a href="#app/profile" data-close>Settings</a>.</p>
    </form>`);
  const form = $('#payForm', box);
  const pinInput = form.elements.pin;
  bioButton(form);
  $('#coSpeak', box)?.addEventListener('click', () => speak(['Please check your order.', `${s.label}: ${sayValue(order.title)}.`,
    ...order.fields.map(([k, v]) => `${k}: ${sayValue(v)}.`),
    `Total to pay: ${sayMoney(($('#coTotal', box)?.textContent || '').replace(/[^0-9.]/g, ''))}.`, 'If this is correct, enter your PIN.'].join(' ')));
  let busy = false;
  // Promo code: preview the discount, then send the code with the order (the server re-checks it).
  let promo = null;
  const showTotals = () => {
    const usePts = !!$('#coPts', box)?.checked;
    const t = round2(total - (promo?.discount || 0) - (usePts ? ptsOffer.discount : 0));
    $('#coTotal', box).innerHTML = promo || usePts ? `<s class="faint" style="font-weight:600;margin-right:.4rem">${fmt2(total)}</s>${fmt2(t)}` : fmt2(t);
    $('#coAfter', box).textContent = fmt2(me.wallet - t);
    $('#coPay', box).innerHTML = `<i class="fa-solid fa-lock"></i> Pay ${fmt2(t)}`;
    const short = me.wallet < t; // e.g. points switched off when the wallet alone isn't enough
    $('#coPay', box).disabled = short;
    $('#coAfter', box).innerHTML = short ? `<span style="color:var(--danger)">Not enough without your points</span>` : fmt2(me.wallet - t);
  };
  // Points come after a promo code in the real order, so the offer is worked out again when a code is added or removed.
  const refreshPts = async () => {
    if (!ptsOffer) return;
    let p = null;
    try { p = (await api('/points/check', { method: 'POST', body: { service: order.service, ...order.payload, ...(promo ? { promoCode: promo.code } : {}) } })).points; } catch { p = null; }
    const row = $('.pts-row', box); if (!row) return;
    if (!p) { ptsOffer = { points: 0, discount: 0 }; row.hidden = true; $('#coPts', box).checked = false; return; }
    ptsOffer = p; row.hidden = false;
    row.querySelector('span').innerHTML = `<i class="fa-solid fa-fire" style="color:#F97316"></i> Use ${p.points} point${p.points === 1 ? '' : 's'}`;
    row.querySelector('b').textContent = '−' + fmt2(p.discount);
  };
  if (needPts) setTimeout(showTotals, 0);
  $('#promoOpen', box)?.addEventListener('click', () => {
    $('#promoBox', box).innerHTML = `<div class="promo-row"><input class="input mono" id="promoCode" maxlength="20" placeholder="Enter code" autocomplete="off" style="text-transform:uppercase"><button type="button" class="btn btn-soft" id="promoApply">Apply</button></div><div class="err" id="promoErr"></div>`;
    const inp = $('#promoCode', box); inp.focus();
    const apply = async () => {
      const code = inp.value.trim(); if (!code) return;
      const btn = $('#promoApply', box); setBusy(btn, true, '');
      try {
        const r = await api('/promo/check', { method: 'POST', body: { service: order.service, ...order.payload, promoCode: code, orderAmount: order.amount } });
        promo = r;
        $('#promoBox', box).innerHTML = `<div class="promo-ok"><i class="fa-solid fa-circle-check"></i> <strong>${esc(r.code)}</strong> applied · −${fmt2(r.discount)} <button type="button" class="promo-link" id="promoRemove">Remove</button></div>`;
        $('#promoRemove', box).addEventListener('click', async () => { promo = null; $('#promoBox', box).innerHTML = '<span class="faint" style="font-size:.82rem">Promo removed.</span>'; await refreshPts(); showTotals(); });
        await refreshPts(); showTotals(); pinInput.focus();
      } catch (err) { setBusy(btn, false); $('#promoErr', box).textContent = err.message; }
    };
    $('#promoApply', box).addEventListener('click', apply);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); apply(); } });
  });
  $('#coPts', box)?.addEventListener('change', showTotals);
  pinInput.addEventListener('input', () => { if (pinInput.value.length === 4) form.requestSubmit(); });
  form.addEventListener('submit', async e => {
    e.preventDefault(); if (busy) return; clearErrors(form);
    const bio = takeBio(form), pin = bio || pinInput.value;
    if (!bio && !/^\d{4}$/.test(pin)) return fieldError(form, 'pin', 'Enter your 4-digit PIN.');
    busy = true;
    const btn = form.querySelector('[type=submit]');
    setBusy(btn, true, 'Processing payment…'); pinInput.disabled = true;
    $('.modal-x', box).hidden = true;
    try {
      const repeat = $('#coRepeat', box)?.value || '';
      const r = await api('/purchase', { method: 'POST', body: { ...order.payload, service: order.service, pin, ...(promo ? { promo: promo.code } : {}), ...(deal ? { dealId: deal.id } : {}), ...($('#coPts', box)?.checked ? { usePoints: true } : {}), ...(repeat ? { repeat } : {}) } });
      me = r.user; refreshChrome();
      if (r.schedule) setTimeout(() => toast(`Auto top-up set: this will repeat ${r.schedule.every === 'weekly' ? 'every week' : 'every month'}. Manage it in Auto top-ups.`), 600);
      if (r.scheduleError) setTimeout(() => toast(r.scheduleError, 'error'), 600);
      cacheTxns([r.transaction, ...(r.more || [])]);
      if (r.moreError) setTimeout(() => toast(r.moreError, 'error'), 700);
      else if (r.more?.length) setTimeout(() => toast('Both bundles are on their way. Each has its own receipt in History.'), 700);
      // A virtual number: back to its page, where the number and (soon) the code show.
      if (order.service === 'otp' && r.transaction?.status === 'success') { closeModal(); toast('Your number is ready. Request the code in the app now.'); if (location.hash.startsWith('#app/numbers')) render(); else go('app/numbers'); return; }
      showReceipt(r.transaction, true);
    } catch (err) {
      busy = false; setBusy(btn, false); pinInput.disabled = false; $('.modal-x', box).hidden = false;
      if (err.code === 'BAD_PIN') {
        pinInput.value = ''; pinInput.focus();
        pinInput.classList.remove('shake'); void pinInput.offsetWidth; pinInput.classList.add('shake');
        return fieldError(form, 'pin', err.message);
      }
      if (/^BIO_/.test(err.code || '')) return toast(err.message, 'error'); // try the fingerprint again, or the PIN
      if (err.code === 'PROVIDER_FAILED' && err.data?.transaction) {
        me = err.data.user; refreshChrome(); cacheTxns([err.data.transaction]);
        if (err.data.reason) toast(err.data.reason, 'error');
        return showReceipt(err.data.transaction, true);
      }
      if (err.code === 'INSUFFICIENT') { if (err.data?.balance != null) me.wallet = err.data.balance; refreshChrome(); return insufficientModal(err.data?.total ?? total, order); }
      if (err.code === 'NO_PIN') { me.hasPin = false; closeModal(); return createPinFlow(); }
      if (err.code === 'DEAL_GONE') DEALS.at = 0;
      closeModal();
      if (err.code === 'PRICE_CHANGED') { await refreshConfig(); render(); } // show the new price before they try again
      toast(err.message, 'error');
    }
  });
}

/* Seasonal greeting: when the server says so in CFG.season (every celebration of the year: see src/seasonal.js,
   which also sends the card's words) customers see a card once per celebration, with a short shower of snow, confetti or hearts
   (skipped when the phone asks for reduced motion). */
const SEASON_CARDS = {
  christmas: {
    art: '🎄', fall: ['❄'], title: n => `Merry Christmas${n ? ', ' + n : ''}!`,
    text: () => 'Thank you for topping up with Master VTU this year. From all of us, we wish you and your family a joyful Christmas full of love, light and good network! ❤️',
    cta: 'Send a Christmas gift', go: 'app/gift', ok: 'Merry Christmas! 🎁',
  },
  newyear: {
    art: '🎉', fall: ['🎊', '✨', '🎉', '⭐'], title: (n, y) => `Happy New Year${n ? ', ' + n : ''}!`,
    text: y => `Welcome to ${y}! Thank you for growing with Master VTU. We wish you a prosperous year full of joy, good health, open doors and strong network all year long. 🥂`,
    cta: 'Gift someone a New Year treat', go: 'app/gift', ok: `Happy New Year! 🥳`,
  },
  valentine: {
    art: '💝', fall: ['❤️', '💖', '💕', '🌹'], title: n => `Happy Valentine’s Day${n ? ', ' + n : ''}!`,
    text: () => 'Love is in the air, and in your data bundle! 😄 Show that special someone you care: surprise them with airtime or data as a gift in seconds.',
    cta: 'Send love with a gift 💌', go: 'app/gift', ok: 'Thank you! ❤️',
  },
};
function letItSnow(ms = 7000, fall = ['❄']) {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches || document.getElementById('snow')) return;
  const box = document.createElement('div'); box.id = 'snow'; box.setAttribute('aria-hidden', 'true');
  box.innerHTML = Array.from({ length: 36 }, (_, i) => `<i style="left:${Math.random() * 100}%;animation-delay:${(Math.random() * 3).toFixed(2)}s;animation-duration:${(4 + Math.random() * 4).toFixed(2)}s;font-size:${(10 + Math.random() * 14).toFixed(0)}px">${fall[i % fall.length]}</i>`).join('');
  document.body.appendChild(box);
  setTimeout(() => box.remove(), ms + 4000);
}
function seasonGreeting() {
  const s = CFG.season, card = s && (s.card ? { ...s.card, title: (n => String(s.card.title).replace(/,?\s*\{name\}/, n ? `, ${n}` : '')), text: () => s.card.text } : SEASON_CARDS[s.id]);
  if (!card || !me || !$('#modalRoot').hidden) return;
  const key = `season-${s.key || `${s.id}-${s.year}`}-${me.id}`;
  if (pref.get(key, false)) return;
  pref.set(key, true);
  const first = String(me.name || '').trim().split(/\s+/)[0];
  letItSnow(7000, card.fall);
  const box = openModal(`<div class="season-card">
      <div class="season-art">${card.art}</div>
      <h2>${esc(card.title(first, s.year))}</h2>
      <p>${esc(card.text(s.year))}</p>
      <div class="season-actions"><button class="btn btn-primary btn-block" data-close>${esc(card.ok)}</button>
      <button class="btn btn-ghost btn-block" data-season-go>${esc(card.cta)}</button></div>
    </div>`);
  box.querySelector('[data-season-go]')?.addEventListener('click', () => { closeModal(); location.hash = card.go; });
}

function showReceipt(t, fresh = false) {
  const credit = t.direction === 'credit';
  const owner = !t.userId || t.userId === me?.id;
  const icon = t.status === 'success' ? 'fa-check' : t.status === 'refunded' ? 'fa-rotate-left' : t.status === 'pending' ? 'fa-hourglass-half' : t.status === 'held' ? 'fa-gift' : 'fa-xmark';
  const net = (t.fields || []).find(([k]) => k === 'Network')?.[1];
  const rows = [
    ...(t.fields || []).filter(([k]) => k !== 'Note'),
    ...(t.fee ? [['Service fee', fmt2(t.fee)]] : []),
    ...(!owner ? [['Customer', t.userName || '']] : []),
    ...(!owner && t.supplier ? [['Supplier', t.supplier], ['Cost to you', fmt2(t.cost)], ['Your profit', fmt2(t.profit)]] : []),
    ['Date & time', fmtDate(t.createdAt)],
  ];
  const note = (t.fields || []).find(([k]) => k === 'Note')?.[1];
  const head = {
    success: [fresh ? 'Thank you!' : 'Successful', credit ? 'Your wallet was credited.' : 'Your transaction was successful.'],
    pending: ['Processing…', t.service === 'withdrawal' ? 'Your withdrawal is on its way to your bank.' : 'We’re confirming it with the provider.'],
    failed: ['Not successful', credit ? 'This payment didn’t go through.' : 'It didn’t go through. Your money is back in your wallet.'],
    refunded: ['Refunded', 'The amount was returned to your wallet.'],
  }[t.status] || [statusLabel(t.status), ''];
  const box = openModal(`
    <div class="receipt rc3 ${esc(t.status)}" id="receipt">
      <div class="rc3-top">
        <div class="rc3-bar"><span class="rc3-brand"><span class="rc3-mark"><i class="fa-solid fa-bolt"></i></span>Master <em>VTU</em></span><span class="rc3-doc">Receipt</span></div>
        <div class="rc3-check"><i class="fa-solid ${icon}"></i></div>
        <div class="rc3-thanks">${esc(head[0])}</div>
        <div class="rc3-sub">${esc(head[1])}</div>
        <div class="rc3-conf">Ref: <span class="mono">${esc(t.ref)}</span></div>
      </div>
      <div class="rc3-ticket">
        <div class="rc3-hero">
          ${net && NET_STYLE[net] ? netLogo(net, 'lg') : svcIcon(t.service, 'txn-ic rc3-svc')}
          <div style="min-width:0"><div class="rc3-title">${esc(t.title)}</div>
          <div class="rc3-amount mono ${credit ? 'pos' : ''} ${t.status === 'failed' ? 'void' : ''}">${credit ? '+' : '−'}${fmt2(t.total)}</div></div>
        </div>
        ${t.status === 'pending' && t.service === 'withdrawal' ? '<div class="rc3-note">We’ll notify you with the bank reference. If we can’t pay it, the amount and fee come back to your wallet.</div>' : t.status === 'pending' && t.direction === 'debit' ? '<div class="rc3-note">This usually takes a few minutes. If it doesn’t go through, the full amount goes back to your wallet.</div>' : ''}
        ${note && t.status !== 'pending' ? `<div class="rc3-note"><i class="fa-solid fa-circle-info"></i> ${esc(note)}</div>` : ''}
        ${t.secret?.cards?.length ? `<button class="btn btn-primary btn-block no-print" id="rcCards" style="margin:.9rem 0 0"><i class="fa-solid fa-print"></i>Print ${t.secret.cards.length} card${t.secret.cards.length > 1 ? 's' : ''}</button>` : ''}
        ${t.secret ? `<div class="secret-box rc3-secret"><div class="lbl">${esc(t.secret.label)}</div>${t.secret.values.slice(0, t.secret.cards ? 5 : Infinity).map(v => `<div class="secret-row"><code>${esc(v)}</code><button class="icon-btn sm no-print" data-copy="${esc(v)}" aria-label="Copy"><i class="fa-regular fa-copy"></i></button></div>`).join('')}${t.secret.cards && t.secret.values.length > 5 ? `<div class="secret-row"><span class="faint">+${t.secret.values.length - 5} more: use Print cards or Copy all</span><button class="icon-btn sm no-print" data-copy="${esc(t.secret.values.join(String.fromCharCode(10)))}" aria-label="Copy all PINs"><i class="fa-regular fa-copy"></i></button></div>` : ''}</div>` : ''}
        <div class="rc3-cut" aria-hidden="true"></div>
        <dl class="rc3-rows">
          ${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}
          <div><dt>Reference</dt><dd class="mono rc3-ref">${esc(t.ref)}<button class="no-print" data-copy="${esc(t.ref)}" aria-label="Copy reference"><i class="fa-regular fa-copy"></i></button></dd></div>
        </dl>
        <div class="rc3-foot">
          <strong>Thank you for choosing ${esc(CFG.brand || 'Master VTU')}</strong>
          <span>Cheap data, airtime &amp; bills, any time · mastervtu.com</span>
          <span>Help: ${esc(contactLine())}</span>
        </div>
      </div>
    </div>
    <div class="rc3-actions no-print">
      ${readAloudOn() ? '<button class="rc3-act" id="rcSpeak"><span><i class="fa-solid fa-volume-high"></i></span>Listen</button>' : ''}
      <button class="rc3-act" id="rcPrint"><span><i class="fa-solid fa-image"></i></span>Save picture</button>
      ${t.again && owner ? `<button class="rc3-act" data-go="${esc(t.again)}"><span><i class="fa-solid fa-rotate-right"></i></span>${t.status === 'failed' ? 'Try again' : 'Buy again'}</button>` : ''}
      ${owner && !credit ? `<button class="rc3-act" id="rcHelp"><span><i class="fa-solid fa-headset"></i></span>Report</button>` : `<button class="rc3-act" data-close><span><i class="fa-solid fa-xmark"></i></span>Close</button>`}
    </div>
    <button class="btn btn-primary btn-lg btn-block rc3-share no-print" id="rcShare"><i class="fa-solid fa-share-nodes"></i> Share receipt</button>
    ${fresh ? '<button class="btn btn-ghost btn-block no-print" style="margin-top:.5rem" data-close>Done</button>' : ''}`,
  { onClose: fresh ? () => render() : null });
  const fileName = `MasterVTU-receipt-${String(t.ref || 'receipt').replace(/[^\w-]/g, '')}.png`;
  $('#rcPrint', box).addEventListener('click', async ev => {
    const b = ev.currentTarget; b.disabled = true;
    try {
      const blob = await receiptImage(t, { fresh, owner, rows, note, head });
      // iPhone/iPad (especially the home-screen app) ignore downloads: open the share sheet, where "Save Image" puts it in Photos.
      const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      const file = new File([blob], fileName, { type: 'image/png' });
      if (ios && navigator.canShare?.({ files: [file] })) {
        try { await navigator.share({ files: [file] }); } catch (err) { if (err?.name !== 'AbortError') throw err; }
      } else {
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = fileName;
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
        toast('Receipt saved as a picture.');
      }
    } catch (err) { toast('Couldn’t save the picture: ' + err.message, 'error'); }
    b.disabled = false;
  });
  $('#rcCards', box)?.addEventListener('click', () => printRechargeCards(t));
  $('#rcSpeak', box)?.addEventListener('click', () => {
    const parts = [`${head[0]}.`, head[1], `${sayValue(t.title)}.`, `Amount: ${sayMoney(t.total)}.`,
      ...(t.fields || []).filter(([k]) => k !== 'Note' && !/ref/i.test(k)).map(([k, v]) => `${k}: ${sayValue(v)}.`)];
    // Tokens and PINs: slowly, then once more, so they can be typed in while listening.
    const secret = t.secret?.values?.length ? t.secret.values.slice(0, 5).map((v, i) => `${t.secret.values.length > 1 ? 'Number ' + (i + 1) + ': ' : ''}${sayDigits(v)}.`).join(' ') : '';
    if (secret) speak([[parts.join(' '), false], [`${t.secret.label}: ${secret}`, true], ['Again.', false], [`${t.secret.label}: ${secret}`, true]]);
    else speak(parts.join(' '));
  });
  $('#rcHelp', box)?.addEventListener('click', () => reportProblem({ txn: t }));
  $('#rcShare', box).addEventListener('click', async () => {
    const text = `Master VTU receipt\n${t.title}\n${credit ? '+' : '-'}${fmt2(t.total)} · ${statusLabel(t.status)}\n` + (t.fields || []).map(([k, v]) => `${k}: ${v}`).join('\n') + (t.secret ? `\n${t.secret.label}: ${t.secret.values.join(', ')}` : '') + `\nRef: ${t.ref}\n${fmtDate(t.createdAt)}`;
    // Share the receipt picture where the phone allows it (WhatsApp, Telegram…), otherwise the text.
    try {
      const blob = await receiptImage(t, { fresh, owner, rows, note, head });
      const file = new File([blob], fileName, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'Master VTU receipt' }); return; }
    } catch (err) { if (err?.name === 'AbortError') return; }
    if (navigator.share) { try { await navigator.share({ title: 'Master VTU receipt', text }); } catch { /* cancelled */ } }
    else copyText(text, 'Receipt copied — paste it anywhere to share.');
  });
}
/**
 * The receipt as a picture (PNG), drawn on a canvas so it looks the same on every phone: coloured header, the
 * details, PINs or tokens, and "mastervtu.com" faintly across the background. Returns a Blob.
 */
async function receiptImage(t, { owner = true, rows = [], note = '', head = ['', ''] } = {}) {
  const S = 2, W = 540, PAD = 20, TX = 38, TW = W - TX * 2; // logical size; drawn at 2x for sharp text
  const credit = t.direction === 'credit';
  const COL = { success: ['#0B8A5A', '#12B76A'], pending: ['#B45309', '#F59E0B'], failed: ['#B42318', '#F04438'], refunded: ['#3B1FA8', '#5B34F0'] }[t.status] || ['#3B1FA8', '#5B34F0'];
  try { await document.fonts?.ready; } catch { /* fine */ }
  const FONT = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  const font = (w, px, mono = false) => `${w} ${px}px ${mono ? 'ui-monospace, "SF Mono", Menlo, Consolas, monospace' : FONT}`;
  const c = document.createElement('canvas'), g = c.getContext('2d');
  const net = (t.fields || []).find(([k]) => k === 'Network')?.[1];
  const loadImg = src => new Promise(res => { const i = new Image(); const done = ok => res(ok ? i : null); i.onload = () => done(true); i.onerror = () => done(false); setTimeout(() => done(false), 2500); i.src = src; });
  const logo = net && NET_STYLE[net] ? await loadImg(NET_STYLE[net].logo) : null;
  // text helpers
  const wrap = (text, maxW, f) => { g.font = f; const out = []; let line = ''; for (const word of String(text).split(/\s+/)) { const tryL = line ? line + ' ' + word : word; if (g.measureText(tryL).width > maxW && line) { out.push(line); line = word; } else line = tryL; } if (line) out.push(line); return out; };
  const fit = (text, maxW, w, px, mono) => { let size = px; g.font = font(w, size, mono); while (g.measureText(text).width > maxW && size > 10) { size -= 0.5; g.font = font(w, size, mono); } let s2 = String(text); while (g.measureText(s2).width > maxW && s2.length > 4) s2 = s2.slice(0, -2); return s2 === String(text) ? s2 : s2.slice(0, -1) + '…'; };
  const rr = (x, y, w, h, r) => { g.beginPath(); g.roundRect ? g.roundRect(x, y, w, h, r) : g.rect(x, y, w, h); };
  // ---- measure the ticket height
  const noteLines = note && t.status !== 'pending' ? wrap(note, TW - 48, font(500, 13)) : [];
  const pendingText = t.status === 'pending' ? (t.service === 'withdrawal' ? 'We’ll notify you with the bank reference. If we can’t pay it, the amount and fee come back to your wallet.' : 'This usually takes a few minutes. If it doesn’t go through, the full amount goes back to your wallet.') : '';
  const pendLines = pendingText ? wrap(pendingText, TW - 48, font(500, 13)) : [];
  const secretVals = t.secret ? t.secret.values.slice(0, 5) : [];
  const allRows = [...rows, ['Reference', t.ref]];
  const HEAD_H = 250, OVER = 34;
  let h = 24 + 56 + 8;
  if (noteLines.length) h += 14 + noteLines.length * 18 + 16;
  if (pendLines.length) h += 14 + pendLines.length * 18 + 16;
  if (secretVals.length) h += 14 + 26 + secretVals.length * 30 + (t.secret.values.length > 5 ? 22 : 0) + 10;
  h += 30 + allRows.length * 38 + 16 + 74;
  const TY = PAD + HEAD_H - OVER, H = TY + h + PAD + 12;
  c.width = W * S; c.height = H * S; g.scale(S, S);
  // ---- page background
  g.fillStyle = '#EEF0F4'; g.fillRect(0, 0, W, H);
  // ---- header
  const grd = g.createRadialGradient(W / 2, PAD, 10, W / 2, PAD, 420); grd.addColorStop(0, COL[1]); grd.addColorStop(0.75, COL[0]); grd.addColorStop(1, COL[0]);
  rr(PAD, PAD, W - PAD * 2, HEAD_H, 24); g.fillStyle = grd; g.fill();
  // "mastervtu.com" faintly across the header too
  g.save(); rr(PAD, PAD, W - PAD * 2, HEAD_H, 24); g.clip();
  g.translate(W / 2, PAD + HEAD_H / 2); g.rotate(-0.35); g.font = font(900, 17); g.fillStyle = 'rgba(255,255,255,.10)'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (let yy = -HEAD_H; yy < HEAD_H; yy += 46) for (let xx = -W + (Math.round(yy / 46) % 2) * 85; xx < W; xx += 170) g.fillText('mastervtu.com', xx, yy);
  g.restore();
  // brand + RECEIPT pill
  rr(PAD + 18, PAD + 16, 26, 26, 7); g.fillStyle = '#fff'; g.fill();
  g.fillStyle = COL[0]; g.beginPath(); const bx = PAD + 31, by = PAD + 29; g.moveTo(bx + 2, by - 9); g.lineTo(bx - 6, by + 2); g.lineTo(bx - 0.5, by + 2); g.lineTo(bx - 2, by + 9); g.lineTo(bx + 6, by - 2); g.lineTo(bx + 0.5, by - 2); g.closePath(); g.fill();
  g.textBaseline = 'middle'; g.textAlign = 'left'; g.font = font(800, 16); g.fillStyle = '#fff'; g.fillText('Master', PAD + 52, PAD + 30);
  const mw = g.measureText('Master ').width; g.fillStyle = '#FFD7C4'; g.fillText('VTU', PAD + 52 + mw, PAD + 30);
  g.font = font(800, 10); const pw = g.measureText('RECEIPT').width + 22; rr(W - PAD - 18 - pw, PAD + 18, pw, 22, 11); g.fillStyle = 'rgba(255,255,255,.2)'; g.fill();
  g.fillStyle = '#fff'; g.textAlign = 'center'; g.fillText('RECEIPT', W - PAD - 18 - pw / 2, PAD + 29.5);
  // status circle
  const cx = W / 2, cy = PAD + 92;
  g.fillStyle = 'rgba(255,255,255,.12)'; g.beginPath(); g.arc(cx, cy, 46, 0, 7); g.fill();
  g.fillStyle = 'rgba(255,255,255,.22)'; g.beginPath(); g.arc(cx, cy, 38, 0, 7); g.fill();
  g.fillStyle = '#fff'; g.beginPath(); g.arc(cx, cy, 30, 0, 7); g.fill();
  g.strokeStyle = COL[0]; g.lineWidth = 5; g.lineCap = 'round'; g.lineJoin = 'round'; g.beginPath();
  if (t.status === 'success') { g.moveTo(cx - 11, cy + 1); g.lineTo(cx - 3, cy + 9); g.lineTo(cx + 12, cy - 8); g.stroke(); }
  else if (t.status === 'failed') { g.moveTo(cx - 9, cy - 9); g.lineTo(cx + 9, cy + 9); g.moveTo(cx + 9, cy - 9); g.lineTo(cx - 9, cy + 9); g.stroke(); }
  else if (t.status === 'pending') { g.lineWidth = 4; g.arc(cx, cy, 12, 0, 7); g.moveTo(cx, cy - 7); g.lineTo(cx, cy); g.lineTo(cx + 6, cy + 4); g.stroke(); }
  else { g.lineWidth = 4; g.arc(cx, cy, 11, -0.4, 4.4); g.stroke(); g.beginPath(); g.moveTo(cx + 13, cy - 11); g.lineTo(cx + 10, cy - 3); g.lineTo(cx + 3, cy - 7); g.stroke(); }
  g.fillStyle = '#fff'; g.textAlign = 'center';
  g.font = font(900, 30); g.fillText(head[0], cx, PAD + 160);
  g.font = font(600, 14.5); g.fillText(fit(head[1], W - PAD * 2 - 40, 600, 14.5), cx, PAD + 188);
  g.globalAlpha = 0.85; g.font = font(500, 11.5, true); g.fillText('Ref: ' + t.ref, cx, PAD + 208); g.globalAlpha = 1;
  // ---- ticket card with the watermark
  g.save(); g.shadowColor = 'rgba(16,24,40,.16)'; g.shadowBlur = 24; g.shadowOffsetY = 10; rr(TX, TY, TW, h, 18); g.fillStyle = '#fff'; g.fill(); g.restore();
  g.save(); rr(TX, TY, TW, h, 18); g.clip();
  g.translate(TX + TW / 2, TY + h / 2); g.rotate(-0.42); g.font = font(900, 22); g.fillStyle = 'rgba(79,43,217,.045)'; g.textAlign = 'center';
  for (let y = -h; y < h; y += 58) for (let x = -TW - 120 + (Math.round(y / 58) % 2) * 95; x < TW + 120; x += 190) g.fillText('mastervtu.com', x, y);
  g.restore();
  // icon + title + amount
  let y = TY + 24; const ix = TX + 22;
  if (logo) { g.save(); rr(ix, y, 56, 56, 14); g.clip(); g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(NET_STYLE[net].color.replace(/var\((--[\w-]+)\)/, '$1')).trim() || '#eee'; g.fillRect(ix, y, 56, 56); g.drawImage(logo, ix, y, 56, 56); g.restore(); }
  else { const sc = (SVC[t.service] || SVC.admin || {}).color || '#4F2BD9'; rr(ix, y, 56, 56, 14); g.fillStyle = sc; g.fill(); const emo = { electricity: '💡', cable: '📺', exam: '🎓', airtime: '📱', data: '📶', betting: '⚽', internet: '🌐', recharge: '🖨️', sms: '✉️', funding: '💳', withdrawal: '🏦', transfer: '💸', referral: '🎁', cashback: '🎁' }[t.service]; g.textAlign = 'center'; if (emo) { g.font = `28px ${FONT}`; g.fillText(emo, ix + 28, y + 30); } else { g.fillStyle = '#fff'; g.font = font(900, 22); g.fillText((t.title || '?').trim()[0].toUpperCase(), ix + 28, y + 29); } }
  g.textAlign = 'left'; g.fillStyle = '#4A5261'; g.fillText(fit(t.title || '', TW - 110, 700, 14), ix + 70, y + 16);
  g.fillStyle = t.status === 'failed' ? '#98A2B3' : credit ? '#079455' : '#0B0D12'; g.font = font(900, 27, true);
  const amt = `${credit ? '+' : '−'}${fmt2(t.total)}`; g.fillText(fit(amt, TW - 110, 900, 27, true), ix + 70, y + 42);
  if (t.status === 'failed') { const aw = g.measureText(amt).width; g.fillRect(ix + 70, y + 42, aw, 2); }
  y += 56 + 8;
  const box = (lines) => { y += 14; const bh = lines.length * 18 + 16; rr(TX + 18, y, TW - 36, bh, 10); g.fillStyle = '#F2F4F7'; g.fill(); g.fillStyle = '#4A5261'; g.font = font(500, 13); g.textAlign = 'left'; lines.forEach((l, i) => g.fillText(l, TX + 30, y + 17 + i * 18)); y += bh; };
  if (pendLines.length) box(pendLines);
  if (noteLines.length) box(noteLines);
  if (secretVals.length) {
    y += 14; const bh = 26 + secretVals.length * 30 + (t.secret.values.length > 5 ? 22 : 0);
    rr(TX + 18, y, TW - 36, bh, 12); g.fillStyle = '#F5F3FF'; g.fill(); g.strokeStyle = '#D9D0FF'; g.lineWidth = 1; g.stroke();
    g.fillStyle = '#5B34F0'; g.font = font(800, 11); g.textAlign = 'left'; g.fillText(String(t.secret.label).toUpperCase(), TX + 32, y + 16);
    secretVals.forEach((v, i) => { g.fillStyle = '#0B0D12'; g.fillText(fit(v, TW - 70, 800, 17, true), TX + 32, y + 42 + i * 30); });
    if (t.secret.values.length > 5) { g.fillStyle = '#667085'; g.font = font(600, 12); g.fillText(`+${t.secret.values.length - 5} more in the app`, TX + 32, y + 42 + secretVals.length * 30); }
    y += bh + 10;
  }
  // cut line
  y += 15; g.setLineDash([6, 5]); g.strokeStyle = '#D0D5DD'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(TX + 14, y); g.lineTo(TX + TW - 14, y); g.stroke(); g.setLineDash([]);
  g.fillStyle = '#EEF0F4'; g.beginPath(); g.arc(TX, y, 10, 0, 7); g.fill(); g.beginPath(); g.arc(TX + TW, y, 10, 0, 7); g.fill();
  y += 15;
  // rows
  allRows.forEach(([k, v], i) => {
    const ry = y + i * 38 + 19;
    g.textAlign = 'left'; g.fillStyle = '#667085'; g.font = font(600, 13.5); g.fillText(k, TX + 22, ry);
    const kw = g.measureText(k).width; const mono = k === 'Reference';
    g.textAlign = 'right'; g.fillStyle = '#0B0D12'; g.fillText(fit(String(v ?? ''), TW - 44 - kw - 20, 800, 13.5, mono), TX + TW - 22, ry);
    if (i < allRows.length - 1) { g.fillStyle = '#EAECF0'; g.fillRect(TX + 22, y + (i + 1) * 38, TW - 44, 1); }
  });
  y += allRows.length * 38 + 16;
  // footer
  g.fillStyle = '#EAECF0'; g.fillRect(TX + 22, y, TW - 44, 1);
  g.textAlign = 'center'; g.fillStyle = '#0B0D12'; g.font = font(800, 13.5); g.fillText(`Thank you for choosing ${CFG.brand || 'Master VTU'}`, W / 2, y + 22);
  g.fillStyle = '#5B34F0'; g.font = font(800, 13); g.fillText('mastervtu.com', W / 2, y + 42);
  const help = contactLine();
  g.fillStyle = '#667085'; g.font = font(500, 11.5); if (help) g.fillText(fit('Help: ' + help, TW - 40, 500, 11.5), W / 2, y + 60);
  // tiny line under the card
  g.fillStyle = '#98A2B3'; g.font = font(500, 10.5); g.fillText(`Generated ${fmtDate(new Date().toISOString())} · ${owner ? 'Electronic receipt' : 'Admin copy'}`, W / 2, H - PAD + 2);
  return new Promise((res, rej) => c.toBlob(b => (b ? res(b) : rej(new Error('your browser couldn’t make the picture'))), 'image/png'));
}

/** "Call/WhatsApp 0906… · Calls: 0901…" — merges phone and WhatsApp when they're the same number. */
function contactLine() {
  const s = CFG.support || {}, digits = v => String(v || '').replace(/\D/g, '').replace(/^0/, '234');
  const same = s.phone && s.whatsapp && digits(s.phone) === digits(s.whatsapp);
  return [same ? `Call/WhatsApp ${s.phone}` : s.phone, !same && s.whatsapp ? `WhatsApp +${s.whatsapp}` : '', s.phone2 ? `Calls: ${s.phone2}` : ''].filter(Boolean).join(' · ');
}

function txnRow(t, showUser = false) {
  TXN_CACHE.set(t.id, t);
  const credit = t.direction === 'credit';
  return `<button class="txn" data-txn="${esc(t.id)}">${svcIcon(t.service)}
    <span class="txn-main"><span class="txn-title">${esc(t.title)}</span><span class="txn-sub">${showUser ? esc(t.userName || '') + ' · ' : ''}${esc(timeAgo(t.createdAt))}</span></span>
    <span class="txn-end"><span class="txn-amt mono ${credit ? 'pos' : ''}" ${t.status === 'failed' ? 'style="text-decoration:line-through;opacity:.6"' : ''}>${credit ? '+' : '−'}${fmt(t.total)}</span>${t.status !== 'success' ? `<span class="pill ${esc(t.status)}">${esc(statusLabel(t.status))}</span>` : ''}</span></button>`;
}
function emptyState(icon, title, text, action = '') {
  return `<div class="empty"><div class="em-ic"><i class="fa-solid ${icon}"></i></div><h4>${esc(title)}</h4><p>${esc(text)}</p>${action}</div>`;
}

/* =====================================================================
   DASHBOARD
   ===================================================================== */
/** Labelled "Follow us" buttons for the social pages set in Admin → Settings → Support. Empty when none are set. */
const SOCIALS = [['waChannel', 'fa-whatsapp', 'WhatsApp channel', '#16A34A'], ['instagram', 'fa-instagram', 'Instagram', '#D6249F'], ['facebook', 'fa-facebook', 'Facebook', '#1877F2'], ['twitter', 'fa-x-twitter', 'X (Twitter)', 'var(--text)'], ['tiktok', 'fa-tiktok', 'TikTok', 'var(--text)']];
function followLinks(title = 'Follow us') {
  const s = CFG.support || {};
  const list = SOCIALS.filter(([k]) => /^https:\/\//.test(s[k] || ''));
  if (!list.length) return '';
  return `<div class="follow-us"><div class="follow-title">${esc(title)}</div><div class="follow-links">${list.map(([k, ic, label, c]) => `<a class="follow-link" href="${esc(s[k])}" target="_blank" rel="noopener" style="--c:${c}"><i class="fa-brands ${ic}"></i>${esc(label)}</a>`).join('')}</div></div>`;
}

/** About us: shown on the website (section #about) and inside the app (#app/about). */
function aboutContent() {
  return `
    <div class="about-copy reveal">
      <div class="kicker">About us</div>
      <h2>About ${brandHTML()}</h2>
      <p>${brandHTML()} is a Nigerian online platform for everyday digital payments. From one wallet you can buy data and airtime for MTN, Airtel, Glo and 9mobile, pay electricity and cable TV bills, get exam PINs, print recharge cards and even turn spare airtime into cash.</p>
      <p>We started ${brandHTML()} to make these payments cheaper, faster and less stressful for families, students and small businesses: fair prices, instant delivery day or night, and real people to talk to when you need help.</p>
      <p>Anyone can also earn with us: refer friends, earn cashback, or become an agent and resell to your own customers.</p>
      <div class="about-contact">
        ${CFG.support.whatsapp ? `<a class="btn btn-primary" href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Chat with us</a>` : ''}
        <a class="btn btn-soft" href="mailto:${esc(CFG.support.email)}"><i class="fa-solid fa-envelope"></i> ${esc(CFG.support.email)}</a>
      </div>
      ${CFG.support.address ? `<p class="faint" style="font-size:.85rem;margin-top:.9rem"><i class="fa-solid fa-location-dot"></i> ${esc(CFG.support.address)}</p>` : ''}
      ${CFG.support.cac ? `<p class="faint" style="font-size:.85rem;margin-top:.3rem"><i class="fa-solid fa-building-columns"></i> ${esc(CFG.brand)} is operated by ${esc(CFG.support.cac)}, registered with the Corporate Affairs Commission (CAC).</p>` : ''}
      <p class="faint" style="font-size:.85rem;margin-top:.3rem"><i class="fa-solid fa-lock"></i> Card and bank payments are processed securely by Paystack.</p>
      ${followLinks()}
    </div>
    <div class="about-values">
      <div class="card feat reveal"><i class="fa-solid fa-bullseye"></i><h4>Our mission</h4><p>Affordable, instant data, airtime and bill payments for every Nigerian, wherever they are.</p></div>
      <div class="card feat reveal"><i class="fa-solid fa-lock"></i><h4>Your money is safe</h4><p>Payments go through Paystack’s secure checkout, every purchase needs your PIN, and failed orders are refunded automatically.</p></div>
      <div class="card feat reveal"><i class="fa-solid fa-bolt"></i><h4>Fast, any time</h4><p>Orders are delivered in seconds, 24 hours a day, 7 days a week.</p></div>
      <div class="card feat reveal"><i class="fa-solid fa-headset"></i><h4>Real support</h4><p>Questions or problems? Message us on WhatsApp, call or email, and we’ll sort it out.</p></div>
    </div>
`;
}
function pageAbout() {
  $('#appMain').innerHTML = `<div class="card pad about-grid about-in-app">${aboutContent()}</div>`;
  $$('#appMain .reveal').forEach(el => el.classList.remove('reveal'));
}

/** Locked welcome gift: progress towards unlocking it by referring friends (dashboard and Refer page). */
function giftCard() {
  const g = me?.gift; if (!g?.locked) return '';
  const pct = Math.round(g.friends / Math.max(1, g.needed) * 100);
  return `<div class="card pad" style="border:1px solid color-mix(in srgb,#FF6A3D 35%,transparent)">
    <div style="display:flex;gap:.8rem;align-items:center"><span class="txn-ic" style="--c:#FF6A3D"><i class="fa-solid fa-gift"></i></span>
      <div style="flex:1;min-width:0"><strong>Your ${fmt(g.amount || CFG.fees.welcomeBonus)} welcome bonus is waiting 🎁</strong><div class="muted" style="font-size:.85rem">Unlock it by inviting ${g.needed} friends who each buy at least ${fmt(g.minSpend)} on ${brandHTML()}. It goes straight into your wallet.</div></div></div>
    <div class="hb-track" style="margin:.9rem 0 .5rem"><div class="hb-fill" style="width:${pct}%;--c:#FF6A3D"></div></div>
    <div style="display:flex;justify-content:space-between;align-items:center;gap:.6rem;font-size:.85rem"><span><strong>${g.friends}</strong> of ${g.needed} friends done</span>${location.hash.includes('referrals') ? '' : '<button class="btn btn-soft btn-sm" data-go="app/referrals"><i class="fa-solid fa-user-plus"></i> Invite friends</button>'}</div>
  </div>`;
}

let dashQuiet = false; // set by the refresh button: reload the dashboard without the loading screen
/** Moving "Become an agent" strip on the dashboard, for customers who aren't agents yet. */
function agentTicker() {
  const a = CFG.rewards?.enabled && CFG.rewards.agent;
  if (!a?.enabled) return '';
  const isAgent = me.tier === 'agent';
  const perks = [
    ...Object.entries(a.discounts || {}).filter(([, v]) => v > 0).map(([k, v]) => `${SVC_NAMES[k] || k}: ${pctTxt(v)} off`),
    ...(a.waiveElectricityFee ? ['Electricity: no service fee'] : []),
  ];
  // Agents see their own perks and where to share prices; everyone else is invited to upgrade.
  const items = isAgent
    ? ['You are an agent: you buy at agent prices', ...perks, 'Share your price list from My Business', 'Resell to your customers and keep the profit']
    : ['Become an agent and buy cheaper', ...perks, 'Resell to your customers and keep the profit', a.fee ? `One-off ${fmt(a.fee)} upgrade` : 'Free upgrade'];
  const run = items.map(t => `<span class="at-item"><i class="fa-solid fa-star"></i>${esc(t)}</span>`).join('');
  return `<button type="button" class="agent-ticker" data-go="${isAgent ? 'app/business' : 'app/earn?agent=1'}" aria-label="${esc(items.join('. '))}">
    <span class="at-badge"><i class="fa-solid fa-crown"></i><span class="at-btxt">Agent</span></span>
    <span class="at-view" aria-hidden="true"><span class="at-track">${run}${run}</span></span>
    <span class="at-go">${isAgent ? 'My Business' : 'Upgrade'} <i class="fa-solid fa-arrow-right"></i></span>
  </button>`;
}

/* ---------- Dashboard: "Today on Master VTU" slides (daily message, deals, awoof) ---------- */
function highlightsCard(list) {
  if (!Array.isArray(list) || !list.length) return '';
  const brand = esc(CFG.brand?.name || 'Master VTU');
  const slide = (h, i) => `<button type="button" class="hl-slide hl-${esc(h.kind)}" data-go="${esc(h.link)}" data-i="${i}">
      <span class="hl-ic" aria-hidden="true">${esc(h.icon || '📣')}</span>
      <span class="hl-main"><span class="hl-tag">${esc(h.tag || '')}</span><strong>${esc(h.title)}</strong><small>${esc(h.body || '')}</small></span>
      <span class="hl-cta">${esc(h.cta || 'Open')} <i class="fa-solid fa-arrow-right"></i></span></button>`;
  const dots = list.length > 1 ? `<span class="hl-dots">${list.map((_, i) => `<button type="button" class="hl-dot ${i ? '' : 'on'}" data-hl="${i}" aria-label="Show ${i + 1} of ${list.length}"></button>`).join('')}</span>` : '';
  return `<div class="hl-card" id="hlCard" aria-roledescription="carousel" aria-label="Today on ${brand}">
    <div class="hl-head"><span><i class="fa-solid fa-bullhorn"></i> Today on ${brand}</span>${dots}</div>
    <div class="hl-track" id="hlTrack">${list.map(slide).join('')}</div></div>`;
}
let hlTimer = null;
function bindHighlights() {
  clearInterval(hlTimer);
  const track = $('#hlTrack'); if (!track) return;
  const slides = [...track.children]; if (slides.length < 2) return;
  const dots = $$('#hlCard .hl-dot');
  const current = () => Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
  const go = i => track.scrollTo({ left: (i % slides.length) * track.clientWidth, behavior: 'smooth' });
  let paused = false;
  const restart = () => {
    clearInterval(hlTimer);
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    hlTimer = setInterval(() => { if (!$('#hlTrack')) return clearInterval(hlTimer); if (!paused && !document.hidden) go(current() + 1); }, 5000);
  };
  track.addEventListener('scroll', () => { const i = current(); dots.forEach((d, k) => d.classList.toggle('on', k === i)); }, { passive: true });
  dots.forEach(d => d.addEventListener('click', e => { e.stopPropagation(); go(Number(d.dataset.hl)); restart(); }));
  track.addEventListener('pointerdown', () => { paused = true; }, { passive: true });
  track.addEventListener('pointerup', () => { setTimeout(() => { paused = false; }, 4000); }, { passive: true });
  restart();
}

/* ---------- Dashboard: install the app (hidden inside the installed app, or for a week after "Not now") ---------- */
const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
function installBanner() {
  if (isInstalled()) return '';
  try { if (Number(localStorage.getItem('mt_install_hide') || 0) > Date.now()) return ''; } catch { /* private mode */ }
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  return `<div class="inst-card" id="instCard">
    <span class="inst-ic"><img src="/icons/icon-192.png" alt="" width="48" height="48"></span>
    <span class="inst-main"><strong>Get the ${esc(CFG.brand?.name || 'Master VTU')} app</strong><small>${ios ? 'Add it to your home screen: opens in one tap, full screen.' : 'One tap from your home screen. Faster, full screen, uses less data.'}</small></span>
    <span class="inst-acts"><button type="button" class="btn btn-primary btn-sm" data-install><i class="fa-solid fa-download"></i> ${ios ? 'Add' : 'Install'}</button><button type="button" class="inst-x" id="instHide" aria-label="Not now"><i class="fa-solid fa-xmark"></i></button></span>
  </div>`;
}
/* ---------- Dashboard: connect Telegram (until connected, or for 30 days after "Not now") ---------- */
function telegramBanner() {
  if (!CFG.telegramBot || me?.telegram) return '';
  try { if (Number(localStorage.getItem('mt_tg_hide') || 0) > Date.now()) return ''; } catch { /* private mode */ }
  return `<div class="inst-card" id="tgCard">
    <span class="inst-ic" style="width:48px;height:48px;border-radius:12px;flex-shrink:0;background:#229ED9;color:#fff;display:flex;align-items:center;justify-content:center;font-size:1.6rem"><i class="fa-brands fa-telegram"></i></span>
    <span class="inst-main"><strong>Use your wallet in Telegram</strong><small>Buy, send money and get alerts by chatting. Every payment still needs your PIN.</small></span>
    <span class="inst-acts"><button type="button" class="btn btn-primary btn-sm" id="tgCardGo"><i class="fa-brands fa-telegram"></i> Connect</button><button type="button" class="inst-x" id="tgCardHide" aria-label="Not now"><i class="fa-solid fa-xmark"></i></button></span>
  </div>`;
}
function bindTelegramBanner() {
  $('#tgCardGo')?.addEventListener('click', () => telegramFlow());
  $('#tgCardHide')?.addEventListener('click', () => { try { localStorage.setItem('mt_tg_hide', String(Date.now() + 30 * 86_400_000)); } catch { /* private mode */ } $('#tgCard')?.remove(); });
}
function bindInstallBanner() {
  $('#instHide')?.addEventListener('click', () => { try { localStorage.setItem('mt_install_hide', String(Date.now() + 7 * 86_400_000)); } catch { /* private mode */ } $('#instCard')?.remove(); });
}

/* ---------- Dashboard: first-day checklist (until the first purchase bonus is collected) ---------- */
function onboardingCard(o) {
  if (!o || pref.get('hideOnboard-' + me.id, false)) return '';
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const steps = [
    [o.installed || isInstalled(), 'Install the app', ios ? 'Add it to your home screen: opens in one tap, full screen.' : 'One tap from your home screen. Faster, full screen, uses less data.', 'install', ios ? 'Add' : 'Install'],
    [o.funded, 'Fund your wallet', me.bank?.status === 'active' ? `Transfer to your own account <span class="mono">${esc(me.bank.number)}</span> (${esc(String(me.bank.bank || '').replace(/\s+bank$/i, ''))}) or pay by card.` : 'By card or bank transfer. It lands in seconds.', 'app/fund', 'Fund now'],
    [o.bought, 'Make your first purchase', o.bonusOn && o.minSpend ? `Data, airtime or a bill of ${fmt(o.minSpend)} or more.` : 'Data, airtime or any bill, delivered in seconds.', 'app/data', 'Buy data'],
    ...(o.bonusOn ? [[o.bonus, `Get your ${fmt(o.bonusAmount)} bonus`, 'It lands in your wallet automatically after that purchase.', '', '']] : []),
  ];
  const done = steps.filter(s => s[0]).length;
  return `<div class="card pad onb" id="onbCard">
    <div class="card-head"><h3>🚀 Get started · ${done}/${steps.length}</h3><button type="button" class="btn btn-ghost btn-sm" id="onbHide">Hide</button></div>
    <div class="onb-bar"><span style="width:${Math.round(done / steps.length * 100)}%"></span></div>
    <ol class="onb-steps">${steps.map(([ok, t, sub, go, label], i) => `<li class="${ok ? 'ok' : ''}"><span class="onb-n">${ok ? '<i class="fa-solid fa-check"></i>' : i + 1}</span><span class="onb-t"><strong>${esc(t)}</strong><small>${sub}</small></span>${!ok && go ? `<button type="button" class="btn btn-primary btn-sm" ${go === 'install' ? 'data-install' : `data-go="${go}"`}>${esc(label)}</button>` : ''}</li>`).join('')}</ol>
  </div>`;
}

/* ---------- Dashboard: ask for a review after 5 successful purchases ---------- */
function reviewAskCard(ask) {
  if (!ask) return '';
  return `<div class="card pad rv-ask" id="rvAsk"><div class="rv-ask-top"><span class="rv-ask-ic">⭐</span><div><strong>Enjoying ${brandHTML()}?</strong><small>Tap a star to tell us how we’re doing.</small></div><button type="button" class="inst-x" id="rvLater" aria-label="Not now"><i class="fa-solid fa-xmark"></i></button></div>
    <div class="rv-stars" role="group" aria-label="Rate us">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-star="${n}" aria-label="${n} star${n > 1 ? 's' : ''}"><i class="fa-solid fa-star"></i></button>`).join('')}</div></div>`;
}
function reviewModal(rating) {
  const happy = rating >= 4;
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:#F59E0B"><i class="fa-solid fa-star"></i></span><div><h3>${happy ? 'Thank you! 🎉' : 'Sorry it wasn’t perfect'}</h3><p>${happy ? 'Would you share a sentence for other customers?' : 'Tell us what went wrong and we’ll fix it. Only our team sees this.'}</p></div></div>
    <form id="rvForm" novalidate>
      <div class="rv-stars big" id="rvStars">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-star="${n}" class="${n <= rating ? 'on' : ''}" aria-label="${n} stars"><i class="fa-solid fa-star"></i></button>`).join('')}</div>
      <div class="field"><textarea class="input" name="text" rows="3" maxlength="400" style="height:auto;padding:.7rem .9rem;resize:vertical" placeholder="${happy ? 'e.g. Fast delivery and the cheapest data I’ve found.' : 'What should we do better?'}"></textarea><div class="err"></div></div>
      <div id="rvPub">${happy ? `<div class="field"><input class="input" name="location" maxlength="60" placeholder="Your town (optional), e.g. Osogbo"></div>
      <label class="check"><input type="checkbox" name="publish" checked> Show my review on the website with my first name</label>` : ''}</div>
      <button class="btn btn-primary btn-block" type="submit" style="margin-top:.8rem">Send</button>
    </form>`);
  let r = rating;
  const form = box.querySelector('#rvForm');
  box.querySelector('#rvStars').addEventListener('click', e => { const b = e.target.closest('[data-star]'); if (!b) return; r = +b.dataset.star; box.querySelectorAll('#rvStars [data-star]').forEach(s => s.classList.toggle('on', +s.dataset.star <= r)); });
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    try {
      const res = await api('/reviews', { method: 'POST', body: { rating: r, text: form.elements.text.value, location: form.elements.location?.value || '', publish: r >= 4 && !!form.elements.publish?.checked } });
      closeModal(); $('#rvAsk')?.remove();
      toast(res.published ? 'Thank you! Your review will appear once it’s checked.' : 'Thank you for telling us. We’ll use it to do better.', 'success');
    } catch (err) { if (err.field && form.elements[err.field]) fieldError(form, err.field, err.message); else toast(err.message, 'error'); }
  });
}
function bindReviewAsk() {
  $('#rvAsk')?.addEventListener('click', e => {
    const s = e.target.closest('[data-star]'); if (s) return reviewModal(+s.dataset.star);
    if (e.target.closest('#rvLater')) { $('#rvAsk')?.remove(); api('/reviews/later', { method: 'POST' }).catch(() => {}); }
  });
  $('#onbHide')?.addEventListener('click', () => { pref.set('hideOnboard-' + me.id, true); $('#onbCard')?.remove(); });
}

/* ---------- Network delay notice (dashboard, data and airtime pages) ---------- */
let NET_STATUS = { at: 0, list: [] };
const netNotice = (list, service, net) => (list || []).filter(s => (!service || s.service === service) && (!net || s.network === net));
const netBarHTML = items => items.length ? `<div class="net-warn" role="status"><i class="fa-solid fa-triangle-exclamation"></i><span>${items.map(s => esc(s.text)).join('<br>')}</span></div>` : '';
async function loadNetStatus() {
  if (Date.now() - NET_STATUS.at < 60_000) return NET_STATUS.list;
  try { NET_STATUS = { at: Date.now(), list: (await api('/net-status')).status || [] }; } catch { /* keep the last one */ }
  return NET_STATUS.list;
}
function drawNetWarn(service, net) { const el = $('#netWarn'); if (el) el.innerHTML = netBarHTML(netNotice(NET_STATUS.list, service, net)); }

async function pageDashboard(_params, isStale) {
  const quiet = dashQuiet; dashQuiet = false;
  if (!quiet) $('#appMain').innerHTML = loadingView();
  let d;
  try { d = await api('/dashboard'); } catch (err) { if (quiet) { $('#dashRefresh')?.classList.remove('spinning'); toast(err.message || 'Could not refresh. Check your connection.', 'error'); return; } throw err; }
  if (isStale()) return;
  me = d.user; refreshChrome();
  setTimeout(seasonGreeting, 700);
  if (isInstalled() && d.onboarding && !d.onboarding.installed) markInstalled();
  setTimeout(() => autoPush().catch(() => {}), 2500);
  NET_STATUS = { at: Date.now(), list: d.netStatus || [] };
  const hidden = pref.get('hideBal', false);
  const max = Math.max(...d.chart.map(c => c.total), 1);
  const weekTotal = d.chart.reduce((s, c) => s + c.total, 0);
  const tileOf = k => `<button class="q-tile ${serviceOff(k) ? 'off' : ''}" data-go="${SVC[k].route}" style="--c:${SVC[k].color}"><i class="fa-solid ${SVC[k].icon}"></i>${esc(SVC[k].label)}${serviceOff(k) ? '<small class="off-tag">Paused</small>' : ''}</button>`;
  const quick = shownServices().flatMap(k => k === 'airtime' ? [k, 'bulk', 'gift'] : [k]).map(k => k === 'bulk' ? `<button class="q-tile" data-go="app/bulk" style="--c:#7C3AED"><i class="fa-solid fa-layer-group"></i>Bulk buy</button>` : k === 'gift' ? `<button class="q-tile" data-go="app/gift" style="--c:#E11D48"><i class="fa-solid fa-gift"></i>Gift by link</button>` : tileOf(k)).join('')
    + (CFG.sellAirtime?.enabled ? `<button class="q-tile" data-go="app/sell" style="--c:${SVC.sellairtime.color}"><i class="fa-solid fa-money-bill-transfer"></i>Sell airtime</button>` : '')
    + (showSavings() ? `<button class="q-tile" data-go="app/savings" style="--c:${SVC.savings.color}"><i class="fa-solid fa-chart-line"></i>Invest</button>` : '')
    + '<button class="q-tile" data-go="app/business" style="--c:#0EA5E9"><i class="fa-solid fa-store"></i>My Business</button>'
    + (CFG.stores ? '<button class="q-tile" data-go="app/store" style="--c:#0E9F6E"><i class="fa-solid fa-shop"></i>Own a VTU website</button>' : '')
    + '<button class="q-tile" data-go="app/paylinks" style="--c:#4F2BD9"><i class="fa-solid fa-link"></i>Pay links</button>'
    + '<button class="q-tile" data-go="app/referrals" style="--c:#FF6A3D"><i class="fa-solid fa-user-group"></i>Refer</button>'
    + '<button class="q-tile" data-go="app/send?tab=request" style="--c:#4F2BD9"><i class="fa-solid fa-file-invoice-dollar"></i>Request</button>'
    + '';
  const again = [], seenAgain = new Set();
  for (const t of d.recent) {
    if (t.again && t.status === 'success' && t.direction !== 'credit' && !seenAgain.has(t.again) && again.length < 4) { seenAgain.add(t.again); again.push(t); }
  }
  $('#appMain').innerHTML = `
    ${needPinBanner()}
    ${agentTicker()}
    <div class="dash">
      <div class="dash-left">
        <div class="hello"><h1 title="${esc(me.name)}">Hello <span>${esc(firstName(me.name))}</span>!</h1><p>What would you like to pay for today?</p></div>
        ${onboardingCard(d.onboarding) ? '' : (installBanner() || telegramBanner())}
        ${netBarHTML(d.netStatus || [])}
        ${onboardingCard(d.onboarding)}
        <div class="wstack">
          <button class="wback" data-go="app/earn" title="Rewards and points">
            <span class="wb-ic"><i class="fa-solid fa-coins"></i></span>
            <span class="wb-txt">${hidden ? '••' : `${(me.points || 0).toLocaleString()} point${me.points === 1 ? '' : 's'}`}${me.rewards ? ` · ${hidden ? '₦ ••' : fmt2(me.rewards)} rewards` : ''}</span>
          </button>
          <div class="wallet wcard">
            <div class="w-top"><span class="wc-logo"><i class="fa-solid fa-bolt"></i></span><span class="w-top-r"><span class="pill" style="background:rgba(255,255,255,.18);color:#fff">${me.role === 'admin' ? 'Admin' : me.tier === 'agent' ? 'Agent' : 'Personal'}</span><button type="button" class="w-refresh" id="dashRefresh" aria-label="Refresh balance" title="Refresh balance"><i class="fa-solid fa-arrows-rotate"></i></button></span></div>
            <div class="w-lbl">Balance <button id="eyeBtn" aria-label="${hidden ? 'Show' : 'Hide'} balance"><i class="fa-solid ${hidden ? 'fa-eye-slash' : 'fa-eye'}"></i></button></div>
            <div class="w-amt">${hidden ? '₦ ••••••' : fmt2(me.wallet)}</div>
            ${me.gift?.locked ? `<button class="w-gift" data-go="app/referrals" title="Not part of your spendable balance yet. Invite friends to unlock it."><i class="fa-solid fa-gift"></i><span>Welcome bonus <strong class="mono">${hidden ? '₦ ••••' : fmt2(me.gift.amount || CFG.fees.welcomeBonus)}</strong></span><span class="w-gift-tag"><i class="fa-solid fa-lock"></i> ${me.gift.friends}/${me.gift.needed} friends</span></button>` : ''}
            <div class="w-who"><strong>${esc(me.name)}</strong>${me.bank?.status === 'active' ? `<button type="button" class="w-bank" data-copy="${esc(me.bank.number)}" title="Your own ${esc(me.bank.bank || 'bank')} account: transfer to it from any bank app and your wallet is funded automatically."><i class="fa-solid fa-building-columns"></i><span>${esc(String(me.bank.bank || 'Bank').replace(/\s+bank$/i, ''))}</span><span class="mono">${esc(me.bank.number)}</span><i class="fa-regular fa-copy"></i></button>` : ''}</div>
          </div>
          <button class="wfund" data-go="app/fund"><span><i class="fa-solid fa-plus"></i></span>Fund wallet</button>
        </div>
        <div class="card acts4">
          <button class="act" data-go="app/send"><span class="act-ic"><i class="fa-solid fa-arrow-up" style="transform:rotate(45deg)"></i></span>Send</button>
          <button class="act" data-go="app/withdraw"><span class="act-ic"><i class="fa-solid fa-building-columns"></i></span>Withdraw</button>
          <button class="act" id="payAct"><span class="act-ic"><i class="fa-solid fa-file-invoice"></i></span>Bills</button>
          <button class="act" data-go="app/services"><span class="act-ic"><i class="fa-solid fa-ellipsis"></i></span>More</button>
        </div>
        <div class="card quick-card"><div class="card-head"><h3>Services</h3><button class="btn btn-ghost btn-sm" data-go="app/services">View all</button></div><div class="quick">${quick}</div></div>
        ${reviewAskCard(d.askReview)}
        ${highlightsCard(d.highlights)}
        ${checkinCard(d.checkin)}
        ${giftCard()}
        ${again.length ? `<div class="card pad-sm"><div class="card-head" style="padding:.3rem .5rem 0;margin-bottom:.6rem"><h3>Buy again</h3><span class="faint" style="font-size:.8rem">One tap to repeat</span></div>
          <div class="again-row">${again.map(t => `<button class="again" data-go="${esc(t.again)}">${svcIcon(t.service, 'txn-ic xs')}<span>${esc(t.title)}</span><i class="fa-solid fa-rotate-right"></i></button>`).join('')}</div></div>` : ''}
        <div class="card pad">
          <div class="card-head"><h3>Spending · last 7 days</h3><span class="mono muted" style="font-size:.85rem">${fmt(weekTotal)}</span></div>
          <div class="chart">${d.chart.map((c, i) => `<div class="col ${i === 6 ? 'today' : ''}"><div class="bar ${c.total ? '' : 'zero'}" style="height:${c.total ? Math.max(6, c.total / max * 100) : 3}%" data-v="${fmt(c.total)}"></div><span class="lbl">${new Date(c.date).toLocaleDateString('en-NG', { weekday: 'short' })}</span></div>`).join('')}</div>
        </div>
      </div>
      <div class="dash-right">
        <div class="stats">
          <div class="card stat" style="--c:var(--danger)"><div class="st-lbl"><i class="fa-solid fa-arrow-up"></i>Spent this month</div><div class="st-val">${fmt(d.monthSpent)}</div></div>
          <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-receipt"></i>Orders this month</div><div class="st-val">${d.monthOrders}</div></div>
          <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-arrow-down"></i>Total funded</div><div class="st-val">${fmt(d.totalFunded)}</div></div>
        </div>
        ${d.monthByService?.length ? `<div class="card pad spend-card"><div class="card-head"><h3>This month</h3><span class="mono muted" style="font-size:.85rem">${fmt(d.monthSpent)}</span></div>
          ${d.monthByService.map(s => { const top = d.monthByService[0].total || 1; return `<div class="sp-row">${svcIcon(s.service, 'txn-ic xs')}<span class="sp-name">${esc(SVC[s.service]?.label || s.service)}<small>${s.orders} order${s.orders === 1 ? '' : 's'}</small></span><span class="sp-bar"><i style="width:${Math.max(4, s.total / top * 100)}%;background:${SVC[s.service]?.color || 'var(--brand)'}"></i></span><b class="mono">${fmt(s.total)}</b></div>`; }).join('')}
          ${d.monthSaved > 0 ? `<div class="sp-saved"><i class="fa-solid fa-piggy-bank"></i><span>You saved <b>${fmt2(d.monthSaved)}</b> with ${esc(CFG.brand || 'Master VTU')} this month</span></div>` : ''}</div>` : ''}
        <div class="card pad-sm">
          <div class="card-head" style="padding:.3rem .5rem 0"><h3>Recent activity</h3>${d.recent.length ? '<button class="btn btn-ghost btn-sm" data-go="app/history">View all</button>' : ''}</div>
          <div class="txn-list">${d.recent.length ? d.recent.map(t => txnRow(t)).join('') : emptyState('fa-receipt', 'No transactions yet', 'Your purchases and top-ups will show up here.', '<button class="btn btn-primary btn-sm" data-go="app/data">Buy data</button>')}</div>
        </div>
        ${CFG.sellAirtime?.enabled ? `<button class="card pad dash-sell" data-go="app/sell">
          <span class="txn-ic" style="--c:${SVC.sellairtime.color}"><i class="fa-solid fa-money-bill-transfer"></i></span>
          <span class="ds-txt"><strong>Turn airtime into cash</strong><span class="muted">Get up to ${Math.round(CFG.sellAirtime.bestRate * 100)}% back, paid to your wallet or bank account.</span></span>
          <i class="fa-solid fa-chevron-right faint"></i></button>` : ''}
        ${CFG.rewards?.enabled ? `<button class="card pad dash-sell dash-rewards" data-go="app/earn">
          <span class="txn-ic" style="--c:var(--success)"><i class="fa-solid fa-coins"></i></span>
          <span class="ds-txt"><strong>${me.rewards ? `Rewards: ${fmt2(me.rewards)}` : me.tier === 'agent' ? 'Agent prices are on' : 'Earn cashback on every purchase'}</strong><span class="muted">${me.rewards ? 'Move it to your wallet any time.' : me.tier === 'agent' ? 'Earn more by referring friends.' : 'Or become an agent and buy cheaper.'}</span></span>
          <i class="fa-solid fa-chevron-right faint"></i></button>` : ''}
        ${showSavings() ? `<button class="card pad dash-sell dash-savings" data-go="app/savings">
          <span class="txn-ic" style="--c:${SVC.savings.color}"><i class="fa-solid fa-piggy-bank"></i></span>
          <span class="ds-txt"><strong>${d.savings?.saved ? `Invested ${fmt(d.savings.saved)} · +${fmt(d.savings.pendingProfit)} profit coming` : 'Invest & Earn'}</strong><span class="muted">${d.savings?.saved ? 'Tap to see your investment dashboard.' : `Invest for a fixed period and earn up to ${Math.round(CFG.savings.bestRate * 1000) / 10}% profit.`}</span></span>
          <i class="fa-solid fa-chevron-right faint"></i></button>` : ''}
        <div class="card pad" style="background:linear-gradient(135deg,var(--accent-50),var(--surface)); border-color:color-mix(in srgb, var(--accent) 22%, transparent)">
          <div style="display:flex; gap:1rem; align-items:center;"><span class="txn-ic" style="--c:var(--accent)"><i class="fa-solid fa-gift"></i></span><div style="flex:1"><strong>Invite friends, earn ${fmt(CFG.fees.referralBonus)}</strong><div class="muted" style="font-size:.84rem">For every friend who joins with your code and buys ${fmt(CFG.fees.referralMinSpend)} or more.</div></div></div>
          <div class="ref-code" style="margin-top:1rem"><code>${esc(me.referralCode)}</code><button class="btn btn-sm btn-soft" data-copy="${esc(me.referralCode)}"><i class="fa-regular fa-copy"></i> Copy</button></div>
        </div>
      </div>
    </div>`;
  $('#payAct').addEventListener('click', () => openModal(`<h3 style="margin-top:0">Which bill do you want to pay?</h3><div class="quick pay-quick">${quick}</div><button class="btn btn-ghost btn-block" data-go="app/services" style="margin-top:.6rem">See all services</button>`));
  $('#eyeBtn').addEventListener('click', () => { pref.set('hideBal', !pref.get('hideBal', false)); refreshChrome(); render(); });
  $('#dashRefresh').addEventListener('click', e => {
    const b = e.currentTarget; if (b.classList.contains('spinning')) return;
    b.classList.add('spinning'); b.setAttribute('aria-busy', 'true');
    const before = me.wallet;
    // Keep the spin visible for a moment even when the server answers instantly.
    setTimeout(async () => { dashQuiet = true; await render(); if (location.hash === '#app' || location.hash === '#app/') toast(me.wallet !== before ? 'Balance updated' : 'You are up to date'); }, 600);
  });
  $$('[data-loan]').forEach(b => b.addEventListener('click', loanModal));
  bindHighlights();
  bindInstallBanner(); bindTelegramBanner(); bindReviewAsk();
}

/** Loans: customers see a simple message. The rules and amounts are private (admins see them in Customers). */
async function loanModal() {
  let l;
  try { l = (await api('/loan')).loan; } catch (err) { return toast(err.message, 'error'); }
  openModal(`
    <div class="loan-sheet">
      <span class="loan-ic"><i class="fa-solid fa-hand-holding-dollar"></i></span>
      <h3>${l.eligible ? 'Good news!' : 'Data & airtime loans'}</h3>
      ${l.eligible
        ? '<p>Your account is in good standing for a data or airtime loan. <strong>Loan requests are opening soon.</strong></p><p class="muted">Keep using Master VTU and check back later.</p>'
        : '<p>Loans are given to <strong>trusted and verified customers</strong>. You can become eligible after <strong>3 months of consistent use</strong>, buying on Master VTU every month.</p><p class="muted">Keep using the app and check back later.</p>'}
      <button class="btn btn-primary btn-lg btn-block" data-close style="margin-top:1rem">Got it, I’ll check back later</button>
    </div>`);
}
/** All services: search, category chips and compact animated icon tiles, so nothing needs long scrolling. */
function pageServices() {
  const on = k => shownServices().includes(k);
  const svc = k => on(k) && { go: SVC[k].route, icon: SVC[k].icon, color: SVC[k].color, label: SVC[k].label };
  const groups = STORE()
    ? [['all', 'Services', 'fa-border-all', shownServices().map(svc)]]
    : [
      ['phone', 'Phone & internet', 'fa-mobile-screen-button', ['data', 'airtime', 'internet', 'recharge', 'otp', 'sms'].map(svc)],
      ['bills', 'Bills', 'fa-file-invoice', ['electricity', 'cable', 'exam', 'betting'].map(svc)],
      ['fun', 'Games & digital', 'fa-gamepad', ['games', 'giftcards', 'accounts', 'boost'].map(svc)],
      ['money', 'Money', 'fa-wallet', [
        { go: 'app/send', icon: 'fa-paper-plane', color: SVC.transfer.color, label: 'Send money' },
        { go: 'app/withdraw', icon: 'fa-building-columns', color: SVC.withdrawal.color, label: 'Withdraw' },
        { go: 'app/paylinks', icon: 'fa-link', color: '#4F2BD9', label: 'Payment links' },
        { go: 'app/gift', icon: 'fa-gift', color: '#E11D48', label: 'Gift by link' },
        CFG.sellAirtime?.enabled && { go: 'app/sell', icon: 'fa-money-bill-transfer', color: SVC.sellairtime.color, label: 'Airtime to cash' },
        showSavings() && { go: 'app/savings', icon: 'fa-piggy-bank', color: SVC.savings.color, label: 'Invest & Earn' }]],
      ['earn', 'Earn', 'fa-coins', [
        { go: 'app/referrals', icon: 'fa-user-group', color: '#FF6A3D', label: 'Refer & earn' },
        CFG.stores && { go: 'app/store', icon: 'fa-shop', color: '#0E9F6E', label: 'Own a VTU website' },
        !PLAY_APP && { loan: true, icon: 'fa-hand-holding-dollar', color: '#0E9F6E', label: 'Borrow' }]],
    ];
  const shown = groups.map(([id, title, icon, items]) => [id, title, icon, items.filter(Boolean)]).filter(g => g[3].length);
  let n = 0;
  const tile = t => `<button type="button" class="sv-tile" ${t.loan ? 'data-loan' : `data-go="${t.go}"`} data-name="${esc(t.label.toLowerCase())}" style="--c:${t.color};--d:${Math.min(n++, 24) * 28}ms">
      <span class="sv-ic"><i class="fa-solid ${t.icon}"></i></span><span class="sv-lbl">${esc(t.label)}</span></button>`;
  $('#appMain').innerHTML = `
    <div class="sv-page">
      <div class="page-head"><div><h1>All services</h1><p>Everything you can do, in one place.</p></div></div>
      <div class="sv-top">
        <label class="sv-search"><i class="fa-solid fa-magnifying-glass"></i><input type="search" id="svSearch" placeholder="Search, e.g. DStv, JAMB, gift card" autocomplete="off" enterkeyhint="search"></label>
        ${shown.length > 1 ? `<div class="sv-chips" role="tablist">${shown.map(([id, title, icon]) => `<button type="button" class="sv-chip" data-jump="${id}"><i class="fa-solid ${icon}"></i>${esc(title)}</button>`).join('')}</div>` : ''}
      </div>
      ${shown.map(([id, title, , items]) => `<section class="sv-sec" id="sv-${id}"><h2 class="sv-h">${esc(title)}<small>${items.length}</small></h2><div class="sv-grid">${items.map(tile).join('')}</div></section>`).join('')}
      <div class="sv-none" id="svNone" hidden><i class="fa-regular fa-face-frown"></i><p>No service matches that. Try another word.</p></div>
    </div>`;
  $$('[data-loan]').forEach(b => b.addEventListener('click', loanModal));
  // Extra words people search for, so "DStv" finds Cable TV and "JAMB" finds Exam PINs.
  const alias = { 'cable tv': 'dstv gotv startimes tv', 'exam pins': 'waec neco jamb nabteb result', electricity: 'nepa light token ikedc ekedc meter', internet: 'smile spectranet wifi', 'fund betting': 'bet9ja sportybet 1xbet bet', 'game top-up': 'pubg free fire cod uc diamonds', 'gift cards': 'itunes amazon steam google play', 'virtual numbers': 'otp whatsapp verification sms', 'social boost': 'instagram tiktok followers likes', 'airtime to cash': 'sell airtime convert', 'print recharge card': 'pin epin voucher', data: 'mtn airtel glo 9mobile bundle sme' };
  const q = $('#svSearch');
  q.addEventListener('input', () => {
    const v = q.value.trim().toLowerCase(); let any = false;
    $$('.sv-sec').forEach(sec => {
      let hits = 0;
      sec.querySelectorAll('.sv-tile').forEach(t => { const nm = t.dataset.name; const ok = !v || nm.includes(v) || (alias[nm] || '').includes(v); t.hidden = !ok; if (ok) hits++; });
      sec.hidden = !hits; any ||= hits > 0;
    });
    $('#svNone').hidden = any;
    $('.sv-chips')?.toggleAttribute('hidden', !!v);
    $('.sv-page').classList.toggle('searching', !!v);
  });
  const mark = id => { const box = $('.sv-chips'); if (!box) return; $$('.sv-chip').forEach(x => x.classList.toggle('on', x.dataset.jump === id)); const c = box.querySelector(`[data-jump="${id}"]`); if (c) box.scrollTo({ left: c.offsetLeft - (box.clientWidth - c.offsetWidth) / 2, behavior: 'smooth' }); };
  // Light up the chip of the section on screen as the customer scrolls.
  if ('IntersectionObserver' in window && $('.sv-chips')) {
    const io = new IntersectionObserver(es => { if (Date.now() < (io.hold || 0)) return; const e = es.filter(x => x.isIntersecting).sort((x, y) => x.boundingClientRect.top - y.boundingClientRect.top)[0]; if (e) mark(e.target.id.slice(3)); }, { rootMargin: '-45% 0px -50% 0px' });
    $$('.sv-sec').forEach(s => io.observe(s));
    window.addEventListener('hashchange', () => io.disconnect(), { once: true });
    $$('[data-jump]').forEach(c => c.addEventListener('click', () => { io.hold = Date.now() + 900; }));
  }
  $$('[data-jump]').forEach(c => c.addEventListener('click', () => {
    mark(c.dataset.jump);
    const sec = $('#sv-' + c.dataset.jump); const top = $('.sv-top');
    window.scrollTo({ top: sec.getBoundingClientRect().top + scrollY - (top?.offsetHeight || 0) - 70, behavior: 'smooth' });
    sec.classList.remove('flash'); void sec.offsetWidth; sec.classList.add('flash');
  }));
}

/* =====================================================================
   DATA & AIRTIME
   ===================================================================== */
function phoneField(value) {
  return `<div class="field"><label>Phone number</label>
    <div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input mono" name="phone" data-digits maxlength="13" inputmode="numeric" placeholder="08012345678" value="${esc(value)}" autocomplete="tel">
    <span class="trail"><button type="button" class="btn btn-ghost btn-sm" data-self>My number</button></span></div>
    <div class="hint" id="netHint"></div><div class="err"></div></div>`;
}
function bindPhone(form, st, onNet) {
  const input = form.elements.phone;
  const update = () => {
    const v = normalizePhone(input.value); const det = detectNetwork(v);
    const hint = $('#netHint');
    if (det && !st.netManual && det !== st.net) { st.net = det; onNet(); }
    if (!det) { hint.innerHTML = v.length >= 4 ? '<span style="color:var(--warn)"><i class="fa-solid fa-circle-question"></i> Couldn’t detect network — select it below.</span>' : ''; return; }
    hint.innerHTML = det === st.net
      ? `<span style="color:var(--success)"><i class="fa-solid fa-circle-check"></i> ${esc(det)} number detected</span>`
      : `<span style="color:var(--warn)"><i class="fa-solid fa-triangle-exclamation"></i> This looks like a ${esc(det)} number, but ${esc(st.net)} is selected.</span>`;
  };
  input.addEventListener('input', update);
  $('[data-self]', form).addEventListener('click', () => { input.value = me.phone; st.netManual = false; update(); input.dispatchEvent(new Event('change')); });
  update();
  return update;
}
function netOptions(st) { return NET_KEYS.map(n => `<button type="button" class="opt ${st.net === n ? 'active' : ''}" data-net="${esc(n)}">${netLogo(n)}<span>${esc(n)}</span></button>`).join(''); }

/* Data plan tabs (HOT · Daily · Weekly · Monthly · Long-term · Night · Social): sorted by how long a plan lasts. */
const planDays = p => { const m = /(\d+)\s*(day|week|month|year)/i.exec(String(p.validity || '') + ' ' + planName(p)); if (!m) return 30; const n = +m[1], u = m[2].toLowerCase(); return u === 'week' ? n * 7 : u === 'month' ? n * 30 : u === 'year' ? n * 365 : n; };
const isNight = p => /night/i.test(planName(p) + ' ' + p.size);
const isSocial = p => /social|youtube|tiktok|whatsapp|instagram|facebook|\bfb\b|\big\b|twitter|opera|always-?on|alwavs-?on/i.test(planName(p) + ' ' + p.size);
const DATA_TABS = [
  ['hot', 'HOT'], ['daily', 'Daily', p => planDays(p) <= 3], ['weekly', 'Weekly', p => planDays(p) > 3 && planDays(p) <= 14],
  ['monthly', 'Monthly', p => planDays(p) > 14 && planDays(p) <= 45], ['long', 'Long-term', p => planDays(p) > 45],
  ['night', 'Night', isNight], ['social', 'Social', isSocial], ['awoof', 'Awoof', p => p.type === 'Awoof'],
];
/** HOT: today's deals, the best ₦/GB plans, then the cheapest monthly plan for popular sizes. Up to 10. */
function hotPlans(plans) {
  const out = [], add = p => { if (p && !out.includes(p) && !isNight(p) && !isSocial(p)) out.push(p); };
  const deals = liveDeals('data');
  plans.filter(p => deals.some(d => d.planId === p.id)).forEach(add);
  const best = bestValueIds(); plans.filter(p => best.has(p.id)).forEach(add);
  for (const g of [1, 2, 5, 10, 3, 20]) add(plans.filter(p => Math.abs(sizeGB(p.size) - g) < 0.05 && planDays(p) >= 28 && planDays(p) <= 31).sort((a, b) => a.price - b.price)[0]);
  return out.slice(0, 10);
}
/** "Instant discount" cards above the tabs: today's data deals for this network, and the customer's points. */

/** A plan or a two-bundle combo ("combo:<plan id>") by id. */
const findPlan = id => CAT.plans.find(p => p.id === id) || (CAT.combos || []).find(c => c.id === id) || null;
/** This network's plans for the Buy data page, with the "10GB (5GB × 2)" combos among them. */
function withCombos(net) {
  const combos = (CAT.combos || []).filter(c => c.network === net);
  return [...activePlans(net), ...combos].sort((a, b) => CAT.planTypes.indexOf(a.type) - CAT.planTypes.indexOf(b.type) || a.price - b.price);
}
/** "Same 10GB for 30 days: ₦4,500" before paying for a dearer plan. Resolves with the plan to buy, or null (closed). */
function cheaperOffer(p, alt) {
  return new Promise(res => {
    let done = false;
    const what = alt.combo ? `${alt.size} (${alt.combo.each} × 2) · ${alt.type}` : `${planName(alt)} · ${alt.type}`;
    const box = openModal(`<h3>Cheaper option</h3>
      <p class="m-sub">The same ${esc(p.size)} for ${esc(p.validity)} costs <strong>${fmt2(alt.price)}</strong> as <strong>${esc(what)}</strong>, instead of ${fmt2(p.price)}. You save ${fmt2(p.price - alt.price)}.${alt.combo ? ' It is sent as two bundles that both last the same time.' : ''}</p>
      <div class="row2"><button class="btn btn-outline" id="chKeep">Keep ${fmt2(p.price)}</button><button class="btn btn-primary" id="chSwitch">Switch to ${fmt2(alt.price)}</button></div>`,
      { onClose: () => { if (!done) res(null); } });
    $('#chKeep', box).addEventListener('click', () => { done = true; closeModal(); res(p); });
    $('#chSwitch', box).addEventListener('click', () => { done = true; closeModal(); res(alt); });
  });
}

function pageData(params) {
  const pNet = params.get('net');
  const pPlan = findPlan(params.get('plan'));
  const st = pPlan
    ? { net: pPlan.network, netManual: true, type: pPlan.type, plan: pPlan }
    : { net: NET_STYLE[pNet] ? pNet : 'MTN', netManual: !!NET_STYLE[pNet], type: null, plan: null };
  st.tab = DATA_TABS.some(([k]) => k === params.get('tab')) ? params.get('tab') : 'hot'; st.type = pPlan ? pPlan.type : 'All';
  const best = bestValueIds();
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Buy data</h1><p>Affordable bundles for every network, delivered instantly.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Who’s it for?</div>
        ${phoneField(params.get('phone') || '')}
        ${benefChips('phone')}
        <div class="step-label"><span>2</span>Network</div>
        <div class="net-row" id="netRow"></div>
        <div id="netWarn"></div>
        <div class="step-label"><span>3</span>Choose a plan</div>
        <div class="dtabs" id="tabRow" role="tablist"></div>
        <div class="chips type-chips" id="typeSeg"></div>
        <div class="plan-grid plan-grid2" id="planGrid"></div>
        <label class="check"><input type="checkbox" name="save"> Save this number as a beneficiary</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn" disabled>Select a plan</button>
      </form>
      <aside class="sticky-side">
        <div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div>
        <div class="card tip-card"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>Good to know</h4><ul>
          <li><i class="fa-solid fa-check"></i>SME & Corporate data roll over when you renew before expiry.</li>
          <li><i class="fa-solid fa-check"></i>Check your data balance with *323# on most networks.</li>
          <li><i class="fa-solid fa-check"></i>Data is delivered to the number entered — double-check it.</li>
          <li><i class="fa-solid fa-triangle-exclamation" style="color:var(--warn)"></i>Owe your network borrowed airtime or data? Pay it back first — the network may take your new data to clear the debt.</li></ul></div>
      </aside>
    </div>`;
  const form = $('#svcForm');
  const drawSummary = () => {
    $('#sum').innerHTML = `<div class="kv"><div><span>Network</span><strong>${esc(st.net)}</strong></div><div><span>Phone</span><strong class="mono">${esc(form.elements.phone.value || '—')}</strong></div><div><span>Plan</span><strong>${st.plan ? esc(planName(st.plan) + ' · ' + st.plan.type) : '—'}</strong></div><div><span>Validity</span><strong>${st.plan ? esc(st.plan.validity) : '—'}</strong></div></div>
      <div class="total-row"><span>Total</span><strong>${fmt2(st.plan?.price || 0)}</strong></div>`;
    if (st.plan) $('#sum').insertAdjacentHTML('beforeend', `<button type="button" class="btn btn-ghost btn-sm btn-block" id="alertBtn" style="margin-top:.6rem"><i class="fa-regular fa-bell"></i> Tell me when it’s cheaper</button>`);
    const btn = $('#payBtn'); btn.disabled = false; /* pressing it without a plan points to the plans */ btn.innerHTML = st.plan ? `Continue · ${fmt2(st.plan.price)}` : 'Select a plan';
  };
  $('#sum').addEventListener('click', e => { if (e.target.closest('#alertBtn') && st.plan) priceAlertModal(st.plan); });
  const drawPlans = () => {
    $('#netRow').innerHTML = netOptions(st);
    drawNetWarn('data', st.net);
    const plans = withCombos(st.net);
    // Tabs that have plans on this network (HOT always first).
    const tabs = DATA_TABS.filter(([k, , fn]) => k === 'hot' ? plans.length : plans.some(fn));
    if (!tabs.some(([k]) => k === st.tab)) st.tab = tabs[0]?.[0] || 'hot';
    $('#tabRow').innerHTML = tabs.map(([k, label]) => `<button type="button" role="tab" data-tab="${k}" class="${k === st.tab ? 'active' : ''}" aria-selected="${k === st.tab}">${label}</button>`).join('');
    const tabFn = DATA_TABS.find(([k]) => k === st.tab)?.[2];
    const inTab = st.tab === 'hot' ? hotPlans(plans) : plans.filter(tabFn);
    const types = CAT.planTypes.filter(t => inTab.some(p => p.type === t));
    if (st.type !== 'All' && !types.includes(st.type)) st.type = 'All';
    $('#typeSeg').innerHTML = types.length > 1 ? ['All', ...types].map(t => `<button type="button" class="chip ${t === st.type ? 'active' : ''}" data-type="${esc(t)}">${esc(t)}</button>`).join('') : '';
    const list = inTab.filter(p => st.type === 'All' || p.type === st.type);
    if (st.plan && st.plan.network !== st.net) st.plan = null;
    $('#planGrid').innerHTML = list.length
      ? list.map(p => { const dl = liveDeals('data').find(x => x.planId === p.id); const g = perGB(p);
          return `<button type="button" class="plan plan2 ${st.plan?.id === p.id ? 'active' : ''}" data-plan="${esc(p.id)}">${dl ? '<span class="p-badge deal-badge"><i class="fa-solid fa-fire"></i> Deal</span>' : best.has(p.id) ? '<span class="p-badge">Best value</span>' : ''}<div class="p-size">${esc(planName(p))}</div>${p.combo ? `<div class="p-combo">${esc(p.combo.each)} × 2</div>` : ''}<div class="p-val">${esc(p.validity)} · <span class="p-type">${esc(p.type)}</span></div><div class="p-price">${dl && dl.price === p.price ? `<s class="faint" style="font-weight:600">${fmt(p.price)}</s> ${fmt(dl.dealPrice)}` : fmt(p.price)}</div>${Number.isFinite(g) ? `<div class="p-gb mono">${fmt(Math.round(g))}/GB</div>` : ''}</button>`; }).join('')
      : `<div style="grid-column:1/-1">${emptyState('fa-wifi', 'No plans here', `There are no ${esc(st.net)} plans in this group right now.`)}</div>`;
    drawSummary();
  };
  $('#netRow').addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; st.netManual = true; drawPlans(); updatePhone(); });
  $('#typeSeg').addEventListener('click', e => { const b = e.target.closest('[data-type]'); if (!b) return; st.type = b.dataset.type; drawPlans(); });
  $('#tabRow').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (!b) return; st.tab = b.dataset.tab; st.type = 'All'; drawPlans(); });
  // Tapping a plan goes straight to payment (no scrolling down to Continue). If the number is missing or wrong,
  // the phone box is shown with a message instead, and the chosen plan stays selected.
  $('#planGrid').addEventListener('click', e => {
    const b = e.target.closest('[data-plan]'); if (!b) return;
    st.plan = findPlan(b.dataset.plan); drawPlans();
    form.requestSubmit();
  });
  const updatePhone = bindPhone(form, st, drawPlans);
  form.elements.phone.addEventListener('input', drawSummary);
  form.elements.phone.addEventListener('change', drawSummary);
  // A plan was tapped before the number was typed: once a full, valid number is in, carry on to payment by itself.
  const autoGo = () => {
    if (!st.waitPhone || !st.plan || !isPhone(normalizePhone(form.elements.phone.value))) return;
    st.waitPhone = false; form.elements.phone.blur();
    setTimeout(() => { if (form.isConnected) form.requestSubmit(); }, 250);
  };
  form.elements.phone.addEventListener('input', autoGo);
  form.elements.phone.addEventListener('change', autoGo);
  bindBenef(form, b => { form.elements.phone.value = b.number; st.net = b.network || st.net; st.netManual = true; drawPlans(); updatePhone(); });
  drawPlans();
  loadNetStatus().then(() => drawNetWarn('data', st.net));
  loadDeals().then(() => { if ($('#planGrid') && liveDeals('data').some(d => d.planId)) drawPlans(); }).catch(() => {});
  form.addEventListener('submit', e => {
    e.preventDefault(); clearErrors(form);
    const phone = normalizePhone(form.elements.phone.value);
    if (!isPhone(phone)) {
      st.waitPhone = !!st.plan;
      fieldError(form, 'phone', st.plan ? 'Enter the phone number to send this plan to. We’ll continue as soon as it’s complete.' : 'Enter a valid 11-digit Nigerian number.');
      form.elements.phone.scrollIntoView({ behavior: 'smooth', block: 'center' }); form.elements.phone.focus({ preventScroll: true }); return;
    }
    if (!st.plan) { pointTo($('#planGrid'), 'Choose a data plan.'); return; }
    const alt = st.plan.cheaper && !st.kept?.has(st.plan.id) ? findPlan(st.plan.cheaper.id) : null;
    if (alt) { // the same data for the same days costs less another way: offer it once before payment
      cheaperOffer(st.plan, alt).then(pick => { if (pick == null) return; if (pick === alt) st.plan = alt; else (st.kept ||= new Set()).add(st.plan.id); drawPlans(); form.requestSubmit(); });
      return;
    }
    const p = st.plan;
    checkout(p.combo ? {
      service: 'data', title: `${p.network} ${p.size} (${p.combo.each} × 2) ${p.type}`, amount: p.price, fee: 0,
      fields: [['Network', p.network], ['Plan', `${p.size} · ${p.type}`], ['Delivered as', `2 bundles of ${p.combo.each}`], ['Validity', p.validity], ['Phone number', phone]],
      payload: { planId: p.combo.planId, phone, price: p.combo.eachPrice, times: 2, saveBeneficiary: form.elements.save.checked },
    } : {
      service: 'data', title: `${p.network} ${planName(p)} ${p.type}`, amount: p.price, fee: 0,
      fields: [['Network', p.network], ['Plan', `${planName(p)} · ${p.type}`], ['Validity', p.validity], ['Phone number', phone]],
      payload: { planId: p.id, phone, price: p.price, saveBeneficiary: form.elements.save.checked },
    });
  });
  // From the home quick-buy box (…&go=1) with everything filled in: open the payment screen straight away.
  if (params.get('go') === '1' && st.plan && isPhone(normalizePhone(form.elements.phone.value))) {
    history.replaceState(null, '', location.hash.replace(/[?&]go=1\b/, ''));
    setTimeout(() => { if (form.isConnected) form.requestSubmit(); }, 300);
  }
}

function pageAirtime(params) {
  const pNet = params.get('net');
  const st = { net: NET_STYLE[pNet] ? pNet : 'MTN', netManual: !!NET_STYLE[pNet] };
  const disc = CFG.fees.airtimeDiscount;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Buy airtime</h1><p>Top up any number and save ${Math.round(disc * 100)}% on every recharge.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Who’s it for?</div>
        ${phoneField(params.get('phone') || '')}
        ${benefChips('phone')}
        <div class="step-label"><span>2</span>Network</div>
        <div class="net-row" id="netRow"></div>
        <div id="netWarn"></div>
        <div class="step-label"><span>3</span>Amount</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="Enter amount (${fmt(CFG.airtimeMin || 50)} – ₦50,000)" value="${esc(params.get('amount') || '')}"></div><div class="err"></div>
          <div class="chips" id="amtChips">${[50, 100, 200, 500, 1000, 2000, 5000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
        <label class="check"><input type="checkbox" name="save"> Save this number as a beneficiary</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3>${disc > 0 ? `<span class="pill success">${Math.round(disc * 100)}% off</span>` : ''}</div><div id="sum"></div></div></aside>
    </div>`;
  const form = $('#svcForm');
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const draw = () => {
    $('#netRow').innerHTML = netOptions(st);
    drawNetWarn('airtime', st.net);
    const a = amt(), pay = airPay(a, st.net);
    $$('#amtChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    $('#sum').innerHTML = `<div class="kv"><div><span>Network</span><strong>${esc(st.net)}</strong></div><div><span>Phone</span><strong class="mono">${esc(form.elements.phone.value || '—')}</strong></div><div><span>Airtime value</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Discount</span><strong class="mono" style="color:var(--success)">−${fmt2(a - pay)}</strong></div></div><div class="total-row"><span>You pay</span><strong>${fmt2(pay)}</strong></div>`;
    $('#payBtn').innerHTML = a ? `Continue · ${fmt2(pay)}` : 'Continue';
  };
  $('#netRow').addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; st.netManual = true; draw(); updatePhone(); });
  $('#amtChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  form.elements.amount.addEventListener('input', draw);
  form.elements.phone.addEventListener('input', draw);
  form.elements.phone.addEventListener('change', draw);
  const updatePhone = bindPhone(form, st, draw);
  bindBenef(form, b => { form.elements.phone.value = b.number; st.net = b.network || st.net; st.netManual = true; draw(); updatePhone(); });
  draw();
  loadNetStatus().then(() => drawNetWarn('airtime', st.net));
  form.addEventListener('submit', e => {
    e.preventDefault(); clearErrors(form);
    const phone = normalizePhone(form.elements.phone.value), a = amt();
    let ok = true;
    if (!isPhone(phone)) { fieldError(form, 'phone', 'Enter a valid 11-digit Nigerian number.'); ok = false; }
    if (!a || a < (CFG.airtimeMin || 50) || a > 50000) { fieldError(form, 'amount', `Enter an amount between ${fmt(CFG.airtimeMin || 50)} and ₦50,000.`); ok = false; }
    if (!ok) return;
    const pay = airPay(a, st.net);
    checkout({
      service: 'airtime', title: `${st.net} airtime ${fmt(a)}`, amount: pay, fee: 0, saved: round2(a - pay),
      fields: [['Network', st.net], ['Phone number', phone], ['Airtime value', fmt2(a)]],
      payload: { network: st.net, phone, amount: String(a), saveBeneficiary: form.elements.save.checked },
    });
  });
  // From the home quick-buy box (…&go=1) with everything filled in: open the payment screen straight away.
  if (params.get('go') === '1' && amt() && isPhone(normalizePhone(form.elements.phone.value))) {
    history.replaceState(null, '', location.hash.replace(/[?&]go=1\b/, ''));
    setTimeout(() => { if (form.isConnected) form.requestSubmit(); }, 300);
  }
}

/* =====================================================================
   ELECTRICITY
   ===================================================================== */
function pageElectricity(params) {
  const st = { disco: CAT.discos.find(d => d.id === params.get('disco'))?.id || 'ikedc', type: params.get('type') === 'postpaid' ? 'postpaid' : 'prepaid', verified: null, verifying: 0 };
  const fee = CFG.fees.electricityFee;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Electricity</h1><p>Buy prepaid tokens or pay postpaid bills for any DisCo.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Provider & meter</div>
        <div class="field"><label>Distribution company</label><select class="select" name="disco">${CAT.discos.map(d => `<option value="${d.id}" ${d.id === st.disco ? 'selected' : ''}>${esc(d.name)} (${esc(d.short)})</option>`).join('')}</select></div>
        <div class="field"><label>Meter type</label><div class="seg" id="mtSeg"><button type="button" data-t="prepaid">Prepaid</button><button type="button" data-t="postpaid">Postpaid</button></div></div>
        <div class="field"><label>Meter number</label><div class="input-group"><input class="input mono" name="meter" data-digits maxlength="13" inputmode="numeric" placeholder="11 – 13 digit meter number" value="${esc(params.get('meter') || '')}"><button type="button" class="btn btn-soft" id="verifyBtn" style="height:48px">Verify</button></div><div class="err"></div></div>
        ${benefChips('meter')}
        <div id="verifiedBox"></div>
        <div class="step-label"><span>2</span>Amount</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="6" inputmode="numeric" placeholder="Minimum ₦1,000"></div><div class="err"></div>
          <div class="chips" id="amtChips">${[1000, 2000, 5000, 10000, 20000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
        <label class="check"><input type="checkbox" name="save"> Save this meter as a beneficiary</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Verify meter to continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div>
        <div class="card tip-card"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>Tips</h4><ul><li><i class="fa-solid fa-check"></i>Your token appears on the receipt and in your transaction history.</li><li><i class="fa-solid fa-check"></i>Enter the token on your meter keypad, then press Enter/#.</li></ul></div></aside>
    </div>`;
  const form = $('#svcForm');
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const disco = () => CAT.discos.find(d => d.id === st.disco);
  const draw = () => {
    $$('#mtSeg button').forEach(b => b.classList.toggle('active', b.dataset.t === st.type));
    $$('#amtChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === amt()));
    $('#verifiedBox').innerHTML = st.verified ? `<div class="verified"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(st.verified.name)}</strong>${esc(st.verified.address)}<div class="faint" style="font-size:.74rem">${esc(disco().short)} · ${st.type}</div></div></div>` : '';
    const a = amt();
    $('#sum').innerHTML = `<div class="kv"><div><span>DisCo</span><strong>${esc(disco().short)}</strong></div><div><span>Meter type</span><strong style="text-transform:capitalize">${st.type}</strong></div><div><span>Meter</span><strong class="mono">${esc(form.elements.meter.value || '—')}</strong></div><div><span>Customer</span><strong>${esc(st.verified?.name || 'Not verified')}</strong></div><div><span>Amount</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Service fee</span><strong class="mono">${fmt2(fee)}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(a ? a + fee : 0)}</strong></div>`;
    $('#payBtn').innerHTML = !st.verified ? 'Verify meter to continue' : a ? `Continue · ${fmt2(a + fee)}` : 'Enter amount';
  };
  const reset = () => { st.verified = null; st.verifying++; draw(); };
  const verify = async () => {
    clearErrors(form);
    const meter = form.elements.meter.value;
    if (!/^\d{11,13}$/.test(meter)) { fieldError(form, 'meter', 'Meter numbers are 11 to 13 digits.'); return false; }
    const token = ++st.verifying;
    const btn = $('#verifyBtn'); setBusy(btn, true, '');
    try {
      const r = await api('/verify/meter', { method: 'POST', body: { disco: st.disco, type: st.type, meter } });
      if (token !== st.verifying) return false;
      st.verified = r; draw(); return true;
    } catch (err) { showFormError(form, err); return false; }
    finally { setBusy(btn, false); }
  };
  form.elements.disco.addEventListener('change', e => { st.disco = e.target.value; reset(); });
  $('#mtSeg').addEventListener('click', e => { const b = e.target.closest('[data-t]'); if (!b) return; st.type = b.dataset.t; reset(); });
  form.elements.meter.addEventListener('input', reset);
  form.elements.amount.addEventListener('input', draw);
  $('#amtChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  $('#verifyBtn').addEventListener('click', verify);
  bindBenef(form, b => { form.elements.meter.value = b.number; st.disco = b.provider; st.type = b.extra || 'prepaid'; form.elements.disco.value = b.provider; reset(); verify(); });
  draw();
  if (form.elements.meter.value) verify();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!st.verified && !(await verify())) return;
    clearErrors(form);
    const a = amt();
    if (!a || a < 1000 || a > 500000) { fieldError(form, 'amount', 'Enter an amount from ₦1,000 to ₦500,000.'); return; }
    const d = disco(), meter = form.elements.meter.value;
    checkout({
      service: 'electricity', title: `${d.name} · ${st.type}`, amount: a, fee,
      fields: [['DisCo', d.name], ['Meter type', st.type[0].toUpperCase() + st.type.slice(1)], ['Meter number', meter], ['Customer', st.verified.name]],
      payload: { disco: d.id, type: st.type, meter, amount: String(a), phone: me.phone, saveBeneficiary: form.elements.save.checked },
    });
  });
}

/* =====================================================================
   CABLE TV
   ===================================================================== */
function pageCable(params) {
  const providers = Object.keys(CAT.cable);
  const st = { provider: CAT.cable[params.get('provider')] ? params.get('provider') : 'DStv', verified: null, pkg: null, verifying: 0 };
  const fee = CFG.fees.cableFee;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Cable TV</h1><p>Renew or change your DStv, GOtv and StarTimes subscription.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Provider</div>
        <div class="net-row" id="provRow"></div>
        <div class="step-label"><span>2</span>Smartcard / IUC number</div>
        <div class="field"><div class="input-group"><input class="input mono" name="iuc" data-digits maxlength="11" inputmode="numeric" placeholder="10 – 11 digit number" value="${esc(params.get('iuc') || '')}"><button type="button" class="btn btn-soft" id="verifyBtn" style="height:48px">Verify</button></div><div class="err"></div></div>
        ${benefChips('iuc')}
        <div id="verifiedBox"></div>
        <div class="step-label"><span>3</span>Package <span class="faint" style="font-weight:600; font-size:.78rem">· monthly</span></div>
        <div class="plan-grid" id="pkgGrid"></div>
        <label class="check"><input type="checkbox" name="save"> Save this smartcard as a beneficiary</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Verify smartcard to continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div></aside>
    </div>`;
  const form = $('#svcForm');
  const draw = () => {
    $('#provRow').innerHTML = providers.map(k => `<button type="button" class="opt ${st.provider === k ? 'active' : ''}" data-p="${esc(k)}"><span class="net-logo" style="background:${CABLE_COLOR[k] || 'var(--brand)'};color:#fff">${esc(k.slice(0, 2))}</span><span>${esc(k)}</span></button>`).join('');
    $('#pkgGrid').innerHTML = CAT.cable[st.provider].map(([n, p]) => `<button type="button" class="plan ${st.pkg?.[0] === n ? 'active' : ''}" data-pkg="${esc(n)}"><div class="p-size" style="font-size:1rem">${esc(n)}</div><div class="p-val">${st.verified?.currentPackage === n ? '<span style="color:var(--success)">Current plan</span>' : '1 month'}</div><div class="p-price">${fmt(p)}</div></button>`).join('');
    $('#verifiedBox').innerHTML = st.verified ? `<div class="verified"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(st.verified.name)}</strong>Current package: ${esc(st.verified.currentPackage)} · Due ${esc(new Date(st.verified.dueDate).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }))}</div></div>` : '';
    const price = st.pkg?.[1] || 0;
    $('#sum').innerHTML = `<div class="kv"><div><span>Provider</span><strong>${esc(st.provider)}</strong></div><div><span>Smartcard</span><strong class="mono">${esc(form.elements.iuc.value || '—')}</strong></div><div><span>Customer</span><strong>${esc(st.verified?.name || 'Not verified')}</strong></div><div><span>Package</span><strong>${esc(st.pkg?.[0] || '—')}</strong></div><div><span>Service fee</span><strong class="mono">${fmt2(fee)}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(price ? price + fee : 0)}</strong></div>`;
    $('#payBtn').innerHTML = !st.verified ? 'Verify smartcard to continue' : st.pkg ? `Continue · ${fmt2(price + fee)}` : 'Choose a package';
  };
  const verify = async () => {
    clearErrors(form);
    const iuc = form.elements.iuc.value;
    if (!/^\d{10,11}$/.test(iuc)) { fieldError(form, 'iuc', 'Smartcard/IUC numbers are 10 or 11 digits.'); return false; }
    const token = ++st.verifying;
    const btn = $('#verifyBtn'); setBusy(btn, true, '');
    try {
      const r = await api('/verify/smartcard', { method: 'POST', body: { provider: st.provider, iuc } });
      if (token !== st.verifying) return false;
      st.verified = r;
      st.pkg = st.pkg || CAT.cable[st.provider].find(p => p[0] === r.currentPackage) || null;
      draw(); return true;
    } catch (err) { showFormError(form, err); return false; }
    finally { setBusy(btn, false); }
  };
  $('#provRow').addEventListener('click', e => { const b = e.target.closest('[data-p]'); if (!b) return; st.provider = b.dataset.p; st.verified = null; st.pkg = null; st.verifying++; draw(); });
  $('#pkgGrid').addEventListener('click', e => { const b = e.target.closest('[data-pkg]'); if (!b) return; st.pkg = CAT.cable[st.provider].find(p => p[0] === b.dataset.pkg); draw(); });
  form.elements.iuc.addEventListener('input', () => { st.verified = null; st.verifying++; draw(); });
  $('#verifyBtn').addEventListener('click', verify);
  bindBenef(form, b => { form.elements.iuc.value = b.number; st.provider = b.provider; st.pkg = null; st.verified = null; draw(); verify(); });
  draw();
  if (form.elements.iuc.value) verify();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!st.verified && !(await verify())) return;
    if (!st.pkg) { pointTo($('#pkgGrid'), 'Choose a package.'); return; }
    const iuc = form.elements.iuc.value, [pkgName, price] = st.pkg;
    checkout({
      service: 'cable', title: `${st.provider} ${pkgName}`, amount: price, fee,
      fields: [['Provider', st.provider], ['Package', `${pkgName} · 1 month`], ['Smartcard', iuc], ['Customer', st.verified.name]],
      payload: { provider: st.provider, iuc, package: pkgName, saveBeneficiary: form.elements.save.checked },
    });
  });
}

/* =====================================================================
   EXAM PINS
   ===================================================================== */
function pageExam(params) {
  const st = { exam: CAT.exams.find(x => x.id === params.get('exam'))?.id || 'waec', qty: 1 };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Exam PINs</h1><p>Result checkers and registration PINs, delivered instantly.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Choose exam</div>
        <div class="net-row wide" id="examRow"></div>
        <div id="jambBox"></div>
        <div class="step-label"><span>2</span>Quantity</div>
        <div class="stepper"><button type="button" data-q="-1" aria-label="Decrease"><i class="fa-solid fa-minus"></i></button><output id="qty">1</output><button type="button" data-q="1" aria-label="Increase"><i class="fa-solid fa-plus"></i></button></div>
        <div style="height:1.4rem"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div></aside>
    </div>`;
  const form = $('#svcForm');
  const exam = () => CAT.exams.find(x => x.id === st.exam);
  const draw = () => {
    $('#examRow').innerHTML = CAT.exams.map(x => `<button type="button" class="opt ${st.exam === x.id ? 'active' : ''}" data-e="${x.id}"><span class="net-logo" style="background:${EXAM_COLOR[x.id] || 'var(--brand)'};color:#fff;font-size:.6rem">${esc(x.short.split(' ')[0])}</span><span>${esc(x.name)}<small>${fmt(x.price)}</small></span></button>`).join('');
    const jb = $('#jambBox');
    if (exam().jamb && !jb.innerHTML) jb.innerHTML = '<div class="field" style="margin-top:1rem"><label>JAMB profile code</label><input class="input mono" name="profile" data-digits maxlength="10" inputmode="numeric" placeholder="10-digit profile code"><div class="hint">Text your NIN to 55019 to get your profile code.</div><div class="err"></div></div>';
    if (!exam().jamb) jb.innerHTML = '';
    if (exam().jamb) st.qty = 1;
    $('#qty').textContent = st.qty;
    const total = exam().price * st.qty;
    $('#sum').innerHTML = `<div class="kv"><div><span>Exam</span><strong>${esc(exam().name)}</strong></div><div><span>Unit price</span><strong class="mono">${fmt2(exam().price)}</strong></div><div><span>Quantity</span><strong>${st.qty}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(total)}</strong></div>`;
    $('#payBtn').innerHTML = `Continue · ${fmt2(total)}`;
  };
  $('#examRow').addEventListener('click', e => { const b = e.target.closest('[data-e]'); if (!b) return; st.exam = b.dataset.e; draw(); });
  form.addEventListener('click', e => {
    const b = e.target.closest('[data-q]'); if (!b) return;
    const max = exam().jamb ? 1 : 10;
    if (exam().jamb && +b.dataset.q > 0) toast('JAMB e-PINs are one per profile code.', 'info');
    st.qty = Math.min(max, Math.max(1, st.qty + +b.dataset.q)); draw();
  });
  draw();
  form.addEventListener('submit', e => {
    e.preventDefault(); clearErrors(form);
    const x = exam(), q = st.qty;
    const fields = [['Exam', x.name], ['Quantity', String(q)]];
    const payload = { exam: x.id, quantity: q };
    if (x.jamb) {
      const pc = form.elements.profile.value;
      if (!/^\d{10}$/.test(pc)) return fieldError(form, 'profile', 'Enter your 10-digit profile code.');
      fields.push(['Profile code', pc]); payload.profileCode = pc;
    }
    checkout({ service: 'exam', title: `${x.short} ${x.jamb ? 'e-PIN' : 'PIN'}${q > 1 ? ' × ' + q : ''}`, amount: x.price * q, fee: 0, fields, payload });
  });
}

/* =====================================================================
   BULK BUY (data or airtime to many numbers)
   ===================================================================== */
function detectNet(phone) { return Object.entries(CAT.networks).find(([, pre]) => pre.some(p => phone.startsWith(p)))?.[0] || null; }
function parseBulk(text) {
  const seen = new Set(), ok = [], bad = []; let dup = 0;
  const parts = [];
  for (const seg of String(text || '').split(/[\n\r,;]+/).map(x => x.trim()).filter(Boolean)) {
    const joined = seg.replace(/[\s\-().]/g, '');
    if (isPhone(normalizePhone(joined))) parts.push(joined); else parts.push(...seg.split(/\s+/).filter(Boolean));
  }
  for (const raw of parts) {
    const p = normalizePhone(raw);
    if (!isPhone(p)) { bad.push(raw); continue; }
    if (seen.has(p)) { dup++; continue; }
    seen.add(p); ok.push({ phone: p, network: detectNet(p) });
  }
  return { ok, bad, dup };
}
async function pageBulk(params, isStale) {
  const st = { service: params.get('s') === 'airtime' ? 'airtime' : 'data', net: 'MTN', type: null, planId: null, jobId: params.get('job') || null };
  if (st.jobId) return bulkProgress(st.jobId, isStale);
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Bulk buy</h1><p>Send data or airtime to up to 100 numbers at once, for your customers, staff or family.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="bulkForm" novalidate>
        <div class="seg" id="bulkSvc"><button type="button" data-s="data">Data</button><button type="button" data-s="airtime">Airtime</button></div>
        <div class="step-label" style="margin-top:1rem"><span>1</span>Phone numbers</div>
        <div class="field"><textarea class="input mono" name="numbers" rows="6" style="height:auto;padding:.8rem .95rem;resize:vertical" placeholder="One per line, or separated by commas&#10;08031234567&#10;08051234567"></textarea><div class="err"></div><div class="hint" id="bulkCount">0 numbers</div>
          <div class="bulk-groups"><button type="button" class="btn btn-outline btn-sm" id="bulkGroups"><i class="fa-solid fa-users"></i> My groups</button><button type="button" class="btn btn-ghost btn-sm" id="bulkSaveGroup"><i class="fa-solid fa-floppy-disk"></i> Save as group</button></div></div>
        <div id="bulkWhat"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="bulkBtn">Continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Summary</h3></div><div id="bulkSum"></div></div>
        <div class="card pad" id="bulkRecent" style="margin-top:1rem"></div></aside>
    </div>`;
  const form = $('#bulkForm');
  const drawWhat = () => {
    $$('#bulkSvc button').forEach(b => b.classList.toggle('active', b.dataset.s === st.service));
    if (st.service === 'data') {
      const plans = activePlans(st.net), types = CAT.planTypes.filter(t => plans.some(p => p.type === t));
      if (!types.includes(st.type)) st.type = types[0] || null;
      $('#bulkWhat').innerHTML = `<div class="step-label"><span>2</span>Network and plan</div><div class="net-row" id="bulkNet">${NET_KEYS.map(n => `<button type="button" class="opt ${st.net === n ? 'active' : ''}" data-net="${esc(n)}">${netLogo(n)}<span>${esc(n)}</span></button>`).join('')}</div>
        <div class="field" style="margin-top:.8rem"><select class="select input" id="bulkPlan"><option value="">Choose a plan…</option>${plans.map(p => `<option value="${esc(p.id)}" ${st.planId === p.id ? 'selected' : ''}>${esc(`${planName(p)} ${p.type} · ${p.validity} · ${fmt(p.price)}`)}</option>`).join('')}</select><div class="err"></div></div>`;
    } else {
      $('#bulkWhat').innerHTML = `<div class="step-label"><span>2</span>Airtime amount for each number</div><div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="e.g. 200"></div><div class="err"></div><div class="hint">The network of each number is detected automatically.</div></div>`;
    }
    drawSum();
  };
  const drawSum = () => {
    const { ok, bad, dup } = parseBulk(form.elements.numbers.value);
    const byNet = ok.reduce((m, n) => (m[n.network || 'Unknown'] = (m[n.network || 'Unknown'] || 0) + 1, m), {});
    $('#bulkCount').innerHTML = `${ok.length} number${ok.length === 1 ? '' : 's'}${dup ? ` · ${dup} duplicate${dup === 1 ? '' : 's'} removed` : ''}${bad.length ? ` · <span style="color:var(--danger)">${bad.length} invalid: ${esc(bad.slice(0, 3).join(', '))}</span>` : ''}`;
    let each = 0, label = '';
    if (st.service === 'data') { const p = CAT.plans.find(x => x.id === st.planId); if (p) { each = p.price; label = `${p.network} ${p.size} ${p.type}`; } }
    else { const a = parseInt(form.elements.amount?.value || '0', 10); if (a) { each = Math.max(...(ok.length ? ok : [{}]).map(n => airPay(a, n.network))); label = `Airtime ${fmt(a)}`; } }
    const total = round2(each * ok.length);
    const mismatch = st.service === 'data' ? ok.filter(n => n.network && n.network !== st.net).length : 0;
    $('#bulkSum').innerHTML = `<div class="kv"><div><span>What</span><strong>${esc(label || '—')}</strong></div><div><span>Numbers</span><strong>${ok.length}</strong></div>
      ${Object.entries(byNet).map(([n, c]) => `<div><span>${esc(n)}</span><strong>${c}</strong></div>`).join('')}<div><span>Each</span><strong class="mono">${fmt2(each)}</strong></div></div>
      <div class="total-row"><span>Total</span><strong>${fmt2(total)}</strong></div>
      ${mismatch ? `<p class="faint" style="font-size:.8rem;margin-top:.6rem;color:var(--warn)"><i class="fa-solid fa-triangle-exclamation"></i> ${mismatch} number${mismatch === 1 ? ' looks' : 's look'} like another network. That only works if they were ported to ${esc(st.net)}.</p>` : ''}`;
    $('#bulkBtn').innerHTML = total ? `Buy for ${ok.length} numbers · ${fmt2(total)}` : 'Continue';
    st.total = total; st.count = ok.length;
  };
  $('#bulkSvc').addEventListener('click', e => { const b = e.target.closest('[data-s]'); if (!b) return; st.service = b.dataset.s; drawWhat(); });
  form.addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; st.planId = null; drawWhat(); });
  form.addEventListener('change', e => { if (e.target.id === 'bulkPlan') { st.planId = e.target.value || null; drawSum(); } });
  form.addEventListener('input', e => { if (e.target.name === 'numbers') e.target.closest('.field')?.classList.remove('invalid'); drawSum(); });
  drawWhat();

  // Saved phone groups (the same groups as Bulk SMS): create, view, use, edit, delete.
  const fillFrom = g => {
    form.elements.numbers.value = g.numbers.join('\n'); clearErrors(form); drawSum();
    toast(g.numbers.length > 100 ? `“${g.name}” has ${g.numbers.length} numbers. Bulk buy takes up to 100 at a time, so remove some first.` : `Added “${g.name}” (${g.numbers.length} number${g.numbers.length === 1 ? '' : 's'}).`, g.numbers.length > 100 ? 'error' : 'success');
  };
  const openGroups = async () => {
    const box = openModal(`<h3>My phone groups</h3><p class="m-sub">Saved lists of numbers. Tap <b>Use</b> to fill them in. The same groups appear in Bulk SMS.</p>
      <div id="bgList" style="margin-top:.8rem">${loadingView()}</div>
      <button class="btn btn-primary btn-block" id="bgNew" style="margin-top:1rem"><i class="fa-solid fa-plus"></i> New group</button>`);
    $('#bgNew', box).addEventListener('click', () => smsSavedEditor('group', null, { onSaved: fillFrom }));
    let items;
    try { items = (await api('/sms/saved?kind=group')).items; } catch (err) { if ($('#bgList', box)) $('#bgList', box).innerHTML = `<p class="faint">${esc(err.message)}</p>`; return; }
    const list = $('#bgList', box); if (!list) return; // closed meanwhile
    list.innerHTML = items.length ? `<div class="ticket-list">${items.map(x => `<div class="ticket" data-id="${esc(x.id)}">
        <div class="ticket-top"><div><strong>${esc(x.name)}</strong><small>${x.numbers.length} number${x.numbers.length === 1 ? '' : 's'} · ${esc(timeAgo(x.updatedAt))}</small></div></div>
        <div class="ticket-actions"><button class="btn btn-primary btn-sm" data-use><i class="fa-solid fa-check"></i> Use</button><button class="btn btn-ghost btn-sm" data-edit>Edit</button><button class="btn btn-ghost btn-sm" data-del>Delete</button></div></div>`).join('')}</div>`
      : emptyState('fa-users', 'No groups yet', 'Create a group (customers, staff, family) so you don’t have to type the numbers every time.');
    list.addEventListener('click', async e => {
      const card = e.target.closest('[data-id]'); if (!card) return;
      const x = items.find(i => i.id === card.dataset.id); if (!x) return;
      if (e.target.closest('[data-use]')) { closeModal(); fillFrom(x); }
      else if (e.target.closest('[data-edit]')) smsSavedEditor('group', x, { onSaved: () => { toast('Group updated.'); openGroups(); } });
      else if (e.target.closest('[data-del]')) {
        if (await confirmDialog({ title: `Delete “${x.name}”?`, message: 'The numbers in this group will be removed. This can’t be undone.', okText: 'Delete', danger: true })) {
          try { await api('/sms/saved/' + encodeURIComponent(x.id), { method: 'DELETE' }); toast('Group deleted.'); } catch (err) { toast(err.message, 'error'); }
        }
        openGroups();
      }
    });
  };
  $('#bulkGroups').addEventListener('click', openGroups);
  $('#bulkSaveGroup').addEventListener('click', () => {
    const { ok } = parseBulk(form.elements.numbers.value);
    if (!ok.length) return fieldError(form, 'numbers', 'Type or paste the numbers first, then save them as a group.');
    clearErrors(form);
    smsSavedEditor('group', null, { prefill: ok.map(n => n.phone).join('\n'), onSaved: g => toast(`Saved as “${g.name}”. Find it under My groups.`) });
  });
  if (params.get('group')) api('/sms/saved?kind=group').then(r => { const g = r.items.find(i => i.id === params.get('group')); if (g && !isStale()) fillFrom(g); }).catch(() => {});
  api('/bulk').then(d => { const box = $('#bulkRecent'); if (!box) return; box.innerHTML = `<div class="card-head"><h3>Recent bulk orders</h3></div>${d.jobs.length ? d.jobs.map(j => `<button class="txn" data-go="app/bulk?job=${esc(j.id)}">${svcIcon(j.service, 'txn-ic xs')}<span class="txn-main"><span class="txn-title">${esc(j.title)}</span><span class="txn-sub">${j.ok} done${j.failed ? ` · ${j.failed} failed` : ''} · ${esc(timeAgo(j.createdAt))}</span></span></button>`).join('') : '<p class="faint" style="font-size:.85rem">None yet.</p>'}`; }).catch(() => {});
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    if (st.count < 2) return fieldError(form, 'numbers', 'Add at least 2 numbers.');
    if (st.count > 100) return fieldError(form, 'numbers', 'Up to 100 numbers per bulk order.');
    if (!st.total) return toast(st.service === 'data' ? 'Choose a data plan.' : 'Enter the airtime amount.', 'error');
    if (me.wallet < st.total) return insufficientModal(st.total);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const body = { service: st.service, numbers: form.elements.numbers.value, ...(st.service === 'data' ? { planId: st.planId } : { amount: form.elements.amount.value }) };
    const r = await askPin({ title: `Buy for ${st.count} numbers`, sub: `Total ${fmt2(st.total)}. Each number gets its own order; any that fail are refunded.`, icon: 'fa-layer-group', button: `Pay ${fmt2(st.total)}`,
      onPin: async pin => {
        try { return await api('/bulk', { method: 'POST', body: { ...body, pin } }); }
        catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(err.data?.total ?? st.total); return null; } if (err.field === 'numbers' || err.field === 'amount' || err.field === 'plan') { closeModal(); toast(err.message, 'error'); return null; } throw err; }
      } });
    if (!r) return;
    go('app/bulk?job=' + r.job.id);
  });
}
async function bulkProgress(id, isStale) {
  const draw = j => {
    const pct = Math.round(j.done / Math.max(1, j.total) * 100);
    $('#appMain').innerHTML = `
      <div class="page-head"><div><h1>Bulk order</h1><p>${esc(j.title)}</p></div><button class="btn btn-ghost" data-go="app/bulk"><i class="fa-solid fa-plus"></i> New bulk order</button></div>
      <div class="card pad">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:1rem;flex-wrap:wrap"><strong>${j.status === 'done' ? 'Finished' : 'Working…'} ${j.done} of ${j.total}</strong><span><span class="pill success">${j.ok} done</span> ${j.failed ? `<span class="pill failed">${j.failed} failed · refunded</span>` : ''}</span></div>
        <div class="hb-track" style="margin:.8rem 0 1rem"><div class="hb-fill" style="width:${pct}%;--c:var(--brand)"></div></div>
        <div class="txn-list">${j.items.map(it => `<div class="txn" style="cursor:default">${it.network && NET_STYLE[it.network] ? netLogo(it.network, 'sm') : svcIcon(j.service, 'txn-ic xs')}<span class="txn-main"><span class="txn-title mono">${esc(it.phone)}</span><span class="txn-sub">${esc(it.message || (it.ref ? 'Ref ' + it.ref : ''))}</span></span><span class="pill ${it.status === 'delivered' ? 'success' : it.status === 'failed' ? 'failed' : 'pending'}">${it.status === 'queued' ? 'Waiting' : it.status === 'delivered' ? 'Delivered' : it.status === 'processing' ? 'Processing' : 'Failed'}</span></div>`).join('')}</div>
      </div>`;
  };
  let j;
  try { j = (await api('/bulk/' + encodeURIComponent(id))).job; } catch (err) { $('#appMain').innerHTML = errorView(err, 'app/bulk'); return; }
  if (isStale()) return;
  draw(j);
  while (j.status !== 'done') {
    await delay(2000);
    if (isStale()) return;
    try { j = (await api('/bulk/' + encodeURIComponent(id), { quiet: true })).job; } catch { continue; }
    if (isStale()) return;
    draw(j);
  }
  me = (await api('/me')).user; refreshChrome();
}

/* =====================================================================
   DEVELOPER (RESELLER) API
   ===================================================================== */
async function pageDeveloper(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/developer');
  if (isStale()) return;
  const base = d.baseUrl;
  const code = t => `<pre class="code-block"><code>${esc(t)}</code></pre>`;
  const ep = (m, p, what) => `<div class="kv-line"><span class="pill ${m === 'GET' ? 'neutral' : 'success'}">${m}</span> <code>${esc(p)}</code><small>${what}</small></div>`;
  $('#appMain').innerHTML = `
    <div id="devPage"><div class="page-head"><div><h1>Developer API</h1><p>Sell data and airtime from your own website, app or WhatsApp bot. Orders are paid from your wallet at your usual prices.</p></div></div>
    ${!d.enabled ? '<div class="banner" style="margin-bottom:1rem"><span class="b-ic"><i class="fa-solid fa-pause"></i></span><div class="b-txt"><strong>The API is switched off right now.</strong>Please check back later.</div></div>' : ''}
    <div class="two-col">
      <div style="display:flex;flex-direction:column;gap:1.3rem">
        <div class="card pad"><div class="card-head"><h3><i class="fa-solid fa-key" style="color:var(--brand);margin-right:.4rem"></i>Your API key</h3>${d.key ? '<span class="pill success">Active</span>' : '<span class="pill neutral">None</span>'}</div>
          <div id="devKeyBox">${d.key ? `<p class="mono" style="font-size:.95rem">${esc(d.key.prefix)}</p><p class="faint" style="font-size:.8rem">Created ${esc(timeAgo(d.key.createdAt))}${d.key.lastUsedAt ? ` · last used ${esc(timeAgo(d.key.lastUsedAt))}` : ' · not used yet'}</p>` : '<p class="muted" style="font-size:.9rem">Create a key to start. Keep it secret, like a password: anyone with it can spend your wallet balance.</p>'}</div>
          <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.8rem"><button class="btn btn-primary btn-sm" data-newkey ${d.enabled ? '' : 'disabled'}><i class="fa-solid fa-key"></i> ${d.key ? 'Make a new key' : 'Create API key'}</button>${d.key ? '<button class="btn btn-ghost btn-sm" data-revoke>Turn off key</button>' : ''}</div></div>
        <div class="card pad dev-docs"><div class="card-head"><h3>How to use it</h3></div>
          <p class="muted" style="font-size:.88rem">Send your key in the <code>Authorization</code> header. Every order needs your own unique <code>request_id</code>: if you send the same one twice (for example after a timeout), we return the first order instead of charging again.</p>
          <div class="kv-lines">
            ${ep('GET', '/v1/balance', 'Your wallet balance')}
            ${ep('GET', '/v1/plans?network=MTN', 'Data plans with your prices, and airtime limits')}
            ${ep('POST', '/v1/data', 'plan_id, phone, request_id')}
            ${ep('POST', '/v1/airtime', 'network, phone, amount, request_id')}
            ${ep('GET', '/v1/orders/{request_id}', 'Check an order')}
          </div>
          <h4 style="margin:1rem 0 .4rem">Example: buy data</h4>
          ${code(`curl -X POST ${base}/data \\\n  -H "Authorization: Bearer YOUR_API_KEY" \\\n  -H "Content-Type: application/json" \\\n  -d '{"plan_id":"PLAN_ID","phone":"08031234567","request_id":"order-1001"}'`)}
          <h4 style="margin:1rem 0 .4rem">Response</h4>
          ${code(`{\n  "request_id": "order-1001",\n  "reference": "MT…",\n  "status": "success",        // success | pending | failed\n  "amount_charged": 560,\n  "balance": 4440,\n  "message": "Delivered."\n}`)}
          <ul style="font-size:.84rem;color:var(--text-2);display:flex;flex-direction:column;gap:.35rem;padding-left:1rem;margin-top:.8rem">
            <li><b>pending</b> means the network is slow: check <code>/v1/orders/{request_id}</code> again in a minute. It ends as success or failed.</li>
            <li><b>failed</b> orders are refunded to your wallet automatically.</li>
            <li>Errors come back as <code>{"error": "…", "code": "…", "field": "…"}</code> with an HTTP 4xx status. Nothing is charged.</li>
            <li>Up to 120 requests a minute.</li></ul></div>
      </div>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>Recent API orders</h3></div>
        ${d.recent.length ? `<div class="txn-list">${d.recent.map(o => `<div class="txn" style="cursor:default">${svcIcon(/airtime/i.test(o.title || '') ? 'airtime' : 'data', 'txn-ic xs')}<span class="txn-main"><span class="txn-title">${esc(o.title || 'Processing…')}</span><span class="txn-sub mono">${esc(o.requestId)} · ${esc(timeAgo(o.createdAt))}</span></span><span class="pill ${o.status === 'success' ? 'success' : o.status === 'failed' ? 'failed' : 'pending'}">${o.total != null ? fmt2(o.total) : '…'}</span></div>`).join('')}</div>` : '<p class="faint" style="font-size:.85rem">No API orders yet.</p>'}</div></aside>
    </div></div>`;
  $('#devPage').addEventListener('click', async e => {
    if (e.target.closest('[data-revoke]')) {
      if (!await confirmDialog({ title: 'Turn off this key?', message: 'Apps using it will stop working until you make a new key.', okText: 'Turn off', danger: true })) return;
      await api('/developer/key', { method: 'DELETE' }); toast('Key turned off.'); render(); return;
    }
    if (!e.target.closest('[data-newkey]')) return;
    if (d.key && !await confirmDialog({ title: 'Make a new key?', message: 'Your old key stops working straight away. Update your app with the new one.', okText: 'Make new key' })) return;
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const r = await askPin({ title: 'Create API key', sub: 'Confirm with your transaction PIN.', icon: 'fa-key', button: 'Create key', onPin: pin => api('/developer/key', { method: 'POST', body: { pin } }) });
    if (!r) return;
    const box = openModal(`<h3>Your new API key</h3><p class="muted" style="font-size:.88rem;margin:.3rem 0 1rem">Copy it now and keep it somewhere safe. <b>We’ll never show it again.</b></p>
      <div class="secret-box"><div class="secret-row"><code style="word-break:break-all">${esc(r.apiKey)}</code><button class="icon-btn sm" data-copy="${esc(r.apiKey)}" aria-label="Copy key"><i class="fa-regular fa-copy"></i></button></div></div>
      <button class="btn btn-primary btn-block" style="margin-top:1rem" data-done>I’ve saved it</button>`, { onClose: () => render() });
    $('[data-done]', box).addEventListener('click', () => closeModal());
  });
}

/* =====================================================================
   WITHDRAW TO BANK
   ===================================================================== */
/** Same rule as the server (src/withdrawPay.js): the flat fee, or feePercent of the amount when more, capped at feeCap. */
const wdFee = (c, a) => { let f = Math.max(Number(c.fee) || 0, Math.ceil(a * (Number(c.feePercent) || 0) / 100)); if (Number(c.feeCap) > 0) f = Math.min(f, Math.max(Number(c.feeCap), Number(c.fee) || 0)); return f; };
const wdFeeText = c => Number(c.feePercent) > 0 ? `${fmt(c.fee)}, or ${c.feePercent}% of the amount when that is more${Number(c.feeCap) > 0 ? ` (at most ${fmt(c.feeCap)})` : ''}` : `${fmt(c.fee)} per withdrawal`;
/** Searchable bank list for the Withdraw page: fills the hidden <select name="bank"> and fires its change event. */
const BANK_ALIAS = { gtb: 'guaranty', gtbank: 'guaranty', gt: 'guaranty', fbn: 'firstbank', first: 'firstbank', uba: 'unitedbankforafrica', fcmb: 'firstcity', alat: 'wema', stanbic: 'stanbic', ibtc: 'stanbic', eco: 'ecobank', moniepoint: 'moniepoint', monie: 'moniepoint', palm: 'palmpay', o: 'opay' };
const BANK_POPULAR = ['opay', 'moniepoint', 'palmpay', 'kuda', 'guaranty', 'gtbank', 'access', 'firstbank', 'unitedbankforafrica', 'uba', 'zenith', 'wema'];
function bankSearch(form, banks) {
  const input = $('#bpInput'), list = $('#bpList'), sel = form.elements.bank;
  if (!input || !list || !sel) return;
  const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const all = banks.map(b => ({ v: b.code || b.name, name: b.name, key: norm(b.name) }));
  const popRank = b => { const i = BANK_POPULAR.findIndex(p => b.key.startsWith(p) || (p.length > 4 && b.key.includes(p))); return i < 0 ? 99 : i; };
  let shown = [], hi = -1;
  const chosenName = () => all.find(b => b.v === sel.value)?.name || '';
  const open = on => { list.hidden = !on; input.setAttribute('aria-expanded', on ? 'true' : 'false'); };
  const draw = () => {
    const q = norm(input.value === chosenName() ? '' : input.value), alias = BANK_ALIAS[q];
    shown = !q ? [...all].sort((a, b) => popRank(a) - popRank(b) || a.name.localeCompare(b.name))
      : all.filter(b => b.key.includes(q) || (alias && b.key.includes(alias)))
        .sort((a, b) => (b.key.startsWith(q) || (alias && b.key.startsWith(alias)) ? 1 : 0) - (a.key.startsWith(q) || (alias && a.key.startsWith(alias)) ? 1 : 0) || a.name.localeCompare(b.name));
    hi = shown.length ? 0 : -1;
    list.innerHTML = shown.length ? shown.slice(0, 80).map((b, i) => `<button type="button" class="bp-item${i === hi ? ' on' : ''}${b.v === sel.value ? ' sel' : ''}" role="option" data-i="${i}">${esc(b.name)}${b.v === sel.value ? ' <i class="fa-solid fa-check"></i>' : ''}</button>`).join('')
      : '<div class="bp-none">No bank found. Check the spelling.</div>';
    open(true);
  };
  const choose = b => {
    sel.value = b.v; input.value = b.name; open(false);
    fieldError(form, 'bank', '');
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const mark = () => list.querySelectorAll('.bp-item').forEach((el, i) => { el.classList.toggle('on', i === hi); if (i === hi) el.scrollIntoView({ block: 'nearest' }); });
  input.addEventListener('focus', () => { draw(); input.select(); });
  input.addEventListener('input', e => { e.stopPropagation(); draw(); });
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); if (list.hidden) draw(); hi = Math.max(0, Math.min(Math.min(shown.length, 80) - 1, hi + (e.key === 'ArrowDown' ? 1 : -1))); mark(); }
    else if (e.key === 'Enter') { if (!list.hidden && shown[hi]) { e.preventDefault(); choose(shown[hi]); } }
    else if (e.key === 'Escape') { open(false); input.value = chosenName(); }
  });
  // pointerdown (not click) so the choice is made before the field loses focus
  list.addEventListener('pointerdown', e => { const b = e.target.closest('.bp-item'); if (!b) return; e.preventDefault(); choose(shown[+b.dataset.i]); });
  input.addEventListener('blur', () => setTimeout(() => {
    if (list.contains(document.activeElement)) return;
    open(false);
    // Typed a name that matches exactly one bank: take it. Otherwise show the bank still chosen.
    const q = norm(input.value);
    const exact = q && input.value !== chosenName() ? all.filter(b => b.key === q || (BANK_ALIAS[q] && b.key.startsWith(BANK_ALIAS[q]))) : [];
    if (exact.length === 1) choose(exact[0]); else input.value = chosenName();
  }, 120));
}
const wdPill = s => `<span class="pill ${s === 'paid' ? 'success' : s === 'rejected' ? 'failed' : 'pending'}">${s === 'paid' ? 'Paid' : s === 'rejected' ? 'Returned' : 'Waiting'}</span>`;
async function pageWithdraw(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/withdraw/info');
  if (isStale()) return;
  const c = d.settings, st = { name: null, match: false, looking: 0 };
  // The most that fits once its own fee is added.
  const maxOut = (() => { let a = Math.max(0, Math.floor(d.available - wdFee(c, d.available))); while (a > 0 && a + wdFee(c, a) > d.available) a--; return a; })();
  const saved = (() => { try { return JSON.parse(localStorage.getItem('mt_wd_bank') || 'null'); } catch { return null; } })();
  $('#appMain').innerHTML = `
    <div id="wdPage"><div class="page-head"><div><h1>Withdraw to bank</h1><p>Move money from your wallet to your own bank account.</p></div><div class="top-bal" style="display:flex"><i class="fa-solid fa-wallet"></i><span class="mono">${fmt2(me.wallet)}</span></div></div>
    ${needPinBanner()}
    ${d.needsFullName ? `<form class="card pad" id="wdFullName" novalidate style="margin-bottom:1rem;border:1.5px solid var(--brand)">
      <div class="card-head"><h3><i class="fa-solid fa-id-card" style="color:var(--brand);margin-right:.4rem"></i>Add your full name first</h3></div>
      <p class="muted" style="font-size:.88rem;margin:0 0 .8rem">To keep your money safe, we only pay into an account in your own name. Type your first name and surname <b>exactly as your bank account shows them</b>.</p>
      <div class="field"><label>Full name</label><input class="input" name="name" maxlength="80" autocomplete="name" placeholder="e.g. Ada Okafor" value="${esc(me.name || '')}"><div class="err"></div></div>
      <button class="btn btn-primary btn-block" type="submit"><i class="fa-solid fa-check"></i> Save my name</button>
    </form>` : ''}
    ${!c.enabled ? `<div class="banner" style="margin-bottom:1rem"><span class="b-ic"><i class="fa-solid fa-pause"></i></span><div class="b-txt"><strong>Withdrawals are paused right now.</strong>Please check back later.</div></div>` : ''}
    <div class="two-col">
      <form class="card pad" id="wdForm" novalidate>
        <div class="step-label"><span>1</span>Your bank account</div>
        <div class="field"><label for="bpInput">Bank</label>
          <div class="bp-box"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="bpInput" type="search" placeholder="Search your bank" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox" aria-expanded="false" aria-controls="bpList" aria-autocomplete="list" value="${esc(d.banks.find(b => saved && saved.bank === (b.code || b.name))?.name || '')}"></div>
            <div class="bp-list" id="bpList" role="listbox" hidden></div></div>
          <select name="bank" hidden aria-hidden="true" tabindex="-1"><option value=""></option>${d.banks.map(b => `<option value="${esc(b.code || b.name)}" ${saved && (saved.bank === (b.code || b.name)) ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}</select><div class="err"></div></div>
        <div class="field"><label>Account number</label><input class="input mono" name="accountNumber" data-digits maxlength="10" inputmode="numeric" placeholder="10 digits" value="${esc(saved?.accountNumber || '')}"><div class="err"></div></div>
        ${d.lookup ? '<div id="wdName" class="hint" style="margin:-.4rem 0 1rem"></div>' : `<div class="field"><label>Account name</label><input class="input" name="accountName" maxlength="80" placeholder="Exactly as your bank shows it" value="${esc(saved?.accountName || '')}"><div class="err"></div></div>`}
        <div class="step-label"><span>2</span>How much?</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="7" inputmode="numeric" placeholder="${esc(`${fmt(c.min)} to ${fmt(c.max)}`)}"></div><div class="err"></div>
          <div class="hint">You can withdraw <b>${fmt2(maxOut)}</b> now.${d.available < me.wallet ? ` Money added in the last ${c.holdHours} hours can be withdrawn after that. Bonuses and cashback can be spent but not withdrawn.` : ''}</div></div>
        <div class="kv" id="wdSum" style="margin-bottom:1rem"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" ${c.enabled && !d.needsFullName ? '' : 'disabled'}><i class="fa-solid fa-building-columns"></i> Withdraw</button>
        <p class="faint" style="font-size:.76rem;margin-top:.7rem;text-align:center"><i class="fa-solid fa-shield-halved"></i> For your safety, withdraw only to an account in your own name. ${c.instant ? `To an account you’ve been paid to before, up to ${fmt(c.instantMax)} usually arrives within minutes. The first payout to a new account is checked and paid the same day.` : 'Payouts are usually made the same day.'}</p>
      </form>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>Your withdrawals</h3></div>
        ${d.history.length ? `<div class="txn-list">${d.history.map(w => `<div class="txn" style="cursor:default">${svcIcon('withdrawal', 'txn-ic xs')}<span class="txn-main"><span class="txn-title">${fmt2(w.amount)} · ${esc(w.bankName)}</span><span class="txn-sub">${esc(w.accountNumber)} · ${esc(timeAgo(w.createdAt))}${w.status === 'paid' && w.paidRef ? ` · Ref ${esc(w.paidRef)}` : ''}${w.sending ? ' · Sending to your bank' : ''}${w.status === 'rejected' && w.note ? ` · ${esc(w.note)}` : ''}</span></span>${wdPill(w.status)}</div>`).join('')}</div>` : '<p class="faint" style="font-size:.85rem">None yet.</p>'}
        <ul style="font-size:.83rem;color:var(--text-2);display:flex;flex-direction:column;gap:.4rem;padding-left:1rem;margin-top:1rem">
          <li>Fee: ${wdFeeText(c)}.</li><li>${fmt(c.min)} to ${fmt(c.max)} at a time, up to ${fmt(c.daily)} a day.${c.lowerLimit ? ' To raise your limit, contact support to verify your identity.' : ''}</li><li>If we can’t pay it, the full amount and fee come back to your wallet.</li></ul></div></aside>
    </div></div>`;
  const nf = $('#wdFullName');
  nf?.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(nf);
    const name = nf.elements.name.value.trim().replace(/\s+/g, ' ');
    if (name.toUpperCase().replace(/[^A-Z\s]/g, ' ').split(/\s+/).filter(w => w.length > 1).length < 2) /* same rule as the server */ return fieldError(nf, 'name', 'Enter your first name and surname, e.g. Ada Okafor.');
    const btn = nf.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { me = (await api('/me', { method: 'PATCH', body: { name, phone: me.phone } })).user; refreshChrome(); toast('Name saved. You can withdraw now.'); render(); }
    catch (err) { setBusy(btn, false); fieldError(nf, 'name', err.message); }
  });
  const form = $('#wdForm');
  const bankOf = () => d.banks.find(b => (b.code || b.name) === form.elements.bank.value) || null;
  const drawSum = () => {
    const a = parseInt(form.elements.amount.value || '0', 10) || 0;
    const fee = wdFee(c, a);
    $('#wdSum').innerHTML = a ? `<div><span>You receive</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Fee</span><strong class="mono">${fmt2(fee)}</strong></div><div><span>Taken from wallet</span><strong class="mono">${fmt2(a + fee)}</strong></div>` : '';
  };
  const lookup = async () => {
    if (!d.lookup) return;
    const box = $('#wdName'), b = bankOf(), num = form.elements.accountNumber.value;
    st.name = null;
    if (!b || !/^\d{10}$/.test(num)) { box.innerHTML = ''; return; }
    const n = ++st.looking;
    box.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking the account…';
    try {
      const r = await api('/withdraw/resolve', { method: 'POST', body: { bankCode: b.code, accountNumber: num } });
      if (n !== st.looking) return;
      st.name = r.accountName; st.match = r.match;
      box.innerHTML = `<strong style="color:var(--text)"><i class="fa-solid fa-circle-check" style="color:var(--success)"></i> ${esc(r.accountName)}</strong>${r.match ? '' : '<br><span style="color:var(--warn)">This name doesn’t look like yours. Withdrawals to other people’s accounts may be declined.</span>'}`;
    } catch (err) { if (n === st.looking) box.innerHTML = `<span style="color:var(--danger)">${esc(err.message)}</span>`; }
  };
  bankSearch(form, d.banks);
  form.addEventListener('input', e => { if (e.target.name === 'amount') drawSum(); if (e.target.name === 'accountNumber' && e.target.value.length === 10) lookup(); });
  form.addEventListener('change', e => { if (e.target.name === 'bank') lookup(); });
  if (saved) lookup();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const b = bankOf(), num = form.elements.accountNumber.value, amount = parseInt(form.elements.amount.value || '0', 10) || 0;
    if (!b) return fieldError(form, 'bank', 'Choose your bank.');
    if (!/^\d{10}$/.test(num)) return fieldError(form, 'accountNumber', 'Account numbers are 10 digits.');
    const accountName = d.lookup ? st.name : form.elements.accountName.value.trim();
    if (d.lookup && !accountName) return fieldError(form, 'accountNumber', 'We couldn’t confirm this account yet. Check the number and bank.');
    if (!d.lookup && accountName.length < 3) return fieldError(form, 'accountName', 'Enter the account name exactly as your bank shows it.');
    if (amount < c.min || amount > c.max) return fieldError(form, 'amount', `Withdraw from ${fmt(c.min)} to ${fmt(c.max)} at a time.`);
    const fee = wdFee(c, amount);
    if (amount + fee > d.available) return fieldError(form, 'amount', `You can withdraw up to ${fmt2(maxOut)} right now.`);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const body = { amount: String(amount), accountNumber: num, ...(b.code ? { bankCode: b.code } : { bankName: b.name, accountName }) };
    const r = await askPin({ title: `Withdraw ${fmt2(amount)}`, sub: `To ${b.name} ${num} · ${accountName}. ${fmt2(amount + fee)} will be taken from your wallet (fee ${fmt(fee)}).`, icon: 'fa-building-columns', button: `Withdraw ${fmt2(amount)}`,
      onPin: async pin => {
        try { return await api('/withdraw', { method: 'POST', body: { ...body, pin } }); }
        catch (err) { if (err.code === 'NAME_REQUIRED') { closeModal(); render(); toast(err.message, 'error'); return null; }
          if (err.field && err.field !== 'pin') { closeModal(); const f = err.field === 'bank' || err.field === 'accountName' || err.field === 'amount' ? err.field : 'accountNumber'; if (form.elements[f]) fieldError(form, f, err.message); else toast(err.message, 'error'); return null; } throw err; }
      } });
    if (!r) return;
    try { localStorage.setItem('mt_wd_bank', JSON.stringify({ bank: b.code || b.name, accountNumber: num, accountName: d.lookup ? '' : accountName })); } catch { /* private mode */ }
    me = r.user; refreshChrome();
    toast(r.payout === 'paid' ? 'Paid! The money is in your bank account.' : r.payout === 'sent' ? 'Sent to your bank. It usually arrives within minutes.' : r.payout === 'refunded' ? 'Your bank couldn’t receive it, so the money is back in your wallet.' : 'Withdrawal requested. We’ll let you know once it’s paid.', r.payout === 'refunded' ? 'error' : undefined);
    render();
  });
}






/* =====================================================================
   AUTO TOP-UPS (scheduled purchases)
   ===================================================================== */
async function pageAuto(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/schedules');
  if (isStale()) return;
  const day = v => new Date(v).toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
  $('#appMain').innerHTML = `
    <div id="autoPage"><div class="page-head"><div><h1>Auto top-ups</h1><p>Data, airtime, cable TV and electricity that renew themselves every week or month.</p></div></div>
    <div class="two-col">
      <div class="card pad"><div class="card-head"><h3>Your auto top-ups</h3><span class="pill neutral">${d.schedules.length}</span></div>
        ${d.schedules.length ? `<div class="ticket-list">${d.schedules.map(x => `<div class="ticket">
          <div class="ticket-top"><div style="display:flex;gap:.7rem;align-items:center">${svcIcon(x.service, 'txn-ic xs')}<div><strong>${esc(x.title)}</strong><small>${x.every === 'weekly' ? 'Every week' : 'Every month'} · about ${fmt(x.amount)} · ${x.runs} done</small></div></div><span class="pill ${x.status === 'active' ? 'success' : 'neutral'}">${x.status === 'active' ? 'On' : 'Paused'}</span></div>
          <div class="ticket-txn">${x.status === 'active' ? `Next: <b>${esc(day(x.nextRunAt))}</b>` : 'Paused'}${x.lastResult ? ` · Last time: ${esc(x.lastResult)}` : ''}</div>
          <div class="ticket-actions"><button class="btn btn-ghost btn-sm" data-sc="${esc(x.id)}" data-to="${x.status === 'active' ? 'paused' : 'active'}">${x.status === 'active' ? 'Pause' : 'Switch back on'}</button><button class="btn btn-ghost btn-sm" data-del="${esc(x.id)}">Delete</button></div></div>`).join('')}</div>`
          : emptyState('fa-rotate', 'No auto top-ups yet', 'When you buy data, airtime, cable TV or electricity, choose “Repeat automatically” on the confirm screen.')}</div>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>How it works</h3></div>
        <ul style="font-size:.86rem;color:var(--text-2);display:flex;flex-direction:column;gap:.5rem;padding-left:1rem">
          <li>Buy as usual and pick <b>Every week</b> or <b>Every month</b> before entering your PIN.</li>
          <li>On the date, we buy it from your wallet at that day’s price and send you a notification.</li>
          <li>Keep money in your wallet. If it’s short, we skip that time and tell you.</li>
          <li>Pause or delete any time.</li></ul>
        <button class="btn btn-primary btn-block" data-go="app/data" style="margin-top:.8rem"><i class="fa-solid fa-wifi"></i> Buy data</button></div></aside>
    </div></div>`;
  $('#autoPage').addEventListener('click', async e => {
    const b = e.target.closest('[data-sc]'), del = e.target.closest('[data-del]');
    if (b) { await api('/schedules/' + encodeURIComponent(b.dataset.sc), { method: 'PATCH', body: { status: b.dataset.to } }); toast(b.dataset.to === 'active' ? 'Switched back on.' : 'Paused.'); render(); }
    if (del && await confirmDialog({ title: 'Delete this auto top-up?', message: 'It won’t run again. Your past orders stay in Transactions.', okText: 'Delete', danger: true })) { await api('/schedules/' + encodeURIComponent(del.dataset.del), { method: 'DELETE' }); toast('Deleted.'); render(); }
  });
}

/* =====================================================================
   SEND MONEY (wallet to wallet)
   ===================================================================== */
async function pageSend(params) {
  const st = { found: null, looking: 0 };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Send &amp; request</h1><p>Send to any ${esc(CFG.brand || 'Master VTU')} customer instantly, or ask someone to pay you. No fees.</p></div></div>
    ${needPinBanner()}
    <div id="reqIncoming"></div>
    <div class="seg" id="sendTabs" style="margin-bottom:1rem"><button type="button" data-tab="send"><i class="fa-solid fa-paper-plane"></i> Send money</button><button type="button" data-tab="request"><i class="fa-solid fa-hand-holding-dollar"></i> Request money</button></div>
    <div class="two-col" id="sendPane">
      <form class="card pad" id="sendForm" novalidate>
        <div class="step-label"><span>1</span>Who are you sending to?</div>
        <div class="field"><div class="input-group"><input class="input" name="to" autocomplete="off" placeholder="Their phone number or email" value="${esc(params.get('to') || '')}"><button type="button" class="btn btn-soft" id="findBtn" style="height:48px">Find</button></div><div class="err"></div></div>
        <div id="foundBox"></div>
        <div class="step-label"><span>2</span>How much?</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="6" inputmode="numeric" placeholder="Amount"></div><div class="err"></div>
          <div class="chips" id="amtChips">${[500, 1000, 2000, 5000, 10000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div>
          <div class="hint">Wallet balance: ${fmt2(me.wallet)}</div></div>
        <div class="field"><label>Note (optional)</label><input class="input" name="note" maxlength="80" placeholder="e.g. For lunch"><div class="err"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="sendBtn">Find the person first</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center"><i class="fa-solid fa-shield-halved"></i> Check the name before you send. Transfers are instant and can’t be reversed.</p>
      </form>
      <aside class="sticky-side"><div class="card pad cash-card" style="margin-bottom:1rem"><div class="card-head"><h3><i class="fa-solid fa-link" style="color:var(--brand);margin-right:.35rem"></i>Send money by link</h3></div>
        <p class="muted" style="font-size:.86rem;margin:0 0 .8rem">Not on ${esc(CFG.brand || 'Master VTU')} yet? Send a link on WhatsApp or SMS. They sign up free and claim it into their wallet. Not claimed in 7 days? It comes back to you.</p>
        <button type="button" class="btn btn-soft btn-block" id="cashNew"><i class="fa-solid fa-link"></i> Create a money link</button>
        <div id="cashMine" style="margin-top:.8rem"></div></div>
        <div class="card pad" style="margin-bottom:1rem"><div class="card-head"><h3>Receive money</h3></div>
        <p class="muted" style="font-size:.86rem;margin:0 0 .7rem">Other customers can send to your phone number or email:</p>
        <div class="kv">${me.phone ? `<div><span>Phone</span><strong class="mono">${esc(me.phone)} <button type="button" class="icon-btn sm" data-copy="${esc(me.phone)}" aria-label="Copy phone number"><i class="fa-regular fa-copy"></i></button></strong></div>` : ''}<div><span>Email</span><strong>${esc(me.email)}</strong></div></div></div>
        <div class="card pad"><div class="card-head"><h3>Good to know</h3></div>
        <ul style="font-size:.86rem;color:var(--text-2);display:flex;flex-direction:column;gap:.5rem;padding-left:1rem">
          <li>To receive money, share your phone number or email.</li>
          <li>Money arrives in their wallet immediately, and you both get a receipt.</li>
          <li>They can spend it on data, airtime and bills right away.</li></ul></div></aside>
    </div>
    <div class="two-col" id="reqPane" hidden>
      <form class="card pad" id="reqForm" novalidate>
        <div class="step-label"><span>1</span>How much do you need?</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="6" inputmode="numeric" placeholder="Amount"></div><div class="err"></div>
          <div class="chips" id="reqChips">${[500, 1000, 2000, 5000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
        <div class="field"><label>What is it for? (optional)</label><input class="input" name="note" maxlength="80" placeholder="e.g. For data, Lunch money"><div class="err"></div></div>
        <div class="step-label"><span>2</span>Who should pay?</div>
        <div class="field"><input class="input" name="to" autocomplete="off" placeholder="Their phone number or email"><div class="err"></div>
          <div class="hint">They must have a ${esc(CFG.brand || 'Master VTU')} account. Not on ${esc(CFG.brand || 'Master VTU')} yet? Use <strong>Share a link</strong>.</div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="reqSend"><i class="fa-solid fa-paper-plane"></i> Send request</button>
        <button class="btn btn-soft btn-lg btn-block" type="button" id="reqShare" style="margin-top:.6rem"><i class="fa-solid fa-share-nodes"></i> Share a link instead (WhatsApp, SMS…)</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center"><i class="fa-solid fa-shield-halved"></i> Nothing is taken from anyone without their PIN. Requests expire after 7 days.</p>
      </form>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>My requests</h3></div><div id="reqMine"><p class="faint" style="font-size:.85rem">Loading…</p></div></div></aside>
    </div>`;
  const form = $('#sendForm');
  const draw = () => {
    $('#foundBox').innerHTML = st.found ? `<div class="verified"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(st.found.name)}</strong>${esc(CFG.brand || 'Master VTU')} customer</div></div>` : '';
    const a = parseInt(form.elements.amount.value || '0', 10);
    $$('#amtChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    $('#sendBtn').innerHTML = !st.found ? 'Find the person first' : a ? `Send ${fmt2(a)} to ${esc(st.found.name)}` : 'Enter an amount';
  };
  const find = async () => {
    clearErrors(form);
    const to = form.elements.to.value.trim();
    if (!to) { fieldError(form, 'to', 'Enter their phone number or email.'); return false; }
    const token = ++st.looking, btn = $('#findBtn'); setBusy(btn, true, '');
    try { const r = await api('/transfer/lookup', { method: 'POST', body: { to } }); if (token !== st.looking) return false; st.found = r; draw(); return true; }
    catch (err) {
      if (token === st.looking) {
        st.found = null; draw(); fieldError(form, 'to', err.message);
        if (err.status === 404) { // not a customer yet: offer a money link they can claim after signing up
          const e = form.elements.to.closest('.field')?.querySelector('.err');
          if (e) { e.insertAdjacentHTML('beforeend', ' <button type="button" class="link-btn" id="toCashLink">Send by link instead</button>'); $('#toCashLink').addEventListener('click', () => newCashLink(loadCash)); }
        }
      }
      return false;
    }
    finally { setBusy(btn, false); }
  };
  $('#findBtn').addEventListener('click', find);
  form.elements.to.addEventListener('input', () => { st.found = null; st.looking++; draw(); });
  form.elements.to.addEventListener('change', () => { if (form.elements.to.value.trim()) find(); });
  form.elements.amount.addEventListener('input', draw);
  $('#amtChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  draw();
  if (form.elements.to.value) find();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!st.found && !(await find())) return;
    const a = parseInt(form.elements.amount.value || '0', 10);
    if (!(a >= 50)) return fieldError(form, 'amount', 'Enter at least ₦50.');
    if (me.wallet < a) return insufficientModal(a);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const to = form.elements.to.value.trim(), note = form.elements.note.value.trim(), who = st.found.name;
    if (noteProblem(note)) return fieldError(form, 'note', noteProblem(note));
    const r = await askPin({ title: `Send ${fmt(a)} to ${who}`, sub: 'This can’t be reversed.', icon: 'fa-paper-plane', button: `Send ${fmt(a)}`,
      onPin: async pin => {
        try { return await api('/transfer', { method: 'POST', body: { to, amount: String(a), note, pin } }); }
        catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(a); return null; } throw err; }
      } });
    if (!r) return;
    me = r.user; refreshChrome(); cacheTxns([r.transaction]); showReceipt(r.transaction, true);
  });

  /* ---- Request money ---- */
  const setTab = t => {
    $$('#sendTabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
    $('#sendPane').hidden = t !== 'send'; $('#reqPane').hidden = t !== 'request';
  };
  $('#sendTabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); });
  setTab(params.get('tab') === 'request' ? 'request' : 'send');
  const rf = $('#reqForm');
  $('#reqChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; rf.elements.amount.value = b.dataset.amt; $$('#reqChips .chip').forEach(c => c.classList.toggle('active', c === b)); });
  const drawRequests = d => {
    $('#reqIncoming').innerHTML = d.incoming.length ? `<div class="card pad req-in" style="margin-bottom:1rem"><div class="card-head"><h3><i class="fa-solid fa-bell" style="color:var(--brand)"></i> Requests for you</h3></div>
      ${d.incoming.map(r => `<div class="req-row"><span class="req-main"><strong>${esc(r.from)}</strong> is requesting <strong class="mono">${fmt2(r.amount)}</strong>${r.note ? `<small>“${esc(r.note)}”</small>` : ''}<small class="faint">${esc(timeAgo(r.createdAt))}</small></span>
        <span class="req-acts"><button type="button" class="btn btn-primary btn-sm" data-rpay="${esc(r.id)}">Pay</button><button type="button" class="btn btn-ghost btn-sm" data-rno="${esc(r.id)}">Decline</button></span></div>`).join('')}</div>` : '';
    const label = { open: ['pending', 'Waiting'], paid: ['success', 'Paid'], declined: ['failed', 'Declined'], cancelled: ['failed', 'Cancelled'], expired: ['failed', 'Expired'] };
    $('#reqMine').innerHTML = d.outgoing.length ? `<div class="txn-list">${d.outgoing.map(r => `<div class="txn" style="cursor:default">${svcIcon('transfer', 'txn-ic xs')}<span class="txn-main"><span class="txn-title">${fmt2(r.amount)} · ${r.link ? 'Shared link' : esc(r.to || '')}</span>
      <span class="txn-sub">${r.note ? esc(r.note) + ' · ' : ''}${r.paidBy ? 'Paid by ' + esc(r.paidBy) + ' · ' : ''}${esc(timeAgo(r.createdAt))}</span>
      ${r.status === 'open' ? `<span class="req-mine-acts">${r.url ? `<button type="button" class="link-btn" data-rshare="${esc(r.id)}">Share again</button> · ` : ''}<button type="button" class="link-btn" data-rcancel="${esc(r.id)}">Cancel</button></span>` : ''}</span>
      <span class="pill ${label[r.status][0]}">${label[r.status][1]}</span></div>`).join('')}</div>` : '<p class="faint" style="font-size:.85rem">No requests yet. Ask a friend or family member to pay you, or share a link on WhatsApp.</p>';
    st.reqs = d;
  };
  const loadRequests = async () => { try { drawRequests(await api('/requests')); } catch { $('#reqMine').innerHTML = '<p class="faint" style="font-size:.85rem">Couldn’t load your requests.</p>'; } };
  const after = () => loadRequests();
  const valid = () => {
    clearErrors(rf);
    const a = parseInt(rf.elements.amount.value || '0', 10);
    if (!(a >= 50)) { fieldError(rf, 'amount', 'Enter at least ₦50.'); return null; }
    const note = rf.elements.note.value.trim();
    if (noteProblem(note)) { fieldError(rf, 'note', noteProblem(note)); return null; }
    return { amount: String(a), note };
  };
  rf.addEventListener('submit', async e => {
    e.preventDefault();
    const v = valid(); if (!v) return;
    const to = rf.elements.to.value.trim();
    if (!to) return fieldError(rf, 'to', 'Enter their phone number or email, or tap Share a link.');
    const btn = $('#reqSend'); setBusy(btn, true, 'Sending…');
    try {
      const r = await api('/requests', { method: 'POST', body: { ...v, to } });
      toast(`Request sent to ${r.request.to}. We’ll tell you when they pay.`);
      rf.reset(); $$('#reqChips .chip').forEach(c => c.classList.remove('active')); loadRequests();
    } catch (err) { showFormError(rf, err); }
    finally { setBusy(btn, false); }
  });
  $('#reqShare').addEventListener('click', async e => {
    const v = valid(); if (!v) return;
    const btn = e.currentTarget; setBusy(btn, true, 'Making link…');
    try { const r = await api('/requests', { method: 'POST', body: { ...v, share: true } }); rf.reset(); loadRequests(); shareRequest(r.request); }
    catch (err) { showFormError(rf, err); }
    finally { setBusy(btn, false); }
  });
  const onReqClick = async e => {
    const pay = e.target.closest('[data-rpay]'), no = e.target.closest('[data-rno]'), sh = e.target.closest('[data-rshare]'), cx = e.target.closest('[data-rcancel]');
    const find = id => [...(st.reqs?.incoming || []), ...(st.reqs?.outgoing || [])].find(r => r.id === id);
    if (pay) return payRequest(find(pay.dataset.rpay), null, after);
    if (no) return declineRequest(find(no.dataset.rno), after);
    if (sh) return shareRequest(find(sh.dataset.rshare));
    if (cx) {
      if (!(await confirmDialog({ title: 'Cancel this request?', message: 'Nobody will be able to pay it after this.', okText: 'Cancel request', danger: true }))) return;
      try { await api(`/requests/${cx.dataset.rcancel}/cancel`, { method: 'POST', body: {} }); toast('Request cancelled.'); loadRequests(); } catch (err) { toast(err.message, 'error'); }
    }
  };
  $('#reqIncoming').addEventListener('click', onReqClick);
  $('#reqPane').addEventListener('click', onReqClick);
  await loadRequests();
  // Money links: the sender's list (with Cancel), and the claim screen when opened from a link (?cash=<token>).
  const loadCash = async () => {
    let d; try { d = await api('/cashlinks'); } catch { return; }
    const pill = s => `<span class="pill ${s === 'claimed' ? 'success' : s === 'open' ? 'pending' : 'neutral'}">${s === 'open' ? 'Waiting' : s === 'claimed' ? 'Claimed' : s === 'cancelled' ? 'Cancelled' : 'Refunded'}</span>`;
    $('#cashMine').innerHTML = d.links.length ? `<div class="txn-list">${d.links.slice(0, 6).map(l => `<div class="txn" style="cursor:default">${svcIcon('transfer', 'txn-ic xs')}<span class="txn-main"><span class="txn-title">${fmt2(l.amount)}${l.note ? ' · ' + esc(l.note) : ''}</span>
      <span class="txn-sub">${l.claimedBy ? 'Claimed by ' + esc(l.claimedBy) + ' · ' : ''}${esc(timeAgo(l.createdAt))}${l.status === 'open' ? ` · <button type="button" class="link-btn" data-ccancel="${esc(l.id)}">Cancel</button>` : ''}</span></span>${pill(l.status)}</div>`).join('')}</div>` : '';
  };
  $('#cashNew').addEventListener('click', () => newCashLink(loadCash));
  $('#cashMine').addEventListener('click', async e => {
    const b = e.target.closest('[data-ccancel]'); if (!b) return;
    if (!(await confirmDialog({ title: 'Cancel this money link?', message: 'The link will stop working and the full amount goes back to your wallet.', okText: 'Cancel link', danger: true }))) return;
    try { const r = await api(`/cashlinks/${encodeURIComponent(b.dataset.ccancel)}`, { method: 'DELETE' }); me = r.user; refreshChrome(); toast('Link cancelled. The money is back in your wallet.'); loadCash(); } catch (err) { toast(err.message, 'error'); }
  });
  loadCash();
  if (params.get('cash')) openCashClaim(params.get('cash'));
  // Opened from a notification (?req=<id>) or a shared link (?link=<token>): show that request straight away.
  try {
    if (params.get('req')) { const r = (await api(`/requests/${encodeURIComponent(params.get('req'))}`)).request; openRequest(r, null, after); }
    else if (params.get('link')) { const tk = params.get('link'); const r = (await api(`/requests/link/${encodeURIComponent(tk)}`)).request; openRequest(r, tk, after); }
  } catch (err) { toast(err.message, 'error'); }
}

/** The same note rule as the server (src/routes/transfer.js cleanNote), checked before the PIN screen. */
function noteProblem(note) {
  const bad = /https?:|www\.|\b[a-z0-9-]+\.(com|ng|net|org|io|ly|me|link|xyz|app)\b|wa\.me|t\.me|master\s*-?\s*vtu|\badmin|customer\s*care|\bpin\b|\botp\b|\bbvn\b|\bnin\b|password|passcode|verif|unlock|activat|suspend|block(ed)? account|refund team/i;
  return note && (bad.test(note) || /(?:\d[\s.-]?){10,}/.test(note)) ? 'Keep the note short and simple, e.g. “For lunch”. Links, phone numbers and words about PINs, codes or accounts aren’t allowed.' : '';
}
/** Send money by link: amount and note, PIN, then the link to share. */
function newCashLink(after) {
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-link"></i></span><div><h3>Send money by link</h3><p>For someone who isn’t on ${esc(CFG.brand || 'Master VTU')} yet, or whose number you don’t have.</p></div></div>
    <form id="cashForm" novalidate>
      <div class="field"><label>Amount</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="6" inputmode="numeric" placeholder="Amount"></div><div class="err"></div>
        <div class="chips">${[500, 1000, 2000, 5000].map(v => `<button type="button" class="chip" data-camt="${v}">${fmt(v)}</button>`).join('')}</div><div class="hint">Wallet balance: ${fmt2(me.wallet)}</div></div>
      <div class="field"><label>Note (optional)</label><input class="input" name="note" maxlength="80" placeholder="e.g. Happy birthday"><div class="err"></div></div>
      <p class="faint" style="font-size:.8rem;margin:.2rem 0 1rem"><i class="fa-solid fa-shield-halved"></i> Anyone who has the link can claim it, so send it only to the right person. You can cancel it until it’s claimed.</p>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-lock"></i> Continue</button></form>`);
  const form = $('#cashForm', box);
  box.addEventListener('click', e => { const c = e.target.closest('[data-camt]'); if (c) form.elements.amount.value = c.dataset.camt; });
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const a = parseInt(form.elements.amount.value || '0', 10), note = form.elements.note.value.trim();
    if (!(a >= 50)) return fieldError(form, 'amount', 'Enter at least ₦50.');
    if (noteProblem(note)) return fieldError(form, 'note', noteProblem(note));
    if (me.wallet < a) { closeModal(); return insufficientModal(a); }
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const r = await askPin({ title: `Money link of ${fmt(a)}`, sub: 'The money is held until someone claims the link.', icon: 'fa-link', button: `Create link · ${fmt(a)}`,
      onPin: async pin => {
        try { return await api('/cashlinks', { method: 'POST', body: { amount: String(a), note, pin } }); }
        catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(a); return null; } throw err; }
      } });
    if (!r) return;
    me = r.user; refreshChrome(); after?.(); shareCashLink(r.link);
  });
}
function shareCashLink(l) {
  const text = `I sent you ${fmt(l.amount)}${l.note ? ' (' + l.note + ')' : ''} on ${CFG.brand || 'Master VTU'}. Tap to claim it into your wallet:`;
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:#25D366"><i class="fa-solid fa-share-nodes"></i></span><div><h3>Your money link is ready</h3><p>${fmt2(l.amount)}${l.note ? ' · ' + esc(l.note) : ''}</p></div></div>
    <p class="muted" style="font-size:.88rem;margin:0 0 .8rem">Send it now: this is the only time the link is shown. Not claimed by ${esc(new Date(l.expiresAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}? The money comes back to you.</p>
    <div class="input-group" style="margin-bottom:.8rem"><input class="input mono" readonly value="${esc(l.url)}" style="font-size:.8rem"><button type="button" class="btn btn-soft" id="clCopy">Copy</button></div>
    <a class="btn btn-primary btn-lg btn-block" href="https://wa.me/?text=${encodeURIComponent(text + ' ' + l.url)}" target="_blank" rel="noopener" style="background:#25D366;border-color:#25D366"><i class="fa-brands fa-whatsapp"></i> Share on WhatsApp</a>
    ${navigator.share ? '<button class="btn btn-soft btn-block" id="clNative" style="margin-top:.5rem"><i class="fa-solid fa-share-nodes"></i> More ways to share</button>' : ''}
    <button class="btn btn-ghost btn-block" data-close style="margin-top:.5rem">Done</button>`);
  $('#clCopy', box).addEventListener('click', () => copyText(l.url, 'Link copied'));
  $('#clNative', box)?.addEventListener('click', () => navigator.share({ title: 'Money for you', text, url: l.url }).catch(() => {}));
}
/** Someone opened a money link: show who sent how much, then claim it into the wallet. */
async function openCashClaim(token) {
  let l;
  try { l = (await api(`/cashlinks/claim/${encodeURIComponent(token)}`)).link; } catch (err) { return toast(err.message, 'error'); }
  if (l.mine) return toast(l.status === 'open' ? 'This is your own money link. Share it with the person, or cancel it below to get the money back.' : 'This is your own money link.', 'info');
  if (l.status !== 'open') return toast(l.status === 'claimed' ? 'This money link has already been claimed.' : 'This money link is no longer available.', 'info');
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--success)"><i class="fa-solid fa-gift"></i></span><div><h3>${esc(l.from)} sent you ${fmt2(l.amount)}</h3><p>${l.note ? '“' + esc(l.note) + '”' : 'Money link'}</p></div></div>
    <p class="muted" style="font-size:.88rem;margin:0 0 1rem">Claim it into your ${esc(CFG.brand || 'Master VTU')} wallet. You can spend it on data, airtime and bills straight away.</p>
    <button class="btn btn-primary btn-lg btn-block" id="clClaim"><i class="fa-solid fa-wallet"></i> Claim ${fmt2(l.amount)}</button>
    <button class="btn btn-ghost btn-block" data-close style="margin-top:.5rem">Not now</button>`);
  $('#clClaim', box).addEventListener('click', async e => {
    setBusy(e.currentTarget, true, 'Claiming…');
    try { const r = await api(`/cashlinks/claim/${encodeURIComponent(token)}`, { method: 'POST', body: {} }); me = r.user; refreshChrome(); cacheTxns([r.transaction]); showReceipt(r.transaction, true); }
    catch (err) { setBusy(e.currentTarget, false); toast(err.message, 'error'); }
  });
}
/** One request, before paying: who is asking, how much, and the choices. */
function openRequest(r, token, after) {
  if (!r) return;
  if (r.mine) { if (r.status === 'open' && r.url) shareRequest(r); else toast(`This is your own request (${r.status}).`, 'info'); return; }
  if (r.status !== 'open') return toast(r.status === 'paid' ? 'This request has already been paid.' : 'This request is no longer open.', 'info');
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-hand-holding-dollar"></i></span><div><h3>${esc(r.from)} is requesting ${fmt2(r.amount)}</h3><p>${r.note ? '“' + esc(r.note) + '”' : 'Money request'}</p></div></div>
    <div class="kv"><div><span>From</span><strong>${esc(r.from)}</strong></div><div><span>Amount</span><strong class="mono">${fmt2(r.amount)}</strong></div><div><span>Your wallet</span><strong class="mono">${fmt2(me.wallet)}</strong></div></div>
    <p class="faint" style="font-size:.8rem;margin:.2rem 0 1rem"><i class="fa-solid fa-shield-halved"></i> Only pay people you know. Payments can’t be reversed. ${esc(CFG.brand || 'Master VTU')} will never ask you to pay a request.</p>
    <button class="btn btn-primary btn-lg btn-block" id="rqPay"><i class="fa-solid fa-lock"></i> Pay ${fmt2(r.amount)}</button>
    ${r.link ? '<button class="btn btn-ghost btn-block" data-close style="margin-top:.5rem">Not now</button>' : '<button class="btn btn-ghost btn-block" id="rqNo" style="margin-top:.5rem">Decline</button>'}`);
  $('#rqPay', box).addEventListener('click', () => payRequest(r, token, after));
  $('#rqNo', box)?.addEventListener('click', () => declineRequest(r, after));
}
async function payRequest(r, token, after) {
  if (!r) return;
  if (me.wallet < r.amount) return insufficientModal(r.amount);
  if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
  const res = await askPin({ title: `Pay ${fmt(r.amount)} to ${r.from}`, sub: `${r.note ? '“' + r.note + '” · ' : ''}This can’t be reversed.`, icon: 'fa-hand-holding-dollar', button: `Pay ${fmt(r.amount)}`,
    onPin: async pin => {
      try { return await api(`/requests/${r.id}/pay`, { method: 'POST', body: { pin, ...(token ? { token } : {}) } }); }
      catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(r.amount); return null; } throw err; }
    } });
  if (!res) return;
  me = res.user; refreshChrome(); cacheTxns([res.transaction]); showReceipt(res.transaction, true); after?.();
}
function declineRequest(r, after) {
  if (!r) return;
  const box = openModal(`<h3>Decline ${esc(r.from)}’s request?</h3><p class="muted" style="font-size:.9rem;margin:.4rem 0 1rem">${fmt2(r.amount)}${r.note ? ' · “' + esc(r.note) + '”' : ''}. They’ll be told you declined.</p>
    <button class="btn btn-primary btn-block" id="rqDec">Decline</button>
    <button class="btn btn-block" id="rqBlock" style="margin-top:.5rem;color:var(--danger)"><i class="fa-solid fa-ban"></i> Decline and block ${esc(r.from)}</button>
    <p class="faint" style="font-size:.78rem;margin-top:.6rem;text-align:center">Blocked people can’t send you requests again.</p>`);
  const go = async block => {
    try { await api(`/requests/${r.id}/decline`, { method: 'POST', body: { block } }); closeModal(); toast(block ? `Declined. ${r.from} can’t send you requests any more.` : 'Request declined.'); after?.(); }
    catch (err) { toast(err.message, 'error'); }
  };
  $('#rqDec', box).addEventListener('click', () => go(false));
  $('#rqBlock', box).addEventListener('click', () => go(true));
}
/** Share a request link: WhatsApp, the phone's share sheet, or copy. */
function shareRequest(r) {
  if (!r?.url) return;
  const text = `Hi, please send me ${fmt(r.amount)}${r.note ? ' for ' + r.note : ''} on ${CFG.brand || 'Master VTU'}. Tap to pay: ${r.url}`;
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:#25D366"><i class="fa-solid fa-share-nodes"></i></span><div><h3>Share your request</h3><p>${fmt2(r.amount)}${r.note ? ' · ' + esc(r.note) : ''}</p></div></div>
    <p class="muted" style="font-size:.88rem;margin:0 0 1rem">Anyone with this link can pay you once from their wallet. New customers can sign up first. It expires on ${esc(new Date(r.expiresAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}.</p>
    <a class="btn btn-primary btn-lg btn-block" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener" style="background:#25D366;border-color:#25D366"><i class="fa-brands fa-whatsapp"></i> Share on WhatsApp</a>
    ${navigator.share ? '<button class="btn btn-soft btn-block" id="rqNative" style="margin-top:.5rem"><i class="fa-solid fa-share-nodes"></i> More ways to share</button>' : ''}
    <button class="btn btn-ghost btn-block" id="rqCopy" style="margin-top:.5rem"><i class="fa-regular fa-copy"></i> Copy link</button>`);
  $('#rqNative', box)?.addEventListener('click', () => navigator.share({ title: 'Money request', text: text.replace(/\s*Tap to pay: \S+$/, ' Tap to pay:'), url: r.url }).catch(() => {}));
  $('#rqCopy', box).addEventListener('click', () => copyText(r.url, 'Link copied'));
}

/* =====================================================================
   FUND BETTING
   ===================================================================== */
function pageInternet(params) {
  const I = CAT.internet;
  const S = I?.providers?.[0];
  if (!S) {
    $('#appMain').innerHTML = `<div class="page-head"><div><h1>Internet</h1></div></div><div class="card pad">${emptyState('fa-globe', 'Internet renewals are not available right now', 'Please check back later.')}</div>`;
    return;
  }
  const tabs = [['data', 'Data plans'], ['voice', 'Voice'], ...(S.airtime ? [['airtime', 'Airtime']] : [])].filter(([k]) => k === 'airtime' || S.plans.some(p => p.type === k));
  const st = { tab: tabs[0][0], plan: null, verified: null, verifying: 0 };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Internet</h1><p>Renew your Smile home or office internet: data plans, voice bundles and airtime.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Provider</div>
        <div class="net-row" id="provRow"><button type="button" class="opt active"><span class="net-logo" style="background:${S.color};color:#fff">Sm</span><span>Smile</span></button><button type="button" class="opt" disabled title="Coming soon" style="opacity:.55"><span class="net-logo" style="background:#0B5ED7;color:#fff">Sp</span><span>Spectranet<small>Coming soon</small></span></button></div>
        <div class="step-label"><span>2</span>Smile account ID</div>
        ${benefChips('internet')}
        <div class="field"><div class="input-group"><input class="input mono" name="account" data-digits maxlength="15" inputmode="numeric" autocomplete="off" placeholder="Your Smile account ID" value="${esc(params.get('account') || '')}"><button type="button" class="btn btn-soft" id="verifyBtn" style="height:48px">Verify</button></div>
          <div class="hint">It’s on your Smile router, SIM pack or the Smile app. We check the name before you pay.</div><div class="err"></div></div>
        <div id="verifiedBox"></div>
        <div class="step-label"><span>3</span>Choose what to buy</div>
        <div class="seg" id="netTabs" role="tablist" style="margin-bottom:.8rem">${tabs.map(([k, l]) => `<button type="button" role="tab" data-tab="${k}">${l}</button>`).join('')}</div>
        <div id="planBox"></div>
        <label class="check"><input type="checkbox" name="save"> Save this account</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Verify account to continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div></aside>
    </div>`;
  const form = $('#svcForm');
  const amt = () => parseInt(form.elements.amount?.value || '0', 10);
  const drawPlans = () => {
    $$('#netTabs [data-tab]').forEach(b => { b.classList.toggle('active', b.dataset.tab === st.tab); b.setAttribute('aria-selected', b.dataset.tab === st.tab); });
    $('#planBox').innerHTML = st.tab === 'airtime'
      ? `<div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="${fmt(S.airtime.min)} – ${fmt(S.airtime.max)}"></div><div class="err"></div>
          <div class="chips" id="amtChips">${[500, 1000, 2000, 5000, 10000].filter(v => v >= S.airtime.min && v <= S.airtime.max).map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>`
      : `<div class="plan-grid" id="pkgGrid">${S.plans.filter(p => p.type === st.tab).map(p => `<button type="button" class="plan ${st.plan?.code === p.code ? 'active' : ''}" data-code="${esc(p.code)}"><div class="p-size" style="font-size:.95rem">${esc(p.name)}</div><div class="p-val">${esc(p.validity || '')}</div><div class="p-price">${fmt(p.price)}</div></button>`).join('')}</div>`;
  };
  const draw = () => {
    $('#verifiedBox').innerHTML = st.verified ? `<div class="verified"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(st.verified.name)}</strong>Smile account found</div></div>` : '';
    $$('#amtChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === amt()));
    const price = st.tab === 'airtime' ? amt() : st.plan?.price || 0;
    const what = st.tab === 'airtime' ? (price ? `Airtime ${fmt(price)}` : 'Airtime') : st.plan ? `${st.plan.name}${st.plan.validity ? ' · ' + st.plan.validity : ''}` : '—';
    $('#sum').innerHTML = `<div class="kv"><div><span>Provider</span><strong>Smile</strong></div><div><span>Account ID</span><strong class="mono">${esc(form.elements.account.value || '—')}</strong></div><div><span>Customer</span><strong>${esc(st.verified?.name || 'Not verified')}</strong></div><div><span>Plan</span><strong>${esc(what)}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(price)}</strong></div>`;
    $('#payBtn').innerHTML = !st.verified ? 'Verify account to continue' : price ? `Continue · ${fmt2(price)}` : st.tab === 'airtime' ? 'Enter an amount' : 'Choose a plan';
  };
  const verify = async () => {
    clearErrors(form);
    const account = form.elements.account.value.replace(/\s+/g, '');
    if (!/^\d{6,15}$/.test(account)) { fieldError(form, 'account', 'Enter your Smile account ID.'); return false; }
    const token = ++st.verifying;
    const btn = $('#verifyBtn'); setBusy(btn, true, '');
    try {
      const r = await api('/verify/smile', { method: 'POST', body: { provider: 'smile', account } });
      if (token !== st.verifying) return false;
      st.verified = r; draw(); return true;
    } catch (err) {
      if (token === st.verifying) { st.verified = null; draw(); fieldError(form, 'account', err.message); }
      return false;
    } finally { setBusy(btn, false); }
  };
  $('#netTabs').addEventListener('click', e => { const b = e.target.closest('[data-tab]'); if (!b) return; st.tab = b.dataset.tab; st.plan = null; drawPlans(); draw(); });
  $('#planBox').addEventListener('click', e => {
    const p = e.target.closest('[data-code]'); if (p) { st.plan = S.plans.find(x => x.code === p.dataset.code) || null; drawPlans(); draw(); return; }
    const a = e.target.closest('[data-amt]'); if (a) { form.elements.amount.value = a.dataset.amt; draw(); }
  });
  $('#planBox').addEventListener('input', draw);
  form.elements.account.addEventListener('input', () => { st.verified = null; st.verifying++; draw(); });
  form.elements.account.addEventListener('change', () => { if (form.elements.account.value.trim()) verify(); });
  $('#verifyBtn').addEventListener('click', verify);
  bindBenef(form, b => { form.elements.account.value = b.number; st.verified = null; draw(); verify(); });
  drawPlans(); draw();
  if (form.elements.account.value) verify();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!st.verified && !(await verify())) return;
    const account = form.elements.account.value.replace(/\s+/g, '');
    const save = form.elements.save.checked;
    if (st.tab === 'airtime') {
      const a = amt();
      if (!(a >= S.airtime.min && a <= S.airtime.max)) return fieldError(form, 'amount', `Enter an amount from ${fmt(S.airtime.min)} to ${fmt(S.airtime.max)}.`);
      return checkout({
        service: 'internet', title: `Smile airtime ${fmt(a)}`, amount: a, fee: 0,
        fields: [['Provider', 'Smile'], ['Plan', 'Airtime'], ['Account ID', account], ['Customer', st.verified.name]],
        payload: { provider: 'smile', account, plan: 'airtime', amount: String(a), saveBeneficiary: save },
      });
    }
    if (!st.plan) { pointTo($('#pkgGrid'), 'Choose a plan.'); return; }
    const p = st.plan;
    checkout({
      service: 'internet', title: `Smile ${p.name}`, amount: p.price, fee: 0,
      fields: [['Provider', 'Smile'], ['Plan', p.validity ? `${p.name} · ${p.validity}` : p.name], ['Account ID', account], ['Customer', st.verified.name]],
      payload: { provider: 'smile', account, plan: p.code, saveBeneficiary: save },
    });
  });
}

/* =====================================================================
   GIFT BY LINK: pay for data or airtime now, send a link, the friend claims it with their own number
   ===================================================================== */
async function pageGift(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/gifts');
  if (isStale()) return;
  const st = { kind: params.get('kind') === 'airtime' ? 'airtime' : 'data', net: 'MTN', planId: null, gifts: d.gifts };
  const statusTxt = g => ({ open: ['Waiting to be claimed', 'pending'], claimed: [`Claimed${g.claimedBy ? ' by ' + g.claimedBy : ''}`, 'success'], refunded: ['Refunded', 'refunded'] }[g.status] || [g.status, '']);
  const listHtml = () => st.gifts.length ? st.gifts.map(g => { const [txt, cls] = statusTxt(g); return `<div class="gift-row">
      <span class="txn-ic" style="--c:#FF6A3D"><i class="fa-solid fa-gift"></i></span>
      <div class="gift-main"><strong>${esc(g.label)}</strong><small>${fmt2(g.amount)} · ${esc(new Date(g.createdAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}${g.message ? ' · “' + esc(g.message) + '”' : ''}</small></div>
      <span class="pill ${cls}">${esc(txt)}</span>
      ${g.status === 'open' ? `<button class="icon-btn" data-gift-cancel="${esc(g.id)}" title="Cancel and refund" aria-label="Cancel and refund"><i class="fa-solid fa-xmark"></i></button>` : ''}</div>`; }).join('')
    : `<p class="faint" style="margin:0">Gifts you create show here, with who claimed them.</p>`;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Gift by link</h1><p>Pay for data or airtime now and send a link. Your friend opens it and enters their own number to receive it. Great for birthdays, staff and promotions.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="giftForm" novalidate>
        <div class="seg" id="giftKind" style="margin-bottom:1rem"><button type="button" data-k="data"><i class="fa-solid fa-wifi"></i> Data</button><button type="button" data-k="airtime"><i class="fa-solid fa-mobile-screen-button"></i> Airtime</button></div>
        <div id="giftWhat"></div>
        <div class="field"><label>Message (optional)</label><input class="input" name="message" maxlength="140" placeholder="Happy birthday! 🎉" autocomplete="off"><div class="err"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="giftBtn">Create gift link</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center"><i class="fa-solid fa-circle-info"></i> The money leaves your wallet now. Not claimed in ${d.days} days? It all comes back to your wallet. You can cancel any time before it’s claimed.</p>
      </form>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>Your gifts</h3></div><div id="giftList">${listHtml()}</div></div></aside>
    </div>`;
  const form = $('#giftForm');
  const plan = () => CAT.plans.find(p => p.id === st.planId);
  const draw = () => {
    $$('#giftKind [data-k]').forEach(b => b.classList.toggle('active', b.dataset.k === st.kind));
    if (st.kind === 'data') {
      const plans = activePlans(st.net);
      if (!plans.some(p => p.id === st.planId)) st.planId = null;
      $('#giftWhat').innerHTML = `<div class="step-label"><span>1</span>Network</div><div class="net-row" id="giftNet">${netOptions(st)}</div>
        <div class="step-label"><span>2</span>Data plan</div>
        <div class="field"><select class="select input" name="plan" id="giftPlan"><option value="">Choose a plan</option>${plans.map(p => `<option value="${esc(p.id)}" ${p.id === st.planId ? 'selected' : ''}>${esc(planName(p))} ${esc(p.type)} · ${esc(p.validity)} · ${fmt(p.price)}</option>`).join('')}</select><div class="hint">Your friend needs ${anNet(st.net)} line to receive it.</div><div class="err"></div></div>`;
    } else {
      $('#giftWhat').innerHTML = `<div class="field"><label>Airtime amount</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="100 – 20,000"></div>
        <div class="hint">Works on any network: your friend chooses theirs.${CFG.fees.airtimeDiscount > 0 ? ` You pay ${Math.round(CFG.fees.airtimeDiscount * 1000) / 10}% less.` : ''}</div><div class="err"></div>
        <div class="chips" id="giftAmts">${[200, 500, 1000, 2000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>`;
    }
    const price = st.kind === 'data' ? plan()?.price || 0 : Math.round(parseInt(form.elements.amount?.value || '0', 10) * (1 - (CFG.fees.airtimeDiscount || 0)) * 100) / 100;
    $('#giftBtn').innerHTML = price ? `Pay ${fmt2(price)} & create link` : 'Create gift link';
  };
  const price = () => st.kind === 'data' ? plan()?.price || 0 : Math.round(parseInt(form.elements.amount?.value || '0', 10) * (1 - (CFG.fees.airtimeDiscount || 0)) * 100) / 100;
  const label = () => $('#giftBtn').innerHTML = price() ? `Pay ${fmt2(price())} & create link` : 'Create gift link';
  $('#giftKind').addEventListener('click', e => { const b = e.target.closest('[data-k]'); if (!b) return; st.kind = b.dataset.k; draw(); });
  $('#giftWhat').addEventListener('click', e => {
    const n = e.target.closest('[data-net]'); if (n) { st.net = n.dataset.net; draw(); return; }
    const a = e.target.closest('[data-amt]'); if (a) { form.elements.amount.value = a.dataset.amt; label(); }
  });
  $('#giftWhat').addEventListener('change', e => { if (e.target.id === 'giftPlan') { st.planId = e.target.value || null; label(); } });
  $('#giftWhat').addEventListener('input', label);
  $('#giftList').addEventListener('click', async e => {
    const b = e.target.closest('[data-gift-cancel]'); if (!b) return;
    if (!(await confirmDialog({ title: 'Cancel this gift?', message: 'The link stops working and the full amount goes back to your wallet.', okText: 'Cancel gift', danger: true }))) return;
    try { const r = await api('/gifts/' + encodeURIComponent(b.dataset.giftCancel), { method: 'DELETE' }); st.gifts = r.gifts; me = r.user; refreshChrome(); $('#giftList').innerHTML = listHtml(); toast('Gift cancelled. The money is back in your wallet.', 'success'); }
    catch (err) { toast(err.message, 'error'); }
  });
  draw();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const body = { service: st.kind, message: form.elements.message.value.trim() };
    if (st.kind === 'data') { if (!st.planId) return fieldError(form, 'plan', 'Choose a data plan.'); body.planId = st.planId; }
    else { const a = parseInt(form.elements.amount.value || '0', 10); if (!(a >= 100 && a <= 20000)) return fieldError(form, 'amount', 'Enter an amount from ₦100 to ₦20,000.'); body.amount = String(a); }
    const total = price();
    if (me.wallet < total) return insufficientModal(total);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const what = st.kind === 'data' ? `${st.net} ${planName(plan())}` : `${fmt(+body.amount)} airtime`;
    const r = await askPin({ title: `Gift ${what}`, sub: `${fmt2(total)} from your wallet. You’ll get a link to send.`, icon: 'fa-gift', button: `Pay ${fmt2(total)}`,
      onPin: async pin => {
        try { return await api('/gifts', { method: 'POST', body: { ...body, pin } }); }
        catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(total); return null; } throw err; }
      } });
    if (!r) return;
    me = r.user; refreshChrome(); st.gifts = r.gifts; $('#giftList').innerHTML = listHtml();
    form.elements.message.value = '';
    giftLinkModal(r.gift, body.message);
  });
}
function giftLinkModal(g, message) {
  const text = `🎁 I sent you ${g.label}${message ? `: “${message}”` : ''}. Open this link and enter your number to receive it: ${g.link}`;
  const box = openModal(`<div style="text-align:center"><div class="verify-ic" style="background:color-mix(in srgb,#FF6A3D 14%,transparent);color:#FF6A3D"><i class="fa-solid fa-gift"></i></div>
    <h3>Your gift link is ready</h3><p class="m-sub">Send it to your friend. Anyone with the link can claim it once, so share it only with them.</p></div>
    <div class="gift-share-msg" id="giftLinkTxt">${esc(text)}</div><button type="button" class="btn btn-soft btn-block" id="giftCopy" style="margin-bottom:.5rem"><i class="fa-regular fa-copy"></i> Copy message with link</button>
    <a class="btn btn-block" style="background:#25D366;color:#fff" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(text)}"><i class="fa-brands fa-whatsapp"></i> Send on WhatsApp</a>
    ${navigator.share ? '<button type="button" class="btn btn-soft btn-block" id="giftShare" style="margin-top:.5rem"><i class="fa-solid fa-share-nodes"></i> Share another way</button>' : ''}`);
  $('#giftCopy', box).addEventListener('click', () => copyText(text, 'Gift message copied. Paste it in WhatsApp or SMS.'));
  $('#giftShare', box)?.addEventListener('click', () => navigator.share({ title: 'A gift for you', text }).catch(() => {}));
}
async function pageClaimGift(token, isStale) {
  const brandName = esc(CFG.brand?.name || 'Master VTU'), site = esc(location.host.replace(/^www\./, ''));
  const wrap = body => { $('#authView').innerHTML = `<div class="unlock-wrap fade-in" style="min-height:100vh;display:grid;place-items:center;padding:16px"><div style="max-width:440px;width:100%">
    <div class="claim-brand"><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span><span class="brand-name">${brandHTML()}</span><small>${site} · Data, airtime &amp; bills</small></span></div>
    <div class="card pad unlock-card">${body}</div>
    <p class="claim-foot"><i class="fa-solid fa-shield-halved"></i> Gift paid for and delivered securely by ${brandName}</p></div></div>`; };
  wrap(loadingView());
  let g;
  try { g = (await api('/gift/' + encodeURIComponent(token))).gift; }
  catch (err) { if (!isStale()) wrap(`<div style="text-align:center"><div class="verify-ic"><i class="fa-solid fa-link-slash"></i></div><h3>Gift not found</h3><p class="m-sub">${esc(err.message)}</p><button class="btn btn-primary" data-go="">Go to ${esc(CFG.brand?.name || 'Master VTU')}</button></div>`); return; }
  if (isStale()) return;
  const head = `<div style="text-align:center"><div class="verify-ic" style="background:color-mix(in srgb,#FF6A3D 14%,transparent);color:#FF6A3D"><i class="fa-solid fa-gift"></i></div>
    <h3>${esc(g.from)} sent you ${esc(g.label)}</h3>${g.message ? `<p class="gift-msg">“${esc(g.message)}”</p>` : ''}</div>`;
  const done = (title, sub) => wrap(`${head}<div class="verified" style="margin-top:1rem"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(title)}</strong>${esc(sub)}</div></div>
    <p class="faint" style="text-align:center;font-size:.85rem;margin-top:1rem">Buy cheap data and airtime yourself on ${esc(CFG.brand?.name || 'Master VTU')}.</p><button class="btn btn-primary btn-block" data-go="${me ? 'app' : 'signup'}">${me ? 'Open dashboard' : 'Create a free account'}</button>`);
  if (g.status === 'claimed') return done('Already claimed', `This gift was sent to ${g.claimedBy || 'a number'}.`);
  if (g.status !== 'open') return wrap(`${head}<p class="m-sub" style="text-align:center">This gift is no longer available. It was cancelled or not claimed in time.</p><button class="btn btn-primary btn-block" data-go="">Go to ${esc(CFG.brand?.name || 'Master VTU')}</button>`);
  const st = { net: g.network || null, netManual: false };
  wrap(`${head}<form id="claimForm" novalidate style="margin-top:1rem">
      <div class="field"><label>Your phone number</label><div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input mono" name="phone" data-digits maxlength="13" inputmode="numeric" placeholder="08012345678" autocomplete="tel"></div>
        <div class="hint">${g.service === 'data' ? `This is ${esc(g.network)} data: use ${anNet(g.network)} number.` : 'Any network.'}</div><div class="err"></div></div>
      ${g.service === 'airtime' ? `<div class="field"><label>Your network</label><div class="net-row" id="claimNet">${netOptions(st)}</div><div class="err" data-for="network"></div></div>` : ''}
      <button class="btn btn-primary btn-lg btn-block" type="submit">Receive my gift</button>
      <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center">Claim by ${esc(new Date(g.expiresAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}. Check the number: a gift can be received only once.</p></form>`);
  const form = $('#claimForm');
  const drawNet = () => { const r = $('#claimNet'); if (r) r.innerHTML = netOptions(st); };
  form.elements.phone.addEventListener('input', () => { const n = detectNetwork(normalizePhone(form.elements.phone.value)); if (g.service === 'airtime' && n && !st.netManual && n !== st.net) { st.net = n; drawNet(); } });
  $('#claimNet')?.addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; st.netManual = true; drawNet(); });
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const phone = normalizePhone(form.elements.phone.value);
    if (!/^0\d{10}$/.test(phone)) return fieldError(form, 'phone', 'Enter your 11-digit number.');
    if (g.service === 'airtime' && !st.net) return toast('Choose your network.', 'info');
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Sending your gift…');
    try {
      const r = await api('/gift/' + encodeURIComponent(token) + '/claim', { method: 'POST', body: { phone, network: st.net } });
      done(r.status === 'delivered' ? 'Delivered!' : 'On its way', r.status === 'delivered' ? `${g.label} has been sent to ${r.phone}.` : `The network is confirming it for ${r.phone}. It usually takes a few minutes.`);
    } catch (err) {
      setBusy(btn, false);
      if (err.code === 'GIFT_RETRY' || err.field) return fieldError(form, 'phone', err.message);
      wrap(`${head}<p class="m-sub" style="text-align:center">${esc(err.message)}</p>`);
    }
  });
}

/* =====================================================================
   PAYMENT LINKS (agents): customers pay by card or transfer; the order is bought from the agent's wallet
   ===================================================================== */
async function pagePayLinks(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/paylinks');
  if (isStale()) return;
  const head = `<div class="page-head"><div><h1>Payment links</h1><p>Send your customers a link to pay for data or airtime by card, transfer or USSD. We deliver it at once and you keep the profit.</p></div></div>`;
  if (!d.allowed) { $('#appMain').innerHTML = `${head}<div class="card pad">${emptyState('fa-store', 'For agents', 'Upgrade to an agent account to create payment links and earn on every sale.')}<div style="text-align:center"><button class="btn btn-primary" data-go="app/earn">Become an agent</button></div></div>`; return; }
  if (!d.paystack) { $('#appMain').innerHTML = `${head}<div class="card pad">${emptyState('fa-credit-card', 'Not available yet', 'Card payments are not switched on yet, so payment links can’t be used.')}</div>`; return; }
  const st = { kind: 'data', net: 'MTN', planId: null, links: d.links };
  const saleTxt = { delivered: ['Delivered', 'success'], processing: ['Processing', 'pending'], failed: ['Not delivered', 'failed'] };
  const listHtml = () => st.links.length ? st.links.map(l => `<div class="gift-row" data-id="${esc(l.id)}">
      <span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-link"></i></span>
      <div class="gift-main"><strong>${esc(l.title)} · ${fmt(l.price)}</strong><small>${l.phone ? 'Invoice for ' + esc(l.phone) + ' · ' : ''}${l.sold} sold · earned ${fmt2(l.earned)}</small></div>
      ${l.status === 'open' ? `<button class="icon-btn" data-copy title="Copy link" aria-label="Copy link"><i class="fa-regular fa-copy"></i></button><a class="icon-btn" target="_blank" rel="noopener" title="Send on WhatsApp" aria-label="Send on WhatsApp" href="https://wa.me/?text=${encodeURIComponent(`Pay for ${l.title} (${fmt(l.price)}) here: ${l.url}`)}"><i class="fa-brands fa-whatsapp"></i></a><button class="icon-btn" data-close title="Close link" aria-label="Close link"><i class="fa-solid fa-xmark"></i></button>` : `<span class="pill ${l.status === 'paid' ? 'success' : ''}">${l.status === 'paid' ? 'Paid' : 'Closed'}</span>`}</div>`).join('')
    : '<p class="faint" style="margin:0">Your links show here with what each one has sold.</p>';
  $('#appMain').innerHTML = `${head}
    <div class="two-col">
      <form class="card pad" id="plForm" novalidate>
        <div class="seg" id="plKind" style="margin-bottom:1rem"><button type="button" data-k="data"><i class="fa-solid fa-wifi"></i> Data</button><button type="button" data-k="airtime"><i class="fa-solid fa-mobile-screen-button"></i> Airtime</button></div>
        <div id="plWhat"></div>
        <div class="field"><label>Your selling price</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="price" data-digits maxlength="6" inputmode="numeric"></div><div class="hint" id="plHint"></div><div class="err"></div></div>
        <div class="field"><label>Customer’s number (optional)</label><input class="input mono" name="phone" data-digits maxlength="13" inputmode="numeric" placeholder="Leave empty: the customer types it"><div class="hint">With a number it’s an invoice for that customer, paid once.</div><div class="err"></div></div>
        <div class="field"><label>Note (optional)</label><input class="input" name="note" maxlength="140" placeholder="Thanks for buying from my shop!"><div class="err"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">Create link</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center"><i class="fa-solid fa-circle-info"></i> Your customer pays your price plus the card charge. The money comes into your wallet and the order is bought from it at your agent price, so the difference is your profit.</p>
      </form>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>Your links</h3></div><div id="plList">${listHtml()}</div></div>
        ${d.sales.length ? `<div class="card pad" style="margin-top:1rem"><div class="card-head"><h3>Recent sales</h3></div>${d.sales.map(s => `<div class="gift-row"><div class="gift-main"><strong>${esc(s.title)}</strong><small>${esc(s.phone)} · ${fmt2(s.price)}${s.error ? ' · ' + esc(s.error) : ''}</small></div><span class="pill ${saleTxt[s.status]?.[1] || ''}">${esc(saleTxt[s.status]?.[0] || s.status)}</span></div>`).join('')}</div>` : ''}</aside>
    </div>`;
  const form = $('#plForm');
  const cost = () => { if (st.kind === 'data') return CAT.plans.find(p => p.id === st.planId)?.price || 0; const a = parseInt(form.elements.amount?.value || '0', 10); return a ? airPay(a) : 0; };
  const hint = () => { const c = cost(), p = parseInt(form.elements.price.value || '0', 10); $('#plHint').innerHTML = c ? `It costs you ${fmt2(c)}.${p ? (p >= c ? ` You earn <b style="color:var(--success)">${fmt2(p - c)}</b> per sale.` : ' <span style="color:var(--danger)">Your price is below your cost.</span>') : ''}` : ''; };
  const draw = () => {
    $$('#plKind [data-k]').forEach(b => b.classList.toggle('active', b.dataset.k === st.kind));
    if (st.kind === 'data') {
      const plans = activePlans(st.net);
      if (!plans.some(p => p.id === st.planId)) st.planId = null;
      $('#plWhat').innerHTML = `<div class="net-row" id="plNet" style="margin-bottom:.8rem">${netOptions(st)}</div>
        <div class="field"><label>Data plan</label><select class="select input" name="plan" id="plPlan"><option value="">Choose a plan</option>${plans.map(p => `<option value="${esc(p.id)}" ${p.id === st.planId ? 'selected' : ''}>${esc(planName(p))} ${esc(p.type)} · ${esc(p.validity)} · your price ${fmt(p.price)}</option>`).join('')}</select><div class="err"></div></div>`;
    } else {
      $('#plWhat').innerHTML = '<div class="field"><label>Airtime amount</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="100 – 50,000"></div><div class="hint">The customer chooses their network when paying.</div><div class="err"></div></div>';
    }
    hint();
  };
  $('#plKind').addEventListener('click', e => { const b = e.target.closest('[data-k]'); if (!b) return; st.kind = b.dataset.k; draw(); });
  $('#plWhat').addEventListener('click', e => { const n = e.target.closest('[data-net]'); if (n) { st.net = n.dataset.net; draw(); } });
  $('#plWhat').addEventListener('change', e => { if (e.target.id === 'plPlan') { st.planId = e.target.value || null; const c = cost(); if (c && !form.elements.price.value) form.elements.price.value = Math.ceil((c + 50) / 10) * 10; hint(); } });
  form.addEventListener('input', hint);
  $('#plList').addEventListener('click', async e => {
    const row = e.target.closest('[data-id]'); if (!row) return;
    const l = st.links.find(x => x.id === row.dataset.id); if (!l) return;
    if (e.target.closest('[data-copy]')) copyText(l.url, 'Payment link copied');
    if (e.target.closest('[data-close]') && await confirmDialog({ title: 'Close this link?', message: 'Customers won’t be able to pay with it any more.', okText: 'Close link', danger: true })) {
      try { st.links = (await api('/paylinks/' + encodeURIComponent(l.id), { method: 'DELETE' })).links; $('#plList').innerHTML = listHtml(); } catch (err) { toast(err.message, 'error'); }
    }
  });
  draw();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const body = { service: st.kind, price: form.elements.price.value, phone: form.elements.phone.value, note: form.elements.note.value };
    if (st.kind === 'data') { if (!st.planId) return fieldError(form, 'plan', 'Choose a data plan.'); body.planId = st.planId; } else body.amount = form.elements.amount.value;
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Creating…');
    try {
      const r = await api('/paylinks', { method: 'POST', body });
      st.links = r.links; $('#plList').innerHTML = listHtml(); form.elements.phone.value = ''; form.elements.note.value = '';
      const text = `Pay for ${r.link.title} (${fmt(r.link.price)}) here: ${r.link.url}`;
      const box = openModal(`<h3>Your payment link is ready</h3><p class="m-sub">Send it to your customer. They pay ${fmt(r.link.price)} plus the card charge, and get it at once.</p>
        <div class="field"><div class="input-group"><input class="input mono" readonly value="${esc(r.link.url)}"><button type="button" class="btn btn-soft" id="plCopy" style="height:48px"><i class="fa-regular fa-copy"></i> Copy</button></div></div>
        <a class="btn btn-block" style="background:#25D366;color:#fff" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(text)}"><i class="fa-brands fa-whatsapp"></i> Send on WhatsApp</a>`);
      $('#plCopy', box).addEventListener('click', () => copyText(r.link.url, 'Payment link copied'));
    } catch (err) { showFormError(form, err); }
    finally { setBusy(btn, false); }
  });
}
async function pagePayLink(id, params, isStale) {
  const brand = esc(CFG.brand?.name || 'Master VTU');
  const wrap = body => { $('#authView').innerHTML = `<div class="unlock-wrap fade-in" style="min-height:100vh;display:grid;place-items:center;padding:16px"><div class="card pad unlock-card" style="max-width:440px;width:100%">${body}<p class="faint" style="font-size:.75rem;text-align:center;margin:1rem 0 0"><i class="fa-solid fa-lock"></i> Payments secured by Paystack · ${brand}</p></div></div>`; };
  wrap(loadingView());
  let l;
  try { l = (await api('/pay/' + encodeURIComponent(id))).link; }
  catch (err) { if (!isStale()) wrap(`<div style="text-align:center"><div class="verify-ic"><i class="fa-solid fa-link-slash"></i></div><h3>Link not found</h3><p class="m-sub">${esc(err.message)}</p></div>`); return; }
  if (isStale()) return;
  const head = `<div style="text-align:center"><div class="verify-ic"><i class="fa-solid ${l.service === 'data' ? 'fa-wifi' : 'fa-mobile-screen-button'}"></i></div>
    <p class="faint" style="margin:0 0 .2rem">${esc(l.seller)} is asking you to pay for</p><h3 style="margin:0">${esc(l.title)}</h3>${l.note ? `<p class="gift-msg">“${esc(l.note)}”</p>` : ''}</div>`;
  const ref = params.get('ref');
  if (ref) { // back from Paystack
    const show_ = r => wrap(`${head}<div class="${r.status === 'failed' ? 'banner' : 'verified'}" style="margin-top:1rem"><i class="fa-solid ${r.status === 'delivered' ? 'fa-circle-check' : r.status === 'failed' ? 'fa-triangle-exclamation' : 'fa-hourglass-half'}"></i><div><strong>${r.status === 'delivered' ? 'Paid and delivered' : r.status === 'failed' ? 'Paid, not delivered yet' : r.status === 'awaiting' ? 'Waiting for your payment' : 'Paid: delivering now'}</strong>${r.status === 'delivered' ? `Sent to ${esc(r.phone)}. Thank you!` : r.status === 'failed' ? esc(r.error) : r.status === 'awaiting' ? 'If you paid, this updates in a moment.' : `Sending to ${esc(r.phone)}…`}</div></div>`);
    for (let i = 0; i < 20 && !isStale(); i++) {
      let r; try { r = await api('/pay/' + encodeURIComponent(id) + '/check', { method: 'POST', body: { reference: ref } }); } catch (err) { wrap(`${head}<p class="m-sub" style="text-align:center">${esc(err.message)}</p>`); return; }
      if (isStale()) return;
      show_(r);
      if (r.status === 'delivered' || r.status === 'failed') return;
      await new Promise(res => setTimeout(res, 3000));
    }
    return;
  }
  if (l.status !== 'open') return wrap(`${head}<p class="m-sub" style="text-align:center;margin-top:1rem">${l.status === 'paid' ? 'This invoice has already been paid. Thank you!' : 'This payment link is closed. Ask the seller for a new one.'}</p>`);
  const st = { net: l.network || null, netManual: false };
  wrap(`${head}<form id="payForm" novalidate style="margin-top:1rem">
      ${l.fixedPhone ? `<div class="kv"><div><span>Phone number</span><strong class="mono">${esc(l.phone)}</strong></div></div>` : `<div class="field"><label>Phone number to top up</label><div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input mono" name="phone" data-digits maxlength="13" inputmode="numeric" placeholder="08012345678" autocomplete="tel"></div>${l.network ? `<div class="hint">${esc(l.network)} data: use ${anNet(l.network)} number.</div>` : ''}<div class="err"></div></div>`}
      ${l.service === 'airtime' ? `<div class="field"><label>Network</label><div class="net-row" id="payNet">${netOptions(st)}</div></div>` : ''}
      <div class="field"><label>Your email (for the receipt)</label><input class="input" name="email" type="email" autocomplete="email" placeholder="you@example.com"><div class="err"></div></div>
      <div class="kv" style="margin-bottom:1rem"><div><span>Price</span><strong class="mono">${fmt2(l.price)}</strong></div><div><span>Card / transfer charge</span><strong class="mono">${fmt2(l.fee)}</strong></div></div>
      <div class="total-row" style="margin-bottom:1rem"><span>Total</span><strong>${fmt2(l.total)}</strong></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-lock"></i> Pay ${fmt2(l.total)}</button></form>`);
  const form = $('#payForm');
  const drawNet = () => { const r = $('#payNet'); if (r) r.innerHTML = netOptions(st); };
  form.elements.phone?.addEventListener('input', () => { const n = detectNetwork(normalizePhone(form.elements.phone.value)); if (l.service === 'airtime' && n && !st.netManual && n !== st.net) { st.net = n; drawNet(); } });
  $('#payNet')?.addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; st.netManual = true; drawNet(); });
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const phone = form.elements.phone ? normalizePhone(form.elements.phone.value) : null;
    if (form.elements.phone && !/^0\d{10}$/.test(phone)) return fieldError(form, 'phone', 'Enter the 11-digit number.');
    if (l.service === 'airtime' && !st.net) return toast('Choose the network.', 'info');
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Opening Paystack…');
    try { const r = await api('/pay/' + encodeURIComponent(id) + '/start', { method: 'POST', body: { phone, network: st.net, email: form.elements.email.value } }); location.href = r.authorizationUrl; }
    catch (err) { setBusy(btn, false); showFormError(form, err); }
  });
}

function pageBetting(params) {
  const B = CAT.betting;
  if (!B || !B.companies.length) {
    $('#appMain').innerHTML = `<div class="page-head"><div><h1>Fund betting</h1></div></div><div class="card pad">${emptyState('fa-futbol', 'Betting top-ups are not available right now', 'Please check back later.')}</div>`;
    return;
  }
  const st = { company: B.companies.find(c => c.code === params.get('company'))?.code || B.companies[0].code, verified: null, verifying: 0 };
  const co = () => B.companies.find(c => c.code === st.company);
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Fund betting</h1><p>Top up Bet9ja, SportyBet, 1xBet, BetKing and more, straight from your wallet.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Betting company</div>
        <div class="field"><select class="select input" name="company" id="betCo">${B.companies.map(c => `<option value="${esc(c.code)}" ${c.code === st.company ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
        <div class="step-label"><span>2</span>Customer ID</div>
        ${benefChips('betting')}
        <div class="field"><div class="input-group"><input class="input mono" name="customerId" maxlength="30" autocomplete="off" placeholder="Your betting user ID" value="${esc(params.get('id') || '')}"><button type="button" class="btn btn-soft" id="verifyBtn" style="height:48px">Check</button></div>
          <div class="hint">Find it in your betting account (profile or deposit page). We check the name before you pay.</div><div class="err"></div></div>
        <div id="verifiedBox"></div>
        <div class="step-label"><span>3</span>Amount</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="5" inputmode="numeric" placeholder="${fmt(B.min)} – ${fmt(B.max)}"></div><div class="err"></div>
          <div class="chips" id="amtChips">${[200, 500, 1000, 2000, 5000].filter(v => v >= B.min && v <= B.max).map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
        <label class="check"><input type="checkbox" name="save"> Save this betting ID</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Continue</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center"><i class="fa-solid fa-circle-info"></i> 18+ only. Please bet responsibly. Funds go straight to the betting company and can’t be reversed once delivered.</p>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div></div></aside>
    </div>`;
  const form = $('#svcForm');
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const draw = () => {
    const a = amt(), fee = B.fee;
    $$('#amtChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    $('#verifiedBox').innerHTML = st.verified ? `<div class="verified"><i class="fa-solid fa-circle-check"></i><div><strong>${esc(st.verified.name)}</strong>${esc(co().name)} account found</div></div>` : '';
    $('#sum').innerHTML = `<div class="kv"><div><span>Company</span><strong>${esc(co().name)}</strong></div><div><span>Customer ID</span><strong class="mono">${esc(form.elements.customerId.value || '—')}</strong></div><div><span>Account name</span><strong>${esc(st.verified?.name || 'Not checked')}</strong></div><div><span>Amount</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Service fee</span><strong class="mono">${fmt2(fee)}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(a ? a + fee : 0)}</strong></div>`;
    $('#payBtn').innerHTML = !st.verified ? 'Check customer ID to continue' : a ? `Continue · ${fmt2(a + fee)}` : 'Enter an amount';
  };
  const verify = async () => {
    clearErrors(form);
    const id = form.elements.customerId.value.trim();
    if (!/^[A-Za-z0-9_-]{3,30}$/.test(id)) { fieldError(form, 'customerId', 'Enter your betting customer ID.'); return false; }
    const token = ++st.verifying;
    const btn = $('#verifyBtn'); setBusy(btn, true, '');
    try {
      const r = await api('/verify/betting', { method: 'POST', body: { company: st.company, customerId: id } });
      if (token !== st.verifying) return false;
      st.verified = r; draw(); return true;
    } catch (err) {
      if (token === st.verifying) { st.verified = null; draw(); fieldError(form, 'customerId', err.message); }
      return false;
    } finally { setBusy(btn, false); }
  };
  $('#betCo').addEventListener('change', e => { st.company = e.target.value; st.verified = null; st.verifying++; draw(); if (form.elements.customerId.value.trim()) verify(); });
  form.elements.customerId.addEventListener('input', () => { st.verified = null; st.verifying++; draw(); });
  form.elements.customerId.addEventListener('change', () => { if (form.elements.customerId.value.trim()) verify(); });
  $('#verifyBtn').addEventListener('click', verify);
  $('#amtChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  form.elements.amount.addEventListener('input', draw);
  bindBenef(form, b => {
    form.elements.customerId.value = b.number; st.verified = null;
    if (B.companies.some(c => c.code === b.provider)) { st.company = b.provider; $('#betCo').value = b.provider; draw(); verify(); }
    else { draw(); toast('That betting company isn’t available any more. Please choose one from the list.', 'info'); }
  });
  draw();
  if (form.elements.customerId.value) verify();
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!st.verified && !(await verify())) return;
    const a = amt(), c = co();
    if (!(a >= c.min && a <= c.max)) return fieldError(form, 'amount', `Enter an amount from ${fmt(c.min)} to ${fmt(c.max)}.`);
    const id = form.elements.customerId.value.trim();
    checkout({
      service: 'betting', title: `${c.name} top-up ${fmt(a)}`, amount: a, fee: B.fee,
      fields: [['Betting company', c.name], ['Customer ID', id], ['Account name', st.verified.name]],
      payload: { company: c.code, customerId: id, amount: String(a), saveBeneficiary: form.elements.save.checked },
    });
  });
}

/* =====================================================================
   BULK SMS
   ===================================================================== */
// Same text rules as the server (src/sms.js): plain SMS characters only, 160 per page (153 when longer).
const SMS_GSM = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà', SMS_EXT = '^{}\\[~]|€';
function smsClean(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n')
    .replace(/[‘’‚‛′`]/g, "'").replace(/[“”„‟″]/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-').replace(/…/g, '...').replace(/[\u00A0\u2000-\u200B\u202F\u205F\u3000\t]/g, ' ')
    .replace(/₦/g, 'N').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  s = [...s].filter(ch => SMS_GSM.includes(ch) || SMS_EXT.includes(ch)).join('');
  return s.replace(/[ ]{2,}/g, ' ').replace(/ +([.,!?;:])/g, '$1').replace(/\n{3,}/g, '\n\n').trim();
}
const smsLen = s => [...s].reduce((n, ch) => n + (SMS_EXT.includes(ch) ? 2 : 1), 0);
const smsPagesOf = s => { const n = smsLen(s); return n <= 160 ? 1 : Math.ceil(n / 153); };
const senderPill = st => `<span class="pill ${st === 'approved' ? 'success' : st === 'rejected' ? 'failed' : 'pending'}">${st === 'approved' ? 'Approved' : st === 'rejected' ? 'Not approved' : 'Waiting'}</span>`;

// Bulk SMS has its own small dashboard: #app/sms, then ?v=compose | groups | templates | drafts | sent | senders.
const SMS_VIEWS = {
  compose:   ['Compose SMS', 'fa-pen-to-square', '#4F2BD9'],
  groups:    ['Phone groups', 'fa-users', '#0F766E'],
  templates: ['Templates', 'fa-file-lines', '#B45309'],
  sent:      ['Sent & delivery reports', 'fa-chart-column', '#1D4ED8'],
  senders:   ['Sender names', 'fa-id-badge', '#7C3AED'],
  drafts:    ['Saved drafts', 'fa-floppy-disk', '#475569'],
  scheduled: ['Scheduled', 'fa-clock', '#0891B2'],
  birthdays: ['Birthday messages', 'fa-cake-candles', '#DB2777'],
};
const smsHead = (title, sub = '') => `<div class="page-head"><div><button class="sms-back" data-go="app/sms"><i class="fa-solid fa-arrow-left"></i> Bulk SMS</button><h1>${esc(title)}</h1>${sub ? `<p>${sub}</p>` : ''}</div></div>`;
const smsPreview = (s, n = 60) => (s.length > n ? s.slice(0, n - 2) + '…' : s);
const SMS_STATE = { success: ['Sent', 'success'], pending: ['Sending', 'pending'], refunded: ['Refunded', 'failed'], failed: ['Failed', 'failed'] };
// A sent message as a card: who it's from, the message in a bubble, numbers, pages, cost and any refund.
const smsRow = m => { const [lbl, cls] = SMS_STATE[m.status] || [statusLabel(m.status), m.status];
  return `<button type="button" class="smsh" data-sms="${esc(m.ref)}">
    <div class="smsh-top"><span class="phone-av">${esc((m.sender || 'S').charAt(0).toUpperCase())}</span><div class="smsh-who"><b>${esc(m.sender)}</b><small>${esc(timeAgo(m.createdAt))}</small></div><span class="pill ${esc(cls)}">${esc(lbl)}</span></div>
    <div class="bubble smsh-msg">${esc(smsPreview(m.message, 180))}</div>
    <div class="smsh-meta"><span><i class="fa-solid fa-users"></i> ${m.recipients.toLocaleString()} number${m.recipients === 1 ? '' : 's'}</span><span><i class="fa-regular fa-file-lines"></i> ${m.pages} page${m.pages === 1 ? '' : 's'}</span><span class="mono">${fmt2(m.total)}</span>${m.refunded ? `<span class="smsh-ref">${fmt2(m.refunded)} refunded</span>` : ''}<span class="smsh-go">Report <i class="fa-solid fa-chevron-right"></i></span></div>
  </button>`; };

/* =====================================================================
   SOCIAL BOOST (likes, followers, views… through Bigisub)
   ===================================================================== */
const BOOST_STATUS = { pending: ['Waiting', 'warn'], processing: ['Processing', 'warn'], in_progress: ['In progress', 'warn'], completed: ['Completed', 'success'], partial: ['Part delivered', 'warn'], cancelled: ['Cancelled', 'danger'], failed: ['Failed', 'danger'], refunded: ['Refunded', 'danger'] };
async function pageBoost(params, isStale) {
  const head = (t, p) => `<div class="page-head"><div><h1>${t}</h1><p>${p}</p></div></div>`;
  const intro = 'Real likes, followers and views for Instagram, TikTok, YouTube, Facebook, X and more.';
  $('#appMain').innerHTML = `${head('Social Boost', intro)}<div class="card pad muted">Loading services…</div>`;
  const d = await api('/boost');
  if (isStale()) return;
  if (!d.ready || !d.platforms.length) { $('#appMain').innerHTML = `${head('Social Boost', '')}${emptyState('fa-heart', 'Social Boost is not available right now', 'Please check back soon.')}`; return; }
  const want = params.get('platform');
  const pf = want ? d.platforms.find(p => p.id === want) || null : null;
  if (want && !pf) toast('That platform isn’t available right now. Choose another one.', 'info');
  const steps = '<div class="otp-steps"><span><b>1</b>Platform</span><i class="fa-solid fa-chevron-right"></i><span><b>2</b>Service</span><i class="fa-solid fa-chevron-right"></i><span><b>3</b>Link</span></div>';
  const ordersCard = `<div class="card pad" style="margin-top:1rem"><div class="card-head"><h3>Your boosts</h3></div>${d.orders.length ? d.orders.map(o => { const [t, c] = BOOST_STATUS[o.status] || [o.status, 'warn']; return `<div class="bst-order"><div><strong>${esc(o.platform)} · ${o.quantity.toLocaleString()}</strong><small>${esc(o.service.slice(0, 60))}</small><small class="faint">${fmtDate(o.createdAt)}${o.refunded ? ` · ${fmt2(o.refunded)} refunded` : ''}</small></div><span class="pill ${c}">${esc(t)}</span></div>`; }).join('') : '<p class="muted" style="margin:0">No boosts yet.</p>'}</div>`;
  const tips = `<div class="card tip-card" style="margin-top:1rem"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>Good to know</h4><ul>
    <li><i class="fa-solid fa-check"></i>Delivery starts within minutes. Big orders can take a few days.</li>
    <li><i class="fa-solid fa-check"></i>If an order is cancelled or only partly delivered, the rest goes back to your wallet automatically.</li>
    <li><i class="fa-solid fa-triangle-exclamation" style="color:var(--warn)"></i>Keep the account public and don’t change the link until it’s done.</li></ul></div>`;

  if (!pf) {
    // Page 1: just the platform.
    $('#appMain').innerHTML = `${head('Social Boost', intro)}${needPinBanner()}${steps}
      <div class="card pad">
        <div class="step-label"><span>1</span>Which platform?</div>
        <div class="otp-apps">${d.platforms.map(p => { const from = Math.min(...p.services.map(s => s.per1000)); return `<button type="button" class="otp-app" data-go="app/boost?platform=${encodeURIComponent(p.id)}"><i class="${esc(p.icon)}"></i><span>${esc(p.label)}</span><small>${p.services.length} service${p.services.length === 1 ? '' : 's'}${Number.isFinite(from) ? ` · from ${fmt2(from)}/1k` : ''}</small></button>`; }).join('')}</div>
        <p class="faint otp-note"><i class="fa-solid fa-shield-halved"></i> Not delivered, or only part of it? The rest comes back to your wallet automatically.</p>
      </div>${ordersCard}${tips}`;
    return;
  }

  // Page 2: this platform's services. Tapping one opens a short form for the link and quantity.
  const st = { cat: 'All', q: '' };
  $('#appMain').innerHTML = `<button type="button" class="btn btn-ghost btn-sm otp-back" data-go="app/boost"><i class="fa-solid fa-arrow-left"></i> All platforms</button>
    <div class="otp-head"><span class="otp-head-ic"><i class="${esc(pf.icon)}"></i></span><div><h1>${esc(pf.label)} boost</h1><p>Choose what you want, then paste your link.</p></div></div>
    ${needPinBanner()}
    <div class="card pad">
      <div class="step-label"><span>2</span>What do you want?</div>
      <div class="field"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="bstSearch" placeholder="Search, e.g. followers" autocomplete="off" enterkeyhint="search"></div></div>
      <div class="chips type-chips" id="catRow"></div>
      <div class="bst-list" id="svcList"></div>
    </div>${ordersCard}${tips}`;
  const label = c => c.replace(new RegExp('^' + pf.label.split(' ')[0] + '\\s*', 'i'), '') || c;
  const drawList = () => {
    const cats = [...new Set(pf.services.map(s => s.category))];
    $('#catRow').innerHTML = cats.length > 1 ? ['All', ...cats].map(c => `<button type="button" class="chip ${c === st.cat ? 'active' : ''}" data-cat="${esc(c)}">${esc(c === 'All' ? c : label(c))}</button>`).join('') : '';
    const q = st.q.trim().toLowerCase();
    const list = pf.services.filter(s => (st.cat === 'All' || s.category === st.cat) && (!q || `${s.name} ${s.category}`.toLowerCase().includes(q)));
    $('#svcList').innerHTML = list.length ? list.map(s => `<button type="button" class="bst-svc" data-svc="${esc(String(s.id))}"><span class="bst-main"><strong>${esc(s.name)}</strong><small>${esc(s.category)} · min ${s.min.toLocaleString()}${s.refill ? ' · refill' : ''}</small></span><span class="bst-price"><b>${fmt2(s.per1000)}</b><small>per 1,000</small></span></button>`).join('') : '<p class="muted">Nothing matches. Try another word or choose “All”.</p>';
  };
  $('#catRow').addEventListener('click', e => { const b = e.target.closest('[data-cat]'); if (!b) return; st.cat = b.dataset.cat; drawList(); });
  $('#bstSearch').addEventListener('input', e => { st.q = e.target.value; drawList(); });
  $('#bstSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
  $('#svcList').addEventListener('click', e => { const b = e.target.closest('[data-svc]'); if (b) orderForm(pf.services.find(s => String(s.id) === b.dataset.svc)); });
  drawList();

  // Step 3: link and quantity for the chosen service.
  function orderForm(s) {
    if (!s) return;
    // Same sum as the server (src/boost.js boostPrice): per-1,000 price × quantity, at least the minimum charge, rounded up to 10 kobo.
    const price = q => q ? Math.ceil(Math.max(Math.ceil(Math.round(s.per1000 * 100) * q / 1000), Math.round((d.minCharge || 0) * 100)) / 10) * 10 / 100 : 0;
    openModal(`<h3 style="margin:0 0 .25rem">${esc(s.name.slice(0, 90))}</h3>
      <p class="faint" style="margin:0 0 .9rem">${esc(pf.label)} · ${fmt2(s.per1000)} per 1,000${s.refill ? ' · refill' : ''}</p>
      ${s.description ? `<p class="muted" style="margin:0 0 .9rem;font-size:.9rem">${esc(s.description)}</p>` : ''}
      <form id="bstForm" novalidate>
        <div class="field"><label>Link to your post, video or profile</label><div class="input-wrap"><i class="fa-solid fa-link lead"></i><input class="input" name="link" type="url" inputmode="url" placeholder="https://…" autocomplete="off"></div><div class="hint">Make sure the account is public.</div><div class="err"></div></div>
        <div class="field"><label>Quantity</label><input class="input mono" name="quantity" data-digits maxlength="8" inputmode="numeric" value="${s.min}"><div class="hint">From ${s.min.toLocaleString()} to ${s.max.toLocaleString()}</div><div class="err"></div><div class="chips" id="qtyChips"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="bstPay">Continue</button>
      </form>`);
    const form = $('#bstForm');
    const qty = () => parseInt(form.elements.quantity.value || '0', 10);
    const draw = () => {
      const q = qty();
      $('#qtyChips').innerHTML = [...new Set([s.min, 1000, 5000, 10000].filter(v => v >= s.min && v <= s.max))].map(v => `<button type="button" class="chip ${q === v ? 'active' : ''}" data-q="${v}">${v.toLocaleString()}</button>`).join('');
      $('#bstPay').textContent = q >= s.min && q <= s.max ? `Continue · ${fmt2(price(q))}` : 'Continue';
    };
    $('#qtyChips').addEventListener('click', e => { const b = e.target.closest('[data-q]'); if (!b) return; form.elements.quantity.value = b.dataset.q; draw(); });
    form.elements.quantity.addEventListener('input', draw);
    draw();
    setTimeout(() => form.elements.link.focus({ preventScroll: true }), 50);
    form.addEventListener('submit', e => {
      e.preventDefault(); clearErrors(form);
      const q = qty(), link = form.elements.link.value.trim();
      let ok = true;
      if (!/^https?:\/\/\S+\.\S+/i.test(link)) { fieldError(form, 'link', 'Paste the full link, starting with https://'); ok = false; }
      if (!(q >= s.min && q <= s.max)) { fieldError(form, 'quantity', `Enter a quantity from ${s.min.toLocaleString()} to ${s.max.toLocaleString()}.`); ok = false; }
      if (!ok) return;
      closeModal();
      checkout({
        service: 'boost', title: `${pf.label} boost × ${q.toLocaleString()}`, amount: price(q), fee: 0,
        fields: [['Platform', pf.label], ['Service', s.name.slice(0, 90)], ['Quantity', q.toLocaleString()], ['Link', link.slice(0, 60)]],
        payload: { serviceId: s.id, link, quantity: String(q) },
      });
    });
  }
}

/* =====================================================================
   BUY ACCOUNTS (social media, email, VPN, gaming… through Sizzle Social)
   ===================================================================== */
const ACC_STATUS = { pending: ['Waiting', 'warn'], processing: ['Processing', 'warn'], 'in progress': ['In progress', 'warn'], completed: ['Sent', 'success'], partial: ['Part sent', 'warn'], canceled: ['Cancelled', 'danger'], failed: ['Failed', 'danger'], refunded: ['Refunded', 'danger'] };
const ACC_ICONS = [[/insta/i, 'fa-brands fa-instagram'], [/face/i, 'fa-brands fa-facebook'], [/tiktok/i, 'fa-brands fa-tiktok'], [/twitter|^x\b/i, 'fa-brands fa-x-twitter'],
  [/gmail|google/i, 'fa-brands fa-google'], [/outlook|hotmail|microsoft/i, 'fa-brands fa-microsoft'], [/yahoo/i, 'fa-brands fa-yahoo'], [/vpn/i, 'fa-solid fa-shield-halved'],
  [/telegram/i, 'fa-brands fa-telegram'], [/snap/i, 'fa-brands fa-snapchat'], [/linkedin/i, 'fa-brands fa-linkedin'], [/discord/i, 'fa-brands fa-discord'], [/reddit/i, 'fa-brands fa-reddit'],
  [/youtube/i, 'fa-brands fa-youtube'], [/spotify/i, 'fa-brands fa-spotify'], [/netflix|stream/i, 'fa-solid fa-tv'], [/mail/i, 'fa-regular fa-envelope'], [/gam/i, 'fa-solid fa-gamepad']];
const accIcon = label => (ACC_ICONS.find(([re]) => re.test(label)) || [0, 'fa-solid fa-user'])[1];
async function pageAccounts(params, isStale) {
  const head = (t, p) => `<div class="page-head"><div><h1>${t}</h1><p>${p}</p></div></div>`;
  const intro = 'Ready-made Instagram, Facebook, TikTok, X, email, VPN and more. Login details are sent to your email.';
  $('#appMain').innerHTML = head('Buy accounts', intro) + '<div class="card pad muted">Loading accounts…</div>';
  const d = await api('/accounts');
  if (isStale()) return;
  if (!d.ready || !d.groups.length) { $('#appMain').innerHTML = head('Buy accounts', intro) + emptyState('fa-user-plus', 'Buy accounts is not available right now', 'Please check back soon.'); return; }
  const want = params.get('group');
  const grp = want ? d.groups.find(g => g.id === want) || null : null;
  if (want && !grp) toast('That kind of account isn’t available right now. Choose another one.', 'info');
  // Every listing knows its group, so search results (from all groups) can be bought straight away.
  const allItems = d.groups.flatMap(g => g.items.map(s => Object.assign(s, { group: g, hay: `${g.label} ${s.name} ${s.category}`.toLowerCase() })));
  const st = { cat: 'All', open: null, q: '' };
  const steps = '<div class="otp-steps"><span><b>1</b>Platform</span><i class="fa-solid fa-chevron-right"></i><span><b>2</b>Account</span><i class="fa-solid fa-chevron-right"></i><span><b>3</b>Email</span></div>';
  const ordersCard = `<div class="card pad" style="margin-top:1rem"><div class="card-head"><h3>Your accounts</h3></div><div>${d.orders.length ? d.orders.map(o => { const [t, c] = ACC_STATUS[o.status] || [o.status, 'warn']; return `<div class="bst-order"><div><strong>${esc(o.group || 'Account')} × ${o.quantity}</strong><small>${esc(o.name.slice(0, 60))}</small><small class="faint">To ${esc(o.email)} · ${fmtDate(o.createdAt)}${o.refunded ? ` · ${fmt2(o.refunded)} refunded` : ''}</small></div><span class="pill ${c}">${esc(t)}</span></div>`; }).join('') : '<p class="muted" style="margin:0">No accounts yet.</p>'}</div></div>`;
  const tips = `<div class="card tip-card" style="margin-top:1rem"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>Good to know</h4><ul>
    <li><i class="fa-solid fa-bolt"></i><b>Instant</b> accounts arrive by email within minutes.</li>
    <li><i class="fa-solid fa-magnifying-glass"></i><b>Sourced</b> accounts are found by hand and can take a day or more.</li>
    <li><i class="fa-solid fa-check"></i>If an order is cancelled or not delivered, your money comes back automatically.</li>
    <li><i class="fa-solid fa-shield-halved" style="color:var(--warn)"></i>Change the password and add your own email and phone as soon as you log in.</li></ul></div>`;
  const row = (s, showGroup) => `<div class="bst-svc-wrap"><button type="button" class="bst-svc" data-item="${esc(s.id)}"><span class="bst-main"><strong>${esc(s.name)}</strong><small>${showGroup ? esc(s.group.label) + ' · ' : ''}${s.instant ? '⚡ Instant' : '🔎 Sourced (slower)'} · ${s.max.toLocaleString()} in stock${s.description ? ` · <span class="promo-link" data-more="${esc(s.id)}">details</span>` : ''}</small></span><span class="bst-price"><b>${fmt2(s.price)}</b><small>each</small></span></button>${st.open === s.id ? `<div class="acc-desc">${esc(s.description)}</div>` : ''}</div>`;
  const search = `<div class="field" style="margin-bottom:.6rem"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="accSearch" type="search" placeholder="Search: e.g. Instagram 2015, Facebook USA, Outlook" autocomplete="off" enterkeyhint="search"></div></div><p class="faint" id="accFound" style="font-size:.82rem;margin:-.2rem 0 .6rem" hidden></p>`;

  if (!grp) {
    // Page 1: the platform (or search everything at once).
    $('#appMain').innerHTML = `${head('Buy accounts', intro)}${needPinBanner()}${steps}
      <div class="card pad">
        <div class="step-label"><span>1</span>Which platform?</div>
        ${search}
        <div class="bst-list" id="accList" hidden></div>
        <div class="otp-apps" id="accGroups">${d.groups.map(g => { const from = Math.min(...g.items.map(s => s.price)); return `<button type="button" class="otp-app" data-go="app/accounts?group=${encodeURIComponent(g.id)}"><i class="${accIcon(g.label)}"></i><span>${esc(g.label)}</span><small>${g.items.length} option${g.items.length === 1 ? '' : 's'}${Number.isFinite(from) ? ` · from ${fmt(from)}` : ''}</small></button>`; }).join('')}</div>
      </div>${ordersCard}${tips}`;
  } else {
    $('#appMain').innerHTML = `<button type="button" class="btn btn-ghost btn-sm otp-back" data-go="app/accounts"><i class="fa-solid fa-arrow-left"></i> All platforms</button>
      <div class="otp-head"><span class="otp-head-ic"><i class="${accIcon(grp.label)}"></i></span><div><h1>${esc(grp.label)} accounts</h1><p>Choose one, then say where to send the login details.</p></div></div>
      ${needPinBanner()}
      <div class="card pad">
        <div class="step-label"><span>2</span>Which account?</div>
        <div class="chips type-chips" id="accCats"></div>
        <div class="bst-list" id="accList"></div>
      </div>${ordersCard}${tips}`;
  }
  const tag = c => (c.match(/\[([^\]]+)\]/g) || []).map(x => x.slice(1, -1)).filter(x => !/instant|sourced/i.test(x)).join(' · ') || 'All';
  const drawList = () => {
    if (!grp) {
      // Searching: every word must match (platform, name, year, country…), across all platforms, cheapest first.
      const words = st.q.toLowerCase().split(/\s+/).filter(Boolean);
      const found = words.length ? allItems.filter(s => words.every(w => s.hay.includes(w))).sort((a, b) => a.price - b.price) : null;
      $('#accGroups').hidden = !!found; $('#accList').hidden = !found; $('#accFound').hidden = !found;
      if (!found) return;
      $('#accFound').textContent = found.length ? `${found.length} found${found.length > 100 ? ', showing the 100 cheapest. Type more to narrow it down' : ''}.` : '';
      $('#accList').innerHTML = found.length ? found.slice(0, 100).map(s => row(s, true)).join('') : '<p class="muted" style="margin:.4rem 0 1rem">Nothing matches. Try fewer words, e.g. just “Instagram”.</p>';
      return;
    }
    const cats = [...new Set(grp.items.map(s => tag(s.category)))];
    $('#accCats').innerHTML = cats.length > 1 ? ['All', ...cats].map(c => `<button type="button" class="chip ${c === st.cat ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('') : '';
    $('#accList').innerHTML = grp.items.filter(s => st.cat === 'All' || tag(s.category) === st.cat).map(s => row(s, false)).join('');
  };
  if (!grp) {
    let searchT;
    $('#accSearch').addEventListener('input', e => { clearTimeout(searchT); searchT = setTimeout(() => { st.q = e.target.value.trim(); drawList(); }, 150); });
    $('#accSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
  } else $('#accCats').addEventListener('click', e => { const b = e.target.closest('[data-cat]'); if (!b) return; st.cat = b.dataset.cat; drawList(); });
  $('#accList').addEventListener('click', e => {
    const more = e.target.closest('[data-more]');
    if (more) { e.stopPropagation(); st.open = st.open === more.dataset.more ? null : more.dataset.more; drawList(); return; }
    const b = e.target.closest('[data-item]'); if (b) orderForm(allItems.find(s => s.id === b.dataset.item));
  });
  drawList();

  // Step 3: how many, and where to send the login details.
  function orderForm(s) {
    if (!s) return;
    const total = q => Math.round(s.price * 100) * q / 100;
    openModal(`<h3 style="margin:0 0 .25rem">${esc(s.name.slice(0, 120))}</h3>
      <p class="faint" style="margin:0 0 .9rem">${esc(s.group.label)} · ${s.instant ? '⚡ Instant, by email' : '🔎 Sourced, by email (can take a day or more)'} · ${fmt2(s.price)} each</p>
      ${s.description ? `<div class="acc-desc" style="margin:0 0 .9rem">${esc(s.description)}</div>` : ''}
      <form id="accForm" novalidate>
        <div class="field"><label>How many</label><input class="input mono" name="quantity" data-digits maxlength="4" inputmode="numeric" value="${s.min}"${s.min === s.max ? ' readonly' : ''}><div class="hint">${s.min === s.max ? `Sold ${s.min} at a time` : `From ${s.min} to ${s.max.toLocaleString()} (in stock)`}</div><div class="err"></div></div>
        <div class="field"><label>Send the login details to</label><div class="input-wrap"><i class="fa-regular fa-envelope lead"></i><input class="input" name="email" type="email" inputmode="email" autocomplete="email" value="${esc(d.email)}"></div><div class="err"></div></div>
        <label class="check" style="margin:.2rem 0 1rem"><input type="checkbox" name="agree"> I’ll use these accounts within each platform’s rules. Platforms can limit or close accounts, and delivered accounts can’t be refunded.</label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="accPay">Continue</button>
      </form>`);
    const form = $('#accForm');
    const qty = () => parseInt(form.elements.quantity.value || '0', 10);
    const draw = () => { const q = qty(); $('#accPay').textContent = q >= s.min && q <= s.max ? `Continue · ${fmt2(total(q))}` : 'Continue'; };
    form.elements.quantity.addEventListener('input', draw);
    draw();
    form.addEventListener('submit', e => {
      e.preventDefault(); clearErrors(form);
      const q = qty(), email = form.elements.email.value.trim();
      let ok = true;
      if (!(q >= s.min && q <= s.max)) { fieldError(form, 'quantity', s.min === s.max ? `This one is sold ${s.min} at a time.` : `Enter from ${s.min} to ${s.max}.`); ok = false; }
      if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) { fieldError(form, 'email', 'Enter the email address the details should go to.'); ok = false; }
      if (!form.elements.agree.checked) { toast('Please tick the box to agree before you continue.', 'error'); ok = false; }
      if (!ok) return;
      closeModal();
      checkout({
        service: 'accounts', title: `${s.group.label} account${q > 1 ? ` × ${q}` : ''}`, amount: total(q), fee: 0,
        fields: [['Account', s.name.slice(0, 90)], ['Quantity', String(q)], ['Price each', fmt2(s.price)], ['Sent to', email]],
        payload: { serviceId: s.id, quantity: String(q), email, price: total(q) },
      });
    });
  }
}

/* =====================================================================
   GAME TOP-UPS AND GIFT CARDS (from Gsubz)
   ===================================================================== */
const SHOP_TEXT = {
  games: { title: 'Game top-up', sub: 'Free Fire, PUBG, Call of Duty, Roblox and more: top up straight to the player’s account.', icon: 'fa-gamepad', what: 'game', search: 'Search games: e.g. Free Fire, PUBG',
    tips: ['<i class="fa-solid fa-bolt"></i>Most top-ups arrive in the player’s account within minutes.', '<i class="fa-solid fa-user-check"></i>Tap <b>Check player</b> to make sure the ID is right before you pay.', '<i class="fa-solid fa-check"></i>If an order can’t be delivered, your money comes back automatically.'] },
  giftcards: { title: 'Gift cards', sub: 'Steam, PlayStation, Apple, Google Play, Amazon and more. The code shows on your receipt.', icon: 'fa-gift', what: 'gift card', search: 'Search gift cards: e.g. Steam, iTunes, Amazon',
    tips: ['<i class="fa-solid fa-earth-africa"></i>A gift card works only in its own country or region: pick the right one.', '<i class="fa-solid fa-receipt"></i>Your code shows on the receipt and stays in Transactions.', '<i class="fa-solid fa-shield-halved" style="color:var(--warn)"></i>Treat the code like cash: delivered codes can’t be returned.'] },
};
async function pageShop(kind, params, isStale = () => false) {
  const T = SHOP_TEXT[kind];
  const head = `<div class="page-head"><div><h1>${T.title}</h1><p>${T.sub}</p></div></div>`;
  if (!CFG[kind + 'Ready']) { $('#appMain').innerHTML = head + emptyState(T.icon, `${T.title} is not available right now`, 'Please check back soon.'); return; }
  $('#appMain').innerHTML = head + loadingView();
  let d;
  try { d = await api('/shop/' + kind); } catch (err) { if (isStale()) return; $('#appMain').innerHTML = head + emptyState(T.icon, `${T.title} is not available right now`, (err.message || 'Please check back soon.')); return; }
  if (isStale()) return;
  const st = { q: '', item: null, line: null, product: null, player: null, checking: false };
  $('#appMain').innerHTML = `${head}
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="shopForm" novalidate>
        <div class="step-label"><span>1</span>Choose a ${T.what}</div>
        <div class="field" style="margin-bottom:.6rem"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="shopSearch" type="search" placeholder="${esc(T.search)}" autocomplete="off" enterkeyhint="search"></div></div>
        <div class="shop-grid" id="shopGrid"></div>
        <div id="shopItem"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="shopPay" style="margin-top:1rem">Continue</button>
      </form>
      <aside class="sticky-side">
        <div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="shopSum"></div></div>
        <div class="card tip-card"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>Good to know</h4><ul>${T.tips.map(t => `<li>${t}</li>`).join('')}</ul></div>
      </aside>
    </div>`;
  const form = $('#shopForm');
  const img = (src, name) => src ? `<img src="${esc(src)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-letter="${esc((name[0] || '?').toUpperCase())}">` : `<b>${esc((name[0] || '?').toUpperCase())}</b>`;
  // A picture that doesn't load shows the first letter instead.
  $('#shopGrid').addEventListener('error', e => { const i = e.target; if (i.tagName === 'IMG' && i.dataset.letter) i.replaceWith(Object.assign(document.createElement('b'), { textContent: i.dataset.letter })); }, true);
  const drawGrid = () => {
    const words = st.q.toLowerCase().split(/\s+/).filter(Boolean);
    const list = d.items.filter(g => words.every(w => g.name.toLowerCase().includes(w)));
    $('#shopGrid').innerHTML = list.length ? list.slice(0, st.q ? 60 : 24).map(g => `<button type="button" class="shop-tile ${st.item?.id === g.id ? 'active' : ''}" data-id="${esc(String(g.id))}"><span class="shop-img">${img(g.image, g.name)}</span><strong>${esc(g.name)}</strong>${g.fromPrice ? `<small>from ${fmt(g.fromPrice)}</small>` : ''}</button>`).join('')
      : '<p class="muted" style="margin:.4rem 0">Nothing matches. Try another name.</p>';
  };
  const drawSum = () => {
    const p = st.product;
    $('#shopSum').innerHTML = `<div class="kv"><div><span>${kind === 'games' ? 'Game' : 'Gift card'}</span><strong>${st.item ? esc(st.item.name) : '—'}</strong></div>${st.line && st.item?.lines.length > 1 ? `<div><span>Region</span><strong>${esc(st.line.region || st.line.name)}</strong></div>` : ''}<div><span>Item</span><strong>${p ? esc(p.name) : '—'}</strong></div>${st.player?.found && st.player.playerName ? `<div><span>Player</span><strong>${esc(st.player.playerName)}</strong></div>` : ''}</div><div class="total-row"><span>Total</span><strong>${fmt2(p?.price || 0)}</strong></div>`;
    $('#shopPay').innerHTML = p ? `Continue · ${fmt2(p.price)}` : 'Continue';
  };
  const fieldHtml = q => q.options?.length
    ? `<div class="field"><label>${esc(q.label)}</label><select class="input" name="rq_${esc(q.field)}"><option value="">Choose…</option>${q.options.map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select><div class="err"></div></div>`
    : `<div class="field"><label>${esc(q.label)}</label><input class="input mono" name="rq_${esc(q.field)}" maxlength="80" autocomplete="off" ${/id|number/i.test(q.field) ? 'inputmode="text"' : ''}><div class="err"></div></div>`;
  const drawItem = () => {
    const it = st.item;
    if (!it) { $('#shopItem').innerHTML = ''; drawSum(); return; }
    const line = st.line;
    $('#shopItem').innerHTML = `
      ${it.note ? `<p class="faint" style="font-size:.85rem;margin:.6rem 0 0">${esc(it.note)}</p>` : ''}
      ${it.lines.length > 1 ? `<div class="step-label"><span>2</span>${kind === 'games' ? 'Server / region' : 'Country / region'}</div>${it.lines.length > 6 ? `<div class="field"><select class="input" id="shopLineSel">${it.lines.map(l => `<option value="${esc(l.id)}" ${l === line ? 'selected' : ''}>${esc(l.region || l.name)}</option>`).join('')}</select></div>` : `<div class="chips type-chips" id="shopLines">${it.lines.map(l => `<button type="button" class="chip ${l === line ? 'active' : ''}" data-line="${esc(l.id)}">${esc(l.region || l.name)}</button>`).join('')}</div>`}` : ''}
      <div class="step-label"><span>${it.lines.length > 1 ? 3 : 2}</span>How much</div>
      <div class="bst-list" id="shopProducts">${line.products.map(p => `<div class="bst-svc-wrap"><button type="button" class="bst-svc ${st.product?.id === p.id ? 'active' : ''}" data-p="${esc(p.id)}" ${p.inStock === false ? 'disabled' : ''}><span class="vc-ring"></span><span class="bst-main"><strong>${esc(p.name)}</strong>${p.inStock === false ? '<small>Out of stock</small>' : ''}</span><span class="bst-price"><b>${fmt2(p.price)}</b></span></button></div>`).join('')}</div>
      ${line.requirements.length ? `<div class="step-label"><span>${it.lines.length > 1 ? 4 : 3}</span>${kind === 'games' ? 'Player details' : 'Details'}</div>${line.requirements.map(fieldHtml).join('')}
        ${kind === 'games' ? `<div style="display:flex;gap:.6rem;align-items:center;flex-wrap:wrap"><button type="button" class="btn btn-outline btn-sm" id="shopCheck"><i class="fa-solid fa-user-check"></i> Check player</button><span id="shopPlayer" class="faint" style="font-size:.88rem"></span></div>` : ''}` : ''}`;
    drawSum();
  };
  const values = () => Object.fromEntries((st.line?.requirements || []).map(q => [q.field, (form.elements['rq_' + q.field]?.value || '').trim()]));
  const choose = async id => {
    st.item = null; st.line = null; st.product = null; st.player = null;
    drawGrid(); $('#shopItem').innerHTML = loadingView();
    try {
      const r = await api(`/shop/${kind}/${id}`);
      st.item = r.item; st.line = r.item.lines[0] || null;
      if (!st.line) { $('#shopItem').innerHTML = '<p class="muted">Nothing is available for this one right now.</p>'; st.item = null; return; }
      drawGrid(); drawItem();
      $('#shopItem').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (err) { $('#shopItem').innerHTML = `<p class="muted">${esc(err.message || 'Couldn’t load this one. Please try again.')}</p>`; }
  };
  let searchT;
  $('#shopSearch').addEventListener('input', e => { clearTimeout(searchT); searchT = setTimeout(() => { st.q = e.target.value.trim(); drawGrid(); }, 150); });
  $('#shopSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
  $('#shopGrid').addEventListener('click', e => { const b = e.target.closest('[data-id]'); if (b) choose(Number(b.dataset.id)); });
  $('#shopItem').addEventListener('click', async e => {
    const l = e.target.closest('[data-line]');
    if (l) { st.line = st.item.lines.find(x => x.id === l.dataset.line); st.product = null; st.player = null; drawItem(); return; }
    const p = e.target.closest('[data-p]');
    if (p) { st.product = st.line.products.find(x => x.id === p.dataset.p); st.player = null; const keep = values(); drawItem(); for (const [k, v] of Object.entries(keep)) if (form.elements['rq_' + k]) form.elements['rq_' + k].value = v; return; }
    if (e.target.closest('#shopCheck')) {
      if (!st.product) { toast('Choose how much first.', 'error'); return; }
      const btn = $('#shopCheck'); setBusy(btn, true, 'Checking…');
      try {
        st.player = await api('/shop/games/validate', { method: 'POST', body: { itemId: st.item.id, productID: st.product.id, fields: values() } });
        $('#shopPlayer').innerHTML = st.player.found ? `<span style="color:var(--success)"><i class="fa-solid fa-circle-check"></i> ${st.player.playerName ? esc(st.player.playerName) : st.player.noIdNeeded ? 'No player ID needed' : 'Player found'}</span>` : `<span style="color:var(--danger)">${esc(st.player.message)}</span>`;
        drawSum();
      } catch (err) { $('#shopPlayer').textContent = err.message; } finally { setBusy(btn, false); }
    }
  });
  $('#shopItem').addEventListener('change', e => { if (e.target.id !== 'shopLineSel') return; st.line = st.item.lines.find(x => x.id === e.target.value); st.product = null; st.player = null; drawItem(); });
  form.addEventListener('input', e => { if (e.target.name?.startsWith('rq_') && st.player) { st.player = null; $('#shopPlayer') && ($('#shopPlayer').textContent = ''); drawSum(); } });
  drawGrid(); drawSum();
  if (params?.get?.('id')) choose(Number(params.get('id')));
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    if (!st.item) { pointTo($('#shopGrid'), `Choose a ${T.what}.`); return; }
    if (!st.product) { pointTo($('#shopProducts'), 'Choose how much.'); return; }
    const v = values(); let ok = true;
    for (const q of st.line.requirements) if (q.required && !v[q.field]) { fieldError(form, 'rq_' + q.field, `Enter ${q.label}.`); ok = false; }
    if (!ok) return;
    if (kind === 'games' && st.line.requirements.length && st.player?.found !== true) {
      const go = await confirmDialog({ title: 'Player not checked', message: 'You haven’t checked the player ID. A top-up sent to a wrong ID can’t be returned. Continue anyway?', okText: 'Continue' });
      if (!go) return;
    }
    const fields = [[kind === 'games' ? 'Game' : 'Gift card', st.item.name], ['Item', st.product.name]];
    if (st.item.lines.length > 1) fields.push(['Region', st.line.region || st.line.name]);
    for (const q of st.line.requirements) if (v[q.field]) fields.push([q.label, v[q.field]]);
    if (st.player?.playerName) fields.push(['Player', st.player.playerName]);
    checkout({ service: kind, title: `${st.item.name} · ${st.product.name}`, amount: st.product.price, fee: 0, fields, payload: { itemId: st.item.id, productID: st.product.id, fields: v } });
  });
}

/* =====================================================================
   VIRTUAL NUMBERS (one-time verification codes, through Peyflex)
   ===================================================================== */
/** Under a country: how often its numbers got a code for our customers (shown once it has a few orders). */
const otpRateLine = c => c.tier === 'good' || c.tier === 'ok' ? `<small class="otp-rate ${c.tier}">${c.tier === 'good' ? '✓ ' : ''}${c.got} of ${c.tried} got a code</small>`
  : c.tier === 'poor' ? `<small class="otp-rate poor">⚠ Codes often don’t arrive (${c.got} of ${c.tried})</small>` : '';
const OTP_STATUS = { waiting: ['Waiting for code', 'warn'], received: ['Code received', 'success'], cancelled: ['Cancelled · refunded', 'danger'], expired: ['Expired · refunded', 'danger'], failed: ['Failed · refunded', 'danger'] };
async function pageNumbers(params, isStale) {
  const head = (t, p) => `<div class="page-head"><div><h1>${t}</h1><p>${p}</p></div></div>`;
  $('#appMain').innerHTML = `${head('Virtual numbers', 'A number that receives your verification code for WhatsApp, Telegram and more.')}<div class="card pad muted">Loading…</div>`;
  const d = await api('/otp');
  if (isStale()) return;
  if (!d.ready) { $('#appMain').innerHTML = `${head('Virtual numbers', '')}${emptyState('fa-sim-card', 'Virtual numbers are not available right now', 'Please check back soon.')}`; return; }
  const want = params.get('service');
  const svc = want ? d.services.find(x => String(x.id) === want) || null : null;
  if (want && !svc) toast('That app isn’t available right now. Choose another one.', 'info');
  const st = { q: '', countries: null, orders: d.orders };
  const iconOf = x => `<i class="${esc(x.icon || 'fa-solid fa-message')}" style="color:${/^#[0-9a-f]{3,8}$/i.test(x.color) ? x.color : 'var(--brand)'}"></i>`;
  const histCard = '<div class="card pad" style="margin-top:1rem"><div class="card-head"><h3>Your numbers</h3></div><div id="otpHist"></div></div>';

  if (!svc) {
    // Page 1: which app is the code for? (nothing else to think about here)
    $('#appMain').innerHTML = `${head('Virtual numbers', 'A number that receives your verification code for WhatsApp, Telegram and more.')}
      ${needPinBanner()}<div id="otpActive"></div>
      <div class="otp-steps"><span><b>1</b>App</span><i class="fa-solid fa-chevron-right"></i><span><b>2</b>Country</span><i class="fa-solid fa-chevron-right"></i><span><b>3</b>Code</span></div>
      <div class="card pad">
        <div class="step-label"><span>1</span>Which app do you need a code for?</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="otpSearch" placeholder="Search apps, e.g. WhatsApp" autocomplete="off" enterkeyhint="search"></div></div>
        <div class="otp-apps" id="otpApps"></div>
        <p class="faint otp-note"><i class="fa-solid fa-shield-halved"></i> No code in time? The number is cancelled and your money comes back automatically.</p>
      </div>${histCard}`;
    const drawApps = () => {
      const q = st.q.trim().toLowerCase();
      const list = d.services.filter(x => !q || x.name.toLowerCase().includes(q));
      $('#otpApps').innerHTML = list.length ? list.map(x => `<button type="button" class="otp-app" data-svc="${esc(String(x.id))}">${iconOf(x)}<span>${esc(x.name)}</span>${x.from ? `<small>from ${fmt(x.from)}</small>` : ''}</button>`).join('') : '<p class="muted">No app matches. Try another name.</p>';
    };
    $('#otpSearch').addEventListener('input', e => { st.q = e.target.value; drawApps(); });
    $('#otpSearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
    $('#otpApps').addEventListener('click', e => { const x = e.target.closest('[data-svc]'); if (x) go('app/numbers?service=' + encodeURIComponent(x.dataset.svc)); });
    drawApps();
  } else {
    // Page 2: this app's own page: choose a country and buy.
    $('#appMain').innerHTML = `<button type="button" class="btn btn-ghost btn-sm otp-back" data-go="app/numbers"><i class="fa-solid fa-arrow-left"></i> All apps</button>
      <div class="otp-head"><span class="otp-head-ic">${iconOf(svc)}</span><div><h1>${esc(svc.name)} number</h1><p>Valid for ${svc.minutes || 20} minutes · No code? Full refund.</p></div></div>
      ${needPinBanner()}<div id="otpActive"></div>
      <div class="card pad">
        <div class="step-label"><span>2</span>Choose a country</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="otpCtySearch" placeholder="Search countries" autocomplete="off" enterkeyhint="search"></div></div>
        <div id="otpCtys"><p class="muted">Loading countries…</p></div>
      </div>
      <div class="card tip-card" style="margin-top:1rem"><h4><i class="fa-solid fa-lightbulb" style="color:var(--warn)"></i>For the best chance of a code</h4><ul>
        <li><i class="fa-solid fa-check"></i><span>Pick a country marked <b style="color:var(--success)">✓</b>: those got codes most often for our customers.</span></li>
        <li><i class="fa-solid fa-check"></i><span>Enter the number in ${esc(svc.name)} and request the code <b>once</b>. Asking again and again can get the number blocked.</span></li>
        <li><i class="fa-solid fa-check"></i>No code after 5 minutes? Cancel and try another country. Your money comes back at once.</li>
        <li><i class="fa-solid fa-triangle-exclamation" style="color:var(--warn)"></i>Each number receives one code only, and is not yours to keep.</li></ul></div>${histCard}`;
    const ctyBtn = c => `<button type="button" class="otp-cty ${c.tier === 'poor' ? 'poor' : ''}" data-cty="${esc(String(c.id))}"><span class="otp-flag">${esc(c.flag || '🌍')}</span><span>${esc(c.name)}${otpRateLine(c)}</span><b class="mono">${fmt(c.price)}</b><i class="fa-solid fa-chevron-right faint"></i></button>`;
    const drawCountries = () => {
      const box = $('#otpCtys'); if (!box) return;
      if (!st.countries) return;
      if (!st.countries.length) { box.innerHTML = `<p class="muted">No numbers for ${esc(svc.name)} right now. <a href="#app/numbers">Try another app</a>.</p>`; return; }
      const q = st.q.trim().toLowerCase();
      const list = st.countries.filter(c => !q || c.name.toLowerCase().includes(q) || (c.iso || '').toLowerCase() === q);
      if (!list.length) { box.innerHTML = '<p class="muted">No country matches. Try another name.</p>'; return; }
      const best = list.filter(c => c.tier === 'good' || c.tier === 'ok'), poor = list.filter(c => c.tier === 'poor'), rest = list.filter(c => !best.includes(c) && !poor.includes(c));
      const group = (title, items) => items.length ? `${title ? `<div class="otp-group">${title}</div>` : ''}<div class="otp-ctys">${items.map(ctyBtn).join('')}</div>` : '';
      box.innerHTML = best.length || poor.length
        ? group('✓ Best for codes', best) + group(best.length ? 'Other countries' : '', rest) + group('⚠ Codes often don’t arrive', poor)
        : group('', rest);
    };
    $('#otpCtySearch').addEventListener('input', e => { st.q = e.target.value; drawCountries(); });
    $('#otpCtySearch').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); } });
    $('#otpCtys').addEventListener('click', async e => {
      const x = e.target.closest('[data-cty]'); if (!x) return;
      const c = st.countries.find(y => String(y.id) === x.dataset.cty); if (!c) return;
      if (c.tier === 'poor' && !(await confirmDialog({ title: 'Codes often don’t arrive here', message: `Only ${c.got} of the last ${c.tried} ${svc.name} numbers from ${c.name} got a code. If none comes, your money is refunded, but a country marked ✓ is a better choice.`, okText: 'Buy anyway' }))) return;
      checkout({
        service: 'otp', title: `${svc.name} number · ${c.name}`, amount: c.price, fee: 0,
        fields: [['App', svc.name], ['Country', `${c.flag} ${c.name}`], ['Valid for', `${svc.minutes || 20} minutes`]],
        payload: { serviceId: svc.id, countryId: c.id, price: c.price },
      });
    });
    api('/otp/countries?service=' + encodeURIComponent(svc.id)).then(r => { if (isStale()) return; st.countries = r.countries; drawCountries(); })
      .catch(err => { if (!isStale() && $('#otpCtys')) $('#otpCtys').innerHTML = errorView(err); });
  }

  // Both pages: numbers waiting for a code (with the code once it comes) and the history.
  const left = iso => { const ms = Date.parse(iso) - Date.now(); if (ms <= 0) return 'time up'; const m = Math.floor(ms / 60000), s2 = Math.floor(ms / 1000) % 60; return `${m}:${String(s2).padStart(2, '0')} left`; };
  const drawActive = () => {
    const live = st.orders.filter(o => o.status === 'waiting' || (o.status === 'received' && Date.now() - Date.parse(o.createdAt) < 60 * 60_000));
    $('#otpActive').innerHTML = live.map(o => `<div class="card pad otp-live" data-ref="${esc(o.ref)}">
      <div class="otp-live-top"><span class="otp-flag">${esc(o.flag || '🌍')}</span><div><strong>${esc(o.service)} · ${esc(o.country)}</strong><small class="faint">${o.status === 'waiting' ? `<span data-left="${esc(o.expiresAt)}">${left(o.expiresAt)}</span>` : 'Done'}</small></div><span class="pill ${OTP_STATUS[o.status]?.[1] || 'warn'}">${esc(OTP_STATUS[o.status]?.[0] || o.status)}</span></div>
      <div class="otp-num"><span class="mono">${esc(o.number || 'Getting your number…')}</span>${o.number ? `<button type="button" class="btn btn-soft btn-sm" data-copy="${esc(o.number)}"><i class="fa-regular fa-copy"></i> Copy</button>` : ''}</div>
      ${o.code ? `<div class="otp-code"><small>Your code</small><b class="mono">${esc(o.code)}</b><button type="button" class="btn btn-primary btn-sm" data-copy="${esc(o.code)}"><i class="fa-regular fa-copy"></i> Copy code</button>${o.sms ? `<p class="faint">${esc(o.sms)}</p>` : ''}</div>`
        : `<div class="otp-wait"><span class="spin"></span> Waiting for the code. Enter the number in ${esc(o.service)} and request the code <b>once</b>. It usually comes within 1–5 minutes.</div>${Date.now() - Date.parse(o.createdAt) > 5 * 60_000 ? `<p class="otp-late"><i class="fa-solid fa-circle-info"></i> Still no code after 5 minutes? It may not come to this number. Cancel to get your money back now, then try another country (one marked ✓).</p>` : ''}<button type="button" class="btn btn-outline btn-sm" data-cancel="${esc(o.ref)}">Cancel and refund</button>`}
    </div>`).join('');
    $('#otpHist').innerHTML = st.orders.length ? st.orders.map(o => `<div class="bst-order"><div><strong>${esc(o.flag || '')} ${esc(o.service)}</strong><small class="mono">${esc(o.number || '—')}${o.code ? ' · code ' + esc(o.code) : ''}</small><small class="faint">${fmtDate(o.createdAt)}</small></div><span class="pill ${OTP_STATUS[o.status]?.[1] || 'warn'}">${esc(OTP_STATUS[o.status]?.[0] || o.status)}</span></div>`).join('') : '<p class="muted" style="margin:0">No numbers yet.</p>';
  };
  $('#appMain').addEventListener('click', async e => {
    const cp = e.target.closest('[data-copy]');
    if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast('Copied.'); } catch { toast(cp.dataset.copy, 'info'); } return; }
    const cn = e.target.closest('[data-cancel]');
    if (cn) {
      setBusy(cn, true, 'Cancelling…');
      try { const r = await api(`/otp/orders/${encodeURIComponent(cn.dataset.cancel)}/cancel`, { method: 'POST', body: {} }); st.orders = st.orders.map(o => o.ref === r.order.ref ? r.order : o); toast('Cancelled. Your money is back in your wallet.'); api('/me').then(r => { me = r.user; }).catch(() => {}); drawActive(); }
      catch (err) { setBusy(cn, false); toast(err.message, 'error'); }
    }
  });
  drawActive();
  // While a number waits: ask for the code every 5 seconds, and tick the countdown.
  let ticks = 0;
  const poll = setInterval(async () => {
    if (isStale() || !$('#otpActive')) return clearInterval(poll);
    $$('[data-left]').forEach(el => { el.textContent = left(el.dataset.left); });
    const waiting = st.orders.filter(o => o.status === 'waiting');
    if (!waiting.length || ++ticks % 5) return;
    for (const o of waiting) {
      try { const r = await api('/otp/orders/' + encodeURIComponent(o.ref)); if (isStale()) return; st.orders = st.orders.map(x => x.ref === o.ref ? r.order : x); if (r.order.status !== 'waiting') { if (r.order.code) toast(`Your ${r.order.service} code: ${r.order.code}`); else api('/me').then(r => { me = r.user; }).catch(() => {}); } } catch { /* try again next time */ }
    }
    drawActive();
  }, 1000);
}

async function pageSms(params, isStale) {
  const d = await api('/sms');
  if (isStale()) return;
  if (!d.ready) {
    $('#appMain').innerHTML = `<div class="page-head"><div><h1>Bulk SMS</h1></div></div><div class="card pad">${emptyState('fa-comment-sms', 'Bulk SMS is not available right now', 'Please check back later.')}</div>`;
    return;
  }
  const v = params.get('v') || '';
  const view = { compose: smsCompose, groups: smsSavedList, templates: smsSavedList, drafts: smsSavedList, sent: smsSent, senders: smsSenders, scheduled: smsScheduled, birthdays: smsBirthdays }[v];
  if (view) return view(d, params, isStale, v);
  smsHome(d);
}

function smsHome(d) {
  const h = new Date().getHours();
  const greet = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const today = new Date().toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
  const m = d.month, count = { groups: d.counts.group, templates: d.counts.template, drafts: d.counts.draft, sent: m.allTime, senders: d.senders.length };
  $('#appMain').innerHTML = `
    ${needPinBanner()}
    ${d.mode === 'sandbox' ? '<div class="notice"><i class="fa-solid fa-flask"></i> Test mode: messages are not really sent.</div>' : ''}
    <div class="sms-top">
      <section class="sms-hero">
        <div class="sms-hero-row"><span>${esc(today)}</span><span class="sms-chip"><i class="fa-solid fa-comment-sms"></i> Bulk SMS</span></div>
        <h2>${esc(greet)}, ${esc(firstNameOf(me.name))}!</h2>
        <div class="sms-bal-l">Wallet balance</div>
        <div class="sms-bal mono">${fmt2(me.wallet)}</div>
        <div class="sms-stats">
          <div><small>Sent this month</small><b>${m.messages.toLocaleString()} message${m.messages === 1 ? '' : 's'}</b><span>to ${m.numbers.toLocaleString()} number${m.numbers === 1 ? '' : 's'}</span></div>
          <div><small>Spent this month</small><b class="mono">${fmt2(m.spent)}</b><span>${m.pages.toLocaleString()} page${m.pages === 1 ? '' : 's'}</span></div>
          <div><small>Price per page</small><b class="mono">${fmt2(d.price)}</b><span>${d.dailyLeft.toLocaleString()} numbers left today</span></div>
        </div>
        <div class="sms-hero-btns"><button class="btn btn-lg sms-send" data-go="app/sms?v=compose"><i class="fa-solid fa-paper-plane"></i> Send SMS</button><button class="btn btn-lg sms-fund" data-go="app/fund"><i class="fa-solid fa-plus"></i> Fund wallet</button></div>
      </section>
      <section class="card pad sms-quick"><div class="card-head"><h3>Quick actions</h3></div>
        <div class="sms-acts">${Object.entries(SMS_VIEWS).map(([k, [label, icon, c]]) => `<button class="sms-act" data-go="app/sms?v=${k}" style="--c:${c}"><i class="fa-solid ${icon}"></i><span>${esc(label)}</span>${count[k] != null ? `<small>${count[k].toLocaleString()}</small>` : ''}</button>`).join('')}</div>
      </section>
    </div>
    <div class="card pad" id="smsRecent" style="margin-top:1.2rem"><div class="card-head"><h3>Recent messages</h3>${d.history.length ? '<button class="btn btn-ghost btn-sm" data-go="app/sms?v=sent">See all</button>' : ''}</div>
      ${d.history.length ? `<div class="smsh-list">${d.history.slice(0, 4).map(smsRow).join('')}</div>` : emptyState('fa-comment-sms', 'No messages yet', 'Send your first message to your customers, members or parents.', '<button class="btn btn-primary" data-go="app/sms?v=compose">Send SMS</button>')}
    </div>`;
  $('#smsRecent').addEventListener('click', e => { const b = e.target.closest('[data-sms]'); if (b) smsReport(d.history.find(x => x.ref === b.dataset.sms)); });
}
const firstNameOf = n => String(n || '').trim().split(/\s+/)[0] || '';

/* ---- Compose ---- */
// Left: sender, numbers (paste, group, file), message. Right: a live phone preview and the cost.
async function smsCompose(d, params, isStale) {
  const [groups, templates, drafts] = await Promise.all(['group', 'template', 'draft'].map(k => api('/sms/saved?kind=' + k).then(r => r.items).catch(() => [])));
  if (isStale()) return;
  const draft = drafts.find(x => x.id === params.get('draft'));
  const group = groups.find(x => x.id === params.get('group'));
  const tpl = templates.find(x => x.id === params.get('template'));
  const maxChars = 153 * d.maxPages;
  const startNumbers = draft ? draft.numbers.join('\n') : group ? group.numbers.join('\n') : (params.get('to') || '');
  const startBody = draft ? draft.body : tpl ? tpl.body : '';
  $('#appMain').innerHTML = `
    ${smsHead('Compose SMS', `One message to up to ${d.maxNumbers.toLocaleString()} numbers · ${fmt2(d.price)} per page per number.`)}
    ${needPinBanner()}
    <div class="smsc">
      <form class="card pad smsc-form" id="smsForm" novalidate>
        <section class="smsc-sec">
          <div class="smsc-h"><span class="smsc-n">1</span><div><b>Sender name</b><small>What people see instead of a phone number</small></div></div>
          <div class="field"><input class="input smsc-sender" name="sender" maxlength="11" autocomplete="off" autocapitalize="characters" list="smsSenderList" value="${esc(draft?.sender || d.senders[0] || '')}" placeholder="e.g. ADASHOP"><datalist id="smsSenderList">${d.senders.map(x => `<option value="${esc(x)}"></option>`).join('')}</datalist><div class="err"></div></div>
          ${d.senders.length ? `<div class="smsc-chips">${d.senders.map(x => `<button type="button" class="chip" data-sender="${esc(x)}"><i class="fa-solid fa-circle-check" style="color:var(--success)"></i> ${esc(x)}</button>`).join('')}</div>` : ''}
          <p class="smsc-tip">3 to 11 letters or numbers: your business, church or school name. Bank, network and government names aren’t allowed.</p>
        </section>

        <section class="smsc-sec">
          <div class="smsc-h"><span class="smsc-n">2</span><div><b>Recipients</b><small>Paste numbers, add a saved group, or upload a file</small></div></div>
          <div class="smsc-tools">
            ${groups.length ? `<select class="select input smsc-tool" id="smsAddGroup"><option value="">+ Add a group…</option>${groups.map(g => `<option value="${esc(g.id)}">${esc(g.name)} (${g.numbers.length})</option>`).join('')}</select>` : '<button type="button" class="btn btn-soft btn-sm" data-go="app/sms?v=groups"><i class="fa-solid fa-users"></i> Create a group</button>'}
            <label class="btn btn-soft btn-sm smsc-file"><i class="fa-solid fa-file-arrow-up"></i> Upload .txt / .csv<input type="file" id="smsFile" accept=".txt,.csv,text/plain,text/csv" hidden></label>
            <button type="button" class="btn btn-ghost btn-sm" id="smsClear"><i class="fa-solid fa-eraser"></i> Clear</button>
          </div>
          <div class="field"><textarea class="input mono smsc-area" name="numbers" rows="5" placeholder="One per line, or separated by commas&#10;08031234567&#10;08051234567">${esc(startNumbers)}</textarea><div class="err"></div></div>
          <div class="smsc-count" id="smsCount"></div>
        </section>

        <section class="smsc-sec">
          <div class="smsc-h"><span class="smsc-n">3</span><div><b>Message</b><small>Plain text: emoji and special symbols are removed</small></div></div>
          ${templates.length ? `<div class="smsc-tools"><select class="select input smsc-tool" id="smsUseTpl"><option value="">Use a template…</option>${templates.map(t => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join('')}</select></div>` : ''}
          <div class="field"><textarea class="input smsc-area smsc-msg" name="message" rows="6" maxlength="${maxChars + 200}" placeholder="e.g. Dear parent, school resumes on Monday 8th by 7:30am. Thank you.">${esc(startBody)}</textarea><div class="err"></div></div>
          <div class="smsc-meter" id="smsMeter"></div>
          <p class="smsc-tip"><i class="fa-solid fa-shield-halved"></i> To stop scams, messages can’t ask for BVN, PIN, OTP, passwords or card details, or say an account is blocked. Numbers on Do-Not-Disturb may not get promo messages; any number that isn’t delivered is refunded.</p>
        </section>

        <section class="smsc-sec">
          <label class="check" style="margin:0"><input type="checkbox" name="later" id="smsLater"> <span><b>Send later</b> · choose a date and time</span></label>
          <div class="field" id="smsWhen" hidden style="margin-top:.7rem"><input class="input" type="datetime-local" name="sendAt"><div class="hint">Your wallet is charged when it goes out, so keep enough money in it.</div><div class="err"></div></div>
        </section>

        <button class="btn btn-primary btn-lg btn-block" type="submit" id="smsBtn">Continue</button>
        <button class="btn btn-ghost btn-block" type="button" id="smsDraft" style="margin-top:.5rem"><i class="fa-regular fa-floppy-disk"></i> ${draft ? 'Update draft' : 'Save as draft'}</button>
      </form>

      <aside class="smsc-side">
        <div class="card pad smsc-prev">
          <div class="card-head"><h3>Preview</h3><span class="faint" style="font-size:.75rem">How it looks on a phone</span></div>
          <div class="phone">
            <div class="phone-top"><span class="phone-cam"></span></div>
            <div class="phone-bar"><i class="fa-solid fa-chevron-left"></i><span class="phone-av" id="pvAv">M</span><div><b id="pvName">Sender</b><small>Text message</small></div></div>
            <div class="phone-body"><div class="phone-day">Today</div><div class="bubble" id="pvMsg"></div><div class="bubble-time" id="pvTime"></div></div>
            <div class="phone-input"><span>Text message</span><i class="fa-solid fa-paper-plane"></i></div>
          </div>
        </div>
        <div class="card pad smsc-cost">
          <div class="card-head"><h3>Cost</h3></div>
          <div id="smsSum"></div>
        </div>
      </aside>
    </div>`;
  const form = $('#smsForm');
  const st = {};
  const now = new Date().toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' });
  const draw = () => {
    const { ok, bad, dup } = parseBulk(form.elements.numbers.value);
    const msg = smsClean(form.elements.message.value), len = smsLen(msg), pages = msg ? smsPagesOf(msg) : 0;
    const changed = msg !== form.elements.message.value.trim().replace(/\r\n?/g, '\n') && msg.length > 0;
    const sender = form.elements.sender.value.trim();
    // Recipients: totals and the networks they're on.
    const byNet = {}; for (const n of ok) byNet[n.network || 'Other'] = (byNet[n.network || 'Other'] || 0) + 1;
    $('#smsCount').innerHTML = ok.length || bad.length || dup ? `
      <div class="smsc-stat"><b>${ok.length.toLocaleString()}</b><span>number${ok.length === 1 ? '' : 's'}</span></div>
      ${Object.entries(byNet).map(([n, c]) => `<span class="smsc-net">${NET_STYLE[n] ? netLogo(n, 'xs') : '<i class="fa-solid fa-sim-card"></i>'} ${esc(n)} <b>${c}</b></span>`).join('')}
      ${dup ? `<span class="smsc-flag warn">${dup} duplicate${dup === 1 ? '' : 's'} removed</span>` : ''}
      ${bad.length ? `<span class="smsc-flag bad" title="${esc(bad.join(', '))}">${bad.length} invalid: ${esc(bad.slice(0, 3).join(', '))}${bad.length > 3 ? '…' : ''}</span>` : ''}
      ${ok.length > d.maxNumbers ? `<span class="smsc-flag bad">Max ${d.maxNumbers.toLocaleString()} per message</span>` : ''}` : '<span class="faint">No numbers yet</span>';
    // Message meter: one block per page, filled as you type.
    const room = pages <= 1 ? 160 : pages * 153, used = Math.min(len, room);
    $('#smsMeter').innerHTML = `
      <div class="smsc-pages">${Array.from({ length: Math.max(1, Math.min(pages || 1, d.maxPages)) }, (_, i) => {
        const cap = pages <= 1 ? 160 : 153, fill = Math.max(0, Math.min(cap, used - i * cap));
        return `<span title="Page ${i + 1}"><i style="width:${Math.round(fill / cap * 100)}%"></i></span>`; }).join('')}</div>
      <div class="smsc-meta"><span><b>${len}</b> character${len === 1 ? '' : 's'} · <b>${pages || 1}</b> page${pages > 1 ? 's' : ''}</span>
        <span class="${len > maxChars ? 'bad' : ''}">${len > maxChars ? `Too long: max ${maxChars}` : `${Math.max(0, room - len)} left on this page`}</span></div>
      ${changed ? '<p class="smsc-warn"><i class="fa-solid fa-triangle-exclamation"></i> Emoji, accents and special symbols are changed or removed, because a normal SMS can’t show them.</p>' : ''}`;
    // Phone preview.
    $('#pvName').textContent = sender || 'Sender';
    $('#pvAv').textContent = (sender || 'S').charAt(0).toUpperCase();
    $('#pvMsg').innerHTML = msg ? esc(msg).replace(/\n/g, '<br>') : '<span class="faint">Your message will show here…</span>';
    $('#pvMsg').classList.toggle('empty', !msg);
    $('#pvTime').textContent = msg ? `${now}${pages > 1 ? ` · ${pages} pages` : ''}` : '';
    // Cost.
    const total = round2(d.price * (pages || 0) * ok.length), after = round2(me.wallet - total);
    $('#smsSum').innerHTML = `<div class="kv">
        <div><span>Numbers</span><strong>${ok.length.toLocaleString()}</strong></div>
        <div><span>Pages per number</span><strong>${pages || '—'}</strong></div>
        <div><span>Price per page</span><strong class="mono">${fmt2(d.price)}</strong></div></div>
      <div class="total-row"><span>Total</span><strong>${fmt2(total)}</strong></div>
      <div class="smsc-wallet ${total && after < 0 ? 'low' : ''}"><span>Wallet after sending</span><b class="mono">${fmt2(Math.max(0, after))}</b></div>
      ${total && after < 0 ? `<button type="button" class="btn btn-soft btn-sm btn-block" data-go="app/fund" style="margin-top:.6rem"><i class="fa-solid fa-plus"></i> Add ${fmt2(-after)} to your wallet</button>` : ''}
      <p class="faint" style="font-size:.76rem;margin:.6rem 0 0">You can send to ${d.dailyLeft.toLocaleString()} more number${d.dailyLeft === 1 ? '' : 's'} today. Undelivered numbers are refunded.</p>`;
    $('#smsBtn').innerHTML = total ? `<i class="fa-solid fa-paper-plane"></i> Send to ${ok.length.toLocaleString()} number${ok.length === 1 ? '' : 's'} · ${fmt2(total)}` : 'Continue';
    Object.assign(st, { ok, bad, msg, len, pages, total });
  };
  const addNumbers = text => { const cur = form.elements.numbers.value.trim(); form.elements.numbers.value = (cur ? cur + '\n' : '') + text; draw(); };
  form.addEventListener('input', draw);
  form.addEventListener('click', e => {
    const s = e.target.closest('[data-sender]'); if (s) { form.elements.sender.value = s.dataset.sender; draw(); }
  });
  $('#smsClear').addEventListener('click', () => { form.elements.numbers.value = ''; draw(); form.elements.numbers.focus(); });
  $('#smsFile').addEventListener('change', async e => {
    const f = e.target.files?.[0]; e.target.value = '';
    if (!f) return;
    if (f.size > 1_000_000) return toast('That file is too big (max 1 MB).', 'error');
    const text = await f.text();
    const found = (text.match(/(?:\+?234|0)[789][01]\d{8}/g) || []);
    if (!found.length) return toast('No Nigerian phone numbers found in that file.', 'error');
    addNumbers(found.join('\n')); toast(`Added ${found.length.toLocaleString()} number${found.length === 1 ? '' : 's'} from ${f.name}.`);
  });
  form.addEventListener('change', e => {
    if (e.target.id === 'smsAddGroup' && e.target.value) {
      const g = groups.find(x => x.id === e.target.value);
      addNumbers(g.numbers.join('\n')); e.target.value = ''; toast(`Added ${g.name}.`);
    }
    if (e.target.id === 'smsUseTpl' && e.target.value) {
      form.elements.message.value = templates.find(x => x.id === e.target.value).body; e.target.value = '';
    }
    draw();
  });
  draw();
  $('#smsDraft').addEventListener('click', async ev => {
    const btn = ev.currentTarget; setBusy(btn, true, 'Saving…');
    const body = { kind: 'draft', name: smsPreview(st.msg || 'Draft', 40), sender: form.elements.sender.value, numbers: st.ok.map(n => n.phone).join('\n'), body: form.elements.message.value };
    try { await api(draft ? '/sms/saved/' + encodeURIComponent(draft.id) : '/sms/saved', { method: draft ? 'PUT' : 'POST', body }); toast('Draft saved.'); location.hash = 'app/sms?v=drafts'; }
    catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
  });
  const pad2 = x => String(x).padStart(2, '0');
  const localInput = t => { const x = new Date(t); return `${x.getFullYear()}-${pad2(x.getMonth() + 1)}-${pad2(x.getDate())}T${pad2(x.getHours())}:${pad2(x.getMinutes())}`; };
  $('#smsLater').addEventListener('change', e => {
    $('#smsWhen').hidden = !e.target.checked;
    const w = form.elements.sendAt; w.min = localInput(Date.now() + 5 * 60_000); w.max = localInput(Date.now() + 60 * 86400_000);
    if (e.target.checked && !w.value) w.value = localInput(Math.ceil((Date.now() + 3600_000) / 900_000) * 900_000);
    $('#smsBtn').textContent = e.target.checked ? 'Schedule message' : 'Continue';
  });
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    if (st.bad.length) return fieldError(form, 'numbers', `Fix or remove these numbers: ${st.bad.slice(0, 5).join(', ')}`);
    if (!st.ok.length) return fieldError(form, 'numbers', 'Add at least one phone number.');
    if (st.ok.length > d.maxNumbers) return fieldError(form, 'numbers', `Up to ${d.maxNumbers} numbers per message. Split the list and send again.`);
    if (st.ok.length > d.dailyLeft) return fieldError(form, 'numbers', d.dailyLeft ? `You can send to ${d.dailyLeft} more numbers today.` : 'You’ve reached today’s SMS limit. Please try again tomorrow.');
    const snd = form.elements.sender.value.trim();
    if (!d.senders.includes(snd) && (!/^[A-Za-z0-9 ]{3,11}$/.test(snd) || !/[A-Za-z]/.test(snd))) return fieldError(form, 'sender', 'Sender names are 3 to 11 letters or numbers, with at least one letter.');
    if (st.len < 2) return fieldError(form, 'message', 'Type your message.');
    if (st.len > maxChars) return fieldError(form, 'message', `Your message is too long. Keep it under ${maxChars} characters.`);
    const n = st.ok.length;
    if (form.elements.later.checked) {
      const at = new Date(form.elements.sendAt.value);
      if (!form.elements.sendAt.value || !(at.getTime() > Date.now() + 4 * 60_000)) return fieldError(form, 'sendAt', 'Choose a time at least 5 minutes from now.');
      if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
      const whenTxt = at.toLocaleString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
      const r = await askPin({ title: `Schedule SMS to ${n} number${n === 1 ? '' : 's'}`, sub: `Sends ${whenTxt}. About ${fmt2(st.total)} will be taken from your wallet then.`, icon: 'fa-clock', button: 'Schedule',
        onPin: pin => api('/sms/scheduled', { method: 'POST', body: { sender: form.elements.sender.value, numbers: form.elements.numbers.value, message: st.msg, sendAt: at.toISOString(), pin } }) });
      if (!r) return;
      toast(`Scheduled for ${whenTxt}.`, 'success'); location.hash = 'app/sms?v=scheduled'; return;
    }
    checkout({
      service: 'sms', title: `SMS to ${n} number${n === 1 ? '' : 's'}`, amount: st.total, fee: 0,
      fields: [['Sender name', form.elements.sender.value], ['Numbers', String(n)], ['Pages', String(st.pages)], ['Message', st.msg.length > 80 ? st.msg.slice(0, 77) + '...' : st.msg]],
      payload: { sender: form.elements.sender.value, numbers: form.elements.numbers.value, message: st.msg },
    });
  });
}

/* ---- Scheduled messages ---- */
async function smsScheduled(d, params, isStale) {
  const { items } = await api('/sms/scheduled');
  if (isStale()) return;
  const lbl = { scheduled: ['Waiting', 'pending'], sending: ['Sending', 'pending'], sent: ['Sent', 'success'], failed: ['Not sent', 'failed'], cancelled: ['Cancelled', 'failed'] };
  const when = t => new Date(t).toLocaleString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  $('#appMain').innerHTML = `
    ${smsHead('Scheduled messages', 'Messages waiting to go out at the time you chose. Your wallet is charged when each one is sent.')}
    <div class="card pad" id="schBox">
      <div class="card-head"><h3>${items.filter(x => x.status === 'scheduled').length} waiting</h3><button class="btn btn-primary btn-sm" data-go="app/sms?v=compose"><i class="fa-solid fa-plus"></i> New message</button></div>
      ${items.length ? `<div class="ticket-list">${items.map(x => `<div class="ticket" data-id="${esc(x.id)}">
        <div class="ticket-top"><div><strong>${esc(when(x.sendAt))}</strong><small>From ${esc(x.sender)} · ${x.numbers} number${x.numbers === 1 ? '' : 's'}</small></div><span class="pill ${lbl[x.status]?.[1] || ''}">${esc(lbl[x.status]?.[0] || x.status)}</span></div>
        <div class="ticket-txn" style="white-space:pre-wrap">${esc(smsPreview(x.body, 160))}</div>
        ${x.error ? `<p class="faint" style="font-size:.8rem;margin:.4rem 0 0;color:var(--danger)">${esc(x.error)}</p>` : ''}
        ${x.status === 'scheduled' ? '<div class="ticket-actions"><button class="btn btn-ghost btn-sm" data-cancel>Cancel</button></div>' : ''}</div>`).join('')}</div>`
      : emptyState('fa-clock', 'Nothing scheduled', 'Write a message, tick “Send later” and choose when it should go out.')}
    </div>`;
  $('#schBox').addEventListener('click', async e => {
    const card = e.target.closest('[data-id]'); if (!card || !e.target.closest('[data-cancel]')) return;
    if (!(await confirmDialog({ title: 'Cancel this message?', message: 'It won’t be sent. Nothing has been charged for it.', okText: 'Cancel message', danger: true }))) return;
    try { await api('/sms/scheduled/' + encodeURIComponent(card.dataset.id), { method: 'DELETE' }); toast('Cancelled.'); render(); } catch (err) { toast(err.message, 'error'); }
  });
}

/* ---- Birthday messages ---- */
async function smsBirthdays(d, params, isStale) {
  const r = await api('/sms/birthdays');
  if (isStale()) return;
  const s = r.settings;
  const today = new Date(Date.now() + 3600_000), tm = today.getUTCMonth() + 1, td = today.getUTCDate();
  $('#appMain').innerHTML = `
    ${smsHead('Birthday messages', `Add your customers’, members’ or staff birthdays once. On the day, each person gets your message with their name in it, at about ${s.hour}am.`)}
    <div class="two-col">
      <form class="card pad" id="bdForm" novalidate>
        <div class="card-head"><h3>Message</h3><span class="pill ${s.enabled ? 'success' : ''}">${s.enabled ? 'On' : 'Off'}</span></div>
        <div class="field"><label>Sender name</label><input class="input" name="sender" maxlength="11" list="bdSenders" value="${esc(s.sender)}" placeholder="e.g. ADASHOP"><datalist id="bdSenders">${d.senders.map(x => `<option value="${esc(x)}"></option>`).join('')}</datalist><div class="err"></div></div>
        <div class="field"><label>Message</label><textarea class="input" name="body" rows="4" style="height:auto;padding:.8rem .95rem;resize:vertical">${esc(s.body)}</textarea><div class="hint">Write <b>{name}</b> where the person’s first name should go. ${fmt2(d.price)} per page, charged when each one is sent.</div><div class="err"></div></div>
        <button class="btn btn-primary btn-block" type="submit" name="on">${s.enabled ? 'Save message' : 'Save and turn on'}</button>
        ${s.enabled ? '<button class="btn btn-ghost btn-block" type="button" id="bdOff" style="margin-top:.5rem">Turn off</button>' : ''}
      </form>
      <div class="card pad" id="bdList">
        <div class="card-head"><h3>${r.contacts.length} birthday${r.contacts.length === 1 ? '' : 's'}</h3><button class="btn btn-primary btn-sm" id="bdAdd"><i class="fa-solid fa-plus"></i> Add</button></div>
        ${r.contacts.length ? r.contacts.map(c => `<div class="gift-row" data-id="${esc(c.id)}"><span class="txn-ic" style="--c:#DB2777"><i class="fa-solid fa-cake-candles"></i></span>
          <div class="gift-main"><strong>${esc(c.name)}${c.month === tm && c.day === td ? ' 🎉 today' : ''}</strong><small class="mono">${esc(c.phone)} · ${esc(c.label)}</small></div>
          <button class="icon-btn" data-del title="Remove" aria-label="Remove ${esc(c.name)}"><i class="fa-solid fa-trash"></i></button></div>`).join('')
        : emptyState('fa-cake-candles', 'No birthdays yet', 'Add people one by one, or paste a list: name, phone number and birthday on each line.')}
      </div>
    </div>`;
  const form = $('#bdForm');
  const save = async enabled => {
    clearErrors(form);
    const body = { enabled, sender: form.elements.sender.value, body: form.elements.body.value };
    if (enabled && !s.enabled) {
      if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
      const ok = await askPin({ title: 'Turn on birthday messages', sub: 'Each birthday message is charged from your wallet when it is sent.', icon: 'fa-cake-candles', button: 'Turn on',
        onPin: pin => api('/sms/birthdays/settings', { method: 'PUT', body: { ...body, pin } }) });
      if (!ok) return;
    } else {
      try { await api('/sms/birthdays/settings', { method: 'PUT', body }); } catch (err) { if (err.field && form.elements[err.field]) return fieldError(form, err.field, err.message); return toast(err.message, 'error'); }
    }
    toast(enabled ? 'Birthday messages are on.' : 'Birthday messages are off.', 'success'); render();
  };
  form.addEventListener('submit', e => { e.preventDefault(); save(true); });
  $('#bdOff')?.addEventListener('click', () => save(false));
  $('#bdAdd').addEventListener('click', () => {
    const box = openModal(`<h3>Add birthdays</h3><p class="m-sub">One person per line: <b>name, phone number, birthday</b> (day/month). For example:<br><span class="mono">Ada Obi, 08031234567, 14/03</span></p>
      <form id="bdAddForm" novalidate><div class="field"><textarea class="input mono" name="lines" rows="8" style="height:auto;padding:.8rem .95rem;resize:vertical" placeholder="Ada Obi, 08031234567, 14/03&#10;Tunde Bello, 08051234567, 2 Nov"></textarea><div class="err"></div></div>
      <button class="btn btn-primary btn-block" type="submit">Save</button></form>`);
    const f = $('#bdAddForm', box);
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try {
        const x = await api('/sms/birthdays/contacts', { method: 'POST', body: { lines: f.elements.lines.value } });
        closeModal(); toast(`Saved ${x.added} birthday${x.added === 1 ? '' : 's'}.${x.skipped.length ? ` ${x.skipped.length} line${x.skipped.length === 1 ? '' : 's'} skipped: ${x.skipped[0]}` : ''}`, x.skipped.length ? 'info' : 'success'); render();
      } catch (err) { setBusy(btn, false); fieldError(f, 'lines', err.message); }
    });
  });
  $('#bdList').addEventListener('click', async e => {
    const row = e.target.closest('[data-id]'); if (!row || !e.target.closest('[data-del]')) return;
    try { await api('/sms/birthdays/contacts/' + encodeURIComponent(row.dataset.id), { method: 'DELETE' }); row.remove(); toast('Removed.'); } catch (err) { toast(err.message, 'error'); }
  });
}

/* ---- Groups, templates, drafts ---- */
const SAVED_TEXT = {
  groups:    { kind: 'group', title: 'Phone groups', sub: 'Save lists of numbers (members, parents, customers) and send to them in one tap.', add: 'New group', empty: ['No groups yet', 'Create a group so you don’t have to paste the numbers every time.'] },
  templates: { kind: 'template', title: 'Templates', sub: 'Messages you send often, ready to use.', add: 'New template', empty: ['No templates yet', 'Save a message you send often, like a meeting reminder.'] },
  drafts:    { kind: 'draft', title: 'Saved drafts', sub: 'Messages you started and saved for later.', add: 'Write a message', empty: ['No drafts', 'Tap “Save as draft” while writing a message to finish it later.'] },
};
async function smsSavedList(d, params, isStale, v) {
  const T = SAVED_TEXT[v];
  const items = (await api('/sms/saved?kind=' + T.kind)).items;
  if (isStale()) return;
  $('#appMain').innerHTML = `
    ${smsHead(T.title, T.sub)}
    <div class="card pad" id="savedBox">
      <div class="card-head"><h3>${items.length} saved</h3><button class="btn btn-primary btn-sm" id="savedAdd"><i class="fa-solid fa-plus"></i> ${esc(T.add)}</button></div>
      ${items.length ? `<div class="ticket-list">${items.map(x => `<div class="ticket" data-id="${esc(x.id)}">
        <div class="ticket-top"><div><strong>${esc(x.name)}</strong><small>${T.kind !== 'template' ? `${x.numbers.length} number${x.numbers.length === 1 ? '' : 's'} · ` : ''}${x.body ? `${smsPagesOf(x.body)} page${smsPagesOf(x.body) === 1 ? '' : 's'} · ` : ''}${esc(timeAgo(x.updatedAt))}</small></div></div>
        ${x.body ? `<div class="ticket-txn" style="white-space:pre-wrap">${esc(smsPreview(x.body, 160))}</div>` : ''}
        <div class="ticket-actions">
          <button class="btn btn-primary btn-sm" data-use><i class="fa-solid fa-paper-plane"></i> ${T.kind === 'draft' ? 'Open' : T.kind === 'group' ? 'Send to group' : 'Use'}</button>
          ${T.kind === 'group' ? '<button class="btn btn-outline btn-sm" data-bulk><i class="fa-solid fa-layer-group"></i> Bulk buy</button>' : ''}
          ${T.kind !== 'draft' ? '<button class="btn btn-ghost btn-sm" data-edit>Edit</button>' : ''}
          <button class="btn btn-ghost btn-sm" data-del>Delete</button></div></div>`).join('')}</div>`
      : emptyState(SMS_VIEWS[v][1], T.empty[0], T.empty[1])}
    </div>`;
  $('#savedAdd').addEventListener('click', () => (T.kind === 'draft' ? (location.hash = 'app/sms?v=compose') : smsSavedEditor(T.kind)));
  $('#savedBox').addEventListener('click', async e => {
    const card = e.target.closest('[data-id]'); if (!card) return;
    const x = items.find(i => i.id === card.dataset.id); if (!x) return;
    if (e.target.closest('[data-bulk]')) location.hash = `app/bulk?group=${encodeURIComponent(x.id)}`;
    else if (e.target.closest('[data-use]')) location.hash = `app/sms?v=compose&${T.kind}=${encodeURIComponent(x.id)}`;
    else if (e.target.closest('[data-edit]')) smsSavedEditor(T.kind, x);
    else if (e.target.closest('[data-del]') && await confirmDialog({ title: `Delete “${x.name}”?`, message: 'This can’t be undone.', okText: 'Delete', danger: true })) {
      try { await api('/sms/saved/' + encodeURIComponent(x.id), { method: 'DELETE' }); toast('Deleted.'); render(); } catch (err) { toast(err.message, 'error'); }
    }
  });
}
function smsSavedEditor(kind, x = null, { onSaved = null, prefill = '' } = {}) {
  const isGroup = kind === 'group';
  const box = openModal(`<h3>${x ? 'Edit' : 'New'} ${isGroup ? 'group' : 'template'}</h3>
    <form id="svForm" novalidate style="margin-top:1rem">
      <div class="field"><label>Name</label><input class="input" name="name" maxlength="60" autocomplete="off" value="${esc(x?.name || '')}" placeholder="${isGroup ? 'e.g. Choir members' : 'e.g. Sunday reminder'}"><div class="err"></div></div>
      ${isGroup
        ? `<div class="field"><label>Phone numbers</label><textarea class="input mono" name="numbers" rows="8" style="height:auto;padding:.8rem .95rem;resize:vertical" placeholder="One per line, or separated by commas">${esc(x ? x.numbers.join('\n') : prefill)}</textarea><div class="err"></div><div class="hint" id="svHint"></div>
           <label class="btn btn-ghost btn-sm" style="margin-top:.5rem;cursor:pointer"><i class="fa-solid fa-file-import"></i> Add from a file (.txt or .csv)<input type="file" id="svFile" accept=".txt,.csv,text/plain,text/csv" hidden></label></div>`
        : `<div class="field"><label>Message</label><textarea class="input" name="body" rows="6" style="height:auto;padding:.8rem .95rem;resize:vertical">${esc(x?.body || '')}</textarea><div class="err"></div><div class="hint" id="svHint"></div></div>`}
      <button class="btn btn-primary btn-block" type="submit">Save</button></form>`);
  const f = $('#svForm', box);
  const hint = () => {
    if (isGroup) { const { ok, bad } = parseBulk(f.elements.numbers.value); $('#svHint', box).innerHTML = `${ok.length} number${ok.length === 1 ? '' : 's'}${bad.length ? ` · <span style="color:var(--danger)">${bad.length} invalid: ${esc(bad.slice(0, 3).join(', '))}</span>` : ''}`; }
    else { const m = smsClean(f.elements.body.value); $('#svHint', box).textContent = `${smsLen(m)} characters · ${m ? smsPagesOf(m) : 1} page${smsPagesOf(m) > 1 ? 's' : ''}`; }
  };
  f.addEventListener('input', hint); hint();
  $('#svFile', box)?.addEventListener('change', async e => {
    const file = e.target.files[0]; if (!file) return;
    if (file.size > 500_000) return toast('That file is too big.', 'error');
    const found = (await file.text()).match(/(?:\+?234|0)[789][01]\d{8}/g) || [];
    const cur = f.elements.numbers.value.trim();
    f.elements.numbers.value = (cur ? cur + '\n' : '') + found.join('\n');
    toast(`Found ${found.length} number${found.length === 1 ? '' : 's'} in the file.`); hint();
  });
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); clearErrors(f);
    const body = { kind, name: f.elements.name.value, ...(isGroup ? { numbers: f.elements.numbers.value } : { body: f.elements.body.value }) };
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { const r = await api(x ? '/sms/saved/' + encodeURIComponent(x.id) : '/sms/saved', { method: x ? 'PUT' : 'POST', body }); closeModal(); if (onSaved) onSaved(r.item); else { toast('Saved.'); render(); } }
    catch (err) { setBusy(btn, false); if (err.field && f.elements[err.field]) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
  });
}

/* ---- Sent messages and delivery reports ---- */
async function smsSent(d, params, isStale) {
  const page = Math.max(1, parseInt(params.get('page'), 10) || 1);
  const r = await api('/sms/history?page=' + page);
  if (isStale()) return;
  $('#appMain').innerHTML = `
    ${smsHead('Sent messages', 'Tap a message for its delivery report.')}
    <div id="smsRecent">${r.messages.length ? `<div class="smsh-list">${r.messages.map(smsRow).join('')}</div>` : `<div class="card pad">${emptyState('fa-comment-sms', 'No messages yet', 'Messages you send will show here with their delivery report.', '<button class="btn btn-primary" data-go="app/sms?v=compose">Send SMS</button>')}</div>`}
      ${page > 1 || r.more ? `<div style="display:flex;justify-content:space-between;margin-top:1rem">${page > 1 ? `<button class="btn btn-ghost btn-sm" data-go="app/sms?v=sent&page=${page - 1}">Newer</button>` : '<span></span>'}${r.more ? `<button class="btn btn-ghost btn-sm" data-go="app/sms?v=sent&page=${page + 1}">Older</button>` : ''}</div>` : ''}</div>`;
  $('#smsRecent').addEventListener('click', e => { const b = e.target.closest('[data-sms]'); if (b) smsReport(r.messages.find(x => x.ref === b.dataset.sms)); });
}
async function smsReport(m) {
  if (!m) return;
  const box = openModal(`<div class="sheet-head">${svcIcon('sms')}<div><h3>Delivery report</h3><p>${esc(timeAgo(m.createdAt))} · ${m.recipients.toLocaleString()} number${m.recipients === 1 ? '' : 's'} · ${fmt2(m.total)}</p></div></div>
    <div class="smsr-msg"><div class="smsr-from"><span class="phone-av">${esc((m.sender || 'S').charAt(0).toUpperCase())}</span><b>${esc(m.sender)}</b><small>${m.pages} page${m.pages === 1 ? '' : 's'}</small></div>
      <div class="bubble">${esc(m.message).replace(/\n/g, '<br>')}</div></div>
    <div id="smsRep">${loadingView()}</div>
    <div class="smsr-btns"><button class="btn btn-ghost" id="smsCopy"><i class="fa-regular fa-copy"></i> Copy message</button><button class="btn btn-soft" id="smsAgain"><i class="fa-solid fa-rotate-right"></i> Send again</button></div>`, { wide: true });
  const toCompose = async numbers => {
    try { const r = await api('/sms/saved', { method: 'POST', body: { kind: 'draft', name: smsPreview(m.message, 40), sender: m.sender, numbers, body: m.message } }); closeModal(); location.hash = `app/sms?v=compose&draft=${encodeURIComponent(r.item.id)}`; }
    catch (err) { toast(err.message, 'error'); }
  };
  $('#smsAgain', box).addEventListener('click', () => toCompose(''));
  $('#smsCopy', box).addEventListener('click', () => copyText(m.message, 'Message copied'));
  try {
    const r = await api('/sms/report/' + encodeURIComponent(m.ref));
    const el = $('#smsRep', box); if (!el) return;
    if (r.refunded) { el.innerHTML = '<div class="smsr-note"><i class="fa-solid fa-rotate-left"></i> This message was not sent, and the money went back to your wallet.</div>'; return; }
    const sm = r.report.summary, items = r.report.items;
    const lbl = { delivered: 'Delivered', sent: 'Sent', pending: 'Waiting', failed: 'Not delivered' }, cls = { delivered: 'success', sent: 'success', pending: 'pending', failed: 'failed' };
    const pct = k => (sm.total ? Math.round(sm[k] / sm.total * 100) : 0);
    el.innerHTML = `
      <div class="smsr-bar">${['delivered', 'pending', 'failed'].map(k => sm[k] ? `<i class="${k}" style="width:${pct(k)}%"></i>` : '').join('')}</div>
      <div class="smsr-stats">
        <div class="delivered"><b>${sm.delivered.toLocaleString()}</b><span>Delivered · ${pct('delivered')}%</span></div>
        <div class="pending"><b>${sm.pending.toLocaleString()}</b><span>Waiting</span></div>
        <div class="failed"><b>${sm.failed.toLocaleString()}</b><span>Not delivered${m.refunded ? ` · ${fmt2(m.refunded)} refunded` : ''}</span></div>
      </div>
      <div class="smsr-filter"><div class="seg" id="smsrSeg">${['all', 'delivered', 'pending', 'failed'].map(k => `<button type="button" data-f="${k}" class="${k === 'all' ? 'active' : ''}">${k === 'all' ? `All ${sm.total}` : `${lbl[k]} ${sm[k]}`}</button>`).join('')}</div>
        <input class="input" id="smsrQ" inputmode="numeric" placeholder="Find a number"></div>
      <div class="smsr-list" id="smsrList"></div>
      ${sm.failed && items.some(i => i.state === 'failed') ? `<button class="btn btn-outline btn-block btn-sm" id="smsRetry" style="margin-top:.7rem"><i class="fa-solid fa-paper-plane"></i> Send again to the ${sm.failed} number${sm.failed === 1 ? '' : 's'} not delivered</button>` : ''}
      ${sm.pending ? '<p class="faint" style="font-size:.76rem;margin:.6rem 0 0">Reports can take a few minutes. Phones that are off get the message when they come back on.</p>' : ''}`;
    let f = 'all';
    const list = () => {
      const q = ($('#smsrQ', box)?.value || '').replace(/\D/g, '');
      const rows = items.filter(i => (f === 'all' || i.state === f || (f === 'delivered' && i.state === 'sent')) && (!q || i.phone.includes(q)));
      $('#smsrList', box).innerHTML = rows.length ? rows.slice(0, 500).map(i => { const n = detectNet(i.phone);
        return `<div class="smsr-row">${n && NET_STYLE[n] ? netLogo(n, 'sm') : '<span class="smsr-dot"></span>'}<span class="mono">${esc(i.phone)}</span><span class="pill ${cls[i.state]}">${lbl[i.state]}</span></div>`; }).join('')
        : '<p class="faint" style="margin:.6rem 0">No numbers here.</p>';
    };
    $('#smsrSeg', box).addEventListener('click', e => { const b = e.target.closest('[data-f]'); if (!b) return; f = b.dataset.f; $$('#smsrSeg button', box).forEach(x => x.classList.toggle('active', x === b)); list(); });
    $('#smsrQ', box).addEventListener('input', list);
    $('#smsRetry', box)?.addEventListener('click', () => toCompose(items.filter(i => i.state === 'failed').map(i => i.phone).join('\n')));
    list();
  } catch (err) { const el = $('#smsRep', box); if (el) el.innerHTML = `<p class="faint" style="margin-top:1rem">${esc(err.message)}</p>`; }
}

/* ---- Sender names ---- */
function smsSenders(d) {
  $('#appMain').innerHTML = `
    ${smsHead('Sender names', 'The name people see instead of a phone number. Use your business, church or school name.')}
    <div class="card pad">
      <div class="card-head"><h3>My sender names</h3><button class="btn btn-primary btn-sm" id="smsAsk"><i class="fa-solid fa-plus"></i> Ask for a name</button></div>
      <div class="kv">
        ${d.defaultSender ? `<div><span>${esc(d.defaultSender)} <small class="faint" style="display:block;font-size:.75rem">Ready for everyone</small></span><strong>${senderPill('approved')}</strong></div>` : ''}
        ${d.requests.map(r => `<div><span>${esc(r.sender)}<small class="faint" style="display:block;font-size:.75rem">${r.status === 'rejected' && r.note ? esc(r.note) : esc(smsPreview(r.purpose, 50))}</small></span><strong>${senderPill(r.status)}</strong></div>`).join('')}
      </div>
      <p class="faint" style="font-size:.8rem;margin-top:1rem"><i class="fa-solid fa-circle-info"></i> Names are 3 to 11 letters or numbers. Names that look like a bank, network, government office or another company are not allowed. Approval takes 1 to 7 days; we’ll notify you.</p>
    </div>`;
  $('#smsAsk').addEventListener('click', () => {
    const box = openModal(`<h3>Ask for a sender name</h3><p class="faint" style="font-size:.85rem;margin:.3rem 0 1rem">Use your business, church or school name. Approval takes 1 to 7 days.</p>
      <form id="sidForm" novalidate>
        <div class="field"><label>Sender name (3 to 11 letters or numbers)</label><input class="input" name="sender" maxlength="11" autocomplete="off" placeholder="e.g. ADASHOP"><div class="err"></div></div>
        <div class="field"><label>What will you send?</label><input class="input" name="purpose" maxlength="200" autocomplete="off" placeholder="e.g. Price updates for my shop customers"><div class="err"></div></div>
        <button class="btn btn-primary btn-block" type="submit">Send request</button></form>`);
    const f = $('#sidForm', box);
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const sender = f.elements.sender.value.trim(), purpose = f.elements.purpose.value.trim();
      if (!/^[A-Za-z0-9 ]{3,11}$/.test(sender) || !/[A-Za-z]/.test(sender)) return fieldError(f, 'sender', 'Use 3 to 11 letters or numbers, with at least one letter.');
      if (purpose.length < 10) return fieldError(f, 'purpose', 'Tell us a little more (at least 10 characters).');
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Sending…');
      try { await api('/sms/senders', { method: 'POST', body: { sender, purpose } }); closeModal(); toast('Request sent. We’ll tell you when it’s approved.'); render(); }
      catch (err) { setBusy(btn, false); if (err.field) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
    });
  });
}

/* =====================================================================
   RECHARGE CARD PRINTING
   ===================================================================== */
function pageRecharge(params) {
  const R = CAT.recharge;
  if (!R || !R.networks.length) {
    $('#appMain').innerHTML = `<div class="page-head"><div><h1>Print recharge card</h1></div></div><div class="card pad">${emptyState('fa-print', 'Recharge cards are not available right now', 'Please check back later.')}</div>`;
    return;
  }
  const st = {
    net: R.networks.includes(params.get('net')) ? params.get('net') : R.networks[0],
    value: R.values.includes(+params.get('value')) ? +params.get('value') : R.values[0],
    qty: Math.min(R.maxQuantity, Math.max(1, parseInt(params.get('qty'), 10) || 1)),
  };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Print recharge card</h1><p>Buy airtime PINs and print them as cards to sell in your shop or give to family.</p></div></div>
    ${needPinBanner()}
    <div class="two-col">
      <form class="card pad" id="svcForm" novalidate>
        <div class="step-label"><span>1</span>Network</div>
        <div class="net-row" id="netRow"></div>
        <div class="step-label"><span>2</span>Card value</div>
        <div class="net-row wide" id="valRow"></div>
        <div class="step-label"><span>3</span>How many cards?</div>
        <div class="field"><div class="stepper"><button type="button" data-q="-1" aria-label="Fewer"><i class="fa-solid fa-minus"></i></button><input class="input mono" name="qty" data-digits maxlength="3" inputmode="numeric" style="width:5rem;text-align:center" value="${st.qty}" aria-label="Number of cards"><button type="button" data-q="1" aria-label="More"><i class="fa-solid fa-plus"></i></button></div><div class="err"></div>
          <div class="chips" id="qtyChips">${[1, 5, 10, 20, 50, 100].filter(v => v <= R.maxQuantity).map(v => `<button type="button" class="chip" data-qty="${v}">${v}</button>`).join('')}</div>
          <div class="hint">Up to ${R.maxQuantity} cards per order. After paying you can print them or save them as a PDF.</div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="payBtn">Continue</button>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Order summary</h3></div><div id="sum"></div>
        <p class="faint" style="font-size:.8rem;margin-top:.8rem"><i class="fa-solid fa-shield-halved"></i> Each PIN can be used only once. Keep printed cards safe until you sell them.</p></div></aside>
    </div>`;
  const form = $('#svcForm');
  const price = () => R.prices[st.net][st.value];
  const draw = () => {
    $('#netRow').innerHTML = R.networks.map(n => `<button type="button" class="opt ${st.net === n ? 'active' : ''}" data-net="${esc(n)}">${netLogo(n)}<span>${esc(n)}</span></button>`).join('');
    $('#valRow').innerHTML = R.values.map(v => `<button type="button" class="opt ${st.value === v ? 'active' : ''}" data-val="${v}"><span class="net-logo" style="background:var(--brand);color:#fff;font-size:.62rem">₦${v}</span><span>${fmt(v)} card<small>${fmt2(R.prices[st.net][v])} each</small></span></button>`).join('');
    $$('#qtyChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.qty === st.qty));
    const total = round2(price() * st.qty);
    $('#sum').innerHTML = `<div class="kv"><div><span>Network</span><strong>${esc(st.net)}</strong></div><div><span>Card value</span><strong class="mono">${fmt(st.value)}</strong></div><div><span>Price per card</span><strong class="mono">${fmt2(price())}</strong></div><div><span>Cards</span><strong>${st.qty}</strong></div><div><span>Airtime value</span><strong class="mono">${fmt(st.value * st.qty)}</strong></div></div><div class="total-row"><span>Total</span><strong>${fmt2(total)}</strong></div>`;
    $('#payBtn').innerHTML = `Continue · ${fmt2(total)}`;
  };
  const setQty = n => { st.qty = Math.min(R.maxQuantity, Math.max(1, n || 1)); form.elements.qty.value = st.qty; draw(); };
  $('#netRow').addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (b) { st.net = b.dataset.net; draw(); } });
  $('#valRow').addEventListener('click', e => { const b = e.target.closest('[data-val]'); if (b) { st.value = +b.dataset.val; draw(); } });
  $('#qtyChips').addEventListener('click', e => { const b = e.target.closest('[data-qty]'); if (b) setQty(+b.dataset.qty); });
  form.addEventListener('click', e => { const b = e.target.closest('[data-q]'); if (b) setQty(st.qty + +b.dataset.q); });
  form.elements.qty.addEventListener('input', () => { const n = parseInt(form.elements.qty.value, 10); if (n >= 1) { st.qty = Math.min(R.maxQuantity, n); draw(); } });
  form.elements.qty.addEventListener('change', () => setQty(parseInt(form.elements.qty.value, 10)));
  draw();
  form.addEventListener('submit', e => {
    e.preventDefault(); clearErrors(form);
    const q = parseInt(form.elements.qty.value, 10);
    if (!(q >= 1 && q <= R.maxQuantity)) return fieldError(form, 'qty', `Enter 1 to ${R.maxQuantity} cards.`);
    st.qty = q;
    checkout({
      service: 'recharge', title: `${st.net} ${fmt(st.value)} recharge card${q > 1 ? 's × ' + q : ''}`, amount: round2(price() * q), fee: 0,
      fields: [['Network', st.net], ['Card value', fmt(st.value)], ['Quantity', String(q)], ['Price per card', fmt2(price())]],
      payload: { network: st.net, value: st.value, quantity: q },
    });
  });
}

/** Opens a print-ready sheet of designed recharge cards (cut along the dashed lines). Print, or "Save as PDF". */
function printRechargeCards(t) {
  const cards = t.secret?.cards || [];
  if (!cards.length) return;
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups for this site to print the cards.', 'error');
  const codes = CAT.recharge?.loadCodes || { MTN: '*311*PIN#', Glo: '*123*PIN#', Airtel: '*126*PIN#', '9mobile': '*222*PIN#' };
  // [header gradient, header text, accent for the PIN box]
  const theme = {
    MTN: ['linear-gradient(135deg,#FFD400 0%,#FFB800 100%)', '#111', '#B88700'],
    Glo: ['linear-gradient(135deg,#2FB34A 0%,#0F7A2E 100%)', '#fff', '#178A36'],
    Airtel: ['linear-gradient(135deg,#FF2D2D 0%,#C40000 100%)', '#fff', '#D10F0F'],
    '9mobile': ['linear-gradient(135deg,#1F8A4C 0%,#00502A 100%)', '#fff', '#0B6B3A'],
  };
  const pin = p => String(p).replace(/(\d{4})(?=\d)/g, '$1 ');
  const brand = esc(CFG.brand || 'Master VTU');
  const phone = esc(CFG.support?.phone || '');
  const total = cards.reduce((sum, c) => sum + Number(c.value || 0), 0);
  const bolt = color => `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><path fill="${color}" d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/></svg>`;
  const scissors = '<svg class="cut" viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path fill="#9a9a9a" d="M9.6 7.6A3.5 3.5 0 1 0 6 10.9l2.3 1.1L6 13.1a3.5 3.5 0 1 0 3.6 3.3l2.4-1.2 8 3.8V18l-6.3-3 6.3-3V11l-8 3.8-2.4-1.2zM6 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm0 9a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>';
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Recharge cards · ${esc(t.ref)}</title>
<style>
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  body{margin:0;padding:18px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#0B0D12;background:#F3F1F8}
  .bar{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin:0 auto 16px;max-width:1100px;background:#fff;border-radius:14px;padding:14px 16px;box-shadow:0 2px 10px rgba(20,10,50,.06)}
  .bar h1{font-size:17px;margin:0} .bar p{margin:2px 0 0;font-size:12px;color:#6B6680}
  .bar button{font:inherit;font-weight:700;padding:11px 18px;border-radius:10px;border:0;background:#4F2BD9;color:#fff;cursor:pointer}
  .sheet{max-width:1100px;margin:0 auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(250px,1fr));gap:0;background:#fff;border-radius:6px}
  .cell{position:relative;padding:9px;border:1px dashed #BDBDBD;break-inside:avoid;page-break-inside:avoid}
  .cut{position:absolute;top:-7px;left:10px;background:#fff}
  .card{border-radius:12px;overflow:hidden;border:1px solid #E4E1EC;background:#fff;display:flex;flex-direction:column;height:100%}
  .head{position:relative;padding:10px 12px 9px;display:flex;align-items:center;justify-content:space-between;overflow:hidden}
  .head::before,.head::after{content:"";position:absolute;border-radius:50%;background:rgba(255,255,255,.18)}
  .head::before{width:90px;height:90px;right:-22px;top:-38px} .head::after{width:54px;height:54px;right:46px;bottom:-34px}
  .net{position:relative;font-weight:900;font-size:19px;letter-spacing:.02em;line-height:1}
  .net small{display:block;font-size:8.5px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;opacity:.85;margin-top:3px}
  .lft{position:relative;display:flex;align-items:center;gap:8px}
  .nl{width:32px;height:32px;border-radius:8px;object-fit:cover;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.2)}
  .val{position:relative;background:#fff;color:#0B0D12;border-radius:999px;padding:5px 11px;font-weight:900;font-size:18px;box-shadow:0 2px 6px rgba(0,0,0,.15)}
  .body{padding:10px 12px 8px;display:flex;flex-direction:column;gap:6px;flex:1}
  .lbl{font-size:8.5px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:#7A7590}
  .pinbox{border:1.5px dashed var(--acc);background:color-mix(in srgb,var(--acc) 7%,#fff);border-radius:9px;padding:7px 8px;text-align:center}
  .pin{font-family:ui-monospace,"Cascadia Mono",Consolas,monospace;font-size:15px;font-weight:800;letter-spacing:.02em;color:#0B0D12;white-space:nowrap}
  .meta{display:flex;justify-content:space-between;gap:8px;font-size:9.5px;color:#4A4560}
  .meta b{font-family:ui-monospace,Consolas,monospace;font-weight:600;color:#0B0D12}
  .how{font-size:10px;color:#4A4560;background:#F6F5FA;border-radius:7px;padding:5px 7px}
  .how b{font-family:ui-monospace,Consolas,monospace;color:#0B0D12}
  .foot{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 12px;border-top:1px solid #EEECF4;font-size:9.5px;color:#6B6680}
  .brand{display:flex;align-items:center;gap:5px;font-weight:900;color:#0B0D12;letter-spacing:.01em}
  .brand em{font-style:normal;color:#FF6A3D}
  .mark{width:17px;height:17px;border-radius:5px;background:#4F2BD9;display:inline-flex;align-items:center;justify-content:center}
  @media print{
    body{padding:0;background:#fff} .bar{display:none}
    .sheet{max-width:none;grid-template-columns:repeat(3,1fr);border-radius:0}
    @page{size:A4;margin:8mm}
  }
</style></head><body>
<div class="bar"><div><h1>${cards.length} recharge card${cards.length > 1 ? 's' : ''} · ₦${total.toLocaleString()} airtime</h1><p>Order ${esc(t.ref)} · Print in colour, then cut along the dashed lines.</p></div><button id="printNow">Print / Save as PDF</button></div>
<div class="sheet">${cards.map(c => {
    const [bg, ink, acc] = theme[c.network] || ['linear-gradient(135deg,#444,#222)', '#fff', '#444'];
    const code = codes[c.network] || '';
    return `<div class="cell">${scissors}<div class="card" style="--acc:${acc}">
    <div class="head" style="background:${bg};color:${ink}"><div class="lft">${NET_STYLE[c.network] ? `<img class="nl" src="${location.origin}${NET_STYLE[c.network].logo}" alt="">` : ''}<div class="net">${esc(c.network)}<small>Airtime recharge</small></div></div><div class="val">₦${esc(Number(c.value).toLocaleString())}</div></div>
    <div class="body">
      <div class="lbl">Recharge PIN</div>
      <div class="pinbox"><div class="pin">${esc(pin(c.pin))}</div></div>
      <div class="meta">${c.serial ? `<span>S/N <b>${esc(c.serial)}</b></span>` : '<span></span>'}${c.batch ? `<span>Batch <b>${esc(c.batch)}</b></span>` : ''}</div>
      <div class="how">To load, dial <b>${esc(code)}</b> (replace PIN with the number above)</div>
    </div>
    <div class="foot"><span class="brand"><span class="mark">${bolt('#fff')}</span><span>${brand.includes('_') ? brand.replace('_', '_<em>') + '</em>' : brand}</span></span><span>${phone ? 'Help: ' + phone : 'Sold by ' + brand}</span></div>
  </div></div>`; }).join('')}</div>
</body></html>`);
  w.document.close();
  // The site's security rules block scripts inside the sheet, so the buttons are wired from here.
  w.document.getElementById('printNow').addEventListener('click', () => w.print());
  setTimeout(() => { try { w.focus(); w.print(); } catch { /* closed */ } }, 500);
}

/* =====================================================================
   WALLET
   ===================================================================== */
/* =====================================================================
   SELL AIRTIME (airtime to cash)
   ===================================================================== */
const SALE_STATUS = { pending: ['Checking', 'pending'], approved: ['Paying out', 'brand'], paid: ['Paid', 'success'], rejected: ['Declined', 'failed'], cancelled: ['Cancelled', 'neutral'] };
function salePill(status) { const [label, cls] = SALE_STATUS[status] || [status, 'neutral']; return `<span class="pill ${cls}">${esc(label)}</span>`; }
const payoutLabel = s => s.method === 'bank' ? `${s.bankName} ••${String(s.accountNumber || '').slice(-4)}` : 'Master VTU wallet';
const pct = r => `${Math.round(r * 1000) / 10}%`;
/** The USSD transfer code with the receiving number and amount filled in; the customer types their own PIN. */
function dialCode(net, number, amount) { return String(net.code || '').replace('{number}', number).replace('{amount}', amount || 'AMOUNT').replace('{pin}', 'PIN'); }

/** Receipt for an airtime-to-cash sale (any status). */
function saleReceipt(s) {
  const st = { pending: ['pending', 'fa-hourglass-half', 'Checking your airtime'], approved: ['pending', 'fa-building-columns', 'Paying out'], paid: ['', 'fa-check', 'Paid'],
    rejected: ['failed', 'fa-xmark', 'Declined'], cancelled: ['failed', 'fa-ban', 'Cancelled'] }[s.status] || ['pending', 'fa-hourglass-half', s.status];
  const when = v => v ? new Date(v).toLocaleString('en-NG', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : null;
  const rows = [
    ['Network', s.network], ['Airtime sent', fmt2(s.amount)], ...(s.received != null && s.received !== s.amount ? [['Airtime received', fmt2(s.received)]] : []),
    ['Rate', `${Math.round(s.rate * 1000) / 10}%`], ['You get', fmt2(s.payout)], ['Sent from', s.senderPhone], ['Paid to', payoutLabel(s)],
    ...(s.method === 'bank' && s.accountName ? [['Account name', s.accountName]] : []), ...(s.payoutRef ? [['Payout ref', s.payoutRef]] : []),
    ['Requested', when(s.createdAt)], ...(s.paidAt ? [['Paid', when(s.paidAt)]] : []), ['Reference', s.ref],
  ].filter(([, v]) => v != null && v !== '');
  const box = openModal(`<div class="receipt"><div class="rc-check ${st[0]}"><i class="fa-solid ${st[1]}"></i></div><div class="rc-status">${esc(st[2])}</div>
    <div class="rc-amount mono">${fmt2(s.payout)}</div><div class="rc-title">${esc(s.network)} airtime to cash</div>
    ${s.status === 'pending' ? `<div class="notice" style="text-align:left;word-break:normal">We’re checking that the airtime arrived. Once it’s confirmed, ${s.method === 'bank' ? 'we send the money to your bank account' : 'the money goes straight into your wallet'}.</div>` : ''}
    ${s.status === 'rejected' && s.note ? `<div class="notice" style="text-align:left;word-break:normal"><i class="fa-solid fa-circle-info"></i> ${esc(s.note)}</div>` : ''}
    <div class="kv">${rows.map(([k, v]) => `<div><span>${esc(k)}</span><strong class="${k === 'Reference' || k === 'Payout ref' ? 'mono' : ''}">${esc(v)}</strong></div>`).join('')}</div></div>
    <div style="display:flex;gap:.5rem;margin-top:1rem"><button class="btn btn-ghost btn-block" data-copy="${esc(s.ref)}"><i class="fa-regular fa-copy"></i> Copy reference</button>${s.status === 'pending' || s.status === 'approved' ? '' : '<button class="btn btn-ghost btn-block" data-sale-help><i class="fa-solid fa-headset"></i> Get help</button>'}</div>
    <button class="btn btn-primary btn-lg btn-block" style="margin-top:.6rem" data-close>Done</button>`);
  $('[data-sale-help]', box)?.addEventListener('click', () => { closeModal(); go('app/support'); });
}

function saleRow(s) {
  return `<div class="txn sale-row" data-sale="${esc(s.id)}" role="button" tabindex="0" style="cursor:pointer">${svcIcon('sellairtime')}
    <span class="txn-main"><span class="txn-title">${esc(s.network)} ${fmt(s.received ?? s.amount)} → ${fmt(s.payout)}</span>
      <span class="txn-sub">${esc(timeAgo(s.createdAt))} · ${esc(payoutLabel(s))} · <span class="mono">${esc(s.ref)}</span></span>
      ${s.status === 'rejected' && s.note ? `<span class="sale-note"><i class="fa-solid fa-circle-info"></i> ${esc(s.note)}</span>` : ''}
      ${s.status === 'approved' ? '<span class="sale-note">Airtime received. Your bank transfer is being sent.</span>' : ''}</span>
    <span class="txn-end">${salePill(s.status)}${s.status === 'pending' ? `<button class="btn btn-ghost btn-sm" data-cancel-sale="${esc(s.id)}">Cancel</button>` : ''}</span></div>`;
}

async function pageSell(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/sell-airtime');
  if (isStale()) return;
  const cfg = d.settings;
  const nets = Object.keys(cfg.networks);
  const head = `<div class="page-head"><div><h1>Sell airtime</h1><p>Turn spare airtime into cash, paid to your wallet or your bank account.</p></div></div>`;
  const history = `<div class="card pad-sm" style="margin-top:1.3rem"><div class="card-head" style="padding:.3rem .5rem 0"><h3>My airtime sales</h3></div>
    <div class="txn-list" id="saleList">${d.requests.length ? d.requests.map(saleRow).join('') : emptyState('fa-money-bill-transfer', 'No sales yet', 'Requests you submit appear here with their status.')}</div></div>`;
  const bindList = () => $('#saleList').addEventListener('click', async e => {
    const b = e.target.closest('[data-cancel-sale]');
    if (!b) { const row = e.target.closest('[data-sale]'); const s = row && d.requests.find(x => x.id === row.dataset.sale); if (s) saleReceipt(s); return; }
    if (!(await confirmDialog({ title: 'Cancel this request?', message: 'Only cancel if you did NOT send the airtime. If you already sent it, keep the request so we can pay you.', okText: 'Cancel request', danger: true }))) return;
    try { await api(`/sell-airtime/${encodeURIComponent(b.dataset.cancelSale)}/cancel`, { method: 'POST', body: {} }); toast('Request cancelled.', 'info'); render(); }
    catch (err) { toast(err.message, 'error'); }
  });

  if (!cfg.enabled) {
    $('#appMain').innerHTML = `${head}<div class="banner"><span class="b-ic"><i class="fa-solid fa-pause"></i></span><div class="b-txt"><strong>Airtime to cash is paused</strong>We’re not buying airtime right now. Please check back later.</div></div>${history}`;
    return bindList();
  }

  const st = { net: nets.includes(params.get('net')) ? params.get('net') : nets[0], method: d.lastBank && params.get('to') !== 'wallet' ? 'bank' : 'wallet' };
  const bank = d.lastBank || {};
  const chips = [1000, 2000, 5000, 10000, 20000].filter(v => v >= cfg.min && v <= cfg.max);
  const left = Math.max(0, cfg.dailyLimit - d.usedToday);
  $('#appMain').innerHTML = `${head}
    <div class="two-col">
      <form class="card pad" id="sellForm" novalidate>
        <div class="step-label"><span>1</span>Network</div>
        <div class="net-row" id="sellNets"></div>
        <div class="step-label"><span>2</span>Amount and your number</div>
        <div class="field"><label>Airtime amount</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="7" inputmode="numeric" placeholder="${fmt(cfg.min)} – ${fmt(cfg.max)}" value="${esc(params.get('amount') || '')}"></div><div class="err"></div>
          <div class="chips" id="sellChips">${chips.map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div>
          <div class="hint">You can sell up to ${fmt(cfg.dailyLimit)} a day · ${fmt(left)} left today</div></div>
        <div class="field"><label>The number you’re sending from</label><div class="input-wrap"><i class="fa-solid fa-phone lead"></i><input class="input mono" name="phone" data-digits maxlength="13" inputmode="numeric" placeholder="08012345678" value="${esc(params.get('phone') || me.phone)}" autocomplete="tel"></div><div class="err"></div></div>
        <div class="field"><label>Name registered on the SIM</label><div class="input-wrap"><i class="fa-solid fa-id-card lead"></i><input class="input" name="simName" maxlength="80" placeholder="e.g. ${esc(me.name)}" value="${esc(d.lastSimName || '')}" autocomplete="name"></div>
          <div class="hint"><i class="fa-solid fa-shield-halved"></i> The SIM must be registered in your name (${esc(me.name)}). We verify it before paying.</div><div class="err"></div></div>
        <div class="step-label"><span>3</span>Send the airtime</div>
        <div class="send-box" id="sendBox"></div>
        <div class="step-label"><span>4</span>How should we pay you?</div>
        <div class="seg" id="paySeg" style="margin-bottom:1rem"><button type="button" data-m="wallet"><i class="fa-solid fa-wallet"></i>&nbsp;Wallet</button><button type="button" data-m="bank"><i class="fa-solid fa-building-columns"></i>&nbsp;Bank account</button></div>
        <div id="bankFields" hidden>
          <div class="field"><label>Bank</label><select class="select" name="bankName"><option value="">Choose your bank</option>${cfg.banks.map(b => `<option ${b === bank.bankName ? 'selected' : ''}>${esc(b)}</option>`).join('')}</select><div class="err"></div></div>
          <div class="row2">
            <div class="field"><label>Account number</label><input class="input mono" name="accountNumber" data-digits maxlength="10" inputmode="numeric" placeholder="10 digits" value="${esc(bank.accountNumber || '')}"><div class="err"></div></div>
            <div class="field"><label>Account name</label><input class="input" name="accountName" maxlength="80" placeholder="As shown by your bank" value="${esc(bank.accountName || '')}"><div class="err"></div></div>
          </div>
          <div class="hint" style="margin:-.4rem 0 1rem"><i class="fa-solid fa-shield-halved"></i> For your safety we only pay into an account in your name (${esc(me.name)}).</div>
        </div>
        <label class="check field" style="display:flex"><input type="checkbox" name="sent"> I have sent the airtime to the number above<div class="err"></div></label>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="sellBtn">Submit for payment</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center">We check every transfer by hand, usually within a few minutes during the day. Only submit after you’ve sent the airtime.</p>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>You’ll receive</h3></div><div id="sellSum"></div></div></aside>
    </div>${history}`;
  bindList();
  const form = $('#sellForm');
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const draw = () => {
    const net = cfg.networks[st.net], a = amt(), pay = Math.floor(a * net.rate * 100) / 100;
    $('#sellNets').innerHTML = nets.map(n => `<button type="button" class="opt ${st.net === n ? 'active' : ''}" data-net="${esc(n)}">${netLogo(n)}<span>${esc(n)}<small>${pct(cfg.networks[n].rate)} payout</small></span></button>`).join('');
    $$('#sellChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    $$('#paySeg button').forEach(b => b.classList.toggle('active', b.dataset.m === st.method));
    $('#bankFields').hidden = st.method !== 'bank';
    const code = dialCode(net, net.number, a || '');
    $('#sendBox').innerHTML = `
      <div class="send-line"><span>Send to</span><strong class="mono">${esc(net.number)}</strong><button type="button" class="icon-btn sm" data-copy="${esc(net.number)}" aria-label="Copy number"><i class="fa-regular fa-copy"></i></button></div>
      ${net.code ? `<div class="send-line"><span>Dial</span><strong class="mono">${esc(code)}</strong><button type="button" class="icon-btn sm" data-copy="${esc(code)}" aria-label="Copy code"><i class="fa-regular fa-copy"></i></button></div>` : ''}
      <p class="send-help">${esc(net.help)} Replace PIN with your transfer PIN.</p>
      <p class="send-help warn"><i class="fa-solid fa-triangle-exclamation"></i> Send exactly ${a ? fmt(a) : 'the amount above'} from the number you entered. Transfers can’t be reversed.</p>`;
    $('#sellSum').innerHTML = `<div class="kv"><div><span>Network</span><strong>${esc(st.net)}</strong></div><div><span>Airtime you send</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Rate</span><strong class="mono">${pct(net.rate)}</strong></div><div><span>Paid to</span><strong>${st.method === 'bank' ? 'Bank account' : 'Wallet'}</strong></div></div><div class="total-row"><span>You receive</span><strong>${fmt2(pay)}</strong></div>`;
    $('#sellBtn').innerHTML = a ? `Submit for payment · ${fmt2(pay)}` : 'Submit for payment';
  };
  $('#sellNets').addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b) return; st.net = b.dataset.net; draw(); });
  $('#sellChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  $('#paySeg').addEventListener('click', e => { const b = e.target.closest('[data-m]'); if (!b) return; st.method = b.dataset.m; draw(); });
  form.elements.amount.addEventListener('input', draw);
  draw();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const net = cfg.networks[st.net], a = amt(), phone = normalizePhone(form.elements.phone.value);
    let ok = true;
    if (!a || a < cfg.min || a > cfg.max) { fieldError(form, 'amount', `Enter an amount from ${fmt(cfg.min)} to ${fmt(cfg.max)}.`); ok = false; }
    else if (a > left) { fieldError(form, 'amount', `You have ${fmt(left)} left to sell today.`); ok = false; }
    if (!isPhone(phone)) { fieldError(form, 'phone', 'Enter the 11-digit number you sent the airtime from.'); ok = false; }
    else if (detectNetwork(phone) && detectNetwork(phone) !== st.net) { fieldError(form, 'phone', `That looks like a ${detectNetwork(phone)} number, but ${st.net} is selected.`); ok = false; }
    const body = { network: st.net, phone, amount: String(a), method: st.method, simName: form.elements.simName.value.trim().replace(/\s+/g, ' ') };
    if (body.simName.length < 3) { fieldError(form, 'simName', 'Enter the full name the SIM is registered to.'); ok = false; }
    if (st.method === 'bank') {
      Object.assign(body, { bankName: form.elements.bankName.value, accountNumber: form.elements.accountNumber.value.trim(), accountName: form.elements.accountName.value.trim() });
      if (!body.bankName) { fieldError(form, 'bankName', 'Choose your bank.'); ok = false; }
      if (!/^\d{10}$/.test(body.accountNumber)) { fieldError(form, 'accountNumber', 'Account numbers are 10 digits.'); ok = false; }
      if (body.accountName.length < 3) { fieldError(form, 'accountName', 'Enter the name on the account.'); ok = false; }
    }
    if (!form.elements.sent.checked) { fieldError(form, 'sent', 'Send the airtime first, then tick this box.'); ok = false; }
    if (!ok) return;
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    sellConfirm(form, body, { net, a, pay: Math.floor(a * net.rate * 100) / 100 });
  });
}

function sellConfirm(form, body, { net, a, pay }) {
  const box = openModal(`
    <div class="sheet-head">${svcIcon('sellairtime')}<div><h3>Confirm airtime sale</h3><p>${esc(body.network)} ${fmt(a)} sent from ${esc(body.phone)}</p></div></div>
    <div class="kv"><div><span>Sent to</span><strong class="mono">${esc(net.number)}</strong></div><div><span>SIM registered to</span><strong>${esc(body.simName)}</strong></div><div><span>Rate</span><strong class="mono">${pct(net.rate)}</strong></div>
      <div><span>Paid to</span><strong>${body.method === 'bank' ? esc(`${body.bankName} · ${body.accountNumber}`) : 'Master VTU wallet'}</strong></div>
      ${body.method === 'bank' ? `<div><span>Account name</span><strong>${esc(body.accountName)}</strong></div>` : ''}</div>
    <div class="total-row"><span>You receive</span><strong>${fmt2(pay)}</strong></div>
    <form id="sellPin" novalidate>
      <div class="field"><label style="text-align:center">Enter your 4-digit PIN</label><input class="pin-input" name="pin" type="password" inputmode="numeric" maxlength="4" data-digits autocomplete="off" autofocus><div class="err" style="text-align:center"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-lock"></i> Submit request</button>
    </form>`);
  const pf = $('#sellPin', box), pin = pf.elements.pin;
  bioButton(pf);
  let busy = false;
  pin.addEventListener('input', () => { if (pin.value.length === 4) pf.requestSubmit(); });
  pf.addEventListener('submit', async e => {
    e.preventDefault(); if (busy) return; clearErrors(pf);
    const bio = takeBio(pf);
    if (!bio && !/^\d{4}$/.test(pin.value)) return fieldError(pf, 'pin', 'Enter your 4-digit PIN.');
    busy = true; const btn = pf.querySelector('[type=submit]'); setBusy(btn, true, 'Submitting…'); pin.disabled = true;
    try {
      const r = await api('/sell-airtime', { method: 'POST', body: { ...body, pin: bio || pin.value } });
      closeModal();
      openModal(`<div class="receipt"><div class="rc-check pending"><i class="fa-solid fa-hourglass-half"></i></div><div class="rc-status">Request received</div>
        <div class="rc-amount mono">${fmt2(r.sale.payout)}</div><div class="rc-title">${esc(r.sale.network)} airtime ${fmt(r.sale.amount)}</div>
        <div class="notice" style="text-align:left;word-break:normal">We’re checking that the airtime arrived. Once it’s confirmed, ${r.sale.method === 'bank' ? 'we send the money to your bank account' : 'the money goes straight into your wallet'}. We’ll email you when it’s done.</div>
        <div class="kv"><div><span>Reference</span><strong class="mono">${esc(r.sale.ref)}</strong></div></div></div>
        <button class="btn btn-primary btn-lg btn-block" data-close>Done</button>`, { onClose: () => render() });
    } catch (err) {
      busy = false; setBusy(btn, false); pin.disabled = false;
      if (err.code === 'BAD_PIN') { pin.value = ''; pin.focus(); pin.classList.remove('shake'); void pin.offsetWidth; pin.classList.add('shake'); return fieldError(pf, 'pin', err.message); }
      if (/^BIO_/.test(err.code || '')) return toast(err.message, 'error');
      if (err.code === 'NO_PIN') { me.hasPin = false; closeModal(); return createPinFlow(); }
      closeModal();
      showFormError(form, err);
    }
  });
}

/** Asks for the 4-digit transaction PIN. Resolves to the PIN, or null if closed. `onPin` runs the action and may throw. */
function askPin({ title, sub, icon = 'fa-fingerprint', button = 'Confirm', onPin }) {
  return new Promise(resolve => {
    let done = false;
    const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid ${icon}"></i></span><div><h3>${esc(title)}</h3><p>${esc(sub)}</p></div></div>
      <form id="askPinForm" novalidate><div class="field"><label style="text-align:center">Enter your 4-digit PIN</label><input class="pin-input" name="pin" type="password" inputmode="numeric" maxlength="4" data-digits autocomplete="off" autofocus><div class="err" style="text-align:center"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-lock"></i> ${esc(button)}</button></form>`, { onClose: () => { if (!done) resolve(null); } });
    const f = $('#askPinForm', box), pin = f.elements.pin;
    bioButton(f);
    let busy = false;
    pin.addEventListener('input', () => { if (pin.value.length === 4) f.requestSubmit(); });
    f.addEventListener('submit', async e => {
      e.preventDefault(); if (busy) return; clearErrors(f);
      const bio = takeBio(f);
      if (!bio && !/^\d{4}$/.test(pin.value)) return fieldError(f, 'pin', 'Enter your 4-digit PIN.');
      busy = true; const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Please wait…'); pin.disabled = true;
      try { const r = await onPin(bio || pin.value); done = true; closeModal(); resolve(r); }
      catch (err) {
        busy = false; setBusy(btn, false); pin.disabled = false;
        if (err.code === 'BAD_PIN') { pin.value = ''; pin.focus(); pin.classList.remove('shake'); void pin.offsetWidth; pin.classList.add('shake'); return fieldError(f, 'pin', err.message); }
        if (/^BIO_/.test(err.code || '')) return toast(err.message, 'error');
        done = true; closeModal(); toast(err.message, 'error'); resolve(null);
      }
    });
  });
}

/* =====================================================================
   EARN: cashback, referral commission, agent accounts
   ===================================================================== */
const SVC_NAMES = { data: 'Data', airtime: 'Airtime', electricity: 'Electricity', cable: 'Cable TV', exam: 'Exam PINs' };
async function pageEarn(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/rewards');
  if (isStale()) return;
  const r = d.rewards, cfg = d.settings, agent = r.tier === 'agent';
  me.rewards = r.balance; me.tier = r.tier; refreshChrome();
  const canMove = r.balance > 0 && r.balance >= cfg.minRedeem;
  const rateList = obj => Object.entries(obj).filter(([, v]) => v > 0).map(([k, v]) => `<li><span>${esc(SVC_NAMES[k] || k)}</span><b>${pctTxt(v)}</b></li>`).join('') || '<li class="faint">None right now</li>';
  const kindLbl = { cashback: ['Cashback', 'fa-rotate-left', 'var(--success)'], commission: ['Referral commission', 'fa-user-group', 'var(--accent)'], redeem: ['Moved to wallet', 'fa-wallet', 'var(--brand)'], reversal: ['Order refunded', 'fa-arrow-rotate-left', 'var(--danger)'], adjust: ['Adjustment', 'fa-sliders', 'var(--text-3)'] };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Earn</h1><p>Get cashback when you buy, earn from your referrals, or become an agent and buy cheaper.</p></div></div>
    ${!cfg.enabled ? '<div class="banner"><span class="b-ic"><i class="fa-solid fa-pause"></i></span><div class="b-txt"><strong>Rewards are paused</strong>You can still move your existing rewards to your wallet.</div></div>' : ''}
    <div class="rewards-hero">
      <div><span class="rh-lbl">Rewards balance</span><strong class="rh-amt mono">${fmt2(r.balance)}</strong>
        <span class="rh-sub">${canMove ? 'Ready to move to your wallet.' : `Move to your wallet from ${fmt(cfg.minRedeem)}.`}</span></div>
      <button class="btn btn-white" id="rwMove" ${canMove ? '' : 'disabled'}><i class="fa-solid fa-wallet"></i> Move to wallet</button>
    </div>
    <div id="earnCk" style="margin-top:1rem"></div>
    <div class="metrics" style="margin-top:1rem">
      <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-rotate-left"></i>Cashback earned</div><div class="st-val">${fmt(r.cashbackEarned)}</div></div>
      <div class="card stat" style="--c:var(--accent)"><div class="st-lbl"><i class="fa-solid fa-user-group"></i>Referral commission</div><div class="st-val">${fmt(r.commissionEarned)}</div></div>
      <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-wallet"></i>Moved to wallet</div><div class="st-val">${fmt(r.movedToWallet)}</div></div>
    </div>
    <div class="earn-grid">
      <div class="card pad earn-card"><span class="txn-ic" style="--c:var(--success)"><i class="fa-solid fa-rotate-left"></i></span><h3>Cashback</h3>
        ${agent ? '<p class="muted">As an agent you get lower prices instead of cashback.</p>' : `<p class="muted">Get money back on every successful purchase. It lands in your rewards automatically.</p><ul class="rate-list">${rateList(cfg.cashback)}</ul>`}</div>
      <div class="card pad earn-card"><span class="txn-ic" style="--c:var(--accent)"><i class="fa-solid fa-user-group"></i></span><h3>Referral commission</h3>
        ${cfg.referralCommission > 0 ? `<p class="muted">Earn <b>${pctTxt(cfg.referralCommission)}</b> of every purchase your friends make, for as long as they keep buying.</p>` : '<p class="muted">Invite friends with your code.</p>'}
        <div class="ref-code" style="margin:.6rem 0"><code>${esc(d.referralCode)}</code><button class="btn btn-sm btn-soft" data-copy="${esc(d.referralCode)}"><i class="fa-regular fa-copy"></i> Copy</button></div>
        <button class="btn btn-ghost btn-sm" data-go="app/referrals">${d.referred} friend${d.referred === 1 ? '' : 's'} joined · Share your link <i class="fa-solid fa-chevron-right"></i></button></div>
      <div class="card pad earn-card ${agent ? 'is-agent' : ''}" id="agentCard"><span class="txn-ic" style="--c:#0EA5E9"><i class="fa-solid fa-store"></i></span><h3>${agent ? 'You’re an agent <i class="fa-solid fa-circle-check" style="color:var(--success)"></i>' : 'Become an agent'}</h3>
        ${cfg.agent.enabled ? `<p class="muted">${agent ? 'You buy at agent prices. Resell to your customers and keep the difference.' : 'Buy cheaper and resell data, airtime and more to your friends and customers.'}</p>
        ${(d.agentExamples || []).length ? `<div class="agent-eg"><div class="agent-eg-head"><span>${agent ? 'Customers pay' : 'Others pay'}</span><span>${agent ? 'You pay' : 'Agents pay'}</span></div>${d.agentExamples.map(x => `<div class="agent-eg-row"><span class="agent-eg-what">${esc(x.label)}</span><span class="agent-eg-p"><s>${Number.isInteger(x.normal) ? fmt(x.normal) : fmt2(x.normal)}</s><b>${Number.isInteger(x.agent) ? fmt(x.agent) : fmt2(x.agent)}</b></span></div>`).join('')}<p class="faint" style="font-size:.74rem;margin:.4rem 0 0">Today’s prices. Agent prices apply to every purchase, all the time: no code needed.</p></div>` : ''}
        <ul class="rate-list">${Object.entries(cfg.agent.discounts).filter(([, v]) => v > 0).map(([k, v]) => `<li><span>${esc(SVC_NAMES[k])}</span><b>${pctTxt(v)} off</b></li>`).join('')}${cfg.agent.waiveElectricityFee ? '<li><span>Electricity</span><b>No service fee</b></li>' : ''}</ul>
        ${agent ? '' : `<button class="btn btn-primary btn-block" id="rwAgent">Upgrade${cfg.agent.fee ? ` · ${fmt(cfg.agent.fee)} one-off` : ' for free'}</button>`}` : '<p class="muted">Agent accounts aren’t available right now.</p>'}</div>
    </div>
    <div class="card pad-sm" style="margin-top:1.3rem"><div class="card-head" style="padding:.3rem .5rem 0"><h3>Rewards history</h3></div>
      <div class="txn-list">${r.history.length ? r.history.map(h => { const [l, ic, c] = kindLbl[h.kind] || [h.kind, 'fa-circle', 'var(--text-3)']; return `<div class="txn" style="cursor:default"><span class="txn-ic" style="--c:${c}"><i class="fa-solid ${ic}"></i></span><span class="txn-main"><span class="txn-title">${esc(l)}</span><span class="txn-sub">${esc(h.note || '')} · ${esc(timeAgo(h.createdAt))}</span></span><span class="txn-end"><span class="txn-amt mono ${h.amount > 0 ? 'pos' : ''}">${h.amount > 0 ? '+' : '−'}${fmt2(Math.abs(h.amount))}</span></span></div>`; }).join('') : emptyState('fa-gift', 'No rewards yet', agent ? 'Referral commission will show here.' : 'Buy data, bills or exam PINs to start earning cashback.')}</div></div>`;
  earnCheckin(isStale);
  // From the dashboard's Upgrade button: straight to the agent details.
  if (params?.get('agent')) {
    const c = $('#agentCard');
    if (c) { requestAnimationFrame(() => c.scrollIntoView({ behavior: 'smooth', block: 'center' })); c.classList.add('flash-card'); setTimeout(() => c.classList.remove('flash-card'), 2600); }
  }
  $('#rwMove').addEventListener('click', async e => {
    setBusy(e.currentTarget, true, 'Moving…');
    try { const x = await api('/rewards/redeem', { method: 'POST', body: {} }); me = x.user; refreshChrome(); toast(`${fmt2(x.amount)} moved to your wallet.`); render(); }
    catch (err) { setBusy(e.currentTarget, false); toast(err.message, 'error'); }
  });
  $('#rwAgent')?.addEventListener('click', async () => {
    if (cfg.agent.fee && me.wallet < cfg.agent.fee) return insufficientModal(cfg.agent.fee);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const x = await askPin({ title: 'Become an agent', sub: cfg.agent.fee ? `${fmt(cfg.agent.fee)} one-off fee from your wallet. Agent prices start straight away.` : 'Agent prices start straight away.', icon: 'fa-store', button: cfg.agent.fee ? `Pay ${fmt(cfg.agent.fee)} & upgrade` : 'Upgrade',
      onPin: pin => api('/agent/upgrade', { method: 'POST', body: { pin } }) });
    if (!x) return;
    me = x.user; refreshChrome(); toast('You’re now an agent. Enjoy lower prices!'); render();
  });
}

/* =====================================================================
   SAVE & EARN
   ===================================================================== */
const fmtDay = iso => new Date(iso).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' });
const pctTxt = r => `${Math.round(r * 1000) / 10}%`;

function savingRow(s, allowEarly) {
  const start = Date.parse(s.createdAt), end = Date.parse(s.maturesAt);
  const progress = Math.min(100, Math.max(0, Math.round((Date.now() - start) / (end - start) * 100)));
  const daysLeft = Math.max(0, Math.ceil((end - Date.now()) / 86_400_000));
  const status = { active: ['Growing', 'brand'], paid: ['Paid out', 'success'], withdrawn: ['Withdrawn early', 'neutral'] }[s.status] || [s.status, 'neutral'];
  return `<div class="saving-row">
    <div class="sv-top">${svcIcon('savings', 'txn-ic xs')}<div class="sv-main"><strong>${fmt2(s.amount)} · ${esc(s.label)}</strong>
      <span class="faint">${s.status === 'active' ? `Pays ${fmt2(s.total)} on ${esc(fmtDay(s.maturesAt))} · ${daysLeft} day${daysLeft === 1 ? '' : 's'} left` : s.status === 'paid' ? `Paid ${fmt2(s.payout)} on ${esc(fmtDay(s.closedAt))}` : `Returned ${fmt2(s.payout)} on ${esc(fmtDay(s.closedAt))} (no profit)`}</span></div>
      <span class="pill ${status[1]}">${status[0]}</span></div>
    ${s.status === 'active' ? `<div class="lp-bar"><i style="width:${progress}%"></i></div>
      <div class="sv-foot"><span>Profit <b class="mono" style="color:var(--success)">+${fmt2(s.interest)}</b> (${pctTxt(s.rate)})</span>${allowEarly ? `<button class="btn btn-ghost btn-sm" data-withdraw="${esc(s.id)}">Withdraw early</button>` : '<span class="faint">Locked until the end</span>'}</div>` : ''}
  </div>`;
}

/** The Invest & Earn terms a customer must accept before starting a plan. */
function investTermsHTML(cfg) {
  const best = Math.max(0, ...cfg.plans.map(p => p.rate));
  return `<ol class="terms-list">
    <li><strong>What this is.</strong> You move money from your ${brandHTML()} wallet into a plan for a fixed period. At the end, the money and a fixed profit (up to ${pctTxt(best)}, shown before you confirm) are paid back into your wallet automatically.</li>
    <li><strong>The profit is fixed when you start.</strong> It does not go up or down during the plan. Rates for new plans may change; plans already running keep their rate.</li>
    <li><strong>Not a bank deposit, not shares.</strong> Plans are not bank deposits. They do not give you shares in, or ownership of, ${brandHTML()}. The profit is paid by ${brandHTML()} from its business.</li>
    <li><strong>Risk.</strong> Like any business, ${brandHTML()} could face problems that delay or prevent payment. Only put in money you can afford to set aside for the whole period.</li>
    <li><strong>Getting your money early.</strong> ${cfg.allowEarlyWithdrawal ? 'You can withdraw before the end of the period, but you get back only the amount you put in, without the profit.' : 'Your money is locked until the end of the period and cannot be withdrawn early.'}</li>
    <li><strong>Limits.</strong> Each plan is from ${fmt(cfg.minAmount)} to ${fmt(cfg.maxAmount)}. Payouts go to your ${brandHTML()} wallet only.</li>
    <li><strong>Changes.</strong> ${brandHTML()} may pause new plans at any time; plans already running continue and pay out as agreed. We may refuse or close plans linked to fraud or misuse.</li>
    <li><strong>Records.</strong> Every plan, payout and withdrawal is recorded in your Transactions and on your Invest & Earn page.</li>
  </ol>`;
}

async function pageSavings(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/savings');
  if (isStale()) return;
  me = d.user; refreshChrome();
  const cfg = d.settings, sum = d.summary;

  // Step 1: the customer reads and accepts the terms (once, and again if the terms change).
  if (!d.termsAccepted) {
    if (!cfg.enabled) {
      $('#appMain').innerHTML = `<div class="page-head"><div><h1>Invest & Earn</h1></div></div><div class="card pad">${emptyState('fa-chart-line', 'Invest & Earn is not open right now', 'Please check back later.')}</div>`;
      return;
    }
    $('#appMain').innerHTML = `
      <div class="page-head"><div><h1>Invest & Earn</h1><p>Put money aside for a fixed period and get it back with a fixed profit.</p></div></div>
      <div class="two-col">
        <form class="card pad" id="termsForm" novalidate>
          <div class="card-head"><h3><i class="fa-solid fa-file-signature" style="color:${SVC.savings.color};margin-right:.4rem"></i>Before you start: please read</h3></div>
          ${investTermsHTML(cfg)}
          <div class="field"><label class="check" style="margin:0"><input type="checkbox" name="agree"> <span>I have read and agree to the Invest & Earn terms above, and I understand the risks.</span></label><div class="err"></div></div>
          <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-check"></i> Accept and continue</button>
        </form>
        <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Plans available</h3></div>
          <div class="kv">${cfg.plans.map(p => `<div><span>${esc(p.label)}</span><strong style="color:var(--success)">+${pctTxt(p.rate)} profit</strong></div>`).join('')}</div>
          <p class="faint" style="font-size:.8rem;margin-top:.8rem">Example: ${fmt(10000)} for ${esc(cfg.plans.at(-1)?.label || '')} comes back as ${fmt2(10000 + Math.floor(10000 * (cfg.plans.at(-1)?.rate || 0) * 100) / 100)}.</p></div></aside>
      </div>`;
    const tf = $('#termsForm');
    tf.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(tf);
      if (!tf.elements.agree.checked) return fieldError(tf, 'agree', 'Please tick the box to accept the terms.');
      const btn = tf.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try { await api('/savings/terms', { method: 'POST', body: { agree: true } }); toast('Welcome to Invest & Earn!'); render(); }
      catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
    });
    return;
  }

  // Step 2: the customer's own investment dashboard.
  const st = { days: cfg.plans.some(p => p.days === +params.get('days')) ? +params.get('days') : (cfg.plans[1] || cfg.plans[0])?.days };
  const active = d.savings.filter(x => x.status === 'active');
  const past = d.savings.filter(x => x.status !== 'active');
  const progress = x => { const t0 = Date.parse(x.createdAt), t1 = Date.parse(x.maturesAt); return Math.max(0, Math.min(100, Math.round((Date.now() - t0) / Math.max(1, t1 - t0) * 100))); };
  const daysLeft = x => Math.max(0, Math.ceil((Date.parse(x.maturesAt) - Date.now()) / 86_400_000));
  const activeCards = active.map(x => `<div class="inv-plan">
      <div class="inv-plan-top"><div><strong class="mono">${fmt2(x.amount)}</strong><small>${esc(x.label)} · ${pctTxt(x.rate)} profit</small></div><div style="text-align:right"><strong class="mono" style="color:var(--success)">${fmt2(x.total)}</strong><small>on ${esc(fmtDay(x.maturesAt))}</small></div></div>
      <div class="hb-track"><div class="hb-fill" style="width:${progress(x)}%;--c:${SVC.savings.color}"></div></div>
      <div class="inv-plan-foot"><span>${progress(x)}% done · ${daysLeft(x)} day${daysLeft(x) === 1 ? '' : 's'} left</span>${cfg.allowEarlyWithdrawal ? `<button class="btn btn-ghost btn-sm" data-withdraw="${esc(x.id)}">Withdraw early</button>` : ''}</div>
    </div>`).join('');
  const list = past.length ? past.map(s2 => savingRow(s2, false)).join('') : emptyState('fa-clock-rotate-left', 'No finished plans yet', 'Plans that pay out or are withdrawn will show here.');
  $('#appMain').innerHTML = `
    <div id="invPage"><div class="page-head"><div><h1>My investments</h1><p>Your Invest & Earn dashboard: what you’ve put in, what’s coming back, and when.</p></div>${cfg.enabled ? '<button class="btn btn-primary" id="newInvBtn"><i class="fa-solid fa-plus"></i> New investment</button>' : ''}</div>
    <div class="inv-hero">
      <div><span>Invested now</span><strong class="mono">${fmt2(sum.saved)}</strong><small>${sum.active} running plan${sum.active === 1 ? '' : 's'}</small></div>
      <div><span>Profit coming</span><strong class="mono">+${fmt2(sum.pendingProfit)}</strong><small>when your plans end</small></div>
      <div><span>Next payout</span><strong class="mono">${sum.nextPayout ? fmt2(sum.nextPayout.amount) : '—'}</strong><small>${sum.nextPayout ? 'on ' + esc(fmtDay(sum.nextPayout.at)) : 'no running plans'}</small></div>
      <div><span>Profit earned so far</span><strong class="mono">${fmt2(sum.earned)}</strong><small>${fmt(sum.investedEver)} invested in ${sum.totalPlans} plan${sum.totalPlans === 1 ? '' : 's'}</small></div>
    </div>
    <div class="card pad" style="margin-top:1.3rem"><div class="card-head"><h3>Running plans</h3><span class="pill neutral">${active.length}</span></div>
      ${active.length ? `<div class="inv-plans">${activeCards}</div>` : emptyState('fa-seedling', 'No running plans', cfg.enabled ? 'Start your first investment below.' : 'New plans are paused right now.')}</div>
    ${cfg.enabled && cfg.plans.length ? `<div class="two-col" id="newInv" style="margin-top:1.3rem">
      <form class="card pad" id="saveForm" novalidate>
        <div class="card-head"><h3>New investment</h3></div>
        <div class="step-label"><span>1</span>How much?</div>
        <div class="field"><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="8" inputmode="numeric" placeholder="${fmt(cfg.minAmount)} – ${fmt(cfg.maxAmount)}" value="${esc(params.get('amount') || '')}"></div><div class="err"></div>
          <div class="chips" id="saveChips">${[5000, 10000, 20000, 50000, 100000].filter(v => v >= cfg.minAmount && v <= cfg.maxAmount).map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div>
          <div class="hint">Wallet balance: ${fmt2(me.wallet)}</div></div>
        <div class="step-label"><span>2</span>For how long?</div>
        <div class="net-row wide" id="savePlans"></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit" id="saveBtn" style="margin-top:1.2rem">Start investment</button>
        <p class="faint" style="font-size:.78rem;margin-top:.8rem;text-align:center">${cfg.allowEarlyWithdrawal ? 'Need the money sooner? You can withdraw early, but you’ll get only what you put in, without the profit.' : 'Your money is locked until the end of the period.'} <a href="#" id="seeTerms">See the terms</a></p>
      </form>
      <aside class="sticky-side"><div class="card pad summary"><div class="card-head"><h3>Your plan</h3></div><div id="saveSum"></div></div></aside>
    </div>` : '<div class="banner" style="margin-top:1.3rem"><span class="b-ic"><i class="fa-solid fa-pause"></i></span><div class="b-txt"><strong>New investments are paused</strong>You can’t start new plans right now. Your running plans keep growing and pay out as normal.</div></div>'}
    <div class="card pad-sm" style="margin-top:1.3rem"><div class="card-head" style="padding:.3rem .5rem 0"><h3>History</h3></div><div class="saving-list">${list}</div></div></div>`;
  $('#newInvBtn')?.addEventListener('click', () => $('#newInv')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  $('#seeTerms')?.addEventListener('click', e => { e.preventDefault(); openModal(`<h3>Invest & Earn terms</h3><p class="faint" style="font-size:.8rem;margin:.3rem 0 1rem">You accepted these terms.</p>${investTermsHTML(cfg)}<button class="btn btn-primary btn-block" data-close>Close</button>`); });
  const withdrawHost = $('#invPage');
  withdrawHost.addEventListener('click', async e => {
    const b = e.target.closest('[data-withdraw]'); if (!b) return;
    const s = d.savings.find(x => x.id === b.dataset.withdraw); if (!s) return;
    if (!(await confirmDialog({ title: 'Withdraw early?', message: `You’ll get ${fmt2(s.amount)} back in your wallet now, and lose the ${fmt2(s.interest)} profit. If you wait until ${fmtDay(s.maturesAt)}, you’ll get ${fmt2(s.total)}.`, okText: 'Withdraw early', danger: true }))) return;
    const r = await askPin({ title: 'Confirm early withdrawal', sub: `${fmt2(s.amount)} back to your wallet, no profit.`, icon: 'fa-piggy-bank', button: 'Withdraw',
      onPin: pin => api(`/savings/${encodeURIComponent(s.id)}/withdraw`, { method: 'POST', body: { pin } }) });
    if (!r) return;
    me = r.user; refreshChrome(); toast(`${fmt2(s.amount)} returned to your wallet.`); render();
  });

  const form = $('#saveForm'); if (!form) return;
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const draw = () => {
    const a = amt(), plan = cfg.plans.find(p => p.days === st.days);
    $('#savePlans').innerHTML = cfg.plans.map(p => `<button type="button" class="opt opt-col ${p.days === st.days ? 'active' : ''}" data-days="${p.days}"><span>${esc(p.label)}</span><small style="color:var(--success)">+${pctTxt(p.rate)} profit${a ? ` · +${fmt(Math.floor(a * p.rate * 100) / 100)}` : ''}</small></button>`).join('');
    $$('#saveChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    const profit = plan ? Math.floor(a * plan.rate * 100) / 100 : 0;
    const ends = plan ? new Date(Date.now() + plan.days * 86_400_000).toISOString() : null;
    $('#saveSum').innerHTML = `<div class="kv"><div><span>You save</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Period</span><strong>${plan ? esc(plan.label) : '—'}</strong></div>
      <div><span>Profit</span><strong class="mono" style="color:var(--success)">+${fmt2(profit)}</strong></div><div><span>Paid back on</span><strong>${ends ? esc(fmtDay(ends)) : '—'}</strong></div></div>
      <div class="total-row"><span>You get back</span><strong>${fmt2(a + profit)}</strong></div>`;
    $('#saveBtn').innerHTML = a ? `Invest ${fmt(a)} for ${esc(plan?.label || '')}` : 'Start investment';
  };
  $('#savePlans').addEventListener('click', e => { const b = e.target.closest('[data-days]'); if (!b) return; st.days = +b.dataset.days; draw(); });
  $('#saveChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  form.elements.amount.addEventListener('input', draw);
  draw();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const a = amt(), plan = cfg.plans.find(p => p.days === st.days);
    if (!(a >= cfg.minAmount && a <= cfg.maxAmount)) return fieldError(form, 'amount', `Save from ${fmt(cfg.minAmount)} to ${fmt(cfg.maxAmount)}.`);
    if (!plan) return pointTo($('#savePlans'), 'Choose how long to save for.');
    if (me.wallet < a) return insufficientModal(a);
    if (!me.hasPin) { const made = await createPinFlow(); if (!made) return; }
    const profit = Math.floor(a * plan.rate * 100) / 100;
    const r = await askPin({ title: `Invest ${fmt(a)} for ${plan.label}`, sub: `You’ll get ${fmt2(a + profit)} back on ${fmtDay(new Date(Date.now() + plan.days * 86_400_000).toISOString())}.`, icon: 'fa-chart-line', button: `Invest ${fmt(a)}`,
      onPin: async pin => {
        try { return await api('/savings', { method: 'POST', body: { amount: String(a), days: plan.days, pin } }); }
        catch (err) { if (err.code === 'INSUFFICIENT') { closeModal(); insufficientModal(a); return null; } if (err.code === 'TERMS_REQUIRED') { closeModal(); render(); return null; } throw err; }
      } });
    if (!r) return;
    me = r.user; refreshChrome(); toast(`Investment started. ${fmt2(r.saving.total)} comes back to you on ${fmtDay(r.saving.maturesAt)}.`); render();
  });
}

/* ---------- Paystack wallet funding ---------- */
/** Same formula as the server: % of the amount + flat (waived for small amounts), capped, rounded up to ₦1. */
function fundingFee(amount) {
  const f = CFG.fees;
  let fee = amount * (f.fundingFeePercent / 100) + (amount >= f.fundingFeeWaiveBelow ? f.fundingFeeFlat : 0);
  if (f.fundingFeeCap > 0) fee = Math.min(fee, f.fundingFeeCap);
  return Math.ceil(fee);
}
function bindPaystackForm() {
  const form = $('#psForm'); if (!form) return;
  const f = CFG.fees;
  const amt = () => parseInt(form.elements.amount.value || '0', 10);
  const draw = () => {
    const a = amt(), fee = a ? fundingFee(a) : 0;
    $$('#psChips .chip').forEach(c => c.classList.toggle('active', +c.dataset.amt === a));
    $('#psSum').innerHTML = `<div><span>Added to wallet</span><strong class="mono">${fmt2(a)}</strong></div><div><span>Payment charge</span><strong class="mono">${fmt2(fee)}</strong></div><div><span>You pay</span><strong class="mono">${fmt2(a + fee)}</strong></div>`;
    $('#psBtn').innerHTML = `<i class="fa-solid fa-lock"></i> ${a ? `Pay ${fmt2(a + fee)}` : 'Pay with Paystack'}`;
  };
  $('#psChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; draw(); });
  form.elements.amount.addEventListener('input', draw);
  draw();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const a = amt();
    if (!a || a < f.minFunding || a > f.maxFunding) return fieldError(form, 'amount', `Enter an amount from ${fmt(f.minFunding)} to ${fmt(f.maxFunding)}.`);
    const btn = $('#psBtn'); setBusy(btn, true, 'Opening Paystack…');
    try {
      const r = await api('/wallet/paystack/init', { method: 'POST', body: { amount: String(a) } });
      pref.set('psPending', r.reference);
      location.href = r.authorizationUrl; // Paystack's secure checkout; it sends the customer back here afterwards
    } catch (err) { setBusy(btn, false); showFormError(form, err); }
  });
}
/** When Paystack sends the customer back (?reference=…), confirm the payment and show the receipt. */
async function handlePaystackReturn(reference) {
  if (!reference || !me) return false;
  const box = openModal(`<div class="receipt"><div class="rc-check pending"><i class="fa-solid fa-hourglass-half"></i></div><div class="rc-status">Confirming your payment…</div><p class="muted">Please wait a moment.</p></div>`);
  for (let i = 0; i < 6; i++) {
    let r;
    try { r = await api('/wallet/paystack/verify', { method: 'POST', body: { reference } }); }
    catch (err) { closeModal(); toast(err.message, 'error'); return true; }
    if (r.status === 'success') {
      pref.set('psPending', null);
      me = r.user; refreshChrome(); closeModal();
      if (r.transaction) cacheTxns([r.transaction]);
      // The customer was topping up to finish an order: take them straight back to it.
      const waiting = resumeOrder.take();
      if (waiting && me.wallet >= round2(waiting.amount + (waiting.fee || 0))) {
        toast('Payment confirmed. Now let’s finish your order.');
        checkout(waiting);
        return true;
      }
      if (r.transaction) showReceipt(r.transaction, true); else { toast('Payment confirmed. Your wallet has been funded.'); render(); }
      return true;
    }
    if (r.status === 'failed' || r.status === 'abandoned') { closeModal(); toast(r.status === 'abandoned' ? 'The payment wasn’t completed. You haven’t been charged.' : 'The payment failed. You haven’t been charged.', 'error'); return true; }
    await delay(2500);
  }
  closeModal();
  if (box) toast('We’re still waiting for Paystack to confirm. Your wallet will be credited automatically within a few minutes.', 'info');
  return true;
}

/** Wallet › your own bank account (Paystack dedicated account): transfers to it fund the wallet automatically. */
function dvaFeeText() {
  const d = CFG.dva || {};
  if (!d.percent && !d.min) return 'Free: every naira you send is added.';
  return `Charge: ${d.percent}%${d.cap ? ` (max ${fmt(d.cap)})` : ''}${d.min ? `, at least ${fmt(d.min)}` : ''}, taken from the amount you send.`;
}
function dvaCardHTML(b) {
  const head = `<div class="card-head"><h3><i class="fa-solid fa-building-columns" style="color:var(--brand); margin-right:.4rem"></i>Bank transfer</h3><span class="pill success">Automatic</span></div>`;
  if (b?.status === 'active') return `${head}
    <p class="muted" style="font-size:.88rem; margin-bottom:1rem">Transfer any amount to your own account below from any bank app or USSD. Your wallet is funded automatically, usually within a minute.</p>
    <div class="acct-box dva-box">
      <div class="dva-bank"><i class="fa-solid fa-building-columns"></i>${esc(b.bank || '—')}</div>
      <div class="dva-num"><span class="mono">${esc(b.number)}</span><button class="btn btn-primary btn-sm" data-copy="${esc(b.number)}" aria-label="Copy account number"><i class="fa-regular fa-copy"></i> Copy</button></div>
      <div class="dva-name"><small>Account name</small><strong>${esc(b.name || me.name)}</strong></div>
    </div>
    <p class="faint" style="font-size:.78rem; margin-top:.7rem"><i class="fa-solid fa-circle-info"></i> ${esc(dvaFeeText())} This account is yours alone: save it as a beneficiary in your bank app.</p>`;
  if (b?.status === 'needs_id') return `${head}<p class="muted" style="font-size:.88rem">We couldn’t create your bank account automatically yet. Please use card or transfer through Paystack below, or contact support.</p>`;
  if (b?.status === 'error') return `${head}<p class="muted" style="font-size:.88rem">We couldn’t load your bank account just now. Refresh the page in a moment.</p>`;
  return `${head}<p class="muted" style="font-size:.88rem"><i class="fa-solid fa-spinner fa-spin"></i> Creating your personal bank account… This takes a few seconds.</p>`;
}

async function pageFund(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const { transactions } = await api('/transactions?direction=credit&limit=6');
  if (isStale()) return;
  const f = CFG.fees;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Wallet</h1><p>Add money to your wallet to start paying.</p></div><div style="display:flex;gap:.6rem;align-items:center;flex-wrap:wrap"><div class="top-bal" style="display:flex"><i class="fa-solid fa-wallet"></i><span class="mono">${fmt2(me.wallet)}</span></div><button class="btn btn-ghost btn-sm" data-go="app/send"><i class="fa-solid fa-paper-plane"></i> Send</button><button class="btn btn-ghost btn-sm" data-go="app/withdraw"><i class="fa-solid fa-building-columns"></i> Withdraw</button></div></div>
    ${(w => w ? `<div class="banner" id="resumeBanner" style="margin-bottom:1.1rem"><span class="b-ic"><i class="fa-solid fa-cart-shopping"></i></span><div class="b-txt"><strong>Finishing an order: ${esc(w.title)} · ${fmt2(round2(w.amount + (w.fee || 0)))}</strong>After your payment is confirmed, we’ll take you straight back to confirm it with your PIN.</div><button class="btn btn-ghost btn-sm" id="resumeCancel">Cancel order</button></div>` : '')(resumeOrder.peek())}
    <div class="two-col">
      <div style="display:flex; flex-direction:column; gap:1.3rem">
        ${CFG.dva && me.emailVerified ? `<div class="card pad" id="dvaCard">${dvaCardHTML(me.bank)}</div>` : ''}
        ${CFG.paystack ? `
        <form class="card pad" id="psForm" novalidate>
          <div class="card-head"><h3><i class="fa-solid fa-credit-card" style="color:var(--brand); margin-right:.4rem"></i>Fund wallet</h3><span class="pill brand">Card · Transfer · USSD</span></div>
          <p class="muted" style="font-size:.88rem; margin-bottom:1rem">Pay securely with Paystack. Your wallet is credited as soon as the payment is confirmed.</p>
          <div class="field"><label>Amount to add</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="7" inputmode="numeric" placeholder="Minimum ${fmt(f.minFunding)}" value="${esc(params.get('amount') || '')}"></div><div class="err"></div>
            <div class="chips" id="psChips">${[500, 1000, 2000, 5000, 10000, 20000].filter(v => v >= f.minFunding && v <= f.maxFunding).map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
          <div class="kv ps-sum" id="psSum"></div>
          <button class="btn btn-primary btn-lg btn-block" type="submit" id="psBtn"><i class="fa-solid fa-lock"></i> Pay with Paystack</button>
          <p class="faint" style="font-size:.76rem; margin-top:.7rem; text-align:center"><i class="fa-solid fa-shield-halved"></i> You’ll pay on Paystack’s secure page. We never see your card details.</p>
        </form>` : CFG.demoTopup ? `
        <div class="card pad">
          <div class="card-head"><h3><i class="fa-solid fa-building-columns" style="color:var(--brand); margin-right:.4rem"></i>Bank transfer</h3><span class="pill neutral">Demo</span></div>
          <p class="muted" style="font-size:.88rem; margin-bottom:1rem">In demo mode this account is simulated. Use the instant top-up below to test.</p>
          <div class="acct-box"><div class="kv">
            <div><span>Bank</span><strong>Sandbox Bank (demo)</strong></div>
            <div><span>Account number</span><strong class="mono" style="font-size:1.15rem">${esc(me.accountNumber)}</strong></div>
          </div></div>
        </div>` : `
        <div class="card pad"><div class="card-head"><h3><i class="fa-solid fa-credit-card" style="color:var(--brand); margin-right:.4rem"></i>Fund wallet</h3></div>
          <p class="muted" style="font-size:.9rem">Online wallet funding is coming soon. To add money now, contact support on <a href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener">WhatsApp</a>.</p></div>`}
        ${CFG.demoTopup ? `
        <form class="card pad" id="fundForm" novalidate>
          <div class="card-head"><h3><i class="fa-solid fa-bolt-lightning" style="color:var(--accent); margin-right:.4rem"></i>Instant top-up</h3><span class="pill neutral">Demo</span></div>
          <div class="field"><label>Amount</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="amount" data-digits maxlength="7" inputmode="numeric" placeholder="Minimum ${fmt(f.minFunding)}" value="${esc(params.get('amount') || '')}"></div><div class="err"></div>
            <div class="chips" id="amtChips">${[1000, 2000, 5000, 10000, 20000, 50000].map(v => `<button type="button" class="chip" data-amt="${v}">${fmt(v)}</button>`).join('')}</div></div>
          <button class="btn btn-accent btn-lg btn-block" type="submit">Add money</button>
          <p class="faint" style="font-size:.78rem; margin-top:.8rem; text-align:center">Demo mode credits your wallet instantly. Turn off DEMO_MODE once a payment gateway is connected.</p>
        </form>` : ''}
      </div>
      <aside class="sticky-side">
        <div class="card pad-sm"><div class="card-head" style="padding:.3rem .5rem 0"><h3>Recent top-ups</h3></div>
          <div class="txn-list">${transactions.length ? transactions.map(t => txnRow(t)).join('') : emptyState('fa-arrow-down', 'No top-ups yet', 'Funds you add will appear here.')}</div></div>
      </aside>
    </div>`;
  $('#resumeCancel')?.addEventListener('click', () => { resumeOrder.take(); $('#resumeBanner')?.remove(); toast('Order cancelled. You can still fund your wallet.', 'info'); });
  bindPaystackForm();
  if ($('#dvaCard') && me.bank?.status !== 'active') {
    api('/wallet/dva').then(r => { if (r.bank?.status === 'active') me.bank = r.bank; const c = $('#dvaCard'); if (c) c.innerHTML = dvaCardHTML(r.bank); })
      .catch(() => { const c = $('#dvaCard'); if (c) c.innerHTML = dvaCardHTML({ status: 'error' }); });
  }
  const form = $('#fundForm');
  if (!form) return;
  const sync = () => $$('#amtChips .chip').forEach(c => c.classList.toggle('active', c.dataset.amt === form.elements.amount.value));
  $('#amtChips').addEventListener('click', e => { const b = e.target.closest('[data-amt]'); if (!b) return; form.elements.amount.value = b.dataset.amt; sync(); });
  form.elements.amount.addEventListener('input', sync); sync();
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const a = parseInt(form.elements.amount.value || '0', 10);
    if (!a || a < f.minFunding || a > f.maxFunding) return fieldError(form, 'amount', `Enter an amount from ${fmt(f.minFunding)} to ${fmt(f.maxFunding)}.`);
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Confirming payment…');
    try {
      const r = await api('/wallet/fund', { method: 'POST', body: { amount: String(a) } });
      me = r.user; refreshChrome(); showReceipt(r.transaction, true);
    } catch (err) { setBusy(btn, false); showFormError(form, err); }
  });
}

/* =====================================================================
   HISTORY
   ===================================================================== */
async function pageHistory(params, isStale) {
  const st = { q: params.get('q') || '', service: '', direction: '' };
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Transactions</h1><p>Every purchase, top-up and refund on your account.</p></div><button class="btn btn-outline btn-sm" id="csvBtn"><i class="fa-solid fa-download"></i> Export CSV</button></div>
    <div class="filters">
      <div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="hq" placeholder="Search by name, number or reference" value="${esc(st.q)}"></div>
      <select class="select" id="hsvc"><option value="">All services</option>${Object.entries(SVC).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('')}</select>
      <select class="select" id="hdir"><option value="">Money in & out</option><option value="debit">Money out</option><option value="credit">Money in</option></select>
    </div>
    <div class="card pad-sm"><div class="txn-list" id="hlist">${loadingView()}</div></div>`;
  const qs = () => new URLSearchParams(Object.entries({ q: st.q, service: st.service, direction: st.direction }).filter(([, v]) => v)).toString();
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    try {
      const { transactions } = await api('/transactions?limit=300&' + qs());
      if (my !== seq || isStale()) return;
      const el = $('#hlist');
      if (!transactions.length) {
        el.innerHTML = (st.q || st.service || st.direction)
          ? emptyState('fa-magnifying-glass', 'No matches', 'Try a different search or filter.')
          : emptyState('fa-receipt', 'No transactions yet', 'Buy data, airtime or pay a bill to see it here.', '<button class="btn btn-primary btn-sm" data-go="app/services">Pay a bill</button>');
        return;
      }
      let html = '', last = '';
      for (const t of transactions) { const d = dayLabel(t.createdAt); if (d !== last) { html += `<div class="day-label">${esc(d)}</div>`; last = d; } html += txnRow(t); }
      el.innerHTML = html;
    } catch (err) { if (my === seq && !isStale()) $('#hlist').innerHTML = errorView(err, 'app/history'); }
  };
  $('#hq').addEventListener('input', debounce(e => { st.q = e.target.value.trim(); load(); }, 250));
  $('#hsvc').addEventListener('change', e => { st.service = e.target.value; load(); });
  $('#hdir').addEventListener('change', e => { st.direction = e.target.value; load(); });
  $('#csvBtn').addEventListener('click', () => downloadFile('/api/transactions.csv?' + qs()));
  await load();
}

/* =====================================================================
   REFERRALS
   ===================================================================== */
async function pageReferrals(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const r = await api('/referrals');
  if (isStale()) return;
  const link = location.origin + '/#signup?ref=' + r.code;
  const msg = `Buy cheap data, airtime and pay bills on Master VTU. Sign up with my code ${r.code}: ${link}`;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Refer & earn</h1><p>Earn ${fmt(r.bonus)} for every friend who signs up with your code and buys at least ${fmt(r.minSpend)} on ${brandHTML()}.</p></div></div>
    <div class="two-col">
      <div style="display:flex; flex-direction:column; gap:1.3rem">
        <div class="card pad">
          <div class="label">Your referral code</div>
          <div class="ref-code"><code>${esc(r.code)}</code><button class="btn btn-sm btn-soft" data-copy="${esc(r.code)}"><i class="fa-regular fa-copy"></i> Copy</button></div>
          <div class="label" style="margin-top:1.2rem">Referral link</div>
          <div class="input-group"><input class="input" id="refLink" value="${esc(link)}" readonly><button class="btn btn-primary" data-copy="${esc(link)}" style="height:48px" aria-label="Copy link"><i class="fa-regular fa-copy"></i></button></div>
          <div class="chips" style="margin-top:1rem">
            <a class="chip" target="_blank" rel="noopener" href="https://wa.me/?text=${encodeURIComponent(msg)}"><i class="fa-brands fa-whatsapp" style="color:#25D366"></i>WhatsApp</a>
            <a class="chip" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=${encodeURIComponent(msg)}"><i class="fa-brands fa-x-twitter"></i>Post on X</a>
            <a class="chip" href="mailto:?subject=${encodeURIComponent('Join me on Master VTU')}&body=${encodeURIComponent(msg)}"><i class="fa-solid fa-envelope"></i>Email</a>
          </div>
        </div>
        ${giftCard()}
        <div class="card pad" style="display:flex;gap:1rem;align-items:center;flex-wrap:wrap">
          <img src="${qrSrc('/#signup?ref=' + r.code)}" alt="QR code of your referral link" width="128" height="128" style="border-radius:10px;border:1px solid var(--border);background:#fff;padding:6px">
          <div style="flex:1;min-width:170px"><h3 style="margin:0 0 .3rem">Your QR code</h3><p class="muted" style="font-size:.86rem;margin:0 0 .7rem">Friends scan it with their phone camera to sign up with your code. Show it on your phone, or download and share it.</p>
            <div style="display:flex;gap:.5rem;flex-wrap:wrap"><a class="btn btn-soft btn-sm" href="${qrSrc('/#signup?ref=' + r.code)}" download="my-mastervtu-qr.svg"><i class="fa-solid fa-download"></i> Download QR</a><button class="btn btn-primary btn-sm" type="button" id="refPoster"><i class="fa-solid fa-print"></i> Print poster</button></div></div>
        </div>
        <div class="card pad"><div class="card-head"><h3>Your referrals</h3><span class="pill neutral">${r.referred.length}</span></div>
          ${r.referred.length ? `<div class="txn-list">${r.referred.map(u => `<div class="txn"><span class="avatar" style="width:40px;height:40px">${esc(initials(u.name))}</span><span class="txn-main"><span class="txn-title">${esc(u.name)}</span><span class="txn-sub">Joined ${esc(timeAgo(u.createdAt))}</span></span>${u.bonusPaid ? `<span class="txn-amt mono pos">+${fmt(r.bonus)}</span>` : refProgress(u, r)}</div>`).join('')}</div>`
            : emptyState('fa-user-group', 'No referrals yet', 'Share your link — your friends will show up here once they join.')}
        </div>
      </div>
      <aside class="sticky-side">
        <div class="stats" style="grid-template-columns:1fr 1fr">
          <div class="card stat" style="--c:var(--accent)"><div class="st-lbl"><i class="fa-solid fa-user-group"></i>Friends joined</div><div class="st-val">${r.referred.length}</div></div>
          <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-coins"></i>Total earned</div><div class="st-val">${fmt(r.earned)}</div></div>
        </div>
        <div class="card tip-card"><h4>How it works</h4><ul><li><i class="fa-solid fa-check"></i>Share your code or link with friends.</li><li><i class="fa-solid fa-check"></i>They sign up using your code.</li><li><i class="fa-solid fa-check"></i>When they’ve bought ${fmt(r.minSpend)} or more, ${fmt(r.bonus)} lands in your wallet.</li></ul></div>
      </aside>
    </div>`;
  $('#refLink').addEventListener('focus', e => e.target.select());
  $('#refPoster')?.addEventListener('click', () => printQrPoster({ refCode: r.code, back: 'app/referrals' }));
}

/* =====================================================================
   PROFILE / SETTINGS
   ===================================================================== */
/* =====================================================================
   HELP & SUPPORT
   ===================================================================== */
const TICKET_STATUS = { open: ['Waiting for reply', 'pending'], answered: ['Answered', 'success'], closed: ['Closed', 'neutral'] };
const SUPPORT_TOPICS = {
  order: 'An order (not delivered, wrong number…)', wallet: 'Wallet funding or balance', airtime_cash: 'Airtime to cash',
  account: 'My account or PIN', other: 'Something else',
};
function ticketCard(k, admin = false) {
  const [lbl, cls] = TICKET_STATUS[k.status] || [k.status, 'neutral'];
  return `<div class="ticket" data-ticket="${esc(k.id)}">
    <div class="ticket-top"><div><strong>${esc(k.topicLabel)}</strong><small>${esc(k.ref)} · ${esc(timeAgo(k.createdAt))}${admin ? ` · ${esc(k.userName || '')} · ${esc(k.userPhone || '')}` : ''}</small></div><span class="pill ${cls}">${esc(lbl)}</span></div>
    ${k.txn ? `<div class="ticket-txn"><i class="fa-solid fa-receipt"></i> ${esc(k.txn.title)} · <span class="mono">${esc(k.txn.ref)}</span></div>` : ''}
    <p class="ticket-msg">${esc(k.message)}</p>
    ${k.reply ? `<div class="ticket-reply"><div class="lbl"><i class="fa-solid fa-headset"></i> ${esc(CFG.brand)} support · ${esc(timeAgo(k.repliedAt))}</div><p>${esc(k.reply)}</p></div>` : ''}
    ${admin ? `<div class="ticket-actions">${k.status === 'closed' ? '<button class="btn btn-ghost btn-sm" data-reopen>Reopen</button>' : '<button class="btn btn-primary btn-sm" data-reply><i class="fa-solid fa-reply"></i> Reply</button>'}${k.userEmail ? `<a class="btn btn-ghost btn-sm" href="mailto:${esc(k.userEmail)}">Email</a>` : ''}${k.userPhone ? `<a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="https://wa.me/234${esc(String(k.userPhone).replace(/^0/, ''))}"><i class="fa-brands fa-whatsapp"></i> WhatsApp</a>` : ''}</div>` : ''}
  </div>`;
}

/** Customer: report a problem, optionally about one transaction. */
function reportProblem({ txn = null } = {}) {
  const box = openModal(`
    <div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-headset"></i></span><div><h3>Report a problem</h3><p>${txn ? `About: ${esc(txn.title)} (${esc(txn.ref)})` : 'Tell us what went wrong and we’ll get back to you.'}</p></div></div>
    <form id="tkForm" novalidate>
      <div class="field"><label>What is it about?</label><select class="input" name="topic">${Object.entries(SUPPORT_TOPICS).map(([k, l]) => `<option value="${k}" ${txn && k === 'order' ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select><div class="err"></div></div>
      <div class="field"><label>What happened?</label><textarea class="input" name="message" rows="5" maxlength="1500" style="height:auto;padding:.8rem .95rem;resize:vertical" placeholder="e.g. I bought 2GB for 0803… but it hasn’t arrived after 30 minutes."></textarea><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-paper-plane"></i> Send to support</button>
      <p class="faint" style="font-size:.78rem;margin-top:.7rem;text-align:center">We reply by email and on the Help & support page${CFG.support.whatsapp ? `. Urgent? <a href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener">WhatsApp us</a>` : ''}.</p>
    </form>`);
  const f = $('#tkForm', box);
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const message = f.elements.message.value.trim();
    if (message.length < 10) return fieldError(f, 'message', 'Tell us a little more (at least 10 characters).');
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Sending…');
    try {
      const r = await api('/support', { method: 'POST', body: { topic: f.elements.topic.value, message, ...(txn ? { txnId: txn.id } : {}) } });
      closeModal(); toast(`Request ${r.ticket.ref} sent. We’ll reply soon.`);
      if (location.hash === '#app/support') render(); else go('app/support');
    } catch (err) {
      setBusy(btn, false);
      if (err.field) return fieldError(f, err.field, err.message);
      toast(err.message, 'error');
    }
  });
}

async function pageSupport(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/support');
  if (isStale()) return;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Help & support</h1><p>Report a problem and follow our replies here.</p></div><button class="btn btn-primary" id="newTicket"><i class="fa-solid fa-plus"></i> Report a problem</button></div>
    <div class="two-col">
      <div class="card pad"><div class="card-head"><h3>Your requests</h3><span class="pill neutral">${d.tickets.length}</span></div>
        ${d.tickets.length ? `<div class="ticket-list">${d.tickets.map(k => ticketCard(k)).join('')}</div>` : emptyState('fa-headset', 'No requests yet', 'If something goes wrong with an order, open it in Transactions and tap “Report it”, or use the button above.')}</div>
      <aside class="sticky-side"><div class="card pad"><div class="card-head"><h3>Quick help</h3></div>
        <ul class="tip-list" style="display:flex;flex-direction:column;gap:.6rem;font-size:.88rem;color:var(--text-2);padding-left:1rem">
          <li>Failed orders are refunded to your wallet automatically.</li>
          <li>Orders marked “Processing” are confirmed within minutes; if they don’t go through, you’re refunded.</li>
          <li>Include the transaction reference when you write to us.</li></ul>
        <div class="chips" style="margin-top:1rem">${CFG.support.whatsapp ? `<a class="chip" target="_blank" rel="noopener" href="https://wa.me/${esc(CFG.support.whatsapp)}"><i class="fa-brands fa-whatsapp" style="color:#25D366"></i>WhatsApp</a>` : ''}<a class="chip" href="mailto:${esc(CFG.support.email)}"><i class="fa-solid fa-envelope"></i>Email</a></div></div></aside>
    </div>`;
  $('#newTicket').addEventListener('click', () => reportProblem());
}






const DELETE_REASONS = ['Prices are too high', 'Orders failed or were slow', 'Problems funding my wallet', 'I don’t use it any more', 'I have another account', 'Privacy concerns', 'Poor customer support', 'Other'];
function pageProfile(params) {
  const benefs = me.beneficiaries || [];
  const tier = me.role === 'admin' ? 'Admin' : me.tier === 'agent' ? 'Agent' : 'Personal';
  const row = (ic, title, sub, right, attrs = '') => `<${attrs.startsWith('href') ? 'a' : 'button type="button"'} class="pf-row" ${attrs}>
      <span class="pf-ic"><i class="${ic}"></i></span><span class="pf-txt"><strong>${title}</strong>${sub ? `<small>${sub}</small>` : ''}</span>${right ?? '<i class="fa-solid fa-chevron-right pf-go"></i>'}</${attrs.startsWith('href') ? 'a' : 'button'}>`;
  const toggle = (ic, title, sub, id, on) => `<label class="pf-row" for="${id}">
      <span class="pf-ic"><i class="${ic}"></i></span><span class="pf-txt"><strong>${title}</strong>${sub ? `<small>${sub}</small>` : ''}</span>
      <span class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span></span></span></label>`;
  $('#appMain').innerHTML = `
    <div class="pf">
      <section class="pf-hero">
        <button class="pf-out" type="button" data-logout>Sign out <i class="fa-solid fa-right-from-bracket"></i></button>
        <label class="pf-photo" title="${me.avatar ? 'Change photo' : 'Add a photo'}">
          ${avatarHTML(me, 'photo-lg')}
          <span class="pf-cam"><i class="fa-solid fa-camera"></i></span>
          <input type="file" id="photoInput" accept="image/*" hidden>
        </label>
        <div class="pf-name"><h1>${esc(me.name)}</h1><button class="pf-edit" type="button" id="editInfo" aria-label="Edit your details"><i class="fa-regular fa-pen-to-square"></i></button></div>
        <p class="pf-mail">${esc(me.email)}</p>
        <div class="pf-tags"><span class="pf-tag">${tier}</span><span class="pf-tag">Member since ${esc(new Date(me.createdAt).toLocaleDateString('en-NG', { month: 'short', year: 'numeric' }))}</span></div>
      </section>

      <section class="pf-sheet">
        <h2 class="pf-label">Account</h2>
        <div class="pf-list">
          ${row('fa-regular fa-user', 'Personal information', `${esc(me.phone || 'Add your phone number')}`, null, 'id="pfInfo"')}
          ${me.emailConfirmed === false ? row('fa-regular fa-envelope', 'Confirm your email', `Get receipts and refunds at ${esc(me.email)}`, '<span class="pf-chip" style="background:var(--warn-50);color:var(--warn)">Confirm</span>', 'id="pfEmailConfirm"') : ''}
          ${row('fa-solid fa-lock', 'Change password', 'Signs you out of other devices', null, 'id="pfPw"')}
          ${row('fa-solid fa-shield-halved', 'Transaction PIN', me.hasPin ? 'Needed for every purchase' : '<span style="color:var(--danger)">Not set yet</span>', `<span class="pf-chip">${me.hasPin ? 'Change' : 'Set PIN'}</span>`, 'id="pinBtn"')}
          ${CFG.telegramBot ? row('fa-brands fa-telegram', 'Connect Telegram', 'Link your Telegram account to buy, send money and get alerts there', null, 'id="pfTelegram"') : ''}
          ${CFG.whatsapp ? row('fa-brands fa-whatsapp', 'WhatsApp', 'Check your wallet and buy data or airtime in WhatsApp', null, 'id="pfWhatsapp"') : ''}
          ${STORE() ? '' : row('fa-solid fa-fingerprint', 'Fingerprint / Face ID', '<span id="pkSummary">Log in without typing your password</span>', null, 'id="pkManage"')}
          ${row('fa-solid fa-users', 'Switch account', savedAccounts().length > 1 ? `${savedAccounts().length} accounts on this phone` : 'Use another account on this phone', null, 'id="pfSwitch"')}
          ${row('fa-regular fa-address-book', 'Saved beneficiaries', benefs.length ? `${benefs.length} saved number${benefs.length === 1 ? '' : 's'}` : 'Numbers you save at checkout', null, 'id="pfBenef"')}
          ${STORE() ? '' : row('fa-solid fa-user-xmark', 'Delete account', 'Erase your details and close this account', null, 'id="pfDelete" data-danger')}
        </div>

        <h2 class="pf-label">Preferences</h2>
        <div class="pf-list">
          ${row('fa-solid fa-language', 'Language', `<span data-no-i18n>${esc(LANGS.find(l => l.code === LANG).name)}</span>`, null, 'id="pfLang"')}
          ${toggle('fa-regular fa-bell', 'Notifications', 'Alerts on this phone for deliveries and top-ups', 'pushSwitch', false)}
          ${toggle('fa-regular fa-envelope', 'Email receipts', 'Receipts, refunds and bonuses by email', 'receiptSwitch', me.emailReceipts !== false)}
          ${toggle('fa-regular fa-clock', 'Reminder emails', 'A gentle reminder if you’ve been away', 'reminderSwitch', me.emailReminders !== false)}
          ${toggle('fa-regular fa-bell', 'Daily service updates', 'One notification a day with today’s prices and offers', 'dailyNoticeSwitch', me.dailyNotice !== false)}
          ${toggle('fa-regular fa-moon', 'Dark mode', 'Easier on the eyes at night', 'themeSwitch', document.documentElement.dataset.theme === 'dark')}
          ${toggle('fa-regular fa-eye-slash', 'Hide balance', 'Mask your balance on this device', 'hideSwitch', pref.get('hideBal', false))}
          ${speechOK ? toggle('fa-solid fa-volume-high', 'Read aloud', 'A speaker button reads your order, receipt and token out loud (in English)', 'speakSwitch', pref.get('readAloud', false) === true) : ''}
        </div>

        <h2 class="pf-label">Customer support</h2>
        <div class="pf-list">
          ${row('fa-solid fa-circle-info', `About ${esc(CFG.brand || 'Master VTU')}`, '', null, 'data-go="app/about"')}
          ${row('fa-regular fa-circle-question', 'Help centre', 'Answers to common questions', null, 'data-go="app/support"')}
          ${row('fa-regular fa-comment-dots', 'Contact us', 'WhatsApp, email or call', null, 'id="pfContact"')}
          ${CFG.support.waChannel ? row('fa-brands fa-whatsapp', 'WhatsApp channel', 'Deals, giveaways and updates', null, `href="${esc(CFG.support.waChannel)}" target="_blank" rel="noopener"`) : ''}
          ${row('fa-solid fa-user-shield', 'Privacy notice', '', null, 'href="#privacy" data-legal="privacy"')}
        </div>

        <button class="btn btn-danger-soft btn-block pf-logout" data-logout><i class="fa-solid fa-right-from-bracket"></i> Log out</button>
      </section>
    </div>`;

  // Personal information (and photo removal) in a sheet
  const openInfo = () => {
    openModal(`<h3 style="margin-top:0">Personal information</h3>
      <form id="infoForm" novalidate>
        <div class="field"><label>Name / username</label><input class="input" name="name" value="${esc(me.name)}" autocomplete="name"><div class="err"></div></div>
        <div class="field"><label>Email</label><input class="input" value="${esc(me.email)}" disabled></div>
        <div class="field"><label>Phone number</label><input class="input mono" name="phone" data-digits maxlength="11" inputmode="numeric" value="${esc(me.phone)}"><div class="err"></div></div>
        <button class="btn btn-primary btn-block" type="submit">Save changes</button>
        ${me.avatar ? '<button class="btn btn-ghost btn-block" type="button" id="photoRemove" style="margin-top:.5rem">Remove profile photo</button>' : ''}
      </form>`);
    const info = $('#infoForm');
    info.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(info);
      const name = info.elements.name.value.trim(), phone = normalizePhone(info.elements.phone.value);
      if (name.length < 2 || !/[A-Za-z\u00C0-\u024F]/.test(name)) return fieldError(info, 'name', 'Enter your name or a username (at least 2 letters).');
      if (!isPhone(phone)) return fieldError(info, 'phone', 'Enter a valid 11-digit number.');
      const btn = info.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try { const r = await api('/me', { method: 'PATCH', body: { name, phone } }); me = r.user; refreshChrome(); closeModal(); toast('Profile updated.'); pageProfile(); }
      catch (err) { showFormError(info, err); }
      finally { setBusy(btn, false); }
    });
    $('#photoRemove')?.addEventListener('click', async () => {
      closeModal();
      if (!(await confirmDialog({ title: 'Remove your profile photo?', message: 'Your initials will show instead.', okText: 'Remove' }))) return;
      try { const r = await api('/me/avatar', { method: 'DELETE' }); me = r.user; refreshChrome(); toast('Photo removed.'); render(); } catch (err) { toast(err.message, 'error'); }
    });
  };
  // Delete my account (Google Play requires it). Only with an empty wallet; the server checks everything again.
  function openDelete() {
    const left = (me.wallet || 0);
    openModal(`<h3 style="margin-top:0">Delete your account?</h3>
      <p class="m-sub">This can’t be undone. Your name, email, phone number, saved numbers and login are erased, and you can’t sign in again. Records of past orders and payments are kept, without your details, because the law requires them.</p>
      ${left > 0 ? `<div class="notice" style="margin:.6rem 0;background:var(--warn-50);border-color:var(--warn)">Your wallet has <strong>${fmt2(left)}</strong>. Withdraw it to your bank or spend it first: an account with money in it can’t be deleted.</div>` : ''}
      ${(me.rewards || 0) > 0 || (me.points || 0) > 0 ? '<p class="faint" style="font-size:.82rem">Unused rewards and check-in points are given up.</p>' : ''}
      <form id="delForm" novalidate>
        <div class="field"><label>Reason for deleting your account</label><select class="input" name="reason">
          <option value="">Choose a reason</option>${DELETE_REASONS.map(r => `<option>${esc(r)}</option>`).join('')}</select><div class="err"></div></div>
        <div class="field"><label>Tell us more <span class="faint" id="delMoreHint">(optional)</span></label><textarea class="input" name="detail" rows="3" maxlength="500" style="height:auto;padding:.7rem .95rem;resize:vertical" placeholder="What could we have done better?"></textarea><div class="err"></div></div>
        <div class="field"><label>Your password</label><input class="input" type="password" name="password" autocomplete="current-password"><small class="faint">Signed up with Google? Enter your 4-digit PIN instead.</small><div class="err"></div></div>
        <div class="field"><label>Type DELETE to confirm</label><input class="input mono" name="confirm" autocomplete="off" autocapitalize="characters"><div class="err"></div></div>
        <button class="btn btn-danger btn-block" type="submit">Delete my account</button>
      </form>`);
    const f = $('#delForm');
    f.elements.reason.addEventListener('change', () => { $('#delMoreHint').textContent = f.elements.reason.value === 'Other' ? '(required)' : '(optional)'; });
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      const secret = f.elements.password.value, confirm = f.elements.confirm.value.trim().toUpperCase();
      const reason = f.elements.reason.value, detail = f.elements.detail.value.trim();
      if (!reason) return fieldError(f, 'reason', 'Choose a reason. It helps us improve.');
      if (reason === 'Other' && detail.length < 3) return fieldError(f, 'detail', 'Tell us the reason in a few words.');
      if (!secret) return fieldError(f, 'password', 'Enter your password (or your 4-digit PIN).');
      if (confirm !== 'DELETE') return fieldError(f, 'confirm', 'Type DELETE to confirm.');
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Deleting…');
      try {
        await api('/me/delete', { method: 'POST', body: { ...(/^\d{4}$/.test(secret) ? { pin: secret } : {}), password: secret, confirm, reason, detail } });
        forgetAccount(me.email);
        try { sessionStorage.removeItem(aiStoreKey()); } catch { /* private mode */ }
        me = null; TXN_CACHE.clear(); closeModal();
        toast('Your account has been deleted. Thank you for using us.', 'info'); go('');
      } catch (err) { setBusy(btn, false); showFormError(f, err); }
    });
  }
  $('#pfDelete')?.addEventListener('click', openDelete);
  $('#editInfo').addEventListener('click', openInfo);
  $('#pfInfo').addEventListener('click', openInfo);

  $('#pfEmailConfirm')?.addEventListener('click', () => confirmEmailFlow());
  $('#pfWhatsapp')?.addEventListener('click', () => whatsappFlow());
  $('#pfTelegram')?.addEventListener('click', () => telegramFlow());
  if (params?.get?.('telegram') && CFG.telegramBot) telegramFlow(); // from the daily reminder
  $('#pfPw').addEventListener('click', () => {
    openModal(`<h3 style="margin-top:0">Change password</h3>
      <form id="pwForm" novalidate>
        <div class="field"><label>Current password</label><input class="input" type="password" name="current" autocomplete="current-password"><div class="err"></div></div>
        <div class="field"><label>New password</label><input class="input" type="password" name="next" placeholder="At least 8 characters" autocomplete="new-password"><div class="err"></div></div>
        <p class="faint" style="font-size:.8rem; margin:-.3rem 0 1rem">Changing your password signs you out of other devices.</p>
        <button class="btn btn-primary btn-block" type="submit">Update password</button>
      </form>`);
    const pw = $('#pwForm');
    pw.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(pw);
      if (pw.elements.next.value.length < 8) return fieldError(pw, 'next', 'Use at least 8 characters.');
      const btn = pw.querySelector('[type=submit]'); setBusy(btn, true, 'Updating…');
      try { await api('/me/password', { method: 'POST', body: { current: pw.elements.current.value, next: pw.elements.next.value } }); closeModal(); toast('Password updated.'); }
      catch (err) { showFormError(pw, err); }
      finally { setBusy(btn, false); }
    });
  });

  const kindIcon = b => b.network ? netLogo(b.network) : svcIcon(b.kind === 'meter' ? 'electricity' : b.kind === 'betting' ? 'betting' : b.kind === 'internet' ? 'internet' : 'cable');
  const openBenefs = () => {
    const list = me.beneficiaries || [];
    openModal(`<h3 style="margin-top:0">Saved beneficiaries</h3>
      ${list.length ? `<div class="txn-list">${list.map(b => `<div class="txn">${kindIcon(b)}<span class="txn-main"><span class="txn-title">${esc(b.label)}</span><span class="txn-sub mono">${esc(b.number)} · ${b.kind === 'phone' ? 'Phone' : b.kind === 'meter' ? 'Meter' : 'Smartcard'}</span></span><button class="icon-btn sm" data-del-benef="${esc(b.id)}" aria-label="Remove"><i class="fa-solid fa-trash"></i></button></div>`).join('')}</div>`
        : '<p class="muted" style="font-size:.88rem">Tick “Save as beneficiary” during checkout to add numbers here.</p>'}`);
    $$('[data-del-benef]').forEach(b => b.addEventListener('click', async () => {
      try { const r = await api('/me/beneficiaries/' + encodeURIComponent(b.dataset.delBenef), { method: 'DELETE' }); me = r.user; toast('Beneficiary removed.'); closeModal(); pageProfile(); openBenefs(); }
      catch (err) { toast(err.message, 'error'); }
    }));
  };
  $('#pfBenef').addEventListener('click', openBenefs);

  $('#pfLang').addEventListener('click', languageModal);
  $('#pfSwitch').addEventListener('click', switchAccountModal);
  $('#pfContact').addEventListener('click', () => {
    const tel = p => esc(String(p).replace(/\s/g, ''));
    openModal(`<h3 style="margin-top:0">Contact us</h3><p class="muted" style="font-size:.88rem">We reply fast on WhatsApp.</p>
      <div class="pf-list">
        ${row('fa-brands fa-whatsapp', 'WhatsApp', 'Chat with us', null, `href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener"`)}
        ${row('fa-regular fa-envelope', 'Email', esc(CFG.support.email), null, `href="mailto:${esc(CFG.support.email)}"`)}
        ${row('fa-solid fa-phone', 'Call', esc(CFG.support.phone), null, `href="tel:${tel(CFG.support.phone)}"`)}
        ${CFG.support.phone2 ? row('fa-solid fa-phone', 'Call', esc(CFG.support.phone2), null, `href="tel:${tel(CFG.support.phone2)}"`) : ''}
      </div>`);
  });

  $('#pinBtn').addEventListener('click', async () => { if (await (me.hasPin ? changePinFlow() : createPinFlow())) pageProfile(); });
  $('#photoInput')?.addEventListener('change', async e => {
    const file = e.target.files?.[0]; if (!file) return;
    const label = e.target.closest('label'); label.classList.add('busy');
    try {
      const image = await squarePhoto(file);
      const r = await api('/me/avatar', { method: 'POST', body: { image } });
      me = r.user; refreshChrome(); toast('Profile photo updated.'); render();
    } catch (err) { toast(err.message, 'error'); render(); }
  });
  api('/passkeys').then(d => { const n = d.passkeys.length; const sm = $('#pkSummary'); if (sm) sm.textContent = n ? `On for ${n} device${n === 1 ? '' : 's'}` : 'Log in without typing your password'; }).catch(() => {});
  $('#pkManage')?.addEventListener('click', () => passkeyModal());
  pushSubscription().then(s => { const el = $('#pushSwitch'); if (el) el.checked = !!s && Notification.permission === 'granted'; });
  $('#pushSwitch')?.addEventListener('change', async e => {
    const on = e.target.checked;
    if (on) { const ok = await enablePush(); e.target.checked = !!ok; } else await disablePush();
  });
  $('#receiptSwitch')?.addEventListener('change', async e => {
    const on = e.target.checked;
    try { const r = await api('/me/preferences', { method: 'PATCH', body: { emailReceipts: on } }); me = r.user; toast(on ? 'Email receipts on.' : 'Email receipts off.'); }
    catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
  });
  $('#reminderSwitch')?.addEventListener('change', async e => {
    const on = e.target.checked;
    try { const r = await api('/me/preferences', { method: 'PATCH', body: { emailReminders: on } }); me = r.user; toast(on ? 'Reminder emails on.' : 'Reminder emails off.'); }
    catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
  });
  $('#dailyNoticeSwitch')?.addEventListener('change', async e => {
    const on = e.target.checked;
    try { const r = await api('/me/preferences', { method: 'PATCH', body: { dailyNotice: on } }); me = r.user; toast(on ? 'Daily updates on.' : 'Daily updates off.'); }
    catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
  });
  $('#themeSwitch').addEventListener('change', toggleTheme);
  $('#hideSwitch').addEventListener('change', e => { pref.set('hideBal', e.target.checked); refreshChrome(); });
  $('#speakSwitch')?.addEventListener('change', e => {
    pref.set('readAloud', e.target.checked);
    if (e.target.checked) { toast('Read aloud is on.'); speak('Read aloud is on. Tap the speaker button to hear your order before you pay, and your receipt after.'); }
    else { stopSpeaking(); toast('Read aloud is off.'); }
  });
}

/* =====================================================================
   EMAIL VERIFICATION
   ===================================================================== */
function needsVerification() { return !!(me && CFG?.requireEmailVerification && !me.emailVerified); }

function pageVerify() {
  const v = pendingVerification;
  const isSignup = !!v?.signup;
  const email = v?.email || me?.email || '';
  const bySms = v?.via === 'sms';
  const other = bySms ? 'email' : 'sms';
  const canSwitch = isSignup && (bySms || CFG.signupSms);
  $('#authView').innerHTML = `<div class="auth"><div class="auth-art">
      <button class="brand" data-go=""><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span class="brand-name">${brandHTML()}</span></button>
      <div style="position:relative"><h2>One last step to activate your wallet.</h2>
        <ul><li><i class="fa-solid ${bySms ? 'fa-mobile-screen' : 'fa-envelope-circle-check'}"></i>Confirms the ${bySms ? 'phone number' : 'email'} is really yours</li><li><i class="fa-solid fa-shield-halved"></i>Protects your account and money</li>${CFG.fees.welcomeBonus > 0 ? `<li><i class="fa-solid fa-gift"></i>${CFG.fees.welcomeReferrals > 0 ? 'Starts your welcome gift' : 'Unlocks your welcome gift'}</li>` : ''}</ul></div>
      <small style="opacity:.6; position:relative">© ${new Date().getFullYear()} Master VTU</small></div>
    <div class="auth-form-side"><div class="auth-top"><button class="brand" data-go=""><span class="brand-mark"><i class="fa-solid fa-bolt"></i></span><span class="brand-name">${brandHTML()}</span></button><button class="icon-btn" data-theme-toggle aria-label="Toggle theme"><i class="fa-solid fa-moon"></i></button></div>
    <div class="auth-box fade-in">
      <div class="verify-ic"><i class="fa-solid ${bySms ? 'fa-comment-sms' : 'fa-envelope-open-text'}"></i></div>
      <h1>${bySms ? 'Verify your phone' : 'Verify your email'}</h1>
      <p class="muted">Enter the 6-digit code we sent ${bySms ? 'by SMS to' : 'to'} <strong id="verifyEmail">${esc(bySms ? v.phone || 'your phone' : email)}</strong>. It expires in 15 minutes.</p>
      <p class="auth-alt" style="margin-top:-.4rem"${bySms ? ' hidden' : ''}>Wrong email? <button class="link-btn" id="changeEmailBtn">Change email</button></p>
      <form id="emailForm" novalidate hidden style="margin-bottom:1rem">
        <div class="field"><label>Correct email address</label><input name="email" type="email" autocomplete="email" value="${esc(email)}"><div class="err"></div></div>
        <div style="display:flex;gap:.5rem"><button class="btn btn-primary btn-block" type="submit">Send code to this email</button><button class="btn btn-outline" type="button" id="emailCancel">Cancel</button></div>
      </form>
      <div id="verifyNotice">${verifyNotice(v)}</div>
      <form id="authForm" novalidate>
        <div class="field"><label style="text-align:center">Verification code</label><input class="pin-input code-input" name="code" type="text" inputmode="numeric" maxlength="6" data-digits autocomplete="one-time-code" aria-label="6-digit code"><div class="err" style="text-align:center"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">${isSignup ? 'Verify and create account' : 'Verify email'}</button>
      </form>
      <p class="auth-alt">Didn’t get it? ${bySms ? 'Wait a minute, or' : 'Check spam, or'} <button class="link-btn" id="resendBtn">resend code</button></p>
      ${canSwitch ? `<p class="auth-alt" style="margin-top:.3rem"><button class="link-btn" id="viaSwitch" data-via="${other}"><i class="fa-solid ${bySms ? 'fa-envelope' : 'fa-comment-sms'}"></i> Send the code by ${bySms ? 'email' : 'SMS'} instead</button></p>` : ''}
      ${isSignup
        ? `<p class="auth-alt" style="margin-top:.4rem"><span class="faint">Your account is created once the code is entered.</span> <button class="link-btn" id="startOver">Start again</button></p>`
        : `<p class="auth-alt" style="margin-top:.4rem"><span class="faint">Signed in as ${esc(me.email)} ·</span> <button class="link-btn" data-logout>Log out</button></p>`}
    </div></div></div>`;
  document.title = (bySms ? 'Verify phone' : 'Verify email') + ' · Master VTU';
  $('#viaSwitch')?.addEventListener('click', async e => {
    const b = e.currentTarget; setBusy(b, true, 'Sending…');
    try {
      const r = await api('/auth/verify/channel', { method: 'POST', body: { via: b.dataset.via } });
      pendingVerification = { ...r.verification, signup: true };
      toast(`New code sent to ${codeDest(r.verification)}.`, 'info');
      pageVerify();
    } catch (err) { setBusy(b, false); if (!expired(err)) toast(err.message, 'error'); }
  });
  applyTheme(document.documentElement.dataset.theme);
  const form = $('#authForm'), input = form.elements.code, resend = $('#resendBtn');
  const emailForm = $('#emailForm'), changeBtn = $('#changeEmailBtn');
  const expired = err => {   // the waiting sign-up is gone (over an hour old): back to the form
    if (err?.code !== 'SIGNUP_EXPIRED') return false;
    pendingVerification = null; toast(err.message, 'error'); go('signup'); return true;
  };
  changeBtn.addEventListener('click', () => { emailForm.hidden = false; changeBtn.parentElement.hidden = true; emailForm.elements.email.focus(); emailForm.elements.email.select(); });
  $('#emailCancel').addEventListener('click', () => { emailForm.hidden = true; changeBtn.parentElement.hidden = false; clearErrors(emailForm); });
  emailForm.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(emailForm);
    const newEmail = emailForm.elements.email.value.trim();
    if (!isEmail(newEmail)) return fieldError(emailForm, 'email', 'Enter a valid email address.');
    const btn = emailForm.querySelector('[type=submit]'); setBusy(btn, true, 'Sending…');
    try {
      const r = await api('/auth/verify/email', { method: 'POST', body: { email: newEmail } });
      pendingVerification = { ...r.verification, signup: isSignup };
      if (me && !isSignup) me.email = r.verification.email;
      $('#verifyEmail').textContent = r.verification.email;
      $('#verifyNotice').innerHTML = verifyNotice(pendingVerification);
      emailForm.hidden = true; changeBtn.parentElement.hidden = false;
      input.value = ''; input.focus();
      toast(`Email changed. New code sent to ${r.verification.email}.`, 'info');
      cooldown(60);
    } catch (err) { if (!expired(err)) showFormError(emailForm, err); }
    finally { setBusy(btn, false); }
  });
  $('#startOver')?.addEventListener('click', async () => {
    try { await api('/auth/signup/cancel', { method: 'POST', body: {} }); } catch { /* ignore */ }
    pendingVerification = null; go('signup');
  });
  input.focus();
  input.addEventListener('input', () => { if (input.value.length === 6) form.requestSubmit(); });
  let timer = null;
  const cooldown = secs => {
    clearInterval(timer);
    let left = secs;
    const tick = () => {
      if (!document.body.contains(resend)) return clearInterval(timer);
      resend.disabled = left > 0; resend.textContent = left > 0 ? `resend code (${left}s)` : 'resend code';
      if (left-- <= 0) clearInterval(timer);
    };
    tick(); timer = setInterval(tick, 1000);
  };
  if (v && !v.resumed) cooldown(60);
  // If the customer taps "Verify my email" in the email (another tab or app), carry on here too.
  if (isSignup) {
    const watch = setInterval(async () => {
      if (!document.body.contains(form)) return clearInterval(watch);
      try {
        const st = await api('/auth/signup/pending', { quiet: true });
        if (!st.completed) return;
        clearInterval(watch); pendingVerification = null;
        try { me = (await api('/me')).user; } catch { me = null; } // st.signedIn: this tab has just been signed in
        if (me) { toast('Email verified. Welcome to Master VTU!'); go(nextRoute || 'app'); }
        else { toast('Your email is verified. Log in to continue.', 'info'); go('login'); }
      } catch { /* offline: try again */ }
    }, 4000);
  }
  resend.addEventListener('click', async () => {
    try {
      const r = await api('/auth/verify/resend', { method: 'POST', body: {} });
      if (r.already) { me.emailVerified = true; return go(nextRoute || 'app'); }
      pendingVerification = { ...r.verification, signup: isSignup };
      $('#verifyNotice').innerHTML = verifyNotice(pendingVerification);
      toast(`New code sent to ${codeDest(r.verification)}.`, 'info');
      cooldown(60);
    } catch (err) { if (expired(err)) return; toast(err.message, 'error'); if (err.data?.wait) cooldown(err.data.wait); }
  });
  let busy = false;
  form.addEventListener('submit', async e => {
    e.preventDefault(); if (busy) return; clearErrors(form);
    if (!/^\d{6}$/.test(input.value)) return fieldError(form, 'code', 'Enter the 6-digit code.');
    busy = true;
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Verifying…');
    try {
      const r = await api('/auth/verify', { method: 'POST', body: { code: input.value } });
      me = r.user; pendingVerification = null; clearInterval(timer);
      const done = bySms ? 'Phone verified.' : 'Email verified.';
      toast(me.gift?.locked ? `${done} Invite ${me.gift.needed} friends to unlock your welcome gift!` : me.wallet > 0 && CFG.fees.welcomeBonus > 0 ? `${done} Your welcome gift has been added to your wallet!` : `${done} Welcome!`);
      const dest = nextRoute || 'app'; nextRoute = null; go(dest);
    } catch (err) {
      if (expired(err)) return;
      busy = false; setBusy(btn, false); input.value = ''; input.focus();
      input.classList.remove('shake'); void input.offsetWidth; input.classList.add('shake');
      showFormError(form, err);
    }
  });
}
/** "Confirm your email" (customers who verified by SMS): sends a code to their email, then asks for it. */
/* WhatsApp assistant: link once with a code, then buy in WhatsApp. Small orders are one tap (up to the daily limit);
   bigger ones, or a new number, need the PIN in a secure WhatsApp form. */
async function whatsappFlow() {
  let s;
  try { s = await api('/me/whatsapp'); } catch (err) { return toast(err.message, 'error'); }
  const naira = v => '₦' + Number(v).toLocaleString('en-NG');
  if (!s.linked) {
    const box = openModal(`<div class="card-head"><h3><i class="fa-brands fa-whatsapp" style="color:#25D366"></i> WhatsApp</h3></div>
      <p class="muted" style="font-size:.92rem">Check your balance, see your account number and buy data or airtime by chatting with us on WhatsApp, without opening the app.</p>
      <ul class="muted" style="font-size:.88rem;padding-left:1.1rem;margin:.6rem 0 1rem">
        <li>Up to ${naira(s.maxLimit)} a day: just tap <strong>Confirm</strong>.</li>
        <li>More than that, or a new number: your PIN, in a secure WhatsApp form.</li>
        <li>Only the WhatsApp number you link can use your wallet.</li>
      </ul>
      ${!s.buying ? '<div class="notice">Buying in WhatsApp is paused right now; balance and account number still work.</div>' : ''}
      <div id="waCode"></div>
      <button class="btn btn-primary btn-lg btn-block" id="waLink" type="button"><i class="fa-brands fa-whatsapp"></i> Link my WhatsApp</button>`);
    $('#waLink', box).addEventListener('click', async e => {
      const btn = e.currentTarget; setBusy(btn, true, 'Getting code…');
      try {
        const r = await api('/me/whatsapp/link', { method: 'POST', body: {} });
        $('#waCode', box).innerHTML = `<div class="notice" style="text-align:center">Send this message to us on WhatsApp (valid ${r.expiresIn} minutes):<br><code class="mono" style="font-weight:800;font-size:1.15rem">${esc(r.message)}</code></div>`;
        if (r.url) {
          btn.outerHTML = `<a class="btn btn-primary btn-lg btn-block" href="${esc(r.url)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Open WhatsApp and send</a>
            <button class="btn btn-soft btn-block" type="button" id="waDone" style="margin-top:.5rem">I’ve sent it</button>`;
          $('#waDone', box).addEventListener('click', () => whatsappFlow());
        } else setBusy(btn, false);
      } catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
    });
    return;
  }
  const box = openModal(`<div class="card-head"><h3><i class="fa-brands fa-whatsapp" style="color:#25D366"></i> WhatsApp</h3></div>
    <p class="muted" style="font-size:.92rem">Linked to <strong class="mono">${esc(s.wa)}</strong>. Send <strong>menu</strong> to us on WhatsApp to start${s.number ? ` (<a href="https://wa.me/${esc(s.number)}?text=menu" target="_blank" rel="noopener">open chat</a>)` : ''}.</p>
    ${!s.buying ? '<div class="notice">Buying in WhatsApp is paused for everyone right now.</div>' : ''}
    <div class="settings-row"><div class="sr-txt"><strong>Buy in WhatsApp</strong><small>Off: WhatsApp can only show your balance and account number.</small></div><label class="switch"><input type="checkbox" id="waBuyOn" ${s.buyOn ? 'checked' : ''}><span></span></label></div>
    <form class="settings-row" id="waLimitForm" novalidate><div class="sr-txt"><strong>Daily limit without PIN</strong><small>Up to ${naira(s.maxLimit)}. 0 = always ask for the PIN.</small></div>
      <div style="display:flex;gap:.4rem;align-items:center;flex-shrink:0"><span class="faint">₦</span><input class="input mono" name="dailyLimit" inputmode="numeric" data-digits maxlength="5" value="${esc(String(s.dailyLimit))}" style="width:5.4rem;height:38px" aria-label="Daily limit in naira"><button class="btn btn-soft btn-sm" type="submit">Save</button></div></form>
    <button class="btn btn-block" type="button" id="waUnlink" style="margin-top:1rem;color:var(--danger)"><i class="fa-solid fa-link-slash"></i> Unlink WhatsApp</button>`);
  $('#waBuyOn', box).addEventListener('change', async e => {
    const on = e.target.checked;
    try { await api('/me/whatsapp', { method: 'PATCH', body: { buyOn: on } }); toast(on ? 'Buying in WhatsApp is on.' : 'Buying in WhatsApp is off.'); }
    catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
  });
  $('#waLimitForm', box).addEventListener('submit', async e => {
    e.preventDefault();
    const v = Number(e.target.elements.dailyLimit.value || 0);
    try { await api('/me/whatsapp', { method: 'PATCH', body: { dailyLimit: v } }); toast(`Daily limit set to ${naira(v)}.`); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#waUnlink', box).addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Unlink WhatsApp?', message: 'That WhatsApp number will no longer see your wallet or buy for you.', okText: 'Unlink', danger: true }))) return;
    try { await api('/me/whatsapp', { method: 'DELETE' }); toast('WhatsApp unlinked.'); closeModal(); }
    catch (err) { toast(err.message, 'error'); }
  });
}
// Settings › Connect Telegram: connect the customer bot with a one-time link, then switches for buying, sending and alerts.
async function telegramFlow() {
  let s;
  try { s = await api('/me/telegram'); } catch (err) { return toast(err.message, 'error'); }
  const head = `<div class="card-head"><h3><i class="fa-brands fa-telegram" style="color:#229ED9"></i> ${s.linked ? 'Your Telegram is connected' : 'Connect your Telegram account'}</h3></div>`;
  if (!s.linked) {
    const box = openModal(`${head}
      <p class="muted" style="font-size:.92rem">Use your wallet by chatting with our Telegram bot${s.bot ? ` (<strong>@${esc(s.bot)}</strong>)` : ''}, without opening the app.</p>
      <ul class="muted" style="font-size:.88rem;padding-left:1.1rem;margin:.6rem 0 1rem">
        <li>Balance, your account number and history.</li>
        <li>Buy data, airtime, electricity, cable, exam PINs, recharge cards and betting.</li>
        <li>Send money, request money and send money by link (up to ${fmt(s.sendDaily)} a day from Telegram).</li>
        <li>Your alerts, with Pay and Decline buttons for money requests.</li>
        <li>Every payment needs your PIN on a secure ${esc(CFG.brand)} page. Never type your PIN in the chat.</li>
      </ul>
      <button class="btn btn-primary btn-lg btn-block" id="tgLink" type="button"><i class="fa-brands fa-telegram"></i> Connect Telegram</button>
      <p class="faint" style="font-size:.8rem;text-align:center;margin-top:.6rem">The link works once, for 15 minutes. Tap <strong>Start</strong> in Telegram.</p>`);
    $('#tgLink', box).addEventListener('click', async e => {
      const btn = e.currentTarget; setBusy(btn, true, 'Getting link…');
      let r;
      try { r = await api('/me/telegram/link', { method: 'POST', body: {} }); } catch (err) { setBusy(btn, false); return toast(err.message, 'error'); }
      // Open the Telegram app directly. A new tab with t.me would be left behind as a blank white page on phones.
      const openTg = () => { location.href = r.app || r.url; };
      openTg();
      btn.outerHTML = `<button class="btn btn-primary btn-lg btn-block" type="button" id="tgOpen"><i class="fa-brands fa-telegram"></i> Open Telegram and tap Start</button>
        <p class="muted" id="tgWait" style="text-align:center;font-size:.88rem;margin-top:.6rem"><i class="fa-solid fa-spinner fa-spin"></i> Waiting for Telegram…</p>
        <p class="faint" style="text-align:center;font-size:.8rem">Telegram didn’t open? <a href="${esc(r.url)}" target="_blank" rel="noopener">Use this link</a> (or install Telegram first).</p>`;
      $('#tgOpen', box).addEventListener('click', openTg);
      const until = Date.now() + r.expiresIn * 60_000;
      let timer = null, done = false;
      const poll = async () => {
        clearTimeout(timer);
        if (done || !box.isConnected) return document.removeEventListener('visibilitychange', onBack);
        if (Date.now() > until) { const w = $('#tgWait', box); if (w) w.textContent = 'The link expired. Close this and tap Connect Telegram again.'; return; }
        try { const st = await api('/me/telegram'); if (st.linked && !done) { done = true; if (me) me.telegram = true; $('#tgCard')?.remove(); document.removeEventListener('visibilitychange', onBack); toast('Telegram connected.'); closeModal(); return telegramFlow(); } } catch { /* try again */ }
        timer = setTimeout(poll, 3000);
      };
      const onBack = () => { if (document.visibilityState === 'visible') poll(); }; // check at once when they come back from Telegram
      document.addEventListener('visibilitychange', onBack);
      timer = setTimeout(poll, 3000);
    });
    return;
  }
  const sw = (id, title, sub, on) => `<div class="settings-row"><div class="sr-txt"><strong>${title}</strong><small>${sub}</small></div><label class="switch"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><span></span></label></div>`;
  const box = openModal(`${head}
    <p class="muted" style="font-size:.92rem">Connected to <strong>${esc(s.name)}</strong>.${s.bot ? ` <a href="https://t.me/${esc(s.bot)}" target="_blank" rel="noopener">Open the chat</a>` : ''}</p>
    ${sw('tgBuyOn', 'Buy in Telegram', 'Data, airtime, bills and more. Each payment needs your PIN.', s.buyOn)}
    ${sw('tgSendOn', 'Send money in Telegram', `Transfers, request payments and money links, up to ${fmt(s.sendDaily)} a day.`, s.sendOn)}
    ${sw('tgAlertsOn', 'Alerts in Telegram', 'Your notifications, also sent to the chat.', s.alertsOn)}
    <button class="btn btn-block" type="button" id="tgUnlink" style="margin-top:1rem;color:var(--danger)"><i class="fa-solid fa-link-slash"></i> Disconnect Telegram</button>`);
  for (const [id, key, label] of [['tgBuyOn', 'buyOn', 'Buying'], ['tgSendOn', 'sendOn', 'Sending money'], ['tgAlertsOn', 'alertsOn', 'Alerts']]) {
    $('#' + id, box).addEventListener('change', async e => {
      const on = e.target.checked;
      try { await api('/me/telegram', { method: 'POST', body: { [key]: on } }); toast(`${label} in Telegram is ${on ? 'on' : 'off'}.`); }
      catch (err) { e.target.checked = !on; toast(err.message, 'error'); }
    });
  }
  $('#tgUnlink', box).addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Disconnect Telegram?', message: 'That Telegram account will no longer see your wallet, buy or send for you.', okText: 'Disconnect', danger: true }))) return;
    try { await api('/me/telegram', { method: 'DELETE' }); if (me) me.telegram = false; toast('Telegram disconnected.'); closeModal(); }
    catch (err) { toast(err.message, 'error'); }
  });
}
async function confirmEmailFlow() {
  let v;
  try { const r = await api('/auth/email/confirm/send', { method: 'POST', body: {} }); if (r.already) { me.emailConfirmed = true; toast('Your email is already confirmed.'); return render(); } v = r.verification; }
  catch (err) { if (!err.data?.wait) return toast(err.message, 'error'); v = { email: me.email }; toast(err.message, 'info'); }
  const box = openModal(`<div class="card-head"><h3><i class="fa-regular fa-envelope"></i> Confirm your email</h3></div>
    <p class="muted" style="font-size:.9rem">Enter the 6-digit code we sent to <strong>${esc(v.email)}</strong>. Check spam too. You can also tap the button in that email.</p>
    ${v.devCode ? `<div class="notice"><strong>Demo mode:</strong> your code is <code class="mono" style="font-weight:800">${esc(v.devCode)}</code></div>` : ''}
    <form id="ceForm" novalidate><div class="field"><input class="pin-input code-input" name="code" type="text" inputmode="numeric" maxlength="6" data-digits autocomplete="one-time-code" aria-label="6-digit code"><div class="err" style="text-align:center"></div></div>
    <button class="btn btn-primary btn-lg btn-block" type="submit">Confirm email</button></form>
    <p class="auth-alt" style="margin-top:.6rem">Didn’t get it? <button class="link-btn" id="ceResend">Send a new code</button></p>`);
  const form = $('#ceForm', box), input = form.elements.code;
  input.focus();
  input.addEventListener('input', () => { if (input.value.length === 6) form.requestSubmit(); });
  $('#ceResend', box).addEventListener('click', async () => {
    try { const r = await api('/auth/email/confirm/send', { method: 'POST', body: {} }); toast(`New code sent to ${r.verification?.email || me.email}.`, 'info'); }
    catch (err) { toast(err.message, 'error'); }
  });
  let busy = false;
  form.addEventListener('submit', async e => {
    e.preventDefault(); if (busy) return; clearErrors(form);
    if (!/^\d{6}$/.test(input.value)) return fieldError(form, 'code', 'Enter the 6-digit code.');
    busy = true; const btn = form.querySelector('[type=submit]'); setBusy(btn, true, 'Confirming…');
    try {
      const r = await api('/auth/email/confirm', { method: 'POST', body: { code: input.value } });
      me = r.user; closeModal(); toast('Email confirmed. Receipts and refunds will come to your email now.'); render();
    } catch (err) { busy = false; setBusy(btn, false); input.value = ''; input.focus(); showFormError(form, err); }
  });
}
/** Where a code went, for messages: "0803•••4567 by SMS" or the email address. */
const codeDest = v => (v?.via === 'sms' ? `${v.phone || 'your phone'} by SMS` : v?.email || 'your email');
function verifyNotice(v) {
  if (v?.devCode) return `<div class="notice"><strong>Demo mode:</strong> no ${v.via === 'sms' ? 'SMS' : 'email'} service is set up yet, so here’s your code: <code class="mono" style="font-weight:800;font-size:1.05rem">${esc(v.devCode)}</code><br><span class="faint">It’s also printed in the server terminal.</span></div>`;
  if (!v || v.resumed) return `<div class="notice">Tap <strong>resend code</strong> below if you need a fresh code${v?.via === 'sms' ? ' by SMS' : ' by email'}.</div>`;
  return '';
}

/* =====================================================================
   STORE STATUS (announcement, maintenance, paused services)
   ===================================================================== */
function applyStoreStatus() {
  const maint = !!CFG.maintenance;
  const msg = maint ? '🛠️ We’re doing quick maintenance. Purchases are paused for a few minutes.' : CFG.announcement;
  // Visitors can hide an announcement; it stays hidden until a different one is published. Maintenance can't be hidden.
  const hidden = !maint && msg && pref.get('annHidden', '') === msg;
  for (const id of ['siteAnnounce', 'appAnnounce']) {
    const el = $('#' + id); if (!el) continue;
    el.hidden = !msg || hidden;
    el.innerHTML = msg ? `<span>${esc(msg)}</span>${maint ? '' : '<button type="button" class="ann-x" data-ann-hide aria-label="Hide announcement"><i class="fa-solid fa-xmark"></i></button>'}` : '';
    el.classList.toggle('warn', maint);
  }
  aiSync();
}
document.addEventListener('click', e => {
  if (!e.target.closest('[data-ann-hide]')) return;
  pref.set('annHidden', CFG.announcement);
  applyStoreStatus();
});

/* =====================================================================
   AI ASSISTANT (chat widget)
   ===================================================================== */
const AI = { open: false, busy: false, key: null, msgs: [], built: false };
const aiStoreKey = () => `mt-ai-${me?.id || 'guest'}`;
function aiLoad() {
  AI.key = aiStoreKey();
  try { AI.msgs = JSON.parse(sessionStorage.getItem(AI.key) || '[]').filter(m => m && typeof m.content === 'string'); } catch { AI.msgs = []; }
}
function aiSave() { try { sessionStorage.setItem(AI.key, JSON.stringify(AI.msgs.slice(-30))); } catch { /* private mode */ } }

/** Shows or hides the assistant for the current page and account; reloads history when the account changes. */
function aiSync() {
  const fab = $('#aiFab'); if (!fab) return;
  const view = document.body.dataset.view;
  const on = !!CFG?.assistant && view !== 'authView' && !!view;
  fab.hidden = !on || AI.open;
  if (!on && AI.open) aiToggle(false);
  if (AI.key !== aiStoreKey()) { aiLoad(); if (AI.built) aiRender(); }
}

/** Minimal, safe formatting: escape everything, then allow **bold**, lists, and links to app pages or WhatsApp. */
function aiFormat(text) {
  const inline = s => esc(s)
    .replace(/\[([^\]\n]{1,80})\]\((#[a-z0-9/?=&._-]*|https:\/\/wa\.me\/\d{6,15})\)/gi, (_, label, href) => href.startsWith('#')
      ? `<a href="${href}" class="ai-link" data-ai-nav>${label}</a>`
      : `<a href="${href}" class="ai-link" target="_blank" rel="noopener">${label}</a>`)
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  const out = []; let list = null;
  for (const raw of String(text).split('\n')) {
    const line = raw.trimEnd();
    const m = /^\s*(?:[-*•]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (m) {
      const type = m[1] ? 'ol' : 'ul';
      if (!list || list.type !== type) { if (list) out.push(`</${list.type}>`); list = { type }; out.push(`<${type}>`); }
      out.push(`<li>${inline(m[2])}</li>`);
      continue;
    }
    if (list) { out.push(`</${list.type}>`); list = null; }
    out.push(line.trim() ? `<p>${inline(line)}</p>` : '');
  }
  if (list) out.push(`</${list.type}>`);
  return out.join('');
}

$('#aiFab')?.addEventListener('click', () => aiToggle(true));

/* Help button in the app's top bar (phones and tablets use it instead of the floating buttons, which covered the page). */
$('#helpBtn')?.addEventListener('click', () => {
  const s = CFG.support || {};
  const tel = String(s.phone || '').replace(/[^\d+]/g, '');
  const row = (icon, c, title, sub, attrs) => `<${attrs.startsWith('href') ? 'a' : 'button'} class="help-opt" ${attrs} style="--c:${c}"><i class="${icon}"></i><span><strong>${esc(title)}</strong><small>${esc(sub)}</small></span><i class="fa-solid fa-chevron-right go"></i></${attrs.startsWith('href') ? 'a' : 'button'}>`;
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-headset"></i></span><div><h3>How can we help?</h3><p>We usually reply within minutes.</p></div></div>
    <div class="help-opts">
      ${CFG.assistant ? row('fa-solid fa-comment-dots', '#4F2BD9', 'Ask our assistant', 'Instant answers, any time', 'type="button" id="helpAi"') : ''}
      ${row('fa-solid fa-ticket', '#D97706', 'Report a problem', 'Open a support request about an order', 'type="button" data-go="app/support" data-close')}
      ${row('fa-solid fa-book-open', '#475569', 'Help articles', 'How to buy, fund, withdraw and more', 'href="/help" data-close')}
      ${s.whatsapp ? row('fa-brands fa-whatsapp', '#16A34A', 'Chat on WhatsApp', 'Fastest for failed orders and payments', `href="https://wa.me/${encodeURIComponent(s.whatsapp)}" target="_blank" rel="noopener" data-close`) : ''}
      ${tel ? row('fa-solid fa-phone', '#2563EB', 'Call us', s.phone, `href="tel:${esc(tel)}" data-close`) : ''}
      ${s.phone2 ? row('fa-solid fa-phone', '#2563EB', 'Call us (second line)', s.phone2, `href="tel:${esc(String(s.phone2).replace(/[^\d+]/g, ''))}" data-close`) : ''}
    </div>
    ${followLinks('Follow us for deals and updates')}`);
  $('#helpAi', box)?.addEventListener('click', () => { closeModal(); aiToggle(true); });
});

/* On the public pages the floating help buttons slide away while you scroll down, and come back when you scroll up. */
{
  let lastY = window.scrollY, ticking = false;
  window.addEventListener('scroll', () => {
    if (ticking) return; ticking = true;
    requestAnimationFrame(() => {
      const y = window.scrollY, d = y - lastY;
      if (Math.abs(d) > 6) { document.body.classList.toggle('fab-away', d > 0 && y > 120); lastY = y; }
      ticking = false;
    });
  }, { passive: true });
}
document.addEventListener('keydown', e => { if (e.key === 'Escape' && AI.open && !document.body.classList.contains('modal-open')) aiToggle(false); });

function aiSuggestions() {
  return me
    ? ['What’s my wallet balance?', 'Why is my order pending?', 'How do I fund my wallet?', 'How does selling airtime work?']
    : ['What can I buy here?', 'How much is MTN 1GB?', 'How do I create an account?', 'How does selling airtime work?'];
}

function aiBuild() {
  const panel = $('#aiPanel');
  panel.innerHTML = `
    <div class="ai-head"><span class="ai-avatar"><i class="fa-solid fa-comment-dots"></i></span>
      <div class="ai-title"><strong>Master VTU Assistant</strong><small><span class="ai-dot"></span>AI · replies in seconds</small></div>
      <button class="icon-btn sm" id="aiNew" title="Start a new chat" aria-label="Start a new chat"><i class="fa-solid fa-rotate-right"></i></button>
      <button class="icon-btn sm" id="aiClose" aria-label="Close assistant"><i class="fa-solid fa-xmark"></i></button></div>
    <div class="ai-msgs" id="aiMsgs" aria-live="polite" data-no-i18n></div>
    <form class="ai-form" id="aiForm" autocomplete="off">
      <textarea id="aiInput" rows="1" maxlength="1000" placeholder="Ask me anything…" aria-label="Message"></textarea>
      <button class="ai-send" type="submit" aria-label="Send"><i class="fa-solid fa-paper-plane"></i></button>
    </form>
    <div class="ai-foot">AI can make mistakes. Never share your PIN or password. <a href="#" id="aiHuman" target="_blank" rel="noopener">Talk to a person</a></div>`;
  AI.built = true;
  const input = $('#aiInput');
  const grow = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; };
  input.addEventListener('input', grow);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#aiForm').requestSubmit(); } });
  $('#aiForm').addEventListener('submit', e => { e.preventDefault(); const t = input.value.trim(); if (!t || AI.busy) return; input.value = ''; grow(); aiSend(t); });
  $('#aiClose').addEventListener('click', () => aiToggle(false));
  $('#aiNew').addEventListener('click', () => { if (AI.busy) return; AI.msgs = []; aiSave(); aiRender(); input.focus(); });
  $('#aiMsgs').addEventListener('click', e => {
    const chip = e.target.closest('[data-ai-q]'); if (chip) { aiSend(chip.dataset.aiQ); return; }
    if (e.target.closest('[data-ai-retry]')) { aiSend(null); return; }
    if (e.target.closest('[data-ai-nav]') && window.matchMedia('(max-width: 600px)').matches) aiToggle(false);
  });
}

function aiRender() {
  const box = $('#aiMsgs'); if (!box) return;
  $('#aiHuman').href = `https://wa.me/${encodeURIComponent(CFG.support.whatsapp)}`;
  const hello = `<div class="ai-msg bot"><p>Hi${me ? ' ' + esc(firstName(me.name)) : ''}! 👋 I’m the Master VTU assistant. I can explain prices, guide you through buying data, airtime, bills and exam PINs, selling airtime${me ? ', and check your balance and recent orders' : ''}.</p><p>What do you need help with?</p></div>`;
  box.innerHTML = hello + (AI.msgs.length
    ? AI.msgs.map((m, i) => `<div class="ai-msg ${m.role === 'user' ? 'me' : 'bot'}${m.error ? ' ai-err' : ''}">${m.role === 'user' ? `<p>${esc(m.content)}</p>` : aiFormat(m.content)}${m.error && i === AI.msgs.length - 1 ? '<button type="button" class="ai-retry" data-ai-retry><i class="fa-solid fa-rotate-right"></i> Try again</button>' : ''}</div>`).join('')
    : `<div class="ai-chips">${aiSuggestions().map(q => `<button type="button" class="chip" data-ai-q="${esc(q)}">${esc(q)}</button>`).join('')}</div>`);
  box.scrollTop = box.scrollHeight;
}

function aiToggle(open = !AI.open) {
  const panel = $('#aiPanel');
  if (open && !AI.built) { aiBuild(); }
  AI.open = open;
  panel.hidden = !open;
  document.body.classList.toggle('ai-open', open);
  $('#aiFab').hidden = open || !CFG?.assistant;
  if (open) { if (AI.key !== aiStoreKey()) aiLoad(); aiRender(); setTimeout(() => $('#aiInput')?.focus(), 50); }
  aiFitViewport();
}
/** Phones: keep the chat (and its Send button) inside the part of the screen the keyboard leaves visible. */
function aiFitViewport() {
  const vv = window.visualViewport, panel = $('#aiPanel');
  if (!vv || !panel) return;
  if (!AI.fitBound) {
    AI.fitBound = true;
    const fit = () => {
      if (!AI.open) return;
      panel.style.setProperty('--ai-vh', vv.height + 'px');
      panel.style.setProperty('--ai-top', vv.offsetTop + 'px');
      const m = $('#aiMsgs'); if (m) m.scrollTop = m.scrollHeight;
    };
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    AI.fit = fit;
  }
  AI.fit();
}

/** text = null: "Try again" (answer the messages already sent, after the last failed reply). */
async function aiSend(text) {
  if (AI.busy) return;
  AI.busy = true;
  // A failed reply stays on screen (so the customer sees what happened) but is never sent to the AI.
  if (text === null) { while (AI.msgs.at(-1)?.error) AI.msgs.pop(); }
  else AI.msgs.push({ role: 'user', content: text.slice(0, 1000) });
  aiRender();
  const box = $('#aiMsgs');
  const bubble = document.createElement('div');
  bubble.className = 'ai-msg bot';
  bubble.innerHTML = '<span class="ai-typing"><i></i><i></i><i></i></span>';
  box.appendChild(bubble); box.scrollTop = box.scrollHeight;
  $('#aiForm .ai-send').disabled = true;
  let reply = '', failed = null;
  try {
    const res = await fetch('/api/assistant/chat', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'X-MT-Client': 'web', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: AI.msgs.filter(m => !m.error).map(({ role, content }) => ({ role, content })) }),
    });
    if (!res.ok || !res.body) {
      let data = null; try { data = await res.json(); } catch { /* not JSON */ }
      throw new Error(data?.error || 'The assistant isn’t available right now.');
    }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.text) { reply += ev.text; bubble.innerHTML = aiFormat(reply); box.scrollTop = box.scrollHeight; }
        if (ev.error) failed = ev.error;
      }
    }
    if (!reply && !failed) failed = 'No reply came back. Please try again.';
  } catch (err) {
    failed = err instanceof TypeError ? networkError('/assistant/chat', 'GET').message.replace('couldn’t load this', 'couldn’t get a reply') : err.message;
  }
  if (reply) AI.msgs.push({ role: 'assistant', content: reply });
  if (failed && !reply) AI.msgs.push({ role: 'assistant', content: failed, error: true });
  aiSave();
  AI.busy = false;
  aiRender();
  const send = $('#aiForm .ai-send'); if (send) send.disabled = false;
}
/** Who the loaded prices are for: agents see agent prices, so reload the catalogue when this changes. */
const pricingKey = () => (me ? me.id + ':' + (me.tier || 'customer') : 'guest');
async function refreshConfig() {
  try { const key = pricingKey(); const b = await api('/bootstrap'); CFG = b.config; CAT = b.catalog; CFG._for = key; applyStoreStatus(); startStoreBrand(); } catch { /* keep current */ }
}
/** Invest & Earn links: shown while new plans are open, and to anyone with a plan still running. */
const showSavings = () => !!(CFG.savings?.enabled || me?.investing);
const serviceOff = k => CFG.services?.[k] === false || (CFG.maintenance && me?.role !== 'admin');
/* =====================================================================
   AGENTS' STORES
   On a store's address (CFG.site) the app shows the store's own name, logo and colour, only the store's services and
   none of your extras. On your main site, agents open and run their store from "My Store" (#app/store).
   ===================================================================== */
const STORE_PAGES = ['', 'services', 'data', 'airtime', 'electricity', 'cable', 'exam', 'internet', 'fund', 'history', 'profile', 'support', 'about'];
let storeBrandOn = false;
/** On a store: its name instead of ours everywhere on the page (text added later too), and its logo. */
function startStoreBrand() {
  const s = STORE();
  if (!s) return;
  document.body.classList.add('is-store');
  $$('.brand-name').forEach(el => { el.innerHTML = brandHTML(); });
  $$('.brand-mark').forEach(el => { el.innerHTML = s.logo ? `<img src="${esc(s.logo)}" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:inherit">` : `<span style="font-weight:800">${esc((s.name.match(/\p{L}|\d/u) || ['S'])[0].toUpperCase())}</span>`; el.style.background = s.logo ? 'transparent' : 'var(--brand)'; });
  if (storeBrandOn) return;
  storeBrandOn = true;
  const fix = n => { if (n.nodeValue && n.nodeValue.includes('Master VTU')) n.nodeValue = n.nodeValue.replace(/Master VTU/g, s.name); };
  const walk = root => {
    if (!root) return;
    if (root.nodeType === 3) return fix(root);
    if (root.nodeType !== 1) return;
    for (const a of ['aria-label', 'title', 'placeholder', 'alt']) { const v = root.getAttribute?.(a); if (v && v.includes('Master VTU')) root.setAttribute(a, v.replace(/Master VTU/g, s.name)); }
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) fix(n);
    root.querySelectorAll?.('[aria-label*="Master VTU"],[title*="Master VTU"],[placeholder*="Master VTU"],[alt*="Master VTU"]').forEach(el => { for (const a of ['aria-label', 'title', 'placeholder', 'alt']) { const v = el.getAttribute(a); if (v) el.setAttribute(a, v.replace(/Master VTU/g, s.name)); } });
  };
  walk(document.body);
  new MutationObserver(list => { for (const m of list) { if (m.type === 'characterData') fix(m.target); else m.addedNodes.forEach(walk); } })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  const t = Object.getOwnPropertyDescriptor(Document.prototype, 'title');
  if (t?.set) Object.defineProperty(document, 'title', { configurable: true, get: () => t.get.call(document), set: v => t.set.call(document, String(v).replace(/Master VTU/g, s.name)) });
  document.title = document.title;
}
const waLink = n => `https://wa.me/${encodeURIComponent(String(n || '').replace(/\D/g, ''))}`;
/** A store's home page for visitors. */
function pageStoreHome() {
  const s = STORE();
  const svcs = shownServices();
  const best = NET_KEYS.map(n => ({ net: n, plan: cheapestPerGB(CAT.plans.filter(p => p.network === n)) })).filter(x => x.plan);
  $('#siteMain').innerHTML = `
    <section class="store-hero">
      <div class="container">
        ${s.paused ? `<div class="banner" style="margin-bottom:1rem"><span class="b-ic"><i class="fa-solid fa-circle-pause"></i></span><div class="b-txt"><strong>${esc(s.paused)}</strong>Please check back soon.</div></div>` : ''}
        <span class="store-logo">${s.logo ? `<img src="${esc(s.logo)}" alt="">` : esc((s.name.match(/\p{L}|\d/u) || ['S'])[0].toUpperCase())}</span>
        <h1>${esc(s.name)}</h1>
        <p class="store-tag">${esc(s.tagline || 'Cheap data, airtime and bill payments, delivered instantly.')}</p>
        <div class="store-cta">${me ? '<button class="btn btn-primary btn-lg" data-go="app">Open my wallet <i class="fa-solid fa-arrow-right"></i></button>'
    : '<button class="btn btn-primary btn-lg" data-go="signup">Create free account</button><button class="btn btn-outline btn-lg" data-go="login">Log in</button>'}</div>
      </div>
    </section>
    <section class="container store-sec">
      <h2>What you can buy</h2>
      <div class="svc-grid">${svcs.map(k => `<button class="svc-card" data-start="${SVC[k].route}" style="--c:${SVC[k].color}"><span class="s-ic"><i class="fa-solid ${SVC[k].icon}"></i></span><h3>${esc(SVC[k].label)}</h3><span class="go">Buy now <i class="fa-solid fa-arrow-right"></i></span></button>`).join('')}</div>
    </section>
    ${best.length ? `<section class="container store-sec"><h2>Data from</h2><div class="store-prices">${best.map(b => `<button class="card pad store-price" data-start="app/data?net=${encodeURIComponent(b.net)}">${netLogo(b.net)}<span><strong>${esc(b.net)}</strong><small>${esc(planName(b.plan))} · ${esc(b.plan.validity || '')}</small></span><b class="mono">${fmt(b.plan.price)}</b></button>`).join('')}</div></section>` : ''}
    <section class="container store-sec store-contact">
      <h2>Need help?</h2>
      <div class="store-cta">${s.whatsapp ? `<a class="btn btn-outline" href="${esc(waLink(s.whatsapp))}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> WhatsApp</a>` : ''}${s.email ? `<a class="btn btn-outline" href="mailto:${esc(s.email)}"><i class="fa-solid fa-envelope"></i> Email</a>` : ''}</div>
    </section>`;
  $$('#siteMain [data-start]').forEach(b => b.addEventListener('click', () => startOrder(b.dataset.start)));
}
/** A store customer's dashboard: wallet, the store's services and recent orders. */
async function pageStoreDashboard(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const d = await api('/dashboard');
  if (isStale()) return;
  me = d.user; refreshChrome();
  const hidden = pref.get('hideBal', false);
  const s = STORE();
  $('#appMain').innerHTML = `
    ${needPinBanner()}
    ${s.paused ? `<div class="banner"><span class="b-ic"><i class="fa-solid fa-circle-pause"></i></span><div class="b-txt"><strong>${esc(s.paused)}</strong>You can’t add money for now.</div></div>` : ''}
    <div class="hello"><h1 title="${esc(me.name)}">Hello <span>${esc(firstName(me.name))}</span>!</h1><p>What would you like to pay for today?</p></div>
    <div class="wstack" style="max-width:520px">
      <div class="wallet wcard">
        <div class="w-lbl">Balance <button id="eyeBtn" aria-label="${hidden ? 'Show' : 'Hide'} balance"><i class="fa-solid ${hidden ? 'fa-eye-slash' : 'fa-eye'}"></i></button></div>
        <div class="w-amt">${hidden ? '₦ ••••••' : fmt2(me.wallet)}</div>
        <div class="w-who"><strong>${esc(me.name)}</strong></div>
      </div>
      <button class="wfund" data-go="app/fund"><span><i class="fa-solid fa-plus"></i></span>Fund wallet</button>
    </div>
    <div class="card quick-card" style="margin-top:1.1rem"><div class="card-head"><h3>Services</h3></div>
      <div class="quick">${shownServices().map(k => `<button class="q-tile ${serviceOff(k) ? 'off' : ''}" data-go="${SVC[k].route}" style="--c:${SVC[k].color}"><i class="fa-solid ${SVC[k].icon}"></i>${esc(SVC[k].label)}</button>`).join('')}</div></div>
    <div class="card" style="margin-top:1.1rem"><div class="card-head pad" style="padding-bottom:0"><h3>Recent</h3><button class="btn btn-ghost btn-sm" data-go="app/history">See all</button></div>
      <div class="txn-list">${d.recent.length ? d.recent.slice(0, 6).map(t => txnRow(t)).join('') : emptyState('fa-receipt', 'No orders yet', 'Your purchases will show here.')}</div></div>`;
  $('#eyeBtn')?.addEventListener('click', () => { pref.set('hideBal', !hidden); refreshChrome(); pageStoreDashboard(_params, isStale); });
}

/* ---------- My Store (an agent's own store) ---------- */
const STORE_MARKUP_LABELS = [['data', 'Data'], ['airtime', 'Airtime'], ['cable', 'Cable TV'], ['exam', 'Exam PINs'], ['internet', 'Internet (Smile)']];
const storeStatusPill = s => ({ active: '<span class="pill success">Open</span>', pending: '<span class="pill warn">Waiting for approval</span>', suspended: '<span class="pill danger">Paused</span>', closed: '<span class="pill neutral">Closed</span>' }[s.status] || '');
/** Shrinks a chosen logo to a 256 px square (small enough to upload). */
function storeLogoFile(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(png|jpeg|webp)$/.test(file.type)) return reject(new Error('Choose a PNG, JPG or WebP picture.'));
    const reader = new FileReader(), img = new Image();
    img.onload = () => {
      const side = Math.min(img.naturalWidth, img.naturalHeight), size = 256;
      const c = document.createElement('canvas'); c.width = c.height = size;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, size, size);
      let out = c.toDataURL('image/png');
      if (out.length > 90_000) { let q = 0.9; out = c.toDataURL('image/jpeg', q); while (out.length > 90_000 && q > 0.4) { q -= 0.1; out = c.toDataURL('image/jpeg', q); } }
      resolve(out);
    };
    img.onerror = () => reject(new Error('That file couldn’t be opened as a picture.'));
    reader.onload = () => { img.src = reader.result; };
    reader.readAsDataURL(file);
  });
}
async function pageMyStore(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const r = await api('/store');
  if (isStale()) return;
  const head = `<div class="page-head"><div><h1>Own a VTU website</h1><p>Your own data and airtime website, with your name, logo and prices.</p></div></div>`;
  if (!r.enabled) {
    $('#appMain').innerHTML = head + `<div class="banner"><span class="b-ic"><i class="fa-solid fa-hourglass-half"></i></span><div class="b-txt"><strong>Coming soon</strong>Opening your own VTU website isn’t available yet. Here’s how it will work: we’ll tell you as soon as it opens.</div></div>` + storeIntro(r);
    storePreviewLive(null); return;
  }
  if (!r.site) return storeSetup(r, head);
  const s = r.site, st = r.stats;
  const tab = ['overview', 'look', 'prices', 'customers', 'sales', 'domain'].includes(params.get('tab')) ? params.get('tab') : 'overview';
  const tabs = [['overview', 'Overview'], ['look', 'Name & look'], ['prices', 'Prices'], ['customers', 'Customers'], ['sales', 'Sales'], ['domain', 'Domain']];
  const feeDue = s.paidUntil && Date.parse(s.paidUntil) < Date.now() + 5 * 86_400_000;
  $('#appMain').innerHTML = `${head}
    <div class="card pad store-top">
      <span class="store-logo sm">${s.logo ? `<img src="${esc(s.logo)}" alt="">` : esc((s.name.match(/\p{L}|\d/u) || ['S'])[0].toUpperCase())}</span>
      <div class="store-top-txt"><h3>${esc(s.name)} ${storeStatusPill(s)}</h3>
        <a href="${esc(s.url)}" target="_blank" rel="noopener" class="mono store-url">${esc(s.url.replace(/^https?:\/\//, ''))}</a></div>
      <div class="store-top-act"><button class="btn btn-sm btn-outline" data-copy="${esc(s.url)}"><i class="fa-regular fa-copy"></i> Copy link</button>
        <a class="btn btn-sm btn-primary" href="https://wa.me/?text=${encodeURIComponent(`Buy cheap data, airtime and pay bills on ${s.name}: ${s.url}`)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Share</a></div>
    </div>
    ${s.status === 'pending' ? '<div class="banner"><span class="b-ic"><i class="fa-solid fa-hourglass-half"></i></span><div class="b-txt"><strong>Waiting for approval</strong>We’re checking your store. You can set your look and prices meanwhile; customers can sign up once it’s approved.</div></div>' : ''}
    ${s.status === 'suspended' ? `<div class="banner"><span class="b-ic"><i class="fa-solid fa-circle-pause"></i></span><div class="b-txt"><strong>Your store is paused</strong>${s.statusNote === 'fee' ? `The monthly fee of ${fmt(s.monthlyFee)} wasn’t paid. Customers can still spend their balance but can’t add money.` : 'Contact support to find out more.'}</div>${s.statusNote === 'fee' ? '<button class="btn btn-sm btn-primary" id="payFee">Pay now</button>' : ''}</div>` : ''}
    ${s.status === 'active' && feeDue ? `<div class="banner"><span class="b-ic"><i class="fa-solid fa-calendar-day"></i></span><div class="b-txt"><strong>Monthly fee due ${esc(new Date(s.paidUntil).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}</strong>${fmt(s.monthlyFee)} is taken from your wallet. Keep enough in it so your store isn’t paused.</div><button class="btn btn-sm btn-outline" id="payFee">Pay now</button></div>` : ''}
    <div class="seg store-tabs" role="tablist">${tabs.map(([k, l]) => `<button type="button" data-go="app/store?tab=${k}" class="${k === tab ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div id="storeBody"></div>`;
  $('#payFee')?.addEventListener('click', async () => {
    const pin = await askPin({ title: 'Pay the monthly fee', sub: `${fmt(s.monthlyFee)} from your wallet`, icon: 'fa-store', button: 'Pay' });
    if (!pin) return;
    try { await api('/store/pay-fee', { method: 'POST', body: { pin } }); toast('Paid. Thank you!'); render(); } catch (err) { toast(err.message, 'error'); }
  });
  const body = $('#storeBody');
  if (tab === 'overview') {
    const tile = (label, v, sub = '') => `<div class="card pad stat-tile"><small class="muted">${label}</small><strong class="mono">${v}</strong>${sub ? `<small class="faint">${sub}</small>` : ''}</div>`;
    body.innerHTML = `<div class="store-stats">
        ${tile('Customers', st.customers.toLocaleString())}
        ${tile('Sales today', fmt(st.today.sales), `${st.today.orders} order${st.today.orders === 1 ? '' : 's'}`)}
        ${tile('Sales (30 days)', fmt(st.month.sales), `${st.month.orders} order${st.month.orders === 1 ? '' : 's'}`)}
        ${tile('Profit (30 days)', fmt(st.earnedMonth))}
        ${tile('Profit on hold', fmt(st.earningsHeld), `Paid into your wallet after ${r.holdHours} hours`)}
        ${tile('Profit paid to you', fmt(st.earningsPaid), 'Withdraw it from your wallet')}
      </div>
      <div class="card pad" style="margin-top:1rem"><h3 style="margin-top:0">How it works</h3>
        <ul class="biz-feats"><li><i class="fa-solid fa-circle-check"></i>Customers sign up on your link and fund their wallet there.</li>
        <li><i class="fa-solid fa-circle-check"></i>They pay your price. You pay your agent price. The difference is your profit, added to your wallet ${r.holdHours} hours after each order.</li>
        <li><i class="fa-solid fa-circle-check"></i>Your customers see only your name and contacts.</li>
        <li><i class="fa-solid fa-circle-check"></i>Monthly fee: ${fmt(s.monthlyFee)}, taken from your wallet${s.paidUntil ? `; paid until ${esc(new Date(s.paidUntil).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }))}` : ''}.</li></ul></div>`;
  } else if (tab === 'look') {
    body.innerHTML = `<form class="card pad" id="lookForm" novalidate>
        <div class="field"><label>Logo</label><div style="display:flex;gap:.8rem;align-items:center;flex-wrap:wrap"><span class="store-logo sm">${s.logo ? `<img src="${esc(s.logo)}" alt="">` : esc((s.name.match(/\p{L}|\d/u) || ['S'])[0].toUpperCase())}</span>
          <label class="btn btn-sm btn-outline"><i class="fa-solid fa-upload"></i> Upload<input type="file" id="logoIn" accept="image/png,image/jpeg,image/webp" hidden></label>
          ${s.logo ? '<button type="button" class="btn btn-sm btn-ghost" id="logoDel">Remove</button>' : ''}</div><div class="hint">Square works best. It’s also the app icon on your customers’ phones.</div></div>
        <div class="field"><label>Store name</label><input class="input" name="name" maxlength="40" value="${esc(s.name)}"><div class="err"></div></div>
        <div class="field"><label>Short description</label><input class="input" name="tagline" maxlength="90" value="${esc(s.tagline)}" placeholder="Cheap data, airtime and bills in Ibadan"><div class="err"></div></div>
        <div class="field"><label>Colour</label><input type="color" name="color" value="${esc(s.color)}" style="width:64px;height:40px;border:0;background:none"><div class="err"></div></div>
        <div class="row2"><div class="field"><label>WhatsApp number</label><input class="input mono" name="whatsapp" inputmode="numeric" maxlength="14" value="${esc(s.whatsapp ? '0' + s.whatsapp.slice(3) : '')}"><div class="err"></div></div>
        <div class="field"><label>Support email</label><input class="input" name="email" type="email" value="${esc(s.email)}"><div class="err"></div></div></div>
        <button class="btn btn-primary" type="submit">Save</button></form>`;
    const f = $('#lookForm');
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try { await api('/store', { method: 'PATCH', body: { name: f.elements.name.value, tagline: f.elements.tagline.value, color: f.elements.color.value, whatsapp: f.elements.whatsapp.value, email: f.elements.email.value } }); toast('Saved.'); render(); }
      catch (err) { showFormError(f, err); } finally { setBusy(btn, false); }
    });
    $('#logoIn').addEventListener('change', async e => {
      try { const logo = await storeLogoFile(e.target.files[0]); await api('/store/logo', { method: 'POST', body: { logo } }); toast('Logo saved.'); render(); }
      catch (err) { toast(err.message, 'error'); }
    });
    $('#logoDel')?.addEventListener('click', async () => { try { await api('/store/logo', { method: 'POST', body: { logo: null } }); render(); } catch (err) { toast(err.message, 'error'); } });
  } else if (tab === 'prices') {
    const m = s.markups || {};
    const ex = CAT.plans.filter(p => p.network === 'MTN' && p.normalPrice).sort((a, b) => a.price - b.price).slice(0, 3);
    body.innerHTML = `<form class="card pad" id="priceForm" novalidate>
        <p class="muted" style="margin-top:0">Your customers pay our normal price plus (or minus) your % below. It never goes below what you pay as an agent, so you never sell at a loss.</p>
        ${STORE_MARKUP_LABELS.map(([k, l]) => `<div class="field"><label>${l}</label><div class="input-wrap"><input class="input mono" name="${k}" inputmode="decimal" value="${esc(m[k] ?? 0)}"><span class="trail" style="padding-right:.8rem">%</span></div><div class="err"></div></div>`).join('')}
        <div class="field"><label>Extra electricity charge</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="electricityFee" inputmode="numeric" value="${esc(m.electricityFee ?? 0)}"></div><div class="hint">Added to the service charge on every token (₦0 to ₦1,000).</div><div class="err"></div></div>
        <div id="priceEx"></div>
        <button class="btn btn-primary" type="submit">Save prices</button></form>`;
    const f = $('#priceForm');
    const preview = () => {
      const pct = Math.min(r.maxMarkup, Math.max(-100, Number(f.elements.data.value) || 0));
      $('#priceEx').innerHTML = ex.length ? `<div class="kv" style="margin-bottom:1rem">${ex.map(p => { const sell = Math.max(p.price, Math.round(p.normalPrice * (1 + pct / 100))); return `<div><span>MTN ${esc(planName(p))}</span><span class="mono">you pay ${fmt(p.price)} · they pay ${fmt(sell)} · <b>+${fmt(sell - p.price)}</b></span></div>`; }).join('')}</div>` : '';
    };
    f.elements.data.addEventListener('input', preview); preview();
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      const markups = Object.fromEntries([...STORE_MARKUP_LABELS.map(([k]) => k), 'electricityFee'].map(k => [k, Number(f.elements[k].value) || 0]));
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try { await api('/store', { method: 'PATCH', body: { markups } }); toast('Prices saved.'); }
      catch (err) { if (err.field?.startsWith('markups.')) fieldError(f, err.field.slice(8), err.message); else toast(err.message, 'error'); } finally { setBusy(btn, false); }
    });
  } else if (tab === 'customers') {
    const { customers } = await api('/store/customers');
    if (isStale()) return;
    body.innerHTML = `<div class="card">${customers.length ? `<div class="txn-list">${customers.map(c => `<div class="txn"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-user"></i></span><span class="txn-main"><span class="txn-title">${esc(c.name)}</span><span class="txn-sub mono">${esc(c.phone)} · joined ${esc(timeAgo(c.joined))}</span></span><span class="txn-end"><span class="txn-amt mono">${fmt(c.spent)}</span><span class="txn-sub">${c.orders} order${c.orders === 1 ? '' : 's'}</span></span></div>`).join('')}</div>`
      : emptyState('fa-users', 'No customers yet', 'Share your store link on WhatsApp to get your first customers.')}</div>`;
  } else if (tab === 'sales') {
    const { sales } = await api('/store/sales');
    if (isStale()) return;
    body.innerHTML = `<div class="card">${sales.length ? `<div class="txn-list">${sales.map(t => `<div class="txn">${svcIcon(t.service)}<span class="txn-main"><span class="txn-title">${esc(t.title)}</span><span class="txn-sub">${esc(t.customer)} · ${esc(timeAgo(t.createdAt))}</span></span><span class="txn-end"><span class="txn-amt mono">${fmt(t.total)}</span><span class="txn-sub">${t.earning != null ? `${t.earningStatus === 'reversed' ? 'refunded' : '+' + fmt(t.earning) + (t.earningStatus === 'held' ? ' on hold' : '')}` : esc(t.status)}</span></span></div>`).join('')}</div>`
      : emptyState('fa-receipt', 'No sales yet', 'Orders on your store will show here.')}</div>`;
  } else if (tab === 'domain') {
    const d = s.domain;
    body.innerHTML = `<div class="card pad">
      <p class="muted" style="margin-top:0">Your free address is <b class="mono">${esc(s.subdomain)}</b>. You can also use your own domain, like adadata.com (buy one from a domain seller such as Whogohost or Namecheap).</p>
      ${!d ? `<form id="domForm" novalidate><div class="field"><label>Your domain</label><input class="input mono" name="domain" placeholder="adadata.com" autocapitalize="none"><div class="err"></div></div><button class="btn btn-primary" type="submit">Request domain</button></form>`
    : `<div class="kv"><div><span>Domain</span><span class="mono">${esc(d.name)}</span></div><div><span>Status</span><span>${{ requested: 'Requested: we’ll set it up soon', waiting: 'Waiting for your DNS record', active: 'Live' }[d.status] || esc(d.status)}</span></div></div>
      ${d.status === 'waiting' ? `<div class="banner" style="margin-top:1rem"><span class="b-ic"><i class="fa-solid fa-list-check"></i></span><div class="b-txt"><strong>Add this record at your domain seller</strong>Type <b>CNAME</b>, name <b class="mono">${esc(d.name.split('.').length > 2 ? d.name.split('.')[0] : '@')}</b>, value <b class="mono">${esc(d.target)}</b>. Then tap Check.</div></div>
        <button class="btn btn-primary" id="domCheck" style="margin-top:1rem">Check domain</button>` : ''}
      <button class="btn btn-ghost" id="domDel" style="margin-top:1rem">Remove domain</button>`}
    </div>`;
    $('#domForm')?.addEventListener('submit', async e => {
      e.preventDefault(); const f = e.target; clearErrors(f);
      try { await api('/store/domain', { method: 'POST', body: { domain: f.elements.domain.value } }); toast('Requested. We’ll set it up and tell you what to do next.'); render(); } catch (err) { showFormError(f, err); }
    });
    $('#domCheck')?.addEventListener('click', async e => {
      setBusy(e.currentTarget, true, 'Checking…');
      try { const x = await api('/store/domain/check', { method: 'POST', body: {} }); toast(x.ok ? 'Your domain is live!' : x.reason, x.ok ? 'success' : 'info'); if (x.ok) render(); } catch (err) { toast(err.message, 'error'); } finally { setBusy(e.currentTarget, false); }
    });
    $('#domDel')?.addEventListener('click', async () => {
      if (!(await confirmDialog({ title: 'Remove this domain?', message: 'Your store stays on its free address.', okText: 'Remove' }))) return;
      try { await api('/store/domain', { method: 'DELETE' }); render(); } catch (err) { toast(err.message, 'error'); }
    });
  }
}
/** Sample plans for the website preview and the profit example (from the price list when it's loaded). */
function storeSamples() {
  const pick = (net, size) => { const all = CAT?.plans?.filter(p => p.network === net && p.size === size) || [], month = all.filter(p => /30 ?days?|month/i.test(p.validity || '')); return (month.length ? month : all).sort((a, b) => a.price - b.price)[0]; };
  const out = [['MTN', '1GB'], ['Airtel', '2GB'], ['Glo', '1GB']].map(([n, s]) => pick(n, s)).filter(Boolean);
  return out.length ? out : [{ network: 'MTN', size: '1GB', price: 500, validity: '30 days' }, { network: 'Airtel', size: '2GB', price: 750, validity: '30 days' }, { network: 'Glo', size: '1GB', price: 420, validity: '30 days' }];
}
/** The introduction: what an own VTU website is, a preview of one, how it works, the money and common questions. */
function storeIntro(r, { cta = '' } = {}) {
  const m = 10, plans = storeSamples(), ex = plans[0];
  const sell = Math.round(ex.price * (1 + m / 100)), earn = sell - ex.price, monthEarn = earn * 20 * 30;
  const dom = esc(r.baseDomain || 'mastervtu.com');
  const q = (t, a) => `<details class="faq"><summary>${t}<i class="fa-solid fa-chevron-down"></i></summary><p>${a}</p></details>`;
  return `
    <div class="card pad sv-intro">
      <div class="sv-intro-txt">
        <span class="pill success"><i class="fa-solid fa-store"></i> Your own business</span>
        <h2>Start your own data &amp; airtime website</h2>
        <p class="muted">Get a ready-made VTU website with <b>your</b> name, logo and prices. Your customers sign up, fund their wallet and buy data, airtime, electricity, cable TV and exam PINs from you, any time of day. We deliver every order; you keep the profit.</p>
        <ul class="biz-feats">
          <li><i class="fa-solid fa-circle-check"></i><span>Your own web address: <b class="mono">yourname.${dom}</b>, or your own .com later</span></li>
          <li><i class="fa-solid fa-circle-check"></i><span>Your name, logo, colour and WhatsApp. Customers never see ours.</span></li>
          <li><i class="fa-solid fa-circle-check"></i><span>No coding, no supplier accounts, no API: it works from day one.</span></li>
          <li><i class="fa-solid fa-circle-check"></i><span>You choose your profit. It lands in your wallet automatically and you can withdraw it.</span></li>
        </ul>
        ${cta}
      </div>
      <div class="sv-phone" id="svPreview" aria-label="Preview of your website">
        <div class="sv-bar"><i class="fa-solid fa-lock"></i> <span class="mono" id="svUrl">yourname.${dom}</span></div>
        <div class="sv-screen">
          <div class="sv-head"><span class="sv-logo" id="svLogo">Y</span><b id="svName">Your Data Hub</b></div>
          <div class="sv-hero"><h4>Cheap data, airtime &amp; bills</h4><p>Instant delivery, 24/7</p><span class="sv-btn">Create free account</span></div>
          <div class="sv-list">${plans.map(p => `<div class="sv-row"><span>${netLogo(p.network)}</span><span class="sv-p"><b>${esc(p.network)} ${esc(p.size)}</b><small>${esc(p.validity || '')}</small></span><b class="sv-amt">${fmt(Math.round(p.price * (1 + m / 100)))}</b></div>`).join('')}</div>
          <div class="sv-wa"><i class="fa-brands fa-whatsapp"></i> Chat with us</div>
        </div>
      </div>
    </div>

    <h3 class="sv-h">How it works</h3>
    <div class="sv-steps">
      <div class="card pad"><span class="sv-n">1</span><b>Open your website</b><p class="muted">Pick a name and web address below. It takes a minute.</p></div>
      <div class="card pad"><span class="sv-n">2</span><b>Make it yours</b><p class="muted">Add your logo and colour, and set how much you add on each service.</p></div>
      <div class="card pad"><span class="sv-n">3</span><b>Share your link</b><p class="muted">Post it on WhatsApp status, groups and social media.</p></div>
      <div class="card pad"><span class="sv-n">4</span><b>Earn on every order</b><p class="muted">Customers buy; we deliver; your profit goes to your wallet.</p></div>
    </div>

    <div class="card pad sv-money">
      <div><h3>What you can earn</h3>
        <p class="muted">Example: add ${m}% on data. ${esc(ex.network)} ${esc(ex.size)} that costs ${fmt(ex.price)} sells for ${fmt(sell)} on your website, so you earn <b>at least ${fmt(earn)}</b> on each one (more, because you buy at agent prices).</p>
        <p class="muted">Just 20 of those a day is about <b>${fmt(monthEarn)} a month</b>.</p></div>
      <div class="sv-fees">
        <div><small>Setup (once)</small><b>${fmt(r.fees?.setup || 0)}</b></div>
        <div><small>Monthly</small><b>${fmt(r.fees?.monthly || 0)}</b></div>
        <div><small>Your profit, up to</small><b>${r.maxMarkup || 30}%</b></div>
      </div>
    </div>

    <h3 class="sv-h">Questions</h3>
    <div class="faq-list sv-faq">
      ${q('Do I need to know coding or have my own supplier?', 'No. We build and run the website, and every order is delivered through our suppliers. You only set it up and share your link.')}
      ${q('Who can open one?', 'Agents. If you are not an agent yet, become one on Earn &amp; rewards first: agents buy at lower prices, which is where your profit comes from.')}
      ${q('How do my customers pay?', 'They fund their wallet on your website by card or bank transfer, the same way you fund yours here, then buy.')}
      ${q('When do I get my profit?', `Your profit on each order goes into your wallet ${r.holdHours || 24} hours after the order (in case it fails and is refunded). You can withdraw it to your bank.`)}
      ${q('Will my customers see Master VTU?', 'No. They see only your name, logo, colour and WhatsApp number, and they contact you for help.')}
      ${q('What if I don’t pay the monthly fee?', `It is taken from your wallet. If your wallet is short, your website pauses after a few days: customers can still spend their balance but can’t add money, until you tap Pay now.`)}
      ${q('Can I use my own domain like mydata.com?', 'Yes. Buy the domain, then ask for it on the Domain tab. We set it up and tell you the one record to add at your domain seller.')}
    </div>`;
}
/** Keeps the preview in step with the store name, web address and colour typed in the form. */
function storePreviewLive(f) {
  const p = $('#svPreview'); if (!p) return;
  const set = () => {
    const name = f?.elements.name.value.trim() || 'Your Data Hub', slug = f?.elements.slug.value.trim().toLowerCase() || 'yourname';
    $('#svName').textContent = name; $('#svLogo').textContent = ((name.match(/\p{L}|\d/u) || ['Y'])[0]).toUpperCase();
    $('#svUrl').textContent = `${slug}.${$('#svUrl').textContent.split('.').slice(1).join('.')}`;
    if (f) p.style.setProperty('--sv', f.elements.color.value);
  };
  if (f) ['input', 'change'].forEach(ev => f.addEventListener(ev, set));
  set();
}
function storeSetup(r, head) {
  if (!r.isAgent) {
    $('#appMain').innerHTML = head + storeIntro(r, { cta: '<div class="banner sv-agent"><span class="b-ic"><i class="fa-solid fa-user-tie"></i></span><div class="b-txt"><strong>For agents</strong>Become an agent first: you buy cheaper, so you can sell on your own website and keep the difference.</div><button class="btn btn-sm btn-primary" data-go="app/earn">Become an agent</button></div>' });
    storePreviewLive(null);
    return;
  }
  $('#appMain').innerHTML = head + storeIntro(r, { cta: '<button type="button" class="btn btn-primary" id="svGo"><i class="fa-solid fa-arrow-down"></i> Open my website</button>' }) + `
    <h3 class="sv-h">Open your website</h3>
    <form class="card pad" id="newStore" novalidate>
      <div class="field"><label>Store name</label><input class="input" name="name" maxlength="40" placeholder="Ada Data Hub"><div class="err"></div></div>
      <div class="field"><label>Web address</label><div class="input-wrap"><input class="input mono" name="slug" maxlength="30" placeholder="adadata" autocapitalize="none"><span class="trail mono" style="padding-right:.8rem;font-size:.85rem">.${esc(r.baseDomain)}</span></div><div class="hint" id="slugHint"></div><div class="err"></div></div>
      <div class="row2"><div class="field"><label>WhatsApp number</label><input class="input mono" name="whatsapp" inputmode="numeric" maxlength="14" value="${esc(me.phone || '')}"><div class="err"></div></div>
      <div class="field"><label>Colour</label><input type="color" name="color" value="#4F2BD9" style="width:64px;height:40px;border:0;background:none"><div class="err"></div></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-store"></i> Open my website · ${fmt(r.fees.setup)}</button>
    </form>`;
  const f = $('#newStore');
  storePreviewLive(f);
  $('#svGo')?.addEventListener('click', () => { f.scrollIntoView({ behavior: 'smooth' }); setTimeout(() => f.elements.name.focus({ preventScroll: true }), 400); });
  let t = null;
  f.elements.name.addEventListener('input', () => { if (!f.elements.slug.dataset.touched) { f.elements.slug.value = f.elements.name.value.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 30); f.elements.slug.dispatchEvent(new Event('input')); } });
  f.elements.slug.addEventListener('keydown', () => { f.elements.slug.dataset.touched = '1'; });
  f.elements.slug.addEventListener('input', () => {
    clearTimeout(t);
    const v = f.elements.slug.value.trim().toLowerCase();
    if (v.length < 3) { $('#slugHint').textContent = ''; return; }
    t = setTimeout(async () => {
      try { const x = await api('/store/slug?slug=' + encodeURIComponent(v)); if (f.elements.slug.value.trim().toLowerCase() !== v) return; $('#slugHint').innerHTML = x.ok ? `<span style="color:var(--success)"><i class="fa-solid fa-circle-check"></i> ${esc(x.address)} is free</span>` : `<span style="color:var(--danger)">${esc(x.problem)}</span>`; } catch { /* offline */ }
    }, 350);
  });
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const pin = await askPin({ title: 'Open your store', sub: `${fmt(r.fees.setup)} setup fee from your wallet`, icon: 'fa-store', button: 'Open store' });
    if (!pin) return;
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Opening…');
    try { await api('/store', { method: 'POST', body: { name: f.elements.name.value, slug: f.elements.slug.value.trim().toLowerCase(), whatsapp: f.elements.whatsapp.value, color: f.elements.color.value, pin } }); toast('Your store is ready!'); render(); }
    catch (err) { showFormError(f, err); } finally { setBusy(btn, false); }
  });
}

/* ---------- My Business (agents) ---------- */
const BIZ_RULE_SVCS = [['data', 'Data', 'on top of what you pay'], ['airtime', 'Airtime', 'on top of the airtime value (0 = sell at face value)'], ['electricity', 'Electricity', 'service charge per token'],
  ['cable', 'Cable TV', 'on top of what you pay'], ['exam', 'Exam PINs', 'on top of what you pay'], ['recharge', 'Recharge cards', 'on top of the card value (0 = sell at face value)']];
const waNumber = n => (/^0\d{10}$/.test(n) ? '234' + n.slice(1) : String(n).replace(/\D/g, ''));
const bizBuyLink = c => (c.kind === 'phone' ? `app/data?phone=${encodeURIComponent(c.number)}` : c.kind === 'meter' ? `app/electricity?meter=${encodeURIComponent(c.number)}` : c.kind === 'iuc' ? `app/cable?iuc=${encodeURIComponent(c.number)}` : c.kind === 'internet' ? `app/internet?account=${encodeURIComponent(c.number)}` : 'app/betting');
async function pageBusiness(params, isStale) {
  $('#appMain').innerHTML = loadingView();
  const days = [1, 7, 30, 90].includes(Number(params.get('days'))) ? Number(params.get('days')) : 30;
  let r;
  try { r = await api('/business/report?days=' + days); }
  catch (err) {
    if (err.code !== 'NOT_AGENT') throw err;
    if (isStale()) return;
    $('#appMain').innerHTML = `
      <div class="page-head"><div><h1>My Business</h1><p>Everything you need to run a data and airtime business from your phone.</p></div></div>
      <div class="card pad biz-upsell">
        <span class="txn-ic" style="--c:#0EA5E9"><i class="fa-solid fa-store"></i></span>
        <h3>Become an agent to unlock My Business</h3>
        <ul class="biz-feats">
          <li><i class="fa-solid fa-tags"></i><span><b>Agent prices</b> on data, airtime, cable TV and exam PINs</span></li>
          <li><i class="fa-solid fa-chart-column"></i><span><b>Daily sales and profit</b>, worked out for you</span></li>
          <li><i class="fa-solid fa-address-book"></i><span><b>Your customers</b> and who buys the most</span></li>
          <li><i class="fa-brands fa-whatsapp"></i><span><b>Your own price list</b> to share on WhatsApp, and reminders for customers who’ve gone quiet</span></li>
          <li><i class="fa-solid fa-file-csv"></i><span><b>Download reports</b> for your records</span></li>
        </ul>
        <button class="btn btn-primary btn-lg" data-go="app/earn">See agent prices <i class="fa-solid fa-arrow-right"></i></button>
      </div>`;
    return;
  }
  if (isStale()) return;
  const t = r.totals, maxDay = Math.max(...r.daily.map(d => d.paid), 1);
  const per = { 1: 'Today', 7: '7 days', 30: '30 days', 90: '90 days' };
  const custName = c => c.label || c.number;
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>My Business</h1><p>Your sales, profit and customers${r.agent ? ' at agent prices' : ''}.</p></div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap"><button class="btn btn-primary btn-sm" data-go="app/paylinks"><i class="fa-solid fa-link"></i> Payment links</button><button class="btn btn-outline btn-sm" id="bizCsv"><i class="fa-solid fa-download"></i> Download report</button></div></div>
    <div class="seg biz-seg">${Object.entries(per).map(([k, v]) => `<button type="button" data-go="app/business?days=${k}" class="${Number(k) === days ? 'active' : ''}">${v}</button>`).join('')}</div>
    <div class="biz-stats">
      <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-receipt"></i>Orders</div><div class="st-val">${t.orders.toLocaleString()}</div></div>
      <div class="card stat" style="--c:var(--danger)"><div class="st-lbl"><i class="fa-solid fa-arrow-up"></i>You paid</div><div class="st-val">${fmt(t.paid)}</div></div>
      <div class="card stat" style="--c:#0EA5E9"><div class="st-lbl"><i class="fa-solid fa-cash-register"></i>Your sales</div><div class="st-val">${fmt(t.sales)}</div></div>
      <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-sack-dollar"></i>Your profit</div><div class="st-val">${fmt(t.profit)}</div></div>
      <div class="card stat" style="--c:#F97316"><div class="st-lbl"><i class="fa-solid fa-users"></i>Customers</div><div class="st-val">${t.customers.toLocaleString()}</div></div>
    </div>
    <p class="faint biz-note"><i class="fa-solid fa-circle-info"></i> Sales and profit are worked out from <a href="#biz-prices">your selling prices</a> below. Change them to match what you really charge.</p>
    <div class="biz-grid">
      <div class="card pad">
        <div class="card-head"><h3>Sales by day</h3><span class="mono muted" style="font-size:.85rem">${fmt(t.paid)}</span></div>
        ${t.orders ? `<div class="chart biz-chart">${r.daily.map(d => `<div class="col"><div class="bar ${d.paid ? '' : 'zero'}" style="height:${d.paid ? Math.max(6, d.paid / maxDay * 100) : 3}%" data-v="${fmt(d.paid)} · +${fmt(d.profit)}"></div><span class="lbl">${r.daily.length > 10 ? new Date(d.date).getDate() : new Date(d.date + 'T12:00:00').toLocaleDateString('en-NG', { weekday: 'short' })}</span></div>`).join('')}</div>`
          : emptyState('fa-chart-column', 'No sales in this period', 'Buy data or airtime for your customers and your figures show up here.', '<button class="btn btn-primary btn-sm" data-go="app/data">Buy data</button>')}
        ${r.services.length ? `<div class="biz-svcs">${r.services.map(s => `<div class="biz-svc">${svcIcon(s.service, 'txn-ic xs')}<span>${esc(SVC[s.service]?.label || s.service)}<small>${s.orders} order${s.orders === 1 ? '' : 's'}</small></span><b class="mono">${fmt(s.paid)}</b><b class="mono pos">+${fmt(s.profit)}</b></div>`).join('')}</div>` : ''}
      </div>
      <div class="card pad">
        <div class="card-head" id="bizCust"><h3>Top customers</h3><span class="pill neutral">${t.customers}</span></div>
        ${r.customers.length ? `<div class="biz-list">${r.customers.map((c, i) => `<div class="biz-row"><span class="biz-rank">${i + 1}</span><span class="biz-who"><b>${esc(custName(c))}</b><small>${c.label ? esc(c.number) + ' · ' : c.kind === 'meter' ? 'Meter · ' : c.kind === 'iuc' ? 'Smartcard · ' : ''}${c.orders} order${c.orders === 1 ? '' : 's'} · last ${esc(timeAgo(c.lastAt))}</small></span>
          <span class="biz-amt"><b class="mono">${fmt(c.paid)}</b><small class="pos">+${fmt(c.profit)}</small></span>
          <span class="biz-acts">${c.kind !== 'betting' ? `<button class="icon-btn" data-name-kind="${esc(c.kind)}" data-name-num="${esc(c.number)}" data-name-cur="${esc(c.label || '')}" title="Give this customer a name" aria-label="Give this customer a name"><i class="fa-solid fa-pen"></i></button>` : ''}<button class="icon-btn" data-go="${esc(bizBuyLink(c))}" title="Buy for this customer" aria-label="Buy for this customer"><i class="fa-solid fa-bolt"></i></button>${c.kind === 'phone' ? `<a class="icon-btn" target="_blank" rel="noopener" href="https://wa.me/${waNumber(c.number)}" title="Chat on WhatsApp" aria-label="Chat on WhatsApp"><i class="fa-brands fa-whatsapp"></i></a>` : ''}</span></div>`).join('')}</div>
          <p class="faint" style="font-size:.78rem;margin-top:.7rem">Tip: tap <i class="fa-solid fa-pen"></i> to give a customer a name. It shows here and in your saved numbers when you buy.</p>`
          : emptyState('fa-address-book', 'No customers yet', 'The numbers you buy for show up here, with what they spend.')}
      </div>
    </div>
    ${r.followUps.length ? `<div class="card pad" style="margin-top:1.2rem">
      <div class="card-head"><h3><i class="fa-solid fa-bell" style="color:#F97316"></i> Customers to follow up</h3><span class="faint" style="font-size:.82rem">They used to buy regularly</span></div>
      <div class="biz-list">${r.followUps.map(f => { const msg = `Hello${f.label ? ' ' + f.label : ''}, it’s been ${f.daysAgo} days since your last top-up. Do you need data or airtime today? I can send it in seconds. 😊`; return `<div class="biz-row"><span class="biz-rank"><i class="fa-regular fa-clock"></i></span>
        <span class="biz-who"><b>${esc(f.label || f.number)}</b><small>${f.orders} orders · last ${f.daysAgo} days ago · ${esc(f.lastTitle)}</small></span>
        <span class="biz-acts"><a class="btn btn-soft btn-sm" target="_blank" rel="noopener" href="https://wa.me/${waNumber(f.number)}?text=${encodeURIComponent(msg)}"><i class="fa-brands fa-whatsapp"></i> Remind</a></span></div>`; }).join('')}</div></div>` : ''}
    <div class="biz-grid" style="margin-top:1.2rem">
      <form class="card pad" id="bizPrices" novalidate>
        <div class="card-head"><h3 id="biz-prices"><i class="fa-solid fa-tags" style="color:var(--brand)"></i> Your selling prices</h3></div>
        <p class="muted" style="font-size:.85rem;margin-top:-.3rem">What you add when you sell to your customers. Used for your profit figures and your price list.</p>
        ${BIZ_RULE_SVCS.map(([k, label, hint]) => `<div class="biz-rule"><span><b>${label}</b><small>${hint}</small></span>
          <div class="input-group"><input class="input mono" name="${k}" inputmode="decimal" value="${esc(String(r.prices[k].value))}"><select class="select input" name="${k}_kind" style="max-width:5.5rem"><option value="fixed" ${r.prices[k].kind === 'fixed' ? 'selected' : ''}>₦</option><option value="percent" ${r.prices[k].kind === 'percent' ? 'selected' : ''}>%</option></select></div><div class="err" data-err="${k}"></div></div>`).join('')}
        <button class="btn btn-primary" type="submit">Save prices</button>
      </form>
      <div class="card pad">
        <div class="card-head"><h3><i class="fa-brands fa-whatsapp" style="color:#25D366"></i> Your data price list</h3></div>
        <p class="muted" style="font-size:.85rem;margin-top:-.3rem">Your prices for every plan, ready to share with customers.</p>
        <div class="seg" id="plNet">${NET_KEYS.map((n, i) => `<button type="button" data-net="${esc(n)}" class="${i === 0 ? 'active' : ''}">${esc(n)}</button>`).join('')}</div>
        <div id="plBody">${loadingView()}</div>
        <div class="biz-share"><a class="btn btn-primary" id="plWa" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Share on WhatsApp</a><button class="btn btn-outline" id="plCopy" type="button"><i class="fa-regular fa-copy"></i> Copy</button></div>
      </div>
    </div>`;
  $('#bizCsv').addEventListener('click', () => downloadFile('/api/business/report.csv?days=' + days));
  $('#bizCust').parentElement.addEventListener('click', e => {
    const b = e.target.closest('[data-name-num]'); if (!b) return;
    const box = openModal(`<h3>Customer name</h3><p class="m-sub">${esc(b.dataset.nameNum)}</p>
      <form id="cnForm" novalidate><div class="field"><input class="input" name="name" maxlength="40" placeholder="e.g. Mama Ngozi" value="${esc(b.dataset.nameCur)}" autofocus><div class="err"></div></div>
      <div class="row2"><button class="btn btn-outline" type="button" data-close>Cancel</button><button class="btn btn-primary" type="submit">Save</button></div></form>`);
    const f2 = $('#cnForm', box);
    f2.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f2);
      try { await api('/business/customer-name', { method: 'PUT', body: { kind: b.dataset.nameKind, number: b.dataset.nameNum, name: f2.elements.name.value } }); closeModal(); toast('Saved.'); render(); }
      catch (err) { fieldError(f2, 'name', err.message); }
    });
  });
  // selling prices
  const f = $('#bizPrices');
  f.addEventListener('submit', async e => {
    e.preventDefault(); $$('[data-err]', f).forEach(x => { x.textContent = ''; });
    const body = Object.fromEntries(BIZ_RULE_SVCS.map(([k]) => [k, { kind: f.elements[k + '_kind'].value, value: f.elements[k].value }]));
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/business/prices', { method: 'PUT', body }); toast('Prices saved.'); render(); }
    catch (err) { setBusy(btn, false); const box = err.field && $(`[data-err="${err.field}"]`, f); if (box) box.textContent = err.message; else toast(err.message, 'error'); }
  });
  // price list
  let list = null, net = NET_KEYS[0];
  const text = () => {
    const plans = list.plans.filter(p => p.network === net);
    const types = [...new Set(plans.map(p => p.type))];
    return `*${me.name} · ${net} data prices* 📶\n` + types.map(ty => `\n*${ty}*\n` + plans.filter(p => p.type === ty).map(p => `${p.size} (${p.validity}): ₦${p.sell.toLocaleString('en-NG')}`).join('\n')).join('\n')
      + `\n\nSend your number and the plan you want. Delivered in seconds ✅`;
  };
  const drawList = () => {
    const plans = list.plans.filter(p => p.network === net);
    $('#plBody').innerHTML = plans.length ? `<div class="pl-table">${plans.map(p => `<div class="pl-row"><span>${esc(p.size)} <small>${esc(p.type)} · ${esc(p.validity)}</small></span><span class="mono faint" title="You pay">${Number.isInteger(p.pay) ? fmt(p.pay) : fmt2(p.pay)}</span><b class="mono">${fmt(p.sell)}</b></div>`).join('')}</div>
      <div class="pl-key faint"><span>Plan</span><span>You pay</span><span>You sell</span></div>` : emptyState('fa-wifi', 'No plans', `There are no active ${net} plans right now.`);
    $('#plWa').href = `https://wa.me/?text=${encodeURIComponent(text())}`;
  };
  $('#plNet').addEventListener('click', e => { const b = e.target.closest('[data-net]'); if (!b || !list) return; net = b.dataset.net; $$('#plNet button').forEach(x => x.classList.toggle('active', x === b)); drawList(); });
  $('#plCopy').addEventListener('click', () => list && copyText(text(), 'Price list copied. Paste it in WhatsApp or anywhere.'));
  try { list = await api('/business/price-list'); if (!isStale()) drawList(); } catch (err) { if (!isStale()) $('#plBody').innerHTML = `<p class="faint">${esc(err.message)}</p>`; }
}

/* ---------- Daily check-in (dashboard card) ---------- */
function checkinCard(c) {
  if (!c?.enabled) return '';
  const cur = c.dayInWeek - 1; // index of today's square
  // The streak day of the first square: Day 1–7 in the first week, Day 8–14 in the second, and so on.
  const pos = c.checkedToday ? c.streak : c.streak + 1, first = Math.floor((Math.max(pos, 1) - 1) / 7) * 7 + 1;
  const days = c.ladder.map((p, i) => {
    const done = c.checkedToday ? i <= cur : i < cur && c.streak > 0;
    const today = i === cur;
    return `<div class="ck-day ${done ? 'done' : ''} ${today ? 'today' : ''} ${i === 6 ? 'big' : ''}">${i === 6 ? '<i class="fa-solid fa-gift ck-gift" aria-hidden="true"></i>' : ''}<span>Day ${first + i}</span><b>${done ? '<i class="fa-solid fa-check"></i>' : '+' + p}</b></div>`;
  }).join('');
  const btn = !c.eligible ? `<button class="btn btn-soft btn-sm" data-go="app/data">Buy to start</button>`
    : c.checkedToday ? '<button class="btn btn-soft btn-sm" disabled><i class="fa-solid fa-check"></i> Done today</button>'
    : `<button class="btn btn-primary btn-sm ck-go" id="ckBtn"><i class="fa-solid fa-hand-pointer"></i> Check in · +${c.nextPoints}</button>`;
  return `<div class="card pad-sm ck-card" id="ckCard">
    <div class="ck-head"><div><h3><i class="fa-solid fa-fire" style="color:#F97316"></i> Daily check-in</h3>
      <p>${c.streak ? `<b>${c.streak}-day streak</b> · ` : ''}<b>${c.points.toLocaleString()} point${c.points === 1 ? '' : 's'}</b>${c.points ? ` = ${fmt2(c.worth)} off` : ''}</p></div>${btn}</div>
    ${first > 1 ? `<p class="ck-week"><i class="fa-solid fa-fire"></i> Week ${Math.ceil(first / 7)} of your streak</p>` : ''}<div class="ck-days">${days}</div>
    <p class="ck-note">${!c.eligible ? `Buy anything (data, airtime or a bill) to start collecting points every day.`
      : c.checkedToday ? `Come back tomorrow for <b>+${c.nextPoints}</b>. Don’t break your streak!`
      : 'Tap every day. Day 3 and day 7 give extra.'} Use points at checkout for up to ${c.maxPct}% off an order${c.maxNaira ? ` (max ${fmt(c.maxNaira)})` : ''}.</p>
  </div>`;
}
function bindCheckin(onDone) {
  $('#ckBtn')?.addEventListener('click', async e => {
    const b = e.currentTarget; setBusy(b, true, '');
    try {
      const r = await api('/checkin', { method: 'POST' });
      me = r.user; refreshChrome();
      $('#ckCard').outerHTML = checkinCard(r);
      $('#ckCard').classList.add('ck-pop');
      toast(`+${r.earned} point${r.earned === 1 ? '' : 's'}! ${r.streak > 1 ? `🔥 ${r.streak}-day streak` : 'See you tomorrow'}`);
      onDone?.(r);
    } catch (err) { setBusy(b, false); toast(err.message, 'error'); }
  });
}

/** Earn page: the daily check-in card and the points history (check-ins, points used, points returned). */
async function earnCheckin(isStale) {
  let c; try { c = await api('/checkin'); } catch { return; }
  if (isStale() || !$('#earnCk')) return;
  let open = false; // the history list is folded away until the customer taps the points total
  const draw = c2 => {
    const h = c2.history || [];
    const row = p => {
      const [label, ic, col] = p.kind === 'checkin' ? ['Daily check-in', 'fa-fire', '#F97316']
        : p.kind === 'spend' ? ['Used at checkout', 'fa-tag', 'var(--brand)']
        : p.kind === 'return' ? ['Returned: order refunded', 'fa-rotate-left', 'var(--success)'] : ['Adjusted by support', 'fa-pen', 'var(--text-3)'];
      return `<div class="txn"><span class="txn-ic xs" style="--c:${col}"><i class="fa-solid ${ic}"></i></span><span class="txn-main"><span class="txn-title">${esc(label)}</span><span class="txn-sub">${esc(p.title ? p.title + ' · ' : '')}${esc(fmtDate(p.at))}</span></span><span class="txn-amt mono ${p.points > 0 ? 'pos' : ''}">${p.points > 0 ? '+' : '−'}${Math.abs(p.points).toLocaleString()} pt${Math.abs(p.points) === 1 ? '' : 's'}</span></div>`;
    };
    $('#earnCk').innerHTML = `${checkinCard(c2)}
      <div class="card pad-sm pts-card" style="margin-top:1rem">
        <button type="button" class="pts-toggle" id="ptsToggle" aria-expanded="${open}" aria-controls="ptsList">
          <span class="txn-ic xs" style="--c:#F59E0B"><i class="fa-solid fa-star"></i></span>
          <span class="pts-total"><strong>${(c2.points || 0).toLocaleString()} point${c2.points === 1 ? '' : 's'}</strong><small>${c2.worth ? `Worth ${fmt2(c2.worth)} at checkout · ` : ''}${open ? 'Hide history' : 'Tap to see your points history'}</small></span>
          <i class="fa-solid fa-chevron-down pts-chev"></i>
        </button>
        <div id="ptsList" ${open ? '' : 'hidden'}>${h.length ? `<div class="txn-list pts-history">${h.map(row).join('')}</div>` : `<p class="faint" style="padding:0 .5rem .6rem;font-size:.86rem">Your check-in points will show here, day by day.</p>`}</div></div>`;
    $('#ptsToggle').addEventListener('click', () => { open = !open; draw(c2); });
    bindCheckin(draw);
  };
  draw(c);
}

/** A referred friend's way to your bonus: how much they've bought so far and what's left. */
function refProgress(u, r) {
  const need = Number(r.minSpend) || 0, spent = Number(u.spent) || 0;
  if (!(r.bonus > 0)) return '';
  if (!spent) return `<span class="pill pending">${u.pendingOrders ? 'First order processing' : 'Hasn’t bought yet'}</span>`;
  const pct = need ? Math.min(100, Math.round(spent / need * 100)) : 100;
  return `<span class="ref-prog" title="Bonus when their purchases reach ${fmt(need)}"><small>${fmt2(spent)} of ${fmt(need)}</small><span class="ref-bar"><span style="width:${pct}%"></span></span><small class="faint">${spent >= need ? 'Bonus on its way' : `${fmt2(Math.round((need - spent) * 100) / 100)} to go`}</small></span>`;
}

/* ---------- Today's deals ---------- */
const DEALS = { list: [], at: 0 };
const DEAL_SVCS = ['data', 'airtime', 'electricity', 'cable', 'exam', 'betting', 'recharge', 'internet', 'sms', 'boost', 'otp', 'accounts'];
const ROUTE_SVC = { numbers: 'otp' }; // app pages whose name differs from the service
// Services a promo code can be used on (the same list as SERVICES_OK in src/promos.js and the Admin › Promos ticks).
const PROMO_SVCS = DEAL_SVCS;
async function loadDeals(force = false) {
  if (!force && Date.now() - DEALS.at < 60_000) return DEALS.list;
  try { DEALS.list = (await api('/deals')).deals || []; DEALS.at = Date.now(); } catch { /* keep the last list */ }
  return DEALS.list;
}
/** Deals with a different network / service each first, so one network's deals don't fill a short row. */
function spreadDeals(list) {
  const seen = new Set(), out = [];
  for (const d of list) { const k = `${d.service}:${d.plan?.network || d.target || ''}`; if (!seen.has(k)) { seen.add(k); out.push(d); } }
  return [...out, ...list.filter(d => !out.includes(d))];
}
// Deals this customer can use (not ones shown only for information because their agent price is already lower).
const liveDeals = svc => DEALS.list.filter(d => d.live && !d.usedUp && !d.yoursLower && (!svc || d.service === svc));
function dealTimeText(d) {
  const ms = new Date(d.live ? d.endsAt : d.startsAt) - Date.now();
  if (ms <= 0) return d.live ? 'Ended' : 'Starting now';
  const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000);
  const t = h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
  return d.live ? `Ends in ${t}` : `Starts in ${t}`;
}
function dealTargetName(d) {
  if (!d.target) return '';
  if (d.service === 'electricity') return CAT.discos.find(x => x.id === d.target)?.short || d.target;
  if (d.service === 'exam') return CAT.exams.find(x => x.id === d.target)?.short || d.target;
  if (d.service === 'betting') return CAT.betting?.companies?.find(x => x.code === d.target)?.name || d.target;
  return d.target;
}
function dealLink(d) {
  const q = (k, v) => (v ? `?${k}=${encodeURIComponent(v)}` : '');
  if (d.service === 'data') return d.planId ? `app/data?plan=${encodeURIComponent(d.planId)}` : `app/data${q('net', d.target)}`;
  if (d.service === 'airtime') return `app/airtime${q('net', d.target)}`;
  if (d.service === 'electricity') return `app/electricity${q('disco', d.target)}`;
  if (d.service === 'cable') return `app/cable${q('provider', d.target)}`;
  if (d.service === 'exam') return `app/exam${q('exam', d.target)}`;
  if (d.service === 'betting') return `app/betting${q('company', d.target)}`;
  if (d.service === 'recharge') return `app/recharge${q('net', d.target)}`;
  return { otp: 'app/numbers' }[d.service] || `app/${d.service}`;
}
function dealCard(d, signedIn = true) {
  const what = d.plan ? `${d.plan.network} ${d.plan.size} ${d.plan.type} · ${d.plan.validity}` : `${SVC[d.service].label}${d.target ? ' · ' + dealTargetName(d) : ''}`;
  const price = d.plan
    ? `<div class="dl-price"><s>${fmt(d.price)}</s><strong>${fmt(d.dealPrice)}</strong></div>`
    : `<div class="dl-price"><strong>${esc(d.label)}</strong>${d.maxDiscount ? `<small>up to ${fmt(d.maxDiscount)}</small>` : ''}</div>`;
  const go = signedIn ? dealLink(d) : 'signup';
  return `<div class="deal ${d.live ? '' : 'soon'}" style="--c:${SVC[d.service].color}">
    <div class="dl-top"><span class="dl-tag">${d.live ? '<i class="fa-solid fa-fire"></i> Live' : '<i class="fa-regular fa-clock"></i> Coming'}</span><span class="dl-time" data-deal-time="${esc(d.id)}">${esc(dealTimeText(d))}</span></div>
    <div class="dl-body">${svcIcon(d.service, 'txn-ic xs')}<div><strong class="dl-title">${esc(d.title)}</strong><span class="dl-what">${esc(what)}</span></div></div>
    ${price}
    ${d.yoursLower ? `<p class="faint dl-agent"><i class="fa-solid fa-crown"></i> <b>Agent package:</b> customers pay ${fmt(d.price)} (${fmt(d.dealPrice)} with this deal). As an agent you pay only <b>${fmt(d.yourPrice)}</b>, every day.</p>`
      : d.agentPrice != null && signedIn ? `<p class="faint dl-agent"><i class="fa-solid fa-crown"></i> Agents pay only <b>${fmt(d.agentPrice)}</b> for this plan, every day. <a href="#app/earn?agent=1">Become an agent</a></p>` : ''}
    <div class="dl-foot">${d.left != null ? `<span class="dl-left"><i class="fa-solid fa-users"></i> ${d.left} left</span>` : '<span></span>'}
      ${d.usedUp ? '<span class="pill neutral">You’ve used it</span>' : d.live ? `<button class="btn btn-primary btn-sm" data-go="${esc(go)}">${signedIn ? 'Buy now' : 'Sign up to buy'}</button>` : ''}</div>
  </div>`;
}
// Keeps the "Ends in …" labels current while a deals list is on screen.
setInterval(() => {
  for (const el of document.querySelectorAll('[data-deal-time]')) {
    const d = DEALS.list.find(x => x.id === el.dataset.dealTime);
    if (d) el.textContent = dealTimeText(d);
  }
}, 30_000);

async function fillDashDeals(isStale) {
  await loadDeals(true);
  const list = spreadDeals(DEALS.list.filter(d => !d.usedUp));
  if (isStale() || !list.length || !$('.dash-left .quick-card')) return;
  $('.dash-left .quick-card').insertAdjacentHTML('afterend', `<div class="card pad-sm deals-card">
    <div class="card-head" style="padding:.3rem .5rem 0;margin-bottom:.6rem"><h3><i class="fa-solid fa-fire" style="color:#F97316"></i> Today’s deals</h3><button class="btn btn-ghost btn-sm" data-go="app/deals">See all <i class="fa-solid fa-chevron-right"></i></button></div>
    <div class="deal-row">${list.slice(0, 6).map(d => dealCard(d)).join('')}</div></div>`);
}
async function fillHomeDeals() {
  await loadDeals(true);
  const list = spreadDeals(DEALS.list.filter(d => d.live));
  const box = $('#homeDeals');
  if (!box || !list.length) return;
  box.innerHTML = `<section class="section home-deals"><div class="container">
    <div class="sec-head"><span class="eyebrow"><i class="fa-solid fa-fire"></i> Today’s deals</span><h2>Grab them before they’re gone</h2></div>
    <div class="deal-row">${list.slice(0, 6).map(d => dealCard(d, !!me)).join('')}</div></div></section>`;
}
/** A line at the top of a buy page when that service has a deal on. */
async function dealStrip(svc, isStale) {
  await loadDeals();
  const list = liveDeals(svc);
  if (isStale() || !list.length) return;
  const head = $('#appMain .page-head');
  if (!head) return;
  head.insertAdjacentHTML('afterend', `<div class="deal-strip">${list.slice(0, 3).map(d => `<button class="deal-line" data-go="${esc(dealLink(d))}"><i class="fa-solid fa-fire"></i><span><strong>${esc(d.title)}</strong> · ${d.plan ? `${fmt(d.dealPrice)} instead of ${fmt(d.price)}` : esc(d.label)}${d.target && !d.plan ? ' on ' + esc(dealTargetName(d)) : ''}</span><small data-deal-time="${esc(d.id)}">${esc(dealTimeText(d))}</small></button>`).join('')}</div>`);
}
/* Price alerts: "Tell me when MTN 10GB drops below ₦X" (one notification when it does). */
function priceAlertModal(p) {
  const box = openModal(`<h3><i class="fa-regular fa-bell" style="color:var(--brand)"></i> Price alert</h3>
    <p class="m-sub">${esc(p.network)} ${esc(planName(p))} · ${esc(p.validity)} costs <strong>${fmt2(p.price)}</strong> now. We’ll notify you once when it drops to your price or lower.</p>
    <form id="paForm" novalidate><div class="field"><label>Tell me when it’s</label><div class="input-wrap"><i class="fa-solid fa-naira-sign lead"></i><input class="input mono" name="target" data-digits maxlength="7" inputmode="numeric" placeholder="${Math.max(1, Math.floor(p.price * 0.95))}" autofocus></div><div class="hint">or less</div><div class="err"></div></div>
    <button class="btn btn-primary btn-block" type="submit">Create alert</button></form>
    <p class="faint" style="font-size:.78rem;margin-top:.8rem">Turn on notifications so the alert reaches your phone. See all your alerts on <a href="#app/deals" data-close>Today’s deals</a>.</p>`);
  const form = $('#paForm', box);
  form.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const target = parseInt(form.elements.target.value || '0', 10);
    if (!(target >= 1)) return fieldError(form, 'target', 'Enter the price you want.');
    if (target >= p.price) return fieldError(form, 'target', `Enter less than today’s price (${fmt(p.price)}).`);
    const btn = form.querySelector('[type=submit]'); setBusy(btn, true);
    try { await api('/price-alerts', { method: 'POST', body: { planId: p.id, target } }); closeModal(); toast(`Alert set. We’ll tell you when it’s ${fmt(target)} or less.`, 'success'); }
    catch (err) { showFormError(form, err); }
    finally { setBusy(btn, false); }
  });
}
function priceAlertsHtml(alerts) {
  if (!alerts?.length) return '';
  return `<h3 style="margin:1.6rem 0 .8rem"><i class="fa-regular fa-bell"></i> Your price alerts</h3><div class="card pad" id="paList">${alerts.map(a => `<div class="pa-row" style="display:flex;justify-content:space-between;align-items:center;padding:.55rem 0;border-bottom:1px solid var(--border);gap:.6rem">
      <div><strong>${esc(a.label)}</strong><div class="faint" style="font-size:.8rem">${a.done ? `Reached ${fmt2(a.donePrice)} on ${esc(new Date(a.doneAt).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }))}` : `Alert at ${fmt(a.target)} or less${a.now ? ` · now ${fmt2(a.now)}` : ' · not on sale now'}`}</div></div>
      <span style="display:flex;gap:.3rem">${a.done ? `<button class="btn btn-soft btn-sm" data-go="app/data?plan=${encodeURIComponent(a.planId)}">Buy</button>` : ''}<button class="icon-btn" data-pa-del="${esc(a.id)}" title="Delete alert" aria-label="Delete alert"><i class="fa-solid fa-trash"></i></button></span></div>`).join('')}
    <p class="faint" style="font-size:.78rem;margin:.6rem 0 0">Set an alert from Buy data: choose a plan, then “Tell me when it’s cheaper”.</p></div>`;
}

async function pageDeals(_params, isStale) {
  $('#appMain').innerHTML = loadingView();
  // Load fresh. If that fails and deals were never loaded, show the error page rather than a
  // misleading "No deals right now".
  try { DEALS.list = (await api('/deals')).deals || []; DEALS.at = Date.now(); } catch (err) { if (!DEALS.at) throw err; }
  const alerts = me ? await api('/price-alerts').then(r => r.alerts).catch(() => []) : [];
  if (isStale()) return;
  const live = DEALS.list.filter(d => d.live), soon = DEALS.list.filter(d => !d.live);
  $('#appMain').innerHTML = `
    <div class="page-head"><div><h1>Today’s deals</h1><p>Limited-time prices. The discount is applied automatically when you pay.</p></div></div>
    ${live.length ? `<div class="deal-grid">${live.map(d => dealCard(d)).join('')}</div>` : emptyState('fa-fire', 'No deals right now', 'New deals drop often. Turn on notifications so you hear about the next one first.', '<button class="btn btn-primary btn-sm" data-go="app">Back to dashboard</button>')}
    ${soon.length ? `<h3 style="margin:1.6rem 0 .8rem">Coming soon</h3><div class="deal-grid">${soon.map(d => dealCard(d)).join('')}</div>` : ''}
    ${priceAlertsHtml(alerts)}
    <p class="faint" style="font-size:.8rem;margin-top:1.2rem">Deals can’t be combined with promo codes. They apply to purchases made one at a time in the app, not bulk orders or automatic repeats, and end early when they sell out.</p>`;
  $('#paList')?.addEventListener('click', async e => {
    const b = e.target.closest('[data-pa-del]'); if (!b) return;
    try { await api('/price-alerts/' + encodeURIComponent(b.dataset.paDel), { method: 'DELETE' }); b.closest(".pa-row")?.remove(); toast('Alert deleted.', 'success'); }
    catch (err) { toast(err.message, 'error'); }
  });
}

function serviceStatusBanner(k) {
  if (!serviceOff(k)) return;
  const main = $('#appMain');
  main.insertAdjacentHTML('afterbegin', `<div class="banner" style="background:var(--danger-50);border-color:color-mix(in srgb,var(--danger) 25%,transparent)"><span class="b-ic" style="color:var(--danger)"><i class="fa-solid fa-circle-pause"></i></span><div class="b-txt"><strong>${esc(SVC[k].label)} is temporarily unavailable</strong>${CFG.maintenance ? 'We’re doing quick maintenance.' : 'This service is paused. Please check back shortly.'}</div></div>`);
  const btn = $('#payBtn'); if (btn) { btn.disabled = true; btn.textContent = 'Temporarily unavailable'; }
}







/**
 * Updates for the installed app. Phones keep an installed app asleep in the background instead of closing it, so it
 * could run old code for days. We check for a new version when the app comes back to the screen and every 30 minutes;
 * a new version installs itself (sw.js: skipWaiting + clients.claim) and then:
 *   - on the dashboard or home page with nothing open, the app simply reloads (nothing to lose);
 *   - anywhere else (maybe mid-purchase), a bar offers "Refresh", so a half-filled form is never wiped.
 */
function watchForUpdates(reg) {
  if (!reg || !navigator.serviceWorker) return;
  const hadController = !!navigator.serviceWorker.controller; // the very first install isn't an "update"
  let last = Date.now();
  const check = () => { if (Date.now() - last < 60_000) return; last = Date.now(); reg.update().catch(() => {}); };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
  setInterval(() => { if (document.visibilityState === 'visible') { last = 0; check(); } }, 30 * 60_000);
  let done = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || done) return;
    done = true;
    const route = location.hash.replace(/^#/, '');
    const calm = ['', 'app', 'home'].includes(route) && $('#modalRoot')?.hidden !== false && !document.activeElement?.matches?.('input,textarea,select');
    if (calm) { location.reload(); return; }
    const bar = document.createElement('div');
    bar.className = 'update-bar';
    bar.innerHTML = '<i class="fa-solid fa-rotate"></i><span>A new version of Master VTU is ready.</span><button class="btn btn-primary btn-sm" type="button">Refresh</button>';
    bar.querySelector('button').addEventListener('click', () => location.reload());
    document.body.appendChild(bar);
  });
}


/** QR code image for a link on this site (path like "/" or "/#signup?ref=CODE"). */
const qrSrc = path => `${location.origin}/api/qr.svg?path=${encodeURIComponent(path)}`;

/**
 * A printable A4 poster that sells the app: real prices, what you can do, how to start, offers, QR code.
 * Admin: QR to the website. Customers (Refer & earn): QR to their sign-up link with their referral code.
 */
const POSTER_THEMES = { purple: ['#1B1146', '#3B1FA8', '#5B34F0', '#4F2BD9'], blue: ['#0A1A3F', '#1D4ED8', '#3B82F6', '#1D4ED8'],
  green: ['#052E1C', '#047857', '#10B981', '#047857'], orange: ['#3B1405', '#C2410C', '#F97316', '#C2410C'], dark: ['#07080C', '#1F2937', '#374151', '#111827'] };
function printQrPoster({ refCode = null, back = 'admin/settings', overrides = null } = {}) {
  const P = { ...(CFG.poster || {}), ...(overrides || {}) };
  const [c1, c2, c3, accent] = POSTER_THEMES[P.theme] || POSTER_THEMES.purple;
  const w = window.open('', '_blank');
  if (!w) return toast('Allow pop-ups for this site to print the poster.', 'error');
  const origin = location.origin, site = origin.replace(/^https?:\/\//, '');
  const brand = esc(CFG.brand || 'Master VTU');
  const logoTxt = brand.includes('_') ? brand.replace('_', '_<em>') + '</em>' : brand.replace(/ (\S+)$/, ' <em>$1</em>');
  const target = refCode ? `/#signup?ref=${refCode}` : '/';
  const naira = n => '₦' + Number(n).toLocaleString('en-NG');
  // Cheapest 1GB per network, and the cheapest data overall, from the live price list.
  const nets = [['MTN', 'mtn.svg'], ['Airtel', 'airtel.png'], ['Glo', 'glo.png'], ['9mobile', '9mobile.svg']];
  const oneGb = nets.map(([n, img]) => { const p = (CAT.plans || []).filter(x => x.network === n && x.size === '1GB').map(x => ({ ...x, price: x.normalPrice ?? x.price })).sort((a, b) => a.price - b.price)[0]; return p ? { n, img, price: p.price } : null; }).filter(Boolean); // customer prices, even when an agent prints it
  const cheapest = oneGb.length ? Math.min(...oneGb.map(x => x.price)) : null;
  const disc = Math.round((CFG.fees?.airtimeDiscount || 0) * 100);
  const gift = CFG.fees?.welcomeBonus > 0 ? CFG.fees.welcomeBonus : 0;
  // Kept short on purpose: up to 9 services (name only) and a few reasons, so the poster reads at a glance.
  // Built from what is switched on right now, so new services appear by themselves.
  const autoServices = [['📶', 'Data'], ['📱', disc ? `Airtime ${disc}% off` : 'Airtime'], ['💡', 'Electricity'], ['📺', 'DStv · GOtv'], ['🎓', 'Exam PINs'],
    CFG.services?.betting !== false && CAT.betting ? ['⚽', 'Betting top-up'] : null,
    shownServices().includes('internet') ? ['🌐', 'Smile internet'] : null,
    CFG.boostReady ? ['❤️', 'Social boost'] : null,
    CFG.otpReady ? ['🔐', 'OTP numbers'] : null,
    CFG.smsReady && CFG.services?.sms !== false ? ['✉️', 'Bulk SMS'] : null,
    CFG.sellAirtime?.enabled ? ['💸', 'Airtime to cash'] : ['🖨️', 'Recharge cards']].filter(Boolean).slice(0, 9);
  const services = (P.services?.length ? P.services.map(([t]) => ['', esc(t)]).slice(0, 6) : autoServices);
  const autoBenefits = [CFG.dva ? 'Your own bank account: transfer to fund' : null, 'Delivered in seconds, 24/7', 'Failed order? Instant refund', 'Real people on WhatsApp'].filter(Boolean);
  const benefits = P.benefits?.length ? P.benefits.map(esc).slice(0, 3) : autoBenefits;
  const familyImg = P.showPicture === false ? '' : `${origin}/poster-picture?v=${encodeURIComponent(P.picture || 'family')}`;
  const showPrices = P.showPrices !== false && oneGb.length;
  // Admin's own headline; "{price}" is replaced by the cheapest 1GB price.
  const headline = P.headline ? esc(P.headline).replace('{price}', cheapest ? `<span>${naira(cheapest)}</span>` : '')
    : `${cheapest ? `1GB data from <span>${naira(cheapest)}</span>` : 'Cheap data, airtime &amp; bills'}`;
  const subheading = esc(P.subheading || 'Data, airtime, bills, social boost and more for the whole family, in seconds.');
  const offer = refCode
    ? `<b>Use my code <span class="code">${esc(refCode)}</span> when you sign up</b>${P.offer ? `. ${esc(P.offer)}` : gift ? ` and start your <b>${naira(gift)} welcome gift</b>.` : '.'}`
    : P.offer ? `<b>${esc(P.offer)}</b>` : gift ? `<b>New here? Sign up free and start your ${naira(gift)} welcome gift.</b>` : '<b>Sign up free. No monthly fees.</b>';
  w.document.write(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${brand} poster</title>
<style>
  *{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact}
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#E9E7F0;color:#0F0B1E}
  .bar{position:sticky;top:0;z-index:2;background:#E9E7F0;max-width:210mm;margin:0 auto;display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 10px}
  .bar button{font:inherit;font-weight:700;padding:11px 18px;border-radius:10px;border:0;background:#4F2BD9;color:#fff;cursor:pointer}
  .bar button.ghost{background:#fff;color:#2A2350;border:1.5px solid #D5D0EA}
  .wrap{overflow-x:auto;padding:0 0 20px}
  .poster{width:210mm;height:297mm;margin:0 auto;background:#fff;display:flex;flex-direction:column;overflow:hidden}
  .top{position:relative;background:linear-gradient(150deg,${c1} 0%,${c2} 60%,${c3} 100%);color:#fff;padding:12mm 14mm 0;overflow:hidden}
  .top::after{content:"";position:absolute;right:-30mm;top:-30mm;width:110mm;height:110mm;border-radius:50%;background:rgba(255,255,255,.07)}
  .logo{display:inline-flex;align-items:center;gap:9px;font-weight:900;font-size:22px}
  .logo i{width:34px;height:34px;border-radius:10px;background:#fff;display:inline-flex;align-items:center;justify-content:center}
  .logo em{font-style:normal;color:#FF8A5B}
  .hero{display:grid;grid-template-columns:1fr 82mm;gap:6mm;align-items:end;position:relative;z-index:1}
  .hero.nofam{grid-template-columns:1fr}
  .copy{padding-bottom:10mm}
  .top h1{font-size:40px;line-height:1.05;margin:9mm 0 4mm;font-weight:900;letter-spacing:-.02em}
  .top h1 span{color:#FFD24A;white-space:nowrap}
  .top p{margin:0;font-size:15px;line-height:1.4;opacity:.9;max-width:95mm}
  .fam{width:82mm;height:82mm;object-fit:contain;object-position:bottom;display:block}
  .prices{display:flex;gap:3mm;margin:0 -14mm;padding:5mm 14mm;background:rgba(0,0,0,.22);position:relative;z-index:1}
  .price{flex:1;display:flex;align-items:center;gap:7px;background:#fff;color:#0F0B1E;border-radius:10px;padding:6px 8px}
  .price img{height:22px;width:22px;object-fit:contain;border-radius:5px}
  .price b{font-size:16px;line-height:1}.price small{display:block;font-size:10px;color:#6B6585;font-weight:600}
  .mid{flex:1;display:grid;grid-template-columns:1fr 70mm;gap:10mm;padding:8mm 14mm 8mm;align-items:center}
  h2{font-size:13px;text-transform:uppercase;letter-spacing:.12em;color:${accent};margin:0 0 4mm}
  .svc{display:grid;grid-template-columns:repeat(3,1fr);gap:3mm}
  .svc div{border-radius:14px;background:#F5F3FD;padding:${services.length > 6 ? '9px 4px' : '14px 6px'};text-align:center;font-size:${services.length > 6 ? 13 : 14}px;font-weight:800;color:#1E1838}
  .svc div i{display:block;font-style:normal;font-size:${services.length > 6 ? 22 : 28}px;margin-bottom:${services.length > 6 ? 4 : 6}px}
  .why{margin:${services.length > 6 ? 6 : 9}mm 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:${benefits.length > 3 ? 2.5 : 3.5}mm;font-size:${benefits.length > 3 ? 14 : 15}px;font-weight:600;color:#2A2350}
  .why li{display:flex;align-items:center;gap:8px}
  .why li::before{content:"✓";flex:0 0 20px;height:20px;border-radius:50%;background:#16A34A;color:#fff;font-size:12px;font-weight:900;display:flex;align-items:center;justify-content:center}
  .side{text-align:center}
  .qr{width:66mm;height:66mm;margin:0 auto;padding:3.5mm;border-radius:5mm;background:#fff;box-shadow:0 0 0 1.6mm ${accent},0 8px 22px rgba(40,20,120,.16)}
  .qr img{width:100%;height:100%;display:block}
  .scan{margin:5mm 0 1mm;font-size:18px;font-weight:900}
  .url{display:inline-block;font-size:15px;font-weight:900;color:#fff;background:${accent};padding:5px 12px;border-radius:999px;word-break:break-all}
  .offer{margin:0 14mm;background:#FFF4E5;border:2px dashed #FF9A3D;border-radius:12px;padding:10px 14px;text-align:center;font-size:15px;color:#5A3200}
  .offer .code{background:#FF7A45;color:#fff;padding:1px 8px;border-radius:6px;letter-spacing:.06em}
  .note{margin:3mm 14mm 0;text-align:center;font-size:13px;font-weight:700;color:#2A2350}
  .foot{margin-top:6mm;background:#F4F2FB;padding:4.5mm 14mm;display:flex;justify-content:center;gap:18px;font-size:12.5px;color:#3A3355;flex-wrap:wrap}
  .foot b{color:#0F0B1E}
  @media print{body{background:#fff}.bar{display:none}.wrap{padding:0;overflow:visible}.poster{margin:0}@page{size:A4;margin:0}}
</style></head><body>
<div class="bar"><button class="ghost" id="goBack">← Back</button><button id="printNow">Print / Save as PDF</button></div>
<div class="wrap"><div class="poster">
  <div class="top">
    <div class="logo"><i><svg viewBox="0 0 24 24" width="20" height="20"><path fill="${accent}" d="M13 2 4 14h6l-1 8 9-12h-6l1-8z"/></svg></i><span>${logoTxt}</span></div>
    <div class="hero${familyImg ? '' : ' nofam'}" id="hero">
      <div class="copy"><h1>${headline}</h1><p>${subheading}</p></div>
      ${familyImg ? `<img class="fam" id="fam" src="${familyImg}" alt="">` : ''}
    </div>
    ${showPrices ? `<div class="prices">${oneGb.map(x => `<div class="price"><img src="${origin}/images/networks/${x.img}" alt="${x.n}"><div><b>${naira(x.price)}</b><small>1GB ${x.n}</small></div></div>`).join('')}</div>` : '<div style="height:6mm"></div>'}
  </div>
  <div class="mid">
    <div>
      <h2>All in one app</h2>
      <div class="svc">${services.map(([i, t]) => `<div>${i ? `<i>${i}</i>` : ''}${t}</div>`).join('')}</div>
      <ul class="why">${benefits.map(b => `<li>${b}</li>`).join('')}</ul>
    </div>
    <div class="side">
      <div class="qr"><img src="${qrSrc(target)}" alt="QR code"></div>
      <div class="scan">Scan to start</div>
      <div class="url">${esc(site)}</div>
    </div>
  </div>
  <div class="offer">${offer}</div>${P.note ? `<div class="note">${esc(P.note)}</div>` : ''}
  <div class="foot"><span>Help: <b>${esc(contactLine())}</b></span><span><b>${esc(CFG.support?.email || '')}</b></span></div>
</div></div></body></html>`);
  w.document.close();
  const fam = w.document.getElementById('fam');
  const noFam = () => { fam.remove(); w.document.getElementById('hero').classList.add('nofam'); };
  if (fam) { if (fam.complete && !fam.naturalWidth) noFam(); else fam.addEventListener('error', noFam); }
  w.document.getElementById('printNow').addEventListener('click', () => w.print());
  // Back: close the poster tab. Where that isn't allowed (some phones and installed apps), go back to the app instead.
  w.document.getElementById('goBack').addEventListener('click', () => {
    try { w.close(); } catch { /* ignore */ }
    setTimeout(() => { try { if (!w.closed) w.location.href = `${origin}/#${back}`; } catch { /* ignore */ } }, 250);
  });
}
















/* =====================================================================
   GLOBAL EVENTS + INIT
   ===================================================================== */
document.addEventListener('click', e => {
  const t = e.target;
  if (t.closest('#siteMenu button')) closeSiteMenu();
  const buy = t.closest('[data-buy]');
  if (buy) { e.preventDefault(); startOrder(buy.dataset.buy); return; }
  if (t.closest('[data-install]')) { closeDrawer(); installApp(); return; }
  const goEl = t.closest('[data-go]');
  if (goEl) { e.preventDefault(); const dest = goEl.dataset.go; if (!$('#modalRoot').hidden) { modalOnClose = null; closeModal(); } go(dest); return; }
  const cp = t.closest('[data-copy]'); if (cp) { e.preventDefault(); copyText(cp.dataset.copy); return; }
  if (t.closest('[data-close]')) { if (t.closest('a[href]')) modalOnClose = null; closeModal(); return; }
  if (t.id === 'modalRoot') { closeModal(); return; }
  const sc = t.closest('[data-scroll]');
  if (sc) {
    const id = sc.dataset.scroll;
    const net = sc.dataset.net;
    const doScroll = () => {
      // "See all MTN plans": open the price list on that network, not the first one.
      if (net) $(`#homePx [data-px="net"] [data-v="${CSS.escape(net)}"]`)?.click();
      (net && document.getElementById('homePx') || document.getElementById(id))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    if (parseHash().parts[0]) { go(''); setTimeout(doScroll, 80); } else doScroll();
    return;
  }
  if (t.closest('#bellBtn')) { openNotifications(); return; }
  if (t.closest('[data-theme-toggle]')) { toggleTheme(); return; }
  if (t.closest('[data-logout]')) { logout(); return; }
  const lg = t.closest('[data-legal]'); if (lg) { e.preventDefault(); openLegal(lg.dataset.legal); return; }
  if (t.closest('[data-setpin]')) { createPinFlow().then(ok => ok && render()); return; }
  const tx = t.closest('[data-txn]');
  if (tx) { const tr = TXN_CACHE.get(tx.dataset.txn); if (tr) showReceipt(tr); }
});
document.addEventListener('input', e => {
  if (e.target.matches('[data-digits]')) {
    const max = e.target.maxLength > 0 ? e.target.maxLength : 20;
    const v = e.target.value.replace(/\D/g, '').slice(0, max);
    if (v !== e.target.value) e.target.value = v;
  }
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (!$('#modalRoot').hidden) closeModal(); else { closeDrawer(); closeSiteMenu(); } } });
function closeSiteMenu() { $('.site-nav')?.classList.remove('menu-open'); $('#siteMenuBtn')?.setAttribute('aria-expanded', 'false'); }
window.addEventListener('scroll', () => { $('.site-nav')?.classList.toggle('scrolled', window.scrollY > 8); }, { passive: true });
// Moving to another page (including the phone's Back button) closes any open dialog as "Cancel", so a
// "Confirm purchase" box from one page can never be left sitting on top of a different page.
window.addEventListener('hashchange', () => { if (!$('#modalRoot').hidden) closeModal(); render(); });
window.addEventListener('offline', () => { $('#offlineBar').hidden = false; });
window.addEventListener('online', () => { $('#offlineBar').hidden = true; });

(async function init() {
  // A gift link (/g/<token>) opens the claim page; the address becomes the app's own (/#gift/<token>).
  const giftPath = /^\/g\/([A-Za-z0-9_-]{20,40})\/?$/.exec(location.pathname);
  if (giftPath) history.replaceState(null, '', '/#gift/' + giftPath[1]);
  // A request link (/r/<token>) opens the request on the Send & request page (after signing up or logging in).
  const reqPath = /^\/r\/([A-Za-z0-9_-]{20,40})\/?$/.exec(location.pathname);
  if (reqPath) history.replaceState(null, '', '/#app/send?link=' + reqPath[1]);
  // A money link (/m/<token>) opens the claim screen on the Send money page (after signing up or logging in).
  const cashPath = /^\/m\/([A-Za-z0-9_-]{20,40})\/?$/.exec(location.pathname);
  if (cashPath) history.replaceState(null, '', '/#app/send?cash=' + cashPath[1]);
  startTranslating();
  applyTheme(pref.get('theme', null) || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  $('#menuBtn').addEventListener('click', openDrawer);
  $('#backBtn').addEventListener('click', goBack);
  $('#scrim').addEventListener('click', closeDrawer);
  $('#siteMenuBtn').addEventListener('click', () => {
    const open = $('.site-nav').classList.toggle('menu-open');
    $('#siteMenuBtn').setAttribute('aria-expanded', String(open));
  });
  document.documentElement.classList.add('reveal-on');
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
    navigator.serviceWorker.register('/sw.js').then(watchForUpdates).catch(() => { /* optional */ });
  }
  $$('.brand-name').forEach(el => { el.innerHTML = brandHTML(); });
  $('#yr').textContent = new Date().getFullYear();
  try {
    const b = await api('/bootstrap');
    CFG = b.config; CAT = b.catalog; me = b.user; CFG._for = pricingKey();
    try { sessionStorage.removeItem('mt_boot_retry'); } catch { /* private mode */ }
    setTimeout(detectApp, 1200);
  } catch (err) {
    const offline = navigator.onLine === false;
    $('#boot').innerHTML = `<div class="empty"><div class="em-ic"><i class="fa-solid ${offline ? 'fa-wifi' : 'fa-signal'}"></i></div><h4>${offline ? 'No internet connection' : err.code === 'NETWORK' ? 'Your network is weak or unstable' : 'Can’t open Master VTU right now'}</h4><p>${esc(err.message)}</p><button class="btn btn-primary btn-sm" id="retryBoot">Try again</button><p class="faint" style="font-size:.8rem;margin-top:.6rem">We’ll try again by ourselves when your connection comes back.</p></div>`;
    window.addEventListener('online', () => location.reload(), { once: true });
    $('#retryBoot').addEventListener('click', () => location.reload());
    // Keep trying quietly in the background too: a weak signal usually comes back within seconds.
    // Only for network trouble, and at most 3 times in a row (a server error must not reload the page forever).
    let tries = 0; try { tries = Number(sessionStorage.getItem('mt_boot_retry') || 0); } catch { /* private mode */ }
    if ((err.code === 'NETWORK' || offline) && tries < 3) {
      const probe = setInterval(() => { fetch('/api/health', { cache: 'no-store' }).then(r => { if (r.ok) { clearInterval(probe); try { sessionStorage.setItem('mt_boot_retry', String(tries + 1)); } catch { /* */ } location.reload(); } }).catch(() => {}); }, 8000);
    }
    return;
  }
  $('#demoPill').hidden = !CFG.demoMode;
  applyStoreStatus();
  startStoreBrand();
  $('#footDemo').textContent = CFG.demoMode ? 'Demo mode · payments are simulated' : '';
  $('#footContact').innerHTML = `<a href="tel:${esc(CFG.support.phone.replace(/\s/g, ''))}"><i class="fa-solid fa-phone"></i>${esc(CFG.support.phone)}</a>
    ${CFG.support.phone2 ? `<a href="tel:${esc(CFG.support.phone2.replace(/\s/g, ''))}"><i class="fa-solid fa-phone"></i>${esc(CFG.support.phone2)} <small>(calls only)</small></a>` : ''}
    <a href="mailto:${esc(CFG.support.email)}"><i class="fa-solid fa-envelope"></i>${esc(CFG.support.email)}</a>
    <a href="https://wa.me/${esc(CFG.support.whatsapp)}" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i>WhatsApp support</a>
    <div class="fi"><i class="fa-solid fa-location-dot"></i>${esc(CFG.support.address)}</div>
    ${CFG.support.cac ? `<div class="fi"><i class="fa-solid fa-building-columns"></i>Operated by ${esc(CFG.support.cac)}</div>` : ''}
    <div class="socials">${[['waChannel', 'fa-whatsapp'], ['instagram', 'fa-instagram'], ['facebook', 'fa-facebook'], ['twitter', 'fa-x-twitter'], ['tiktok', 'fa-tiktok']].filter(([k]) => CFG.support[k]).map(([k, ic]) => `<a href="${esc(CFG.support[k])}" target="_blank" rel="noopener" aria-label="${k}"><i class="fa-brands ${ic}"></i></a>`).join('')}</div>
    <div class="paystack-badge"><i class="fa-solid fa-lock"></i> Payments secured by <strong>Paystack</strong></div>`;
  $('#waFab').href = `https://wa.me/${encodeURIComponent(CFG.support.whatsapp)}`;
  if (!navigator.onLine) $('#offlineBar').hidden = false;
  // Back from Paystack (?reference=…): clean the address bar, open the wallet and confirm the payment.
  const qs = new URLSearchParams(location.search);
  const psRef = qs.get('reference') || qs.get('trxref'), payLinkId = qs.get('paylink');
  if (psRef && payLinkId && /^[A-Za-z0-9_-]{8,20}$/.test(payLinkId)) history.replaceState(null, '', `${location.pathname}#pay/${payLinkId}?ref=${encodeURIComponent(psRef)}`); // a customer paying an agent's link
  else if (psRef) history.replaceState(null, '', location.pathname + '#app/fund');
  await render();
  if (psRef && !payLinkId) handlePaystackReturn(psRef);
  // Arrived from "Open in Safari" on an iPhone: show the install steps straight away.
  if (new URLSearchParams(location.search).get('install') === '1') {
    history.replaceState(null, '', location.pathname + location.hash);
    if (!isInstalled()) setTimeout(() => { if ($('#modalRoot').hidden) installApp(); }, 900);
  }
})();
