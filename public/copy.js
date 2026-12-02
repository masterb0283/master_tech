// "Copy code" page opened from our emails. The code is in the address after "#", which never reaches the server.
(function () {
  var code = decodeURIComponent(location.hash.slice(1)).replace(/[^0-9A-Za-z]/g, '').slice(0, 12);
  var box = document.getElementById('code'), btn = document.getElementById('copyBtn'), msg = document.getElementById('msg');
  if (!code) { box.textContent = '—'; msg.textContent = 'No code found. Open the code from your email again.'; btn.hidden = true; return; }
  box.textContent = code;
  // Remove the code from the address bar and history once it's on screen.
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
  function fallback() {
    var t = document.createElement('textarea'); t.value = code; t.setAttribute('readonly', ''); t.style.position = 'fixed'; t.style.opacity = '0';
    document.body.appendChild(t); t.select(); var ok = false; try { ok = document.execCommand('copy'); } catch (e) { ok = false; } document.body.removeChild(t); return ok;
  }
  function done(ok) {
    if (ok) { btn.textContent = '✓ Copied'; btn.className = 'done'; msg.textContent = 'Now go back to MASTER_TECH and paste it.'; }
    else { msg.textContent = 'Press and hold the code to copy it.'; var r = document.createRange(); r.selectNodeContents(box); var s = getSelection(); s.removeAllRanges(); s.addRange(r); }
  }
  function copy() {
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(code).then(function () { done(true); }, function () { done(fallback()); });
    else done(fallback());
  }
  btn.addEventListener('click', copy);
  // Many phones allow copying straight away; if not, the button still works.
  if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(code).then(function () { done(true); }, function () {});
})();
