// Master VTU admin panel. Loaded only when an admin opens #admin (see loadAdminJs in app.js), so customers never
// download it. A classic script like app.js: it shares app.js's globals (api, $, esc, CFG, me, ADMIN_UNTIL...).
'use strict';
/** The poster picture, made no bigger than 1000px (sharp enough to print), as JPEG, or WebP/PNG to keep a see-through background. */
function posterPicture(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\/(jpeg|png|webp)$/.test(file.type)) return reject(new Error('Please choose a JPG, PNG or WebP picture.'));
    if (file.size > 20 * 1024 * 1024) return reject(new Error('That picture is too large (over 20 MB).'));
    const reader = new FileReader(), img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1000 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, c.width, c.height);
      const clear = file.type !== 'image/jpeg';
      const tryType = (type, q) => new Promise(r => c.toBlob(b => r(b && b.type === type ? b : null), type, q));
      (async () => {
        let b = clear ? (await tryType('image/webp', 0.9)) || (await tryType('image/png')) : await tryType('image/jpeg', 0.88);
        if (b && b.size > 1.9 * 1024 * 1024) b = await tryType('image/jpeg', 0.8); // too big: give up the see-through background
        b ? resolve(b) : reject(new Error('Couldn’t read that picture. Try another one.'));
      })();
    };
    img.onerror = () => reject(new Error('Couldn’t read that picture. Try another one.'));
    reader.onload = () => { img.src = reader.result; };
    reader.onerror = () => reject(new Error('Couldn’t read that picture. Try another one.'));
    reader.readAsDataURL(file);
  });
}
async function adminWithdrawals(isStale) {
  const status = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || 'pending';
  const d = await api('/admin/withdrawals?status=' + status);
  if (isStale()) return;
  const ps = d.paystack || {}, low = ps.balance != null && ps.balance < (ps.lowBalance || 0);
  $('#adminBody').innerHTML = `
    <div class="card pad" style="margin-bottom:1rem;display:flex;gap:.8rem;align-items:center;flex-wrap:wrap">
      <span class="txn-ic" style="--c:#0F766E"><i class="fa-solid fa-building-columns"></i></span>
      <div style="flex:1;min-width:180px"><strong>${ps.connected ? `Paystack balance: <span class="mono" style="color:${low ? 'var(--danger)' : 'inherit'}">${ps.balance == null ? 'unavailable' : fmt2(ps.balance)}</span>` : 'Paystack isn’t connected'}</strong>
        <small class="muted" style="display:block">${!ps.connected ? 'Withdrawals are paid by hand from your bank.' : ps.autoPay ? `Automatic payouts are <b>on</b>: safe withdrawals up to ${fmt(d.settings.instantMax)} are paid at once.` : 'Automatic payouts are <b>off</b>: tap Pay with Paystack on each one, or pay from your bank.'}${low ? ' <b style="color:var(--danger)">Low: top up your Paystack balance.</b>' : ''}</small></div>
      <button class="btn btn-ghost btn-sm" id="wdSettings"><i class="fa-solid fa-sliders"></i> Fees & payouts</button></div>
    ${d.approval ? `<div class="card pad" style="margin-bottom:1rem">
      <div class="card-head"><h3><i class="fa-solid fa-shield-halved" style="color:var(--brand);margin-right:.4rem"></i>Transfer approval</h3>${d.approval.last ? `<span class="pill ${d.approval.last.ok ? 'success' : 'failed'}">${d.approval.last.ok ? 'Working' : 'Last one blocked'}</span>` : '<span class="pill pending">Not used yet</span>'}</div>
      <p class="muted" style="font-size:.85rem;margin:0 0 .7rem">Paystack asks this address before sending any transfer. Only withdrawals this app is paying get through, so a stolen secret key can’t be used to send money. To turn it on: Paystack › Settings › Preferences › Transfer Approval › tick <b>Confirm transfers in live mode</b>, paste this address, save.</p>
      <div class="input-wrap" style="margin-bottom:.6rem"><input class="input mono" readonly value="${esc(d.approval.url)}" style="font-size:.78rem;padding-right:3rem" aria-label="Approval URL"><span class="trail"><button class="icon-btn sm" data-copy="${esc(d.approval.url)}" aria-label="Copy approval URL"><i class="fa-regular fa-copy"></i></button></span></div>
      ${d.approval.last ? `<p class="faint" style="font-size:.8rem;margin:0 0 .6rem">Last check ${esc(timeAgo(d.approval.last.at))}: ${d.approval.last.ok ? (d.approval.last.manual ? 'allowed (your own transfer)' : 'approved') : 'blocked'} · ${esc(d.approval.last.why || '')}</p>` : ''}
      ${d.approval.manualUntil ? `<div class="notice" style="margin-bottom:.6rem"><i class="fa-solid fa-hand"></i> Your own dashboard transfers are allowed until ${esc(new Date(d.approval.manualUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}.</div><button class="btn btn-ghost btn-sm" data-manual="0">Stop allowing now</button>` : '<button class="btn btn-ghost btn-sm" data-manual="30" style="white-space:normal;max-width:100%"><i class="fa-solid fa-hand"></i> Allow my own transfers (30 min)</button> <small class="faint" style="display:block;margin-top:.35rem">Use this before sending money yourself on the Paystack dashboard.</small>'}
    </div>` : ''}
    <div class="seg" style="margin-bottom:1rem">${[['pending', `To pay (${d.counts.pending})`], ['paid', `Paid (${d.counts.paid})`], ['rejected', `Returned (${d.counts.rejected})`]].map(([k, l]) => `<button data-go="admin/withdrawals?status=${k}" class="${k === status ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>
    <div class="card pad">${d.withdrawals.length ? `<div class="ticket-list">${d.withdrawals.map(w => `<div class="ticket" data-wd="${esc(w.id)}">
      <div class="ticket-top"><div><strong>${fmt2(w.amount)} to ${esc(w.accountName)}</strong><small>${esc(w.userName)} · ${esc(w.userPhone)} · ${esc(w.ref)} · ${esc(timeAgo(w.createdAt))}</small></div>${wdPill(w.status)}</div>
      <div class="ticket-txn"><b>${esc(w.bankName)}</b> · <span class="mono">${esc(w.accountNumber)}</span> <button class="icon-btn sm" data-copy="${esc(w.accountNumber)}" aria-label="Copy account number"><i class="fa-regular fa-copy"></i></button>
        ${w.nameMatch ? '<span class="pill success">Name matches</span>' : '<span class="pill failed">Name does not match the customer</span>'}</div>
      ${w.status === 'paid' ? `<div class="ticket-txn">Bank ref: <span class="mono">${esc(w.paidRef)}</span></div>` : ''}${w.status === 'rejected' ? `<div class="ticket-txn">Reason: ${esc(w.note)}</div>` : ''}
      ${w.status !== 'pending' && w.viaPaystack ? '<div class="ticket-txn faint">Paid through Paystack</div>' : ''}
      ${w.status === 'pending' && w.sending ? '<div class="ticket-txn"><span class="pill pending"><i class="fa-solid fa-spinner fa-spin"></i> Paystack is sending it</span> <small class="faint">We check every 5 minutes. Don’t pay it by hand.</small></div>' : ''}
      ${w.status === 'pending' && w.payoutState === 'otp' ? '<div class="ticket-txn" style="color:var(--warn)"><i class="fa-solid fa-key"></i> Paystack is waiting for your transfer OTP: finish it on Paystack. Pay by hand only if you cancel it there.</div>' : ''}
      ${w.status === 'pending' && !w.sending && w.payoutError ? `<div class="ticket-txn" style="color:var(--danger)"><i class="fa-solid fa-circle-exclamation"></i> ${esc(w.payoutError)}</div>` : ''}
      ${w.status === 'pending' && !w.sending && !w.payoutError && ps.autoPay && w.instantBlock ? `<div class="ticket-txn faint">Not paid automatically: ${esc(w.instantBlock)}</div>` : ''}
      ${w.status === 'pending' && !w.sending ? `<div class="ticket-actions">${ps.connected && w.canPaystack && w.payoutState !== 'otp' ? '<button class="btn btn-primary btn-sm" data-paystack><i class="fa-solid fa-paper-plane"></i> Pay with Paystack</button>' : ''}<button class="btn ${ps.connected && w.canPaystack ? 'btn-soft' : 'btn-primary'} btn-sm" data-paid><i class="fa-solid fa-check"></i> Mark as paid</button><button class="btn btn-ghost btn-sm" data-reject>Reject and refund</button></div>` : ''}</div>`).join('')}</div>`
      : emptyState('fa-building-columns', 'Nothing here', status === 'pending' ? 'No withdrawal is waiting to be paid.' : 'No withdrawals in this list.')}
      ${status === 'pending' && d.withdrawals.length ? `<p class="faint" style="font-size:.8rem;margin-top:1rem">${ps.connected ? '<b>Pay with Paystack</b> sends it from your Paystack balance and marks it paid by itself. Or ' : ''}send the money from your bank app, then tap <b>Mark as paid</b> and enter the transfer reference (session ID). Rejecting returns the amount and fee to the customer.</p>` : ''}</div>`;
  $('#wdSettings').addEventListener('click', () => wdSettingsModal(d.settings, ps));
  $$('[data-manual]').forEach(b => b.addEventListener('click', async () => {
    setBusy(b, true, 'Saving…');
    try { const r = await api('/admin/withdrawals/allow-manual', { method: 'POST', body: { minutes: Number(b.dataset.manual) } }); toast(r.until ? 'Your own transfers are allowed for 30 minutes.' : 'Stopped: only the app’s withdrawals get through.'); }
    catch (err) { toast(err.message, 'error'); }
    render();
  }));
  $('#adminBody').addEventListener('click', async e => {
    const card = e.target.closest('[data-wd]'); if (!card) return;
    const w = d.withdrawals.find(x => x.id === card.dataset.wd); if (!w) return;
    const pay = e.target.closest('[data-paystack]');
    if (pay) {
      if (!(await confirmDialog({ title: `Pay ${fmt2(w.amount)} with Paystack?`, message: `From your Paystack balance to ${w.bankName} ${w.accountNumber} · ${w.accountName}.`, okText: 'Send now' }))) return;
      setBusy(pay, true, 'Sending…');
      try {
        const r = await api(`/admin/withdrawals/${encodeURIComponent(w.id)}/paystack`, { method: 'POST', body: {} });
        toast({ paid: 'Paid. The customer has been told.', sent: 'Sent. Paystack is processing it; it will be marked paid by itself.', refunded: 'The bank refused it: the customer got their money back.', otp: 'Paystack is asking for your transfer OTP. Finish it on Paystack.', manual: `Not sent: ${r.reason || 'try again'}`, skip: r.reason || 'Already handled.' }[r.state] || 'Done.', r.state === 'manual' ? 'error' : undefined);
      } catch (err) { toast(err.message, 'error'); }
      render(); return;
    }
    const paid = !!e.target.closest('[data-paid]'), reject = !!e.target.closest('[data-reject]');
    if (!paid && !reject) return;
    const box = openModal(`<h3>${paid ? 'Mark as paid' : 'Reject and refund'}</h3><p class="faint" style="font-size:.85rem;margin:.3rem 0 1rem">${fmt2(w.amount)} to ${esc(w.bankName)} ${esc(w.accountNumber)} · ${esc(w.accountName)}</p>
      <form id="wdAct" novalidate><div class="field"><label>${paid ? 'Bank transfer reference (session ID)' : 'Reason (shown to the customer)'}</label><input class="input" name="v" maxlength="${paid ? 80 : 200}" autocomplete="off"><div class="err"></div></div>
      <button class="btn ${paid ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${paid ? 'Confirm paid' : `Reject and refund ${fmt2(w.amount + w.fee)}`}</button></form>`);
    const f = $('#wdAct', box);
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const v = f.elements.v.value.trim();
      if ((paid && v.length < 4) || (!paid && v.length < 3)) return fieldError(f, 'v', paid ? 'Enter the transfer reference.' : 'Tell the customer why.');
      try { await api(`/admin/withdrawals/${encodeURIComponent(w.id)}/${paid ? 'paid' : 'reject'}`, { method: 'POST', body: paid ? { reference: v } : { note: v } }); closeModal(); toast(paid ? 'Marked as paid. The customer has been told.' : 'Rejected. The money is back in their wallet.'); render(); }
      catch (err) { toast(err.message, 'error'); }
    });
  });
}
/** Withdrawal fees, limits and automatic Paystack payouts (Admin › Withdrawals › Fees & payouts). */
function wdSettingsModal(c, ps) {
  const num = (k, label, hint, max = 9) => `<div class="field"><label>${label}</label><input class="input mono" name="${k}" ${k === 'feePercent' ? 'inputmode="decimal" maxlength="5"' : `data-digits inputmode="numeric" maxlength="${max}"`} value="${esc(String(c[k]))}">${hint ? `<div class="hint">${hint}</div>` : ''}<div class="err"></div></div>`;
  const box = openModal(`<h3>Withdrawal fees & payouts</h3>
    <form id="wdSet" novalidate style="margin-top:.8rem">
      <div class="settings-row"><div class="sr-txt"><strong>Withdrawals on</strong><small>Off: customers can’t ask for new withdrawals.</small></div><label class="switch"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}><span></span></label></div>
      <h4 style="margin:1rem 0 .4rem">Fee</h4>
      <div class="row2">${num('fee', 'Flat fee (₦)', '', 5)}${num('feePercent', 'Or % of the amount', 'When that is more than the flat fee')}${num('feeCap', 'Fee cap (₦)', '0 = no cap', 6)}</div>
      <p class="faint" id="wdFeeEx" style="font-size:.8rem;margin:-.3rem 0 .6rem"></p>
      <h4 style="margin:1rem 0 .4rem">Limits</h4>
      <div class="row2">${num('min', 'Minimum (₦)')}${num('max', 'Maximum each (₦)')}${num('daily', 'Per customer a day (₦)')}${num('holdHours', 'Hold new deposits (hours)', 'Money added this recently can’t be withdrawn yet', 3)}</div>
      <h4 style="margin:1rem 0 .4rem">Automatic payouts (Paystack)</h4>
      ${ps.connected ? '' : '<div class="notice"><i class="fa-solid fa-circle-info"></i> Connect Paystack first (PAYSTACK_SECRET_KEY).</div>'}
      <div class="settings-row"><div class="sr-txt"><strong>Pay safe withdrawals at once</strong><small>Only to an account Paystack checked, in the customer’s own name, for customers who have bought before. The first withdrawal to each new bank account always waits for you. Before turning on: enable Transfers on Paystack and turn off the transfer OTP.</small></div><label class="switch"><input type="checkbox" name="autoPay" ${c.autoPay ? 'checked' : ''} ${ps.connected ? '' : 'disabled'}><span></span></label></div>
      <div class="row2">${num('instantMax', 'Instant limit each (₦)', 'Larger ones wait for you')}${num('autoDaily', 'Instant total a day, all customers (₦)')}${num('lowBalance', 'Warn me below (₦)', 'Telegram alert when the Paystack balance drops below this')}</div>
      <button class="btn btn-primary btn-block" type="submit" style="margin-top:.6rem">Save</button>
    </form>`);
  const f = $('#wdSet', box);
  const ex = () => { const v = k => Number(f.elements[k].value) || 0; const fee = a => { let x = Math.max(v('fee'), Math.ceil(a * v('feePercent') / 100)); if (v('feeCap') > 0) x = Math.min(x, Math.max(v('feeCap'), v('fee'))); return x; };
    $('#wdFeeEx', box).textContent = `Fee on ₦5,000: ${fmt(fee(5000))} · ₦20,000: ${fmt(fee(20000))} · ₦100,000: ${fmt(fee(100000))}. Paystack charges about ₦10 / ₦25 / ₦50 per transfer.`; };
  f.addEventListener('input', ex); ex();
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); clearErrors(f);
    const body = { enabled: f.elements.enabled.checked, autoPay: f.elements.autoPay.checked };
    for (const k of ['fee', 'feePercent', 'feeCap', 'min', 'max', 'daily', 'holdHours', 'instantMax', 'autoDaily', 'lowBalance']) body[k] = f.elements[k].value;
    try { await api('/admin/settings', { method: 'PATCH', body: { withdraw: body } }); closeModal(); toast('Withdrawal settings saved.'); render(); }
    catch (err) { const k = String(err.field || '').replace(/^withdraw\./, ''); if (f.elements[k]) fieldError(f, k, err.message); else toast(err.message, 'error'); }
  });
}
async function adminSms(isStale) {
  const status = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || 'pending';
  const d = await api('/admin/sms?status=' + status);
  if (isStale()) return;
  const mode = { live: ['success', 'Live'], sandbox: ['pending', 'Test mode (sandbox)'], demo: ['pending', 'Demo (simulated)'], off: ['failed', 'Off: no API token'] }[d.mode];
  $('#adminBody').innerHTML = `
    <div class="card pad" style="margin-bottom:1rem"><div class="kv">
      <div><span>BulkSMSNigeria</span><strong><span class="pill ${mode[0]}">${mode[1]}</span>${d.on ? '' : ' <span class="pill failed">Paused in Services</span>'}</strong></div>
      <div><span>Your SMS balance</span><strong class="mono">${d.balance != null ? fmt2(d.balance) : d.balanceError ? esc(d.balanceError) : '—'}</strong></div>
      <div><span>Price to customers / your cost (per page)</span><strong class="mono">${fmt2(d.price)} / ${fmt2(d.cost)}</strong></div>
      <div><span>Last 30 days</span><strong>${d.month.orders} message${d.month.orders === 1 ? '' : 's'} · ${d.month.pages.toLocaleString()} pages · ${fmt2(d.month.revenue)} sales · ${fmt2(d.month.profit)} profit</strong></div>
      <div><span>Shop sender name</span><strong>${esc(d.defaultSender || 'None')}</strong></div></div>
      ${d.mode === 'off' ? '<p class="faint" style="font-size:.8rem;margin-top:.8rem">Add your BulkSMSNigeria API token on Railway as <b>BULKSMS_API_TOKEN</b> to turn Bulk SMS on. Change prices in <a href="#admin/settings">Settings</a>.</p>' : '<p class="faint" style="font-size:.8rem;margin-top:.8rem">Keep your BulkSMSNigeria wallet topped up: messages fail (and customers are refunded) when it runs out. Change prices in <a href="#admin/settings">Settings</a>.</p>'}</div>
    <div class="seg" style="margin-bottom:1rem">${[['pending', `To approve (${d.counts.pending})`], ['approved', `Approved (${d.counts.approved})`], ['rejected', `Not approved (${d.counts.rejected})`]].map(([k, l]) => `<button data-go="admin/sms?status=${k}" class="${k === status ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>
    <div class="card pad">${d.senders.length ? `<div class="ticket-list">${d.senders.map(r => `<div class="ticket" data-sid="${esc(r.id)}">
      <div class="ticket-top"><div><strong>${esc(r.sender)}</strong><small>${esc(r.userName)} · ${esc(r.userPhone)} · ${esc(timeAgo(r.createdAt))}</small></div>${senderPill(r.status)}</div>
      <div class="ticket-txn">For: ${esc(r.purpose)}</div>${r.note ? `<div class="ticket-txn">Reason: ${esc(r.note)}</div>` : ''}
      ${r.status === 'pending' ? '<div class="ticket-actions"><button class="btn btn-primary btn-sm" data-approve><i class="fa-solid fa-check"></i> Approve</button><button class="btn btn-ghost btn-sm" data-reject>Reject</button></div>' : ''}</div>`).join('')}</div>`
      : emptyState('fa-comment-sms', 'Nothing here', status === 'pending' ? 'No sender name is waiting for approval.' : 'No sender names in this list.')}
      ${status === 'pending' && d.senders.length ? '<p class="faint" style="font-size:.8rem;margin-top:1rem">First register the name on your BulkSMSNigeria dashboard (Sender IDs) and wait for their approval. Then tap <b>Approve</b> here. If you approve a name they haven’t approved, the customer’s messages will fail and be refunded.</p>' : ''}</div>`;
  $('#adminBody').addEventListener('click', async e => {
    const card = e.target.closest('[data-sid]'); if (!card) return;
    const ok = !!e.target.closest('[data-approve]'), no = !!e.target.closest('[data-reject]');
    if (!ok && !no) return;
    const r = d.senders.find(x => x.id === card.dataset.sid); if (!r) return;
    const box = openModal(`<h3>${ok ? 'Approve' : 'Reject'} ${esc(r.sender)}?</h3><p class="faint" style="font-size:.85rem;margin:.3rem 0 1rem">${esc(r.userName)} · For: ${esc(r.purpose)}</p>
      <form id="sidAct" novalidate>
        ${ok ? '<p style="font-size:.88rem;margin:0 0 1rem">Only approve after BulkSMSNigeria has approved this name on your dashboard (Sender IDs).</p>'
          : '<div class="field"><label>Reason (shown to the customer)</label><input class="input" name="note" maxlength="200" autocomplete="off" placeholder="e.g. The name looks like a bank. Please use your business name."><div class="err"></div></div>'}
        <button class="btn ${ok ? 'btn-primary' : 'btn-danger'} btn-block" type="submit">${ok ? 'Approve' : 'Reject'}</button></form>`);
    const f = $('#sidAct', box);
    f.elements.note?.focus();
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const note = f.elements.note ? f.elements.note.value.trim() : '';
      if (no && note.length < 3) return fieldError(f, 'note', 'Tell the customer why.');
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
      try { await api(`/admin/sms/senders/${encodeURIComponent(r.id)}/${ok ? 'approve' : 'reject'}`, { method: 'POST', body: { note } }); closeModal(); toast(ok ? 'Approved. The customer has been told.' : 'Rejected. The customer has been told.'); render(); }
      catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
    });
  });
}
async function adminReminders(isStale) {
  const d = await api('/admin/reminders');
  if (isStale()) return;
  const ago = v => { const n = Math.floor((Date.now() - Date.parse(v)) / 86_400_000); return n <= 0 ? 'today' : n === 1 ? '1 day ago' : `${n} days ago`; };
  const status = !d.enabled ? '<div class="notice"><i class="fa-solid fa-circle-info"></i> Reminder emails are turned <b>off</b>. Turn them on in <a href="#admin/settings">Settings › Alerts & emails</a>.</div>'
    : d.approval ? `<p class="faint" style="font-size:.85rem;margin:0 0 1rem">Customers who haven’t bought anything for <b>${d.days} days</b> wait here, and those who signed up but never bought, on <b>day ${(d.newbieDays || [3, 15, 25]).join(', day ')}</b> after signing up. Nothing is sent until you approve it. Tap <b>See email</b> to read it, change the wording, then approve or don’t send.</p>`
    : `<div class="notice"><i class="fa-solid fa-circle-info"></i> Approval is off, so reminders are sent automatically in the daytime. To approve each one first, tick it in <a href="#admin/settings">Settings › Alerts & emails</a>.</div>`;
  $('#adminBody').innerHTML = `${status}
    <div style="display:flex;justify-content:flex-end;margin:0 0 .7rem"><button class="btn btn-soft btn-sm" id="rmWording"><i class="fa-solid fa-pen"></i> Edit wording</button></div>
    <div class="card pad"><div class="card-head"><h3>Waiting for approval</h3><span class="pill neutral">${d.waiting.length}</span></div>
    ${d.waiting.length ? `<label class="check" style="margin:.2rem 0 .6rem"><input type="checkbox" id="rmAll"> <b>Select all</b></label>
      <div class="ticket-list" id="rmList">${d.waiting.map(w => `<div class="ticket" style="display:flex;gap:.7rem;align-items:flex-start">
        <input type="checkbox" data-rm="${esc(w.id)}" aria-label="Select ${esc(w.name)}" style="margin-top:.3rem;width:1.1rem;height:1.1rem;flex:none">
        <div style="flex:1;min-width:0"><div class="ticket-top"><div><strong>${esc(w.name)}</strong>${w.tier === 'agent' ? ' <span class="pill neutral">Agent</span>' : ''}<small>${esc(w.email)} · ${esc(w.phone)}</small></div><span class="pill ${w.balance > 0 ? 'success' : 'neutral'}" style="margin-left:auto;flex:none" title="Wallet balance">${fmt2(w.balance)}</span></div>
        <div class="ticket-txn">${w.neverBought ? `<span class="pill neutral" style="font-size:.7rem">${w.step ? `Reminder ${w.step} of ${w.of}` : 'New'}</span> Signed up ${esc(ago(w.lastBuy))}, never bought${w.hasPin === false ? ' · no PIN yet' : ''}${w.funded === false ? ' · never funded' : ''}` : `Last bought ${esc(ago(w.lastBuy))}`} · <button class="btn btn-ghost btn-sm" data-pv="${esc(w.id)}" style="padding:.2rem .6rem"><i class="fa-regular fa-eye"></i> See email</button></div></div></div>`).join('')}</div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:1rem"><button class="btn btn-primary" id="rmSend" disabled><i class="fa-solid fa-paper-plane"></i> Send to selected</button><button class="btn btn-ghost" id="rmSkip" disabled>Don’t send to selected</button></div>
      <p class="faint" style="font-size:.78rem;margin-top:.6rem">Don’t send = no email this time; they come back here if they buy again and go quiet again.${d.mailLive ? '' : ' Email isn’t set up, so sent emails are only printed in the server log.'}</p>`
      : emptyState('fa-envelope-open-text', 'No one is waiting', `Customers appear here after ${d.days} days without buying, and on day ${(d.newbieDays || [3, 15, 25]).join(', ')} after signing up if they never bought.`)}
    </div>
    ${d.recent.length ? `<div class="card pad" style="margin-top:1rem"><div class="card-head"><h3>Recently reminded or skipped</h3></div><div class="ticket-list">${d.recent.map(r => `<div class="ticket"><div class="ticket-top"><div><strong>${esc(r.name)}</strong><small>${esc(r.email)}</small></div><span class="faint" style="font-size:.8rem">${esc(timeAgo(r.at))}</span></div></div>`).join('')}</div></div>` : ''}`;
  const body = $('#adminBody');
  const boxes = () => [...body.querySelectorAll('[data-rm]')];
  const picked = () => boxes().filter(c => c.checked).map(c => c.dataset.rm);
  const sync = () => {
    const n = picked().length, send = $('#rmSend'), skip = $('#rmSkip'), all = $('#rmAll');
    if (!send) return;
    send.disabled = skip.disabled = !n;
    send.innerHTML = `<i class="fa-solid fa-paper-plane"></i> Send to ${n ? n + ' selected' : 'selected'}`;
    if (all) all.checked = n > 0 && n === boxes().length;
  };
  async function act(kind, ids, custom = null) {
    try {
      const r = await api('/admin/reminders/' + kind, { method: 'POST', body: { ids, ...(custom ? { custom } : {}) } });
      if (kind === 'skip') toast(`Not sent: ${r.skipped} removed from the list.`);
      else if (r.error) toast(`Sent ${r.sent}, then the email service refused: ${r.error}`, 'error');
      else toast(`${r.sent} reminder${r.sent === 1 ? '' : 's'} ${r.mailLive ? 'sent' : 'printed in the server log'}.`);
      render();
    } catch (err) { toast(err.message, 'error'); }
  }
  body.addEventListener('change', e => { if (e.target.id === 'rmAll') boxes().forEach(c => { c.checked = e.target.checked; }); sync(); });
  body.addEventListener('click', async e => {
    if (e.target.closest('#rmWording')) return reminderWordingEditor();
    const pv = e.target.closest('[data-pv]');
    if (pv) {
      setBusy(pv, true, '…');
      try { reminderReview(await api(`/admin/reminders/${encodeURIComponent(pv.dataset.pv)}/preview`), pv.dataset.pv); } catch (err) { toast(err.message, 'error'); }
      setBusy(pv, false);
      return;
    }
    if (e.target.closest('#rmSend')) { const ids = picked(); if (ids.length && await confirmDialog({ title: `Send ${ids.length} reminder email${ids.length === 1 ? '' : 's'}?`, message: 'They go out now.', okText: 'Send' })) await act('send', ids); }
    if (e.target.closest('#rmSkip')) { const ids = picked(); if (ids.length) await act('skip', ids); }
  });
}
/** One customer's reminder: read it, change the wording for just them, then approve (send) or don't send. */
function reminderReview(p, id) {
  const box = openModal(`<h3>Review email</h3><p class="faint" style="font-size:.82rem;margin:.3rem 0 .8rem">To: ${esc(p.to)} · ${p.kind === 'newbie' ? 'new sign-up, never bought' : 'bought before'}</p>
    <form id="rvForm" novalidate>
      <div class="field"><label>Subject</label><input class="input" name="subject" maxlength="150" value="${esc(p.subject)}"><div class="err"></div></div>
      <div class="field"><label>Message</label><textarea class="input" name="message" rows="5" maxlength="2000" style="resize:vertical;height:auto;min-height:8.5rem;padding-top:.7rem;line-height:1.45">${esc(p.message)}</textarea><div class="err"></div>
        <small class="faint" style="font-size:.76rem">Changes here are for this customer only. The wallet balance, data price, button and (for new sign-ups) their next steps are added automatically.</small></div>
    </form>
    <button type="button" class="btn btn-ghost btn-sm" id="rvRefresh" style="margin:.2rem 0 .5rem"><i class="fa-solid fa-rotate"></i> Update preview</button>
    <iframe sandbox title="Email preview" style="width:100%;height:42vh;border:1px solid var(--border);border-radius:12px;background:#EEF0F4"></iframe>
    <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.8rem"><button class="btn btn-primary" id="rvSend" style="flex:1 1 9rem"><i class="fa-solid fa-check"></i> Approve &amp; send</button><button class="btn btn-ghost" id="rvSkip" style="flex:1 1 7rem"><i class="fa-solid fa-xmark"></i> Don’t send</button></div>`);
  const frame = box.querySelector('iframe'), f = box.querySelector('#rvForm');
  frame.srcdoc = p.html;
  const original = { subject: p.subject, message: p.message };
  const wording = () => ({ subject: f.elements.subject.value, message: f.elements.message.value });
  const edited = () => { const w = wording(); return w.subject.trim() !== original.subject || w.message.trim() !== original.message; };
  const showErr = err => { f.querySelectorAll('.err').forEach(x => { x.textContent = ''; }); const el = err.field && f.elements[err.field]; if (el) el.closest('.field').querySelector('.err').textContent = err.message; else toast(err.message, 'error'); };
  box.querySelector('#rvRefresh').addEventListener('click', async ev => {
    setBusy(ev.currentTarget, true, '…');
    try { const r = await api(`/admin/reminders/${encodeURIComponent(id)}/preview`, { method: 'POST', body: wording() }); frame.srcdoc = r.html; showErr({}); } catch (err) { showErr(err); }
    setBusy(ev.currentTarget, false);
  });
  box.querySelector('#rvSend').addEventListener('click', async ev => {
    const btn = ev.currentTarget; setBusy(btn, true, 'Sending…');
    try {
      const custom = edited() ? wording() : null;
      if (custom) await api(`/admin/reminders/${encodeURIComponent(id)}/preview`, { method: 'POST', body: custom }); // checks the wording first
      const r = await api('/admin/reminders/send', { method: 'POST', body: { ids: [id], ...(custom ? { custom } : {}) } });
      closeModal();
      if (r.error) toast(`The email service refused it: ${r.error}`, 'error');
      else if (!r.sent) toast('Nothing sent: this customer was already reminded, bought again or turned reminders off.');
      else toast(r.mailLive ? 'Approved and sent.' : 'Approved (email isn’t set up, so it was printed in the server log).');
      render();
    } catch (err) { showErr(err); setBusy(btn, false); }
  });
  box.querySelector('#rvSkip').addEventListener('click', async () => {
    try { await api('/admin/reminders/skip', { method: 'POST', body: { ids: [id] } }); closeModal(); toast('Not sent. Removed from the list.'); render(); } catch (err) { toast(err.message, 'error'); }
  });
}
/** The standard wording of both kinds of reminder, with a live sample. */
async function reminderWordingEditor() {
  let d;
  try { d = await api('/admin/reminders/templates'); } catch (err) { return toast(err.message, 'error'); }
  const t = { buyer: { ...d.templates.buyer }, newbie: { ...d.templates.newbie } };
  let kind = 'buyer';
  const box = openModal(`<h3>Reminder wording</h3><p class="faint" style="font-size:.82rem;margin:.3rem 0 .8rem">Used for every reminder from now on. You can still change one customer’s email when you review it.</p>
    <div class="seg" id="wdKind" style="margin-bottom:.8rem"><button type="button" class="active" data-k="buyer">Bought before</button><button type="button" data-k="newbie">Never bought</button></div>
    <form id="wdForm" novalidate>
      <div class="field"><label>Subject</label><input class="input" name="subject" maxlength="150"><div class="err"></div></div>
      <div class="field"><label>Message</label><textarea class="input" name="message" rows="5" maxlength="2000" style="resize:vertical;height:auto;min-height:8.5rem;padding-top:.7rem;line-height:1.45"></textarea><div class="err"></div>
        <small class="faint" style="font-size:.76rem">Write <b>{name}</b> for the customer’s first name, <b>{balance}</b> for their wallet balance, <b>{brand}</b> for ${esc(CFG.brand || 'the shop name')}. A blank line starts a new paragraph.</small></div>
    </form>
    <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin:.2rem 0 .5rem"><button type="button" class="btn btn-ghost btn-sm" id="wdRefresh"><i class="fa-solid fa-rotate"></i> Update sample</button><button type="button" class="btn btn-ghost btn-sm" id="wdReset">Use our standard wording</button></div>
    <iframe sandbox title="Sample email" style="width:100%;height:38vh;border:1px solid var(--border);border-radius:12px;background:#EEF0F4"></iframe>
    <div style="display:flex;gap:.5rem;margin-top:.8rem"><button class="btn btn-primary" id="wdSave" style="flex:1"><i class="fa-solid fa-check"></i> Save wording</button><button class="btn btn-ghost" data-close>Cancel</button></div>`);
  const f = box.querySelector('#wdForm'), frame = box.querySelector('iframe');
  const keep = () => { t[kind] = { subject: f.elements.subject.value, message: f.elements.message.value }; };
  const showErr = err => { f.querySelectorAll('.err').forEach(x => { x.textContent = ''; }); const el = err.field && f.elements[err.field]; if (el) el.closest('.field').querySelector('.err').textContent = err.message; else if (err.message) toast(err.message, 'error'); };
  const sample = async () => { keep(); try { const r = await api('/admin/reminders/templates/preview', { method: 'POST', body: { kind, ...t[kind] } }); frame.srcdoc = r.html; showErr({}); } catch (err) { showErr(err); } };
  const show = k => { kind = k; f.elements.subject.value = t[k].subject; f.elements.message.value = t[k].message; box.querySelectorAll('#wdKind button').forEach(b => b.classList.toggle('active', b.dataset.k === k)); sample(); };
  box.querySelector('#wdKind').addEventListener('click', e => { const b = e.target.closest('[data-k]'); if (b && b.dataset.k !== kind) { keep(); show(b.dataset.k); } });
  box.querySelector('#wdRefresh').addEventListener('click', sample);
  box.querySelector('#wdReset').addEventListener('click', () => { t[kind] = { ...d.defaults[kind] }; show(kind); });
  box.querySelector('#wdSave').addEventListener('click', async ev => {
    keep(); const btn = ev.currentTarget; setBusy(btn, true, 'Saving…');
    try { await api('/admin/reminders/templates', { method: 'PUT', body: { templates: t } }); closeModal(); toast('Wording saved.'); render(); }
    catch (err) {
      setBusy(btn, false);
      const which = /^New sign-ups/.test(err.message) ? 'newbie' : /^Returning/.test(err.message) ? 'buyer' : kind;
      if (which !== kind) show(which);
      showErr({ ...err, message: err.message.replace(/^[^:]+: /, '') });
    }
  });
  show('buyer');
}
/* ---------- Admin: daily check-in settings ---------- */
async function adminCheckin(isStale) {
  const { settings: s, stats: st } = await api('/admin/checkin');
  if (isStale()) return;
  $('#ckAdmin').innerHTML = `<form class="card pad" id="ckForm" novalidate style="margin-bottom:1.2rem">
    <div class="card-head"><h3><i class="fa-solid fa-calendar-check" style="color:#F97316"></i> Daily check-in points</h3>
      <label class="check" style="margin:0"><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> On</label></div>
    <p class="muted" style="font-size:.85rem;margin-top:-.3rem">Customers tap once a day to collect points, and use them at checkout for a small discount. Today: <b>${st.today}</b> checked in · this week: <b>${st.week}</b> customers · customers hold <b>${st.heldPoints.toLocaleString()}</b> points (${fmt2(st.heldWorth)}) · used this month: ${fmt2(st.usedWorth)}</p>
    <div class="label">Points for each day of the streak</div>
    <div class="ck-ladder">${s.ladder.map((p, i) => `<div class="field"><label>Day ${i + 1}</label><input class="input mono" name="day${i + 1}" data-digits value="${p}"><div class="err"></div></div>`).join('')}</div>
    <div class="row2"><div class="field"><label>One point is worth (₦)</label><input class="input mono" name="pointValue" inputmode="decimal" value="${s.pointValue}"><div class="err"></div></div>
      <div class="field"><label>Only for customers who bought in the last (days)</label><input class="input mono" name="needPurchaseDays" data-digits value="${s.needPurchaseDays}"><div class="err"></div></div></div>
    <div class="row2"><div class="field"><label>Most off one order (% of the price)</label><input class="input mono" name="maxPct" data-digits value="${s.maxPct}"><div class="err"></div></div>
      <div class="field"><label>Most off one order (₦)</label><input class="input mono" name="maxNaira" data-digits value="${s.maxNaira}"><div class="err"></div></div></div>
    <button class="btn btn-primary" type="submit">Save check-in settings</button>
    <p class="faint" style="font-size:.78rem;margin-top:.6rem">With the standard settings a customer who checks in every day collects 18 points (₦18) a week, and it only costs you when they buy. Points never take a price below your supplier cost.</p>
  </form>`;
  const f = $('#ckForm');
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const el = f.elements;
    const body = { enabled: el.enabled.checked, ladder: [1, 2, 3, 4, 5, 6, 7].map(i => el['day' + i].value), pointValue: el.pointValue.value, maxPct: el.maxPct.value, maxNaira: el.maxNaira.value, needPurchaseDays: el.needPurchaseDays.value };
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/checkin', { method: 'PUT', body }); toast('Check-in settings saved.'); adminCheckin(isStale); }
    catch (err) { setBusy(btn, false); if (err.field && el[err.field]) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
  });
}
/* ---------- Admin: today's deals ---------- */
async function adminDeals(isStale) {
  // Plans from Admin (your normal selling price and your cost), never the catalog: an owner account on agent prices
  // would otherwise see its own agent price (close to cost) here.
  const [{ deals }, { plans: allPlans }] = await Promise.all([api('/admin/deals'), api('/admin/plans')]);
  if (isStale()) return;
  const PLANS = allPlans.filter(p => p.active);
  const SV = DEAL_SVCS.filter(k => SVC[k]);
  const targetsOf = svc => svc === 'data' || svc === 'airtime' || svc === 'recharge' ? NET_KEYS.map(n => [n, n]) : svc === 'electricity' ? CAT.discos.map(d => [d.id, d.short])
    : svc === 'cable' ? Object.keys(CAT.cable).map(c => [c, c]) : svc === 'exam' ? CAT.exams.map(x => [x.id, x.short])
    : svc === 'betting' ? (CAT.betting?.companies || []).map(c => [c.code, c.name]) : [];
  const pad = n => String(n).padStart(2, '0');
  const local = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const endOfDay = new Date(); endOfDay.setHours(23, 59, 0, 0);
  const when = v => (v ? new Date(v).toLocaleString('en-NG', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : '—');
  const state = d => (!d.active ? ['neutral', 'Off'] : d.live ? ['success', 'Live'] : new Date(d.endsAt) < new Date() ? ['neutral', 'Ended'] : ['pending', 'Coming']);
  $('#adminBody').innerHTML = `
    <div id="ckAdmin"></div>
    <div class="adm-grid">
      <form class="card pad" id="dealForm" novalidate>
        <div class="card-head"><h3><i class="fa-solid fa-fire" style="color:#F97316"></i> New deal</h3></div>
        <div class="field"><label>Name customers see</label><input class="input" name="title" maxlength="60" placeholder="e.g. MTN 1GB evening deal"><div class="err"></div></div>
        <div class="row2"><div class="field"><label>Service</label><select class="select" name="service">${SV.map(k => `<option value="${k}">${esc(SVC[k].label)}</option>`).join('')}</select><div class="err"></div></div>
          <div class="field"><label id="dlTargetLbl">Network</label><select class="select" name="target"></select><div class="err"></div></div></div>
        <div class="field" id="dlPlanWrap"><label>Data plan</label><select class="select" name="planId"></select><div class="err"></div></div>
        <div class="row2"><div class="field"><label>Discount</label><div class="input-group"><input class="input mono" name="value" inputmode="decimal" placeholder="50"><select class="select input" name="kind" style="max-width:8.5rem"><option value="fixed">₦ off</option><option value="percent">% off</option><option value="price">New price ₦</option></select></div><div class="err"></div></div>
          <div class="field"><label>Max discount (₦, for %)</label><input class="input mono" name="maxDiscount" data-digits placeholder="optional"><div class="err"></div></div></div>
        <div class="row2"><div class="field"><label>Starts</label><input class="input" type="datetime-local" name="startsAt" value="${local(new Date())}"><div class="err"></div></div>
          <div class="field"><label>Ends</label><input class="input" type="datetime-local" name="endsAt" value="${local(endOfDay)}"><div class="err"></div></div></div>
        <div class="row2"><div class="field"><label>Total buyers (blank = no limit)</label><input class="input mono" name="maxUses" data-digits placeholder="e.g. 100"><div class="err"></div></div>
          <div class="field"><label>Times per customer (0 = no limit)</label><input class="input mono" name="perUser" data-digits value="1"><div class="err"></div></div></div>
        <div class="notice" id="dlPreview" style="text-align:left;word-break:normal" hidden></div>
        <div class="field"><label>Note (only you see it)</label><input class="input" name="note" maxlength="120" placeholder="e.g. Friday promo"></div>
        <button class="btn btn-primary" type="submit">Save deal</button>
        <p class="faint" style="font-size:.78rem;margin-top:.6rem">Discounts come out of your profit, but a deal never takes a price below what the order costs you at your supplier (+ ₦1). Customers get it automatically on single purchases; it can’t be combined with promo codes.</p>
      </form>
      <div class="card pad"><div class="card-head"><h3>Your deals</h3><span class="pill neutral">${deals.length}</span></div>
        ${deals.length ? `<div class="ticket-list">${deals.map(d => { const [cls, txt] = state(d); return `<div class="ticket">
          <div class="ticket-top"><div><strong>${esc(d.title)}</strong><small>${esc(d.label)}${d.maxDiscount ? ` (max ₦${d.maxDiscount.toLocaleString()})` : ''} · ${esc(SVC[d.service].label)}${d.target ? ' · ' + esc(dealTargetName(d)) : ''}${d.plan ? ` · ${esc(d.plan.label)}: <b>${fmt(d.dealPrice ?? d.plan.dealPrice)}</b> instead of ${fmt(d.plan.price)}` : ''}</small></div><span class="pill ${cls}">${txt}</span></div>
          <div class="ticket-txn">${d.used}${d.maxUses ? ` of ${d.maxUses}` : ''} bought · ₦${d.discountGiven.toLocaleString()} given · ${d.perUser ? `${d.perUser} per customer` : 'no per-customer limit'} · ${when(d.startsAt)} → ${when(d.endsAt)}${d.note ? ' · ' + esc(d.note) : ''}${d.notifiedAt ? ' · customers told' : ''}</div>
          <div class="ticket-actions">${d.active && new Date(d.endsAt) > new Date() && !d.notifiedAt ? `<button class="btn btn-soft btn-sm" data-notify="${esc(d.id)}"><i class="fa-solid fa-bell"></i> Tell customers</button>` : ''}<button class="btn btn-ghost btn-sm" data-toggle="${esc(d.id)}" data-on="${d.active ? 0 : 1}">${d.active ? 'Switch off' : 'Switch on'}</button><button class="btn btn-ghost btn-sm" data-copy-deal="${esc(d.id)}"><i class="fa-regular fa-copy"></i> Run again</button></div></div>`; }).join('')}</div>`
          : emptyState('fa-fire', 'No deals yet', 'Create one on the left, e.g. MTN 1GB for ₦50 less from 6pm to 9pm.')}</div>
    </div>`;
  adminCheckin(isStale).catch(err => { if (!isStale()) $('#ckAdmin').innerHTML = `<p class="faint">${esc(err.message)}</p>`; });
  const f = $('#dealForm'), el = f.elements;
  const fillTargets = () => {
    const svc = el.service.value;
    $('#dlTargetLbl').textContent = { data: 'Network', airtime: 'Network', recharge: 'Network', electricity: 'DisCo', cable: 'TV provider', exam: 'Exam', betting: 'Betting company' }[svc] || 'Applies to';
    const list = targetsOf(svc);
    el.target.innerHTML = `<option value="">${list.length ? 'All' : `All ${esc(SVC[svc].label)} orders`}</option>${list.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('')}`;
    el.target.disabled = !list.length;
    fillPlans();
  };
  const fillPlans = () => {
    const on = el.service.value === 'data';
    $('#dlPlanWrap').hidden = !on;
    const plans = PLANS.filter(p => !el.target.value || p.network === el.target.value);
    const keep = el.planId.value;
    el.planId.innerHTML = `<option value="">Any plan</option>${plans.map(p => `<option value="${esc(p.id)}">${esc(`${p.network} ${p.size} ${p.type} · ${p.validity} · you sell ₦${p.price.toLocaleString()}${p.cost != null ? ` (cost ₦${p.cost.toLocaleString()})` : ''}`)}</option>`).join('')}`;
    if (plans.some(p => p.id === keep)) el.planId.value = keep;
    if (!on && el.kind.value === 'price') el.kind.value = 'fixed';
    el.kind.querySelector('[value=price]').disabled = !on || !el.planId.value;
    preview();
  };
  const preview = () => {
    const p = el.service.value === 'data' && PLANS.find(x => x.id === el.planId.value), v = Number(el.value.value);
    el.kind.querySelector('[value=price]').disabled = !p;
    if (!p && el.kind.value === 'price') el.kind.value = 'fixed';
    const box = $('#dlPreview');
    if (!p || !(v > 0)) { box.hidden = true; return; }
    let k = el.kind.value === 'percent' ? p.price * v / 100 : el.kind.value === 'price' ? p.price - v : v;
    if (el.maxDiscount.value && el.kind.value === 'percent') k = Math.min(k, Number(el.maxDiscount.value));
    box.hidden = false;
    if (k <= 0) { box.innerHTML = `<i class="fa-solid fa-circle-info"></i> That isn’t lower than your normal price of ${fmt(p.price)}.`; return; }
    const pay = Math.max(1, p.price - k), floor = p.cost != null ? p.cost + 1 : null, real = floor != null ? Math.max(pay, floor) : pay;
    box.innerHTML = `<i class="fa-solid fa-calculator"></i> Customers would pay <b>${fmt(real)}</b> instead of ${fmt(p.price)}${p.cost != null ? `. Your cost is ${fmt(p.cost)}, so you make <b>${fmt(real - p.cost)}</b> on each` : ''}.${floor != null && pay < floor ? ` <b style="color:var(--danger)">${fmt(pay)} is below your cost, so the deal is reduced to cost + ₦1.</b>` : ''}`;
  };
  el.service.addEventListener('change', fillTargets);
  el.target.addEventListener('change', fillPlans);
  for (const n of ['planId', 'value', 'kind', 'maxDiscount']) el[n].addEventListener('input', preview);
  el.kind.addEventListener('change', preview);
  fillTargets();
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    // "New price ₦" is saved as that many naira off the plan's normal price.
    const dp = el.kind.value === 'price' && PLANS.find(x => x.id === el.planId.value);
    if (el.kind.value === 'price' && (!dp || !(Number(el.value.value) > 0) || Number(el.value.value) >= dp.price)) { fieldError(f, 'value', dp ? `Enter a price below ${fmt(dp.price)}.` : 'Choose a data plan first.'); return; }
    const body = { title: el.title.value, service: el.service.value, target: el.target.value, planId: el.service.value === 'data' ? el.planId.value : '', kind: dp ? 'fixed' : el.kind.value, value: dp ? String(Math.round((dp.price - Number(el.value.value)) * 100) / 100) : el.value.value,
      maxDiscount: el.maxDiscount.value, startsAt: el.startsAt.value ? new Date(el.startsAt.value).toISOString() : '', endsAt: el.endsAt.value ? new Date(el.endsAt.value).toISOString() : '',
      maxUses: el.maxUses.value, perUser: el.perUser.value, note: el.note.value };
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/deals', { method: 'POST', body }); DEALS.at = 0; toast('Deal saved.'); render(); }
    catch (err) { setBusy(btn, false); if (err.field && el[err.field]) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
  });
  $('#adminBody').addEventListener('click', async e => {
    const t = e.target.closest('[data-toggle]'), n = e.target.closest('[data-notify]'), c = e.target.closest('[data-copy-deal]');
    if (t) {
      await api(`/admin/deals/${encodeURIComponent(t.dataset.toggle)}/active`, { method: 'POST', body: { active: t.dataset.on === '1' } });
      DEALS.at = 0; toast(t.dataset.on === '1' ? 'Deal switched on.' : 'Deal switched off.'); render();
    } else if (n) {
      if (!(await confirmDialog({ title: 'Tell all customers?', message: 'Every customer gets a notification in the app (and on their phone if they turned notifications on). You can do this once per deal.', okText: 'Send' }))) return;
      try { const r = await api(`/admin/deals/${encodeURIComponent(n.dataset.notify)}/notify`, { method: 'POST' }); toast(`Sent to ${r.sent} customer${r.sent === 1 ? '' : 's'}.`); render(); }
      catch (err) { toast(err.message, 'error'); }
    } else if (c) {
      const d = deals.find(x => x.id === c.dataset.copyDeal); if (!d) return;
      el.title.value = d.title; el.service.value = d.service; fillTargets(); el.target.value = d.target || ''; fillPlans(); el.planId.value = d.planId || '';
      el.kind.value = d.kind; el.value.value = d.value; el.maxDiscount.value = d.maxDiscount || ''; el.maxUses.value = d.maxUses || ''; el.perUser.value = d.perUser ?? 0; el.note.value = d.note || '';
      const dur = new Date(d.endsAt) - new Date(d.startsAt), start = new Date();
      el.startsAt.value = local(start); el.endsAt.value = local(new Date(start.getTime() + (dur > 0 ? dur : 3 * 3600_000)));
      preview(); f.scrollIntoView({ behavior: 'smooth', block: 'start' }); toast('Copied. Check the times, then save.');
    }
  });
}
/* ---------- Admin: promo codes ---------- */
async function adminPromos(isStale) {
  const { promos } = await api('/admin/promos');
  if (isStale()) return;
  const SVCS = PROMO_SVCS.filter(k => SVC[k]);
  const when = v => (v ? new Date(v).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }) : '');
  const day = v => (v ? new Date(new Date(v).getTime() + 3600_000).toISOString().slice(0, 10) : ''); // Lagos date for the date box
  const nowIso = new Date().toISOString();
  const state = p => !p.active ? ['neutral', 'Off'] : p.endsAt && p.endsAt < nowIso ? ['failed', 'Ended'] : p.startsAt && p.startsAt > nowIso ? ['pending', 'Starts ' + when(p.startsAt)]
    : p.maxUses && p.used >= p.maxUses ? ['failed', 'Used up'] : ['success', 'Live'];
  const offText = p => (p.kind === 'percent' ? `${p.value}% off${p.maxDiscount ? ` (at most ₦${p.maxDiscount.toLocaleString()})` : ''}` : `₦${p.value.toLocaleString()} off`);
  const svcText = list => (list && list.length ? list.map(k => SVC[k]?.label || k).join(', ') : 'all services');
  const shareMsg = p => `🎁 Use code ${p.code} on Master VTU for ${offText(p)} ${p.services?.length ? `on ${svcText(p.services)}` : 'your next order'}${p.minOrder ? ` of ₦${p.minOrder.toLocaleString()} or more` : ''}${p.endsAt ? `. Ends ${when(p.endsAt)}` : ''}. Type it at checkout under "Have a promo code?" ${location.origin}`;
  const PRESETS = [
    { label: 'Welcome 10% off', icon: 'fa-hand-sparkles', v: { code: 'WELCOME10', kind: 'percent', value: 10, maxDiscount: 200, minOrder: 500, maxUses: '', perUser: 1, svcs: [], note: 'Welcome offer for new customers' } },
    { label: '₦50 off data', icon: 'fa-wifi', v: { code: 'DATA50', kind: 'fixed', value: 50, maxDiscount: '', minOrder: 1000, maxUses: 100, perUser: 1, svcs: ['data'], note: 'Data promo' } },
    { label: '3-day airtime 5%', icon: 'fa-phone', v: { code: 'AIRTIME5', kind: 'percent', value: 5, maxDiscount: 100, minOrder: 500, maxUses: 200, perUser: 2, svcs: ['airtime'], days: 3, note: '3-day airtime promo' } },
    { label: 'Light bill ₦100 off', icon: 'fa-bolt', v: { code: 'LIGHT100', kind: 'fixed', value: 100, maxDiscount: '', minOrder: 5000, maxUses: 50, perUser: 1, svcs: ['electricity'], note: 'Electricity promo' } },
  ];
  const hint = t => `<div class="hint">${t}</div>`;
  $('#adminBody').innerHTML = `
    <div class="card pad" style="margin-bottom:1.3rem">
      <div class="card-head"><h3><i class="fa-solid fa-circle-info" style="color:var(--brand)"></i> How promo codes work</h3></div>
      <ol class="promo-how">
        <li><b>Make a code.</b> Tap a starter below or fill the form. Only the <b>Code</b> and <b>Discount</b> boxes are needed; everything else is optional.</li>
        <li><b>Share it.</b> Tap <b>Share</b> on the code to send it on WhatsApp, Instagram or SMS.</li>
        <li><b>Customers use it.</b> At checkout they tap <b>“Have a promo code?”</b>, type the code and see the lower price before entering their PIN.</li>
        <li><b>Watch and stop it.</b> Each code shows how many times it was used and how much discount you gave. Tap <b>Switch off</b> to stop it at any time.</li>
      </ol>
      <p class="faint" style="font-size:.8rem;margin:.5rem 0 0">The discount comes out of your profit. To protect you, a code never takes an order below what it costs you: if it would, the discount is made smaller. Codes work on every service ticked in the form (all of them by default, including Social Boost, Virtual numbers, Buy accounts and Bulk SMS), can’t be used together with Today’s deals, and failed or refunded orders don’t use them up.</p>
    </div>
    <div class="adm-grid">
      <form class="card pad" id="promoForm" novalidate>
        <div class="card-head"><h3 id="promoFormTitle"><i class="fa-solid fa-tag" style="color:var(--brand)"></i> New promo code</h3><button type="button" class="btn btn-ghost btn-sm" id="promoReset" hidden>Start again</button></div>
        <div class="label">Quick start (fills the form, you can change anything)</div>
        <div class="chips" style="margin:.2rem 0 1rem">${PRESETS.map((p, i) => `<button type="button" class="chip" data-preset="${i}"><i class="fa-solid ${p.icon}" style="margin-right:.35rem"></i>${esc(p.label)}</button>`).join('')}</div>
        <div class="row2"><div class="field"><label>1. Code customers type</label><input class="input mono" name="code" maxlength="20" placeholder="WELCOME10" style="text-transform:uppercase">${hint('3–20 letters or numbers, no spaces. Saving a code that already exists updates it.')}<div class="err"></div></div>
          <div class="field"><label>2. Discount</label><div class="input-group"><input class="input mono" name="value" inputmode="decimal" placeholder="10"><select class="select input" name="kind" style="max-width:7rem"><option value="percent">% off</option><option value="fixed">₦ off</option></select></div>${hint('“% off” takes a share of the order. “₦ off” takes a fixed amount.')}<div class="err"></div></div></div>
        <div class="row2"><div class="field" id="maxField"><label>Biggest discount (₦)</label><input class="input mono" name="maxDiscount" data-digits placeholder="e.g. 200">${hint('Only for “% off”. Stops a big order from getting a huge discount. Blank = no cap.')}</div>
          <div class="field"><label>Smallest order (₦)</label><input class="input mono" name="minOrder" data-digits placeholder="0">${hint('The code only works on orders of at least this amount. Blank = any order.')}</div></div>
        <div class="row2"><div class="field"><label>How many times in total</label><input class="input mono" name="maxUses" data-digits placeholder="No limit">${hint('E.g. 100 = the first 100 orders. Blank = no limit.')}</div>
          <div class="field"><label>Times each customer can use it</label><input class="input mono" name="perUser" data-digits value="1">${hint('1 = once per customer. Blank = no limit.')}</div></div>
        <div class="row2"><div class="field"><label>Start date</label><input class="input" type="date" name="startsAt">${hint('Blank = works from today.')}<div class="err"></div></div><div class="field"><label>End date</label><input class="input" type="date" name="endsAt">${hint('Works until the end of this day. Blank = never ends.')}<div class="err"></div></div></div>
        <div class="label">Which services? (none ticked = all services)</div>
        <div class="chips" style="margin:.2rem 0 .8rem">${SVCS.map(k => `<label class="chip"><input type="checkbox" name="svc_${k}" style="margin-right:.35rem">${esc(SVC[k].label)}</label>`).join('')}</div>
        <div class="field"><label>Private note (only admins see it)</label><input class="input" name="note" maxlength="120" placeholder="e.g. Instagram campaign"></div>
        <div class="promo-preview" id="promoPreview"></div>
        <button class="btn btn-primary btn-block" type="submit" id="promoSave"><i class="fa-solid fa-floppy-disk"></i> Save promo code</button>
      </form>
      <div class="card pad"><div class="card-head"><h3>Your promo codes</h3><span class="pill neutral">${promos.length}</span></div>
        ${promos.length ? `<div class="ticket-list">${promos.map(p => { const [cls, label] = state(p); return `<div class="ticket">
          <div class="ticket-top"><div><strong class="mono">${esc(p.code)}</strong><small>${esc(offText(p))}${p.minOrder ? ` · orders from ₦${p.minOrder.toLocaleString()}` : ''} · ${esc(svcText(p.services))}</small></div><span class="pill ${cls}">${esc(label)}</span></div>
          <div class="ticket-txn">Used <b>${p.used}</b>${p.maxUses ? ` of ${p.maxUses}` : ''} times · <b>₦${p.discountGiven.toLocaleString()}</b> discount given · ${p.perUser ? `${p.perUser}× per customer` : 'no per-customer limit'}${p.startsAt || p.endsAt ? ` · ${when(p.startsAt) || 'now'} → ${when(p.endsAt) || 'no end'}` : ''}${p.note ? ' · ' + esc(p.note) : ''}</div>
          <div class="ticket-actions"><button class="btn btn-soft btn-sm" data-share="${esc(p.code)}"><i class="fa-solid fa-share-nodes"></i> Share</button><button class="btn btn-ghost btn-sm" data-edit="${esc(p.code)}"><i class="fa-solid fa-pen"></i> Edit</button><button class="btn btn-ghost btn-sm" data-toggle="${esc(p.code)}" data-on="${p.active ? 0 : 1}">${p.active ? 'Switch off' : 'Switch on'}</button></div></div>`; }).join('')}</div>`
          : emptyState('fa-tag', 'No promo codes yet', 'Tap a quick start on the left, check the boxes, then Save.')}</div>
    </div>`;
  const f = $('#promoForm'), el = f.elements;
  const preview = () => {
    const v = Number(el.value.value) || 0, pct = el.kind.value === 'percent';
    $('#maxField').style.opacity = pct ? '' : '.45'; el.maxDiscount.disabled = !pct;
    const min = Number(el.minOrder.value) || 0, cap = pct ? Number(el.maxDiscount.value) || 0 : 0;
    if (!v) { $('#promoPreview').innerHTML = '<i class="fa-solid fa-calculator"></i> Enter a discount to see what customers will pay.'; return; }
    const ex = a => { let d = pct ? Math.floor(a * v / 100) : v; if (cap) d = Math.min(d, cap); d = Math.max(0, Math.min(d, a - 1)); return `a <b>₦${a.toLocaleString()}</b> order → customer pays <b>₦${(a - d).toLocaleString()}</b> (you give ₦${d.toLocaleString()})`; };
    const a1 = Math.max(min, 1000), a2 = Math.max(min, 1000) * 5;
    $('#promoPreview').innerHTML = `<i class="fa-solid fa-calculator"></i> Example: ${ex(a1)}; ${ex(a2)}.${min ? ` Orders under ₦${min.toLocaleString()} can’t use it.` : ''} On orders where you make less than this, the discount is cut so you never sell below cost.`;
  };
  const fill = (v, editing) => {
    el.code.value = v.code || ''; el.kind.value = v.kind || 'percent'; el.value.value = v.value ?? ''; el.maxDiscount.value = v.maxDiscount ?? ''; el.minOrder.value = v.minOrder || '';
    el.maxUses.value = v.maxUses ?? ''; el.perUser.value = v.perUser ?? ''; el.note.value = v.note || '';
    el.startsAt.value = v.startsAt ? day(v.startsAt) : v.days ? day(new Date()) : '';
    el.endsAt.value = v.endsAt ? day(v.endsAt) : v.days ? day(Date.now() + (v.days - 1) * 86400_000) : '';
    SVCS.forEach(k => { el['svc_' + k].checked = (v.svcs || v.services || []).includes(k); });
    el.code.readOnly = !!editing;
    $('#promoFormTitle').innerHTML = editing ? `<i class="fa-solid fa-pen" style="color:var(--brand)"></i> Edit ${esc(v.code)}` : '<i class="fa-solid fa-tag" style="color:var(--brand)"></i> New promo code';
    $('#promoSave').innerHTML = `<i class="fa-solid fa-floppy-disk"></i> ${editing ? 'Save changes' : 'Save promo code'}`;
    $('#promoReset').hidden = false; clearErrors(f); preview();
    f.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  f.addEventListener('input', preview); f.addEventListener('change', preview); preview();
  f.addEventListener('click', e => {
    const p = e.target.closest('[data-preset]');
    if (p) { const v = PRESETS[+p.dataset.preset].v; fill(promos.some(x => x.code === v.code) ? { ...v, code: v.code + new Date().getDate() } : v, false); }
  });
  $('#promoReset').addEventListener('click', () => { fill({ perUser: 1 }, false); $('#promoReset').hidden = true; });
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const body = { code: el.code.value, kind: el.kind.value, value: el.value.value, maxDiscount: el.kind.value === 'percent' ? el.maxDiscount.value : '', minOrder: el.minOrder.value, maxUses: el.maxUses.value, perUser: el.perUser.value,
      startsAt: el.startsAt.value ? el.startsAt.value + 'T00:00:00+01:00' : null, endsAt: el.endsAt.value ? el.endsAt.value + 'T23:59:59+01:00' : null, note: el.note.value, services: SVCS.filter(k => el['svc_' + k].checked) };
    if (!body.code.trim()) return fieldError(f, 'code', 'Type the code customers will enter, e.g. WELCOME10.');
    if (!(Number(body.value) > 0)) return fieldError(f, 'value', 'Enter the discount, e.g. 10.');
    if (body.startsAt && body.endsAt && body.endsAt < body.startsAt) return fieldError(f, 'endsAt', 'The end date is before the start date.');
    const editing = el.code.readOnly, old = promos.find(x => x.code === body.code.trim().toUpperCase());
    if (editing && old) body.active = old.active;
    const btn = $('#promoSave'); setBusy(btn, true);
    try { await api('/admin/promos', { method: 'POST', body }); toast(`Promo ${body.code.toUpperCase()} ${editing ? 'updated' : 'saved'}. Tap Share to send it to customers.`); render(); }
    catch (err) { setBusy(btn, false); if (err.field && el[err.field]) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
  });
  $('#adminBody').addEventListener('click', async e => {
    const ed = e.target.closest('[data-edit]');
    if (ed) { const p = promos.find(x => x.code === ed.dataset.edit); if (p) fill(p, true); return; }
    const sh = e.target.closest('[data-share]');
    if (sh) {
      const p = promos.find(x => x.code === sh.dataset.share); if (!p) return;
      const msg = shareMsg(p);
      openModal(`<h3>Share ${esc(p.code)}</h3><p class="faint" style="font-size:.85rem;margin:.3rem 0 .8rem">Send this to your customers. You can edit the words before sending.</p>
        <textarea class="input" id="promoMsg" rows="5" style="height:auto;line-height:1.45">${esc(msg)}</textarea>
        <div style="display:grid;gap:.5rem;margin-top:.9rem">
          <a class="btn btn-primary btn-block" id="promoWa" target="_blank" rel="noopener"><i class="fa-brands fa-whatsapp"></i> Share on WhatsApp</a>
          <button class="btn btn-soft btn-block" id="promoCopy"><i class="fa-regular fa-copy"></i> Copy message</button>
          <button class="btn btn-ghost btn-block" data-close>Close</button></div>`);
      const ta = $('#promoMsg'), wa = $('#promoWa'), upd = () => { wa.href = 'https://wa.me/?text=' + encodeURIComponent(ta.value); };
      ta.addEventListener('input', upd); upd();
      $('#promoCopy').addEventListener('click', () => copyText(ta.value));
      return;
    }
    const b = e.target.closest('[data-toggle]'); if (!b) return;
    await api(`/admin/promos/${encodeURIComponent(b.dataset.toggle)}/active`, { method: 'POST', body: { active: b.dataset.on === '1' } });
    toast(b.dataset.on === '1' ? 'Promo switched on.' : 'Promo switched off.'); render();
  });
}
/* ---------- Admin: support requests ---------- */
const PAGE_NAMES = { '/': 'Home page', app: 'Dashboard', login: 'Log in', signup: 'Sign up', verify: 'Verify email', help: 'Help centre' };
const pageName = p => PAGE_NAMES[p] || (p.startsWith('app/') ? (TITLES[p.slice(4)] || p.slice(4)) : p.startsWith('help/') ? 'Help: ' + p.slice(5).replace(/-/g, ' ') : p);
async function adminAnalytics(isStale) {
  const days = Number(new URLSearchParams(location.hash.split('?')[1] || '').get('days')) || 30;
  const d = await api('/admin/analytics?days=' + days);
  if (isStale()) return;
  const t = d.totals, max = Math.max(1, ...d.series.map(x => x.visitors));
  const every = Math.ceil(d.series.length / 8);
  const list = (rows, label, val, total) => rows.length ? `<div class="kv">${rows.map(r => `<div><span>${esc(label(r))}</span><strong>${val(r).toLocaleString()}${total ? ` <small class="faint">${Math.round(val(r) / Math.max(1, total) * 100)}%</small>` : ''}</strong></div>`).join('')}</div>` : '<p class="faint" style="font-size:.85rem">No data yet.</p>';
  const visitTotal = d.devices.reduce((s, x) => s + x.visitors, 0);
  $('#adminBody').innerHTML = `
    <div class="seg" style="margin-bottom:1rem">${[[7, '7 days'], [30, '30 days'], [90, '90 days']].map(([k, l]) => `<button data-go="admin/analytics?days=${k}" class="${k === d.days ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div class="stat-grid" style="margin-bottom:1.2rem">
      ${[['Visitors', t.visitors, 'fa-users'], ['Page views', t.views, 'fa-eye'], ['Sign-ups', t.signups, 'fa-user-plus'], ['Became buyers', t.newBuyers, 'fa-cart-shopping']].map(([l, v, i]) => `<div class="card pad stat"><span class="faint" style="font-size:.8rem"><i class="fa-solid ${i}"></i> ${l}</span><strong style="font-size:1.5rem;display:block" class="mono">${Number(v).toLocaleString()}</strong></div>`).join('')}
    </div>
    <div class="card pad" style="margin-bottom:1.2rem"><div class="card-head"><h3>Visitors per day</h3><span class="pill neutral">${t.signupRate}% signed up</span></div>
      <div class="chart an-chart">${d.series.map((c, i) => `<div class="col ${i === d.series.length - 1 ? 'today' : ''}"><div class="bar ${c.visitors ? '' : 'zero'}" style="height:${c.visitors ? Math.max(6, c.visitors / max * 100) : 3}%" data-v="${esc(`${c.visitors} visitors · ${c.signups} sign-ups · ${new Date(c.day).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' })}`)}" title="${esc(`${c.day}: ${c.visitors} visitors, ${c.views} views, ${c.signups} sign-ups`)}"></div><span class="lbl">${(d.series.length - 1 - i) % every === 0 ? new Date(c.day).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }) : ''}</span></div>`).join('')}</div></div>
    <div class="two-col">
      <div class="card pad"><div class="card-head"><h3>Top pages</h3></div>${list(d.pages, r => pageName(r.path), r => r.views)}</div>
      <div style="display:flex;flex-direction:column;gap:1.2rem">
        <div class="card pad"><div class="card-head"><h3>Where visitors came from</h3></div>${list([...(d.direct ? [{ referrer: 'Direct, apps and WhatsApp', visitors: d.direct }] : []), ...d.referrers].sort((a, b) => b.visitors - a.visitors), r => r.referrer, r => r.visitors)}</div>
        <div class="card pad"><div class="card-head"><h3>Devices</h3></div>${list(d.devices, r => r.device[0].toUpperCase() + r.device.slice(1), r => r.visitors, visitTotal)}</div>
      </div>
    </div>
    <p class="faint" style="font-size:.78rem;margin-top:1rem"><i class="fa-solid fa-shield-halved"></i> Counted on your own server without cookies. Visitors can’t be tracked from day to day, and admin pages and bots are not counted.</p>`;
}
async function adminSupport(isStale, params) {
  const status = new URLSearchParams(location.hash.split('?')[1] || '').get('status') || 'open';
  const d = await api('/admin/support' + (status === 'all' ? '' : `?status=${status}`));
  if (isStale()) return;
  $('#adminBody').innerHTML = `
    <div class="seg" style="margin-bottom:1rem">${[['open', `Waiting (${d.counts.open})`], ['answered', `Answered (${d.counts.answered})`], ['closed', `Closed (${d.counts.closed})`], ['all', 'All']].map(([k, l]) => `<button data-go="admin/support?status=${k}" class="${k === status ? 'active' : ''}">${esc(l)}</button>`).join('')}</div>
    <div class="card pad">${d.tickets.length ? `<div class="ticket-list">${d.tickets.map(k => ticketCard(k, true)).join('')}</div>` : emptyState('fa-headset', 'Nothing here', status === 'open' ? 'No customer is waiting for a reply.' : 'No requests in this list.')}</div>`;
  $('#adminBody').addEventListener('click', async e => {
    const card = e.target.closest('[data-ticket]'); if (!card) return;
    const k = d.tickets.find(x => x.id === card.dataset.ticket); if (!k) return;
    if (e.target.closest('[data-reopen]')) { await api(`/admin/support/${encodeURIComponent(k.id)}/reply`, { method: 'POST', body: { reopen: true } }); toast('Reopened.'); render(); return; }
    if (!e.target.closest('[data-reply]')) return;
    const box = openModal(`<h3>Reply to ${esc(k.userName || 'customer')}</h3><p class="faint" style="font-size:.85rem;margin:.3rem 0 1rem">${esc(k.ref)} · ${esc(k.topicLabel)}${k.txn ? ` · ${esc(k.txn.ref)}` : ''}</p>
      <p class="ticket-msg" style="background:var(--surface-2,#F5F6F8);border-radius:10px;padding:.8rem">${esc(k.message)}</p>
      <form id="rpForm" novalidate><div class="field"><label>Your reply (emailed to the customer)</label><textarea class="input" name="reply" rows="5" maxlength="2000" style="height:auto;padding:.8rem .95rem;resize:vertical">${esc(k.reply || '')}</textarea><div class="err"></div></div>
        <label class="check"><input type="checkbox" name="close" checked> Close the request after replying</label>
        <button class="btn btn-primary btn-block" type="submit"><i class="fa-solid fa-paper-plane"></i> Send reply</button></form>`);
    const f = $('#rpForm', box);
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const reply = f.elements.reply.value.trim();
      if (reply.length < 2) return fieldError(f, 'reply', 'Write a reply.');
      try { await api(`/admin/support/${encodeURIComponent(k.id)}/reply`, { method: 'POST', body: { reply, close: f.elements.close.checked } }); closeModal(); toast('Reply sent to the customer.'); render(); }
      catch (err) { toast(err.message, 'error'); }
    });
  });
}
/* ---------- Stores (agents' own websites) ---------- */
async function adminStores(isStale) {
  const r = await api('/admin/stores');
  if (isStale()) return;
  const c = r.settings;
  const pill = s => ({ active: '<span class="pill success">Open</span>', pending: '<span class="pill warn">Waiting</span>', suspended: '<span class="pill danger">Paused</span>', closed: '<span class="pill neutral">Closed</span>' }[s.status] || '');
  const card = s => `<div class="card pad" style="margin-bottom:.8rem" data-store="${esc(s.id)}">
      <div style="display:flex;gap:.6rem;align-items:center;flex-wrap:wrap;justify-content:space-between">
        <div style="min-width:0"><h3 style="margin:0;overflow-wrap:anywhere">${esc(s.name)} ${pill(s)}${s.statusNote === 'fee' ? ' <small class="faint">fee unpaid</small>' : ''}</h3>
          <a class="mono" href="${esc(s.url)}" target="_blank" rel="noopener" style="font-size:.84rem;overflow-wrap:anywhere">${esc(s.url.replace(/^https?:\/\//, ''))}</a>
          <div class="faint" style="font-size:.82rem">${esc(s.owner?.name || '')} · ${esc(s.owner?.phone || '')}${s.owner?.tier !== 'agent' ? ' · <b style="color:var(--danger)">not an agent now</b>' : ''}</div></div>
        <div style="display:flex;gap:.4rem;flex-wrap:wrap">
          ${s.status === 'pending' ? '<button class="btn btn-sm btn-primary" data-act="approve">Approve</button>' : ''}
          ${['active', 'pending'].includes(s.status) ? '<button class="btn btn-sm btn-outline" data-act="suspend">Suspend</button>' : ''}
          ${s.status === 'suspended' ? '<button class="btn btn-sm btn-primary" data-act="resume">Resume</button>' : ''}
          ${s.status !== 'closed' ? '<button class="btn btn-sm btn-ghost" data-act="close">Close</button>' : ''}
          <button class="btn btn-sm btn-outline" data-edit>Fees & limits</button></div></div>
      <div class="kv" style="margin-top:.8rem">
        <div><span>Customers</span><span class="mono">${s.stats.customers}</span></div>
        <div><span>Sales (30 days)</span><span class="mono">${fmt(s.stats.month.sales)} · ${s.stats.month.orders} orders</span></div>
        <div><span>Owner profit (30 days)</span><span class="mono">${fmt(s.stats.earnedMonth)} · ${fmt(s.stats.earningsHeld)} on hold</span></div>
        <div><span>Customers' balances</span><span class="mono">${fmt(s.customerBalances)}</span></div>
        <div><span>Monthly fee</span><span class="mono">${fmt(s.monthlyFee)} · paid until ${s.paidUntil ? esc(new Date(s.paidUntil).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' })) : '—'}</span></div>
        ${s.domain ? `<div><span>Domain</span><span class="mono">${esc(s.domain.name)} · ${esc(s.domain.status)}${s.domain.target ? ' → ' + esc(s.domain.target) : ''}</span></div>` : ''}
      </div>
      ${s.domain && s.domain.status !== 'active' ? `<div style="display:flex;gap:.4rem;flex-wrap:wrap;margin-top:.7rem"><button class="btn btn-sm btn-primary" data-dom="target">${s.domain.target ? 'Change target' : 'Set Railway target'}</button>${s.domain.target ? '<button class="btn btn-sm btn-outline" data-dom="check">Check</button>' : ''}<button class="btn btn-sm btn-ghost" data-dom="reject">Reject</button></div>` : ''}
    </div>`;
  $('#adminBody').innerHTML = `
    <div class="card pad" style="margin-bottom:1rem">
      <div class="card-head"><h3>Store settings</h3><button class="btn btn-sm btn-outline" id="stSet">Change</button></div>
      <div class="kv"><div><span>Stores</span><span>${c.enabled ? 'On' : 'Off'}${c.autoApprove ? ' · open at once' : ' · you approve each one'}</span></div>
        <div><span>Setup / monthly fee</span><span class="mono">${fmt(c.setupFee)} / ${fmt(c.monthlyFee)}</span></div>
        <div><span>Highest markup</span><span class="mono">${c.maxMarkup}%</span></div>
        <div><span>Profit held for</span><span class="mono">${c.holdHours} hours</span></div>
        <div><span>Grace before pausing</span><span class="mono">${c.graceDays} days</span></div>
        <div><span>Card funding limits</span><span class="mono">${fmt(c.customerDailyFunding)}/customer · ${fmt(c.storeDailyFunding)}/store a day</span></div></div>
      <p class="faint" style="font-size:.8rem;margin:.7rem 0 0">Stores live at <b class="mono">name.${esc(r.baseDomain)}</b>. Needs a wildcard DNS record (*.${esc(r.baseDomain)}) and the wildcard domain added in Railway.</p>
    </div>
    ${r.stores.length ? r.stores.map(card).join('') : emptyState('fa-store', 'No stores yet', 'Agents open their own store from Own a VTU website.')}`;
  $('#stSet').addEventListener('click', () => {
    const num = (k, l, hint = '') => `<div class="field"><label>${l}</label><input class="input mono" name="${k}" inputmode="numeric" value="${esc(c[k])}">${hint ? `<div class="hint">${hint}</div>` : ''}<div class="err"></div></div>`;
    openModal(`<h3 style="margin-top:0">Store settings</h3><form id="stForm" novalidate>
      <label class="check"><input type="checkbox" name="enabled" ${c.enabled ? 'checked' : ''}> Agents can open stores</label>
      <label class="check" style="margin-bottom:1rem"><input type="checkbox" name="autoApprove" ${c.autoApprove ? 'checked' : ''}> Open new stores at once (no approval)</label>
      <div class="row2">${num('setupFee', 'Setup fee (₦)')}${num('monthlyFee', 'Monthly fee (₦)')}</div>
      <div class="row2">${num('maxMarkup', 'Highest markup (%)')}${num('holdHours', 'Hold profit (hours)', 'Refunds come out of it first')}</div>
      ${num('graceDays', 'Days before an unpaid store is paused')}
      <div class="row2">${num('customerDailyFunding', 'Card funding per customer a day (₦)')}${num('storeDailyFunding', 'Card funding per store a day (₦)')}</div>
      <button class="btn btn-primary btn-block" type="submit">Save</button></form>`);
    const f = $('#stForm');
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      const body = { enabled: f.elements.enabled.checked, autoApprove: f.elements.autoApprove.checked };
      for (const k of ['setupFee', 'monthlyFee', 'maxMarkup', 'holdHours', 'graceDays', 'customerDailyFunding', 'storeDailyFunding']) body[k] = Number(f.elements[k].value);
      try { await api('/admin/settings', { method: 'PATCH', body: { sites: body } }); closeModal(); toast('Store settings saved.'); render(); }
      catch (err) { if (err.field?.startsWith('sites.')) fieldError(f, err.field.slice(6), err.message); else toast(err.message, 'error'); }
    });
  });
  $$('[data-store]').forEach(el => {
    const s = r.stores.find(x => x.id === el.dataset.store);
    $$('[data-act]', el).forEach(b => b.addEventListener('click', async () => {
      const act = b.dataset.act;
      const words = { approve: ['Approve this store?', `${s.name} opens for customers now.`], suspend: ['Suspend this store?', 'Customers can’t buy or add money until you resume it.'], resume: ['Resume this store?', 'Customers can buy and add money again.'], close: ['Close this store for good?', `Its customers hold ${fmt(s.customerBalances)} in their wallets: settle that with the owner first.`] }[act];
      if (!(await confirmDialog({ title: words[0], message: words[1], okText: act[0].toUpperCase() + act.slice(1) }))) return;
      const note = act === 'suspend' || act === 'close' ? (prompt('Reason (the owner sees it):', '') || '') : '';
      try { await api(`/admin/stores/${s.id}/status`, { method: 'POST', body: { action: act, note } }); toast('Done.'); render(); } catch (err) { toast(err.message, 'error'); }
    }));
    $('[data-edit]', el).addEventListener('click', () => {
      openModal(`<h3 style="margin-top:0">${esc(s.name)}: fees & limits</h3><form id="seForm" novalidate>
        <div class="field"><label>Monthly fee (₦)</label><input class="input mono" name="monthlyFee" inputmode="numeric" value="${esc(s.monthlyFee)}"><div class="err"></div></div>
        <div class="row2"><div class="field"><label>Card funding per customer a day (₦)</label><input class="input mono" name="customerDailyFunding" inputmode="numeric" value="${esc(s.limits.customerDailyFunding || '')}" placeholder="${esc(c.customerDailyFunding)}"><div class="err"></div></div>
        <div class="field"><label>Card funding for the store a day (₦)</label><input class="input mono" name="storeDailyFunding" inputmode="numeric" value="${esc(s.limits.storeDailyFunding || '')}" placeholder="${esc(c.storeDailyFunding)}"><div class="err"></div></div></div>
        <div class="field"><label>Add free days</label><input class="input mono" name="addDays" inputmode="numeric" placeholder="0"><div class="hint">Moves "paid until" forward (or back, with a minus).</div><div class="err"></div></div>
        <button class="btn btn-primary btn-block" type="submit">Save</button></form>`);
      const f = $('#seForm');
      f.addEventListener('submit', async e => {
        e.preventDefault(); clearErrors(f);
        const body = { monthlyFee: Number(f.elements.monthlyFee.value), limits: { customerDailyFunding: f.elements.customerDailyFunding.value, storeDailyFunding: f.elements.storeDailyFunding.value } };
        if (Number(f.elements.addDays.value)) body.addDays = Number(f.elements.addDays.value);
        try { await api(`/admin/stores/${s.id}`, { method: 'PATCH', body }); closeModal(); toast('Saved.'); render(); }
        catch (err) { if (err.field) fieldError(f, err.field.replace(/^limits\./, ''), err.message); else toast(err.message, 'error'); }
      });
    });
    $$('[data-dom]', el).forEach(b => b.addEventListener('click', async () => {
      const what = b.dataset.dom;
      try {
        if (what === 'target') {
          const target = prompt(`In Railway › your service › Settings › Networking, add the custom domain ${s.domain.name}. Paste the CNAME target Railway shows:`, s.domain.target || '');
          if (!target) return;
          await api(`/admin/stores/${s.id}/domain`, { method: 'POST', body: { target } }); toast('Saved. The owner has been told which DNS record to add.');
        } else if (what === 'check') {
          const x = await api(`/admin/stores/${s.id}/domain/check`, { method: 'POST', body: {} }); toast(x.ok ? 'The domain is live.' : x.reason, x.ok ? 'success' : 'info');
        } else {
          if (!(await confirmDialog({ title: 'Reject this domain?', message: 'The store stays on its free address.', okText: 'Reject' }))) return;
          await api(`/admin/stores/${s.id}/domain`, { method: 'POST', body: { action: 'reject' } });
        }
        render();
      } catch (err) { toast(err.message, 'error'); }
    }));
  });
}
/* =====================================================================
   ADMIN
   ===================================================================== */
const ADMIN_TABS = [
  ['overview', 'Overview', 'fa-chart-line'], ['money', 'Money', 'fa-sack-dollar'], ['users', 'Customers', 'fa-users'], ['transactions', 'Transactions', 'fa-receipt'], ['sales', 'Airtime to cash', 'fa-money-bill-transfer'], ['analytics', 'Analytics', 'fa-chart-column'], ['support', 'Support', 'fa-headset'], ['withdrawals', 'Withdrawals', 'fa-building-columns'], ['stores', 'Stores', 'fa-store'], ['sms', 'Bulk SMS', 'fa-comment-sms'], ['reminders', 'Reminders', 'fa-envelope-open-text'], ['deals', 'Deals', 'fa-fire'], ['promos', 'Promos', 'fa-tag'],
  ['plans', 'Data plans', 'fa-wifi'], ['services', 'Services & prices', 'fa-sliders'], ['settings', 'Settings', 'fa-gear'], ['admins', 'Admins', 'fa-user-shield'], ['audit', 'Audit log', 'fa-clipboard-list'],
];
let adminTick = null;
let ADMIN_IS_OWNER = false;
async function adminPage(tab, isStale) {
  clearInterval(adminTick);
  $('#appMain').innerHTML = loadingView();
  const st = await api('/admin-auth/status');
  if (isStale()) return;
  if (!st.unlocked) return adminUnlock(st);
  ADMIN_UNTIL = st.until; ADMIN_IS_OWNER = !!st.isOwner;
  if (!ADMIN_TABS.some(t => t[0] === tab)) tab = 'overview';
  $('#appMain').innerHTML = `<div class="page-head"><div><h1>Admin panel</h1><p>Control pricing, services, customers and orders.</p></div>
      <div class="admin-lockbar"><span class="pill success" title="The admin panel locks itself after ${st.minutes} minutes of inactivity"><i class="fa-solid fa-lock-open"></i> Unlocked · <span id="admTimer" class="mono"></span></span>
      <button class="btn btn-outline btn-sm" id="admLock"><i class="fa-solid fa-lock"></i> Lock now</button></div></div>
    <div class="tabs">${ADMIN_TABS.map(([k, l, i]) => `<button class="${k === tab ? 'active' : ''}" data-go="admin/${k}"><i class="fa-solid ${i}" style="margin-right:.4rem"></i>${l}</button>`).join('')}</div><div id="adminBody">${loadingView()}</div>`;
  $('#admLock').addEventListener('click', async () => { try { await api('/admin-auth/lock', { method: 'POST', body: {} }); } catch { /* ignore */ } ADMIN_UNTIL = null; toast('Admin panel locked.', 'info'); render(); });
  const tick = () => {
    const el = $('#admTimer'); if (!el) return clearInterval(adminTick);
    const left = Math.max(0, Math.floor((Date.parse(ADMIN_UNTIL) - Date.now()) / 1000));
    el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
    if (left <= 0) { clearInterval(adminTick); toast('Admin panel locked after inactivity.', 'info'); render(); }
  };
  tick(); adminTick = setInterval(tick, 1000);
  $('.tabs .active')?.scrollIntoView({ block: 'nearest', inline: 'center' }); // on phones the tab row scrolls
  await ({ overview: adminOverview, money: adminMoney, users: adminUsers, transactions: adminTxns, sales: adminSales, analytics: adminAnalytics, support: adminSupport, withdrawals: adminWithdrawals, stores: adminStores, sms: adminSms, reminders: adminReminders, deals: adminDeals, promos: adminPromos, plans: adminPlans, services: adminServices, settings: adminSettings, admins: adminAdmins, audit: adminAudit })[tab](isStale);
}
function adminUnlock(st) {
  $('#appMain').innerHTML = `<div class="unlock-wrap fade-in"><div class="card pad unlock-card">
      <div class="verify-ic"><i class="fa-solid fa-user-shield"></i></div>
      <h1 style="font-size:1.4rem;text-align:center;margin-bottom:.3rem">Unlock the admin panel</h1>
      <p class="muted" style="text-align:center;margin-bottom:1.4rem;font-size:.92rem">For your security, confirm your password. Then enter the code we email to <strong>${esc(st.email)}</strong>.</p>
      <div class="unlock-steps"><span class="active" id="us1">1 · Password</span><span id="us2">2 · Email code</span></div>
      <div id="unlockBody"></div>
      <p class="faint" style="font-size:.78rem;text-align:center;margin-top:1rem"><i class="fa-solid fa-clock"></i> Locks automatically after ${st.minutes} minutes of inactivity. Every action is recorded in the audit log.</p>
    </div></div>`;
  const step1 = () => {
    $('#unlockBody').innerHTML = `<form id="ulPw" novalidate><div class="field"><label>Your password</label><div class="input-wrap"><i class="fa-solid fa-lock lead"></i><input class="input" type="password" name="password" autocomplete="current-password"></div><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Continue</button></form>`;
    const f = $('#ulPw'); f.elements.password.focus();
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      if (!f.elements.password.value) return fieldError(f, 'password', 'Enter your password.');
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Checking…');
      try { const r = await api('/admin-auth/start', { method: 'POST', body: { password: f.elements.password.value } }); step2(r); }
      catch (err) { setBusy(btn, false); showFormError(f, err); }
    });
  };
  const step2 = r => {
    $('#us1').classList.remove('active'); $('#us2').classList.add('active');
    $('#unlockBody').innerHTML = `${r.devCode ? `<div class="notice"><strong>Demo mode:</strong> no email service is set up, so here’s the code: <code class="mono" style="font-weight:800">${esc(r.devCode)}</code></div>` : `<div class="notice">Code sent to <strong>${esc(r.email)}</strong>. It expires in 10 minutes.</div>`}
      <form id="ulCode" novalidate><div class="field"><label style="text-align:center">6-digit code</label><input class="pin-input code-input" name="code" inputmode="numeric" maxlength="6" data-digits autocomplete="one-time-code"><div class="err" style="text-align:center"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit"><i class="fa-solid fa-lock-open"></i> Unlock</button></form>
      <p class="auth-alt"><button class="link-btn" id="ulBack">Start again</button></p>`;
    const f = $('#ulCode'), inp = f.elements.code; inp.focus();
    inp.addEventListener('input', () => { if (inp.value.length === 6) f.requestSubmit(); });
    $('#ulBack').addEventListener('click', () => { $('#us2').classList.remove('active'); $('#us1').classList.add('active'); step1(); });
    let busy = false;
    f.addEventListener('submit', async e => {
      e.preventDefault(); if (busy) return; clearErrors(f);
      if (!/^\d{6}$/.test(inp.value)) return fieldError(f, 'code', 'Enter the 6-digit code.');
      busy = true; const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Unlocking…');
      try { const res = await api('/admin-auth/confirm', { method: 'POST', body: { code: inp.value } }); ADMIN_UNTIL = res.until; toast('Admin panel unlocked.'); render(); }
      catch (err) { busy = false; setBusy(btn, false); inp.value = ''; inp.focus(); showFormError(f, err); }
    });
  };
  step1();
}
/** Customers whose order failed on our side, waiting to hear it works again. */
// The "try again" message: the owner can edit it before approving. {name} = the customer's first name, {order} = the order.
const RETRY_DEFAULT = { title: 'It’s available now: you can try again', text: 'We’re sorry for the delay. {order} is available now, so you can try again now.' };
function retryEditor(m, sample) {
  m = m?.title && m?.text ? m : RETRY_DEFAULT;
  return `<div class="lv-item rm-edit" style="margin-top:1rem;background:var(--surface-2)" data-sample-name="${esc(sample.name)}" data-sample-order="${esc(sample.order)}" data-sample-refunded="${sample.refunded ? 1 : ''}">
    <div class="field" style="margin:0"><label for="rmTitle">Heading</label><input class="input" id="rmTitle" maxlength="80" value="${esc(m.title)}"></div>
    <div class="field" style="margin:.6rem 0 0"><label for="rmText">Message</label><textarea class="input" id="rmText" rows="3" maxlength="500" style="resize:vertical;height:auto;min-height:5.5rem;padding-top:.7rem;line-height:1.45">${esc(m.text)}</textarea></div>
    <small class="muted" style="display:block;margin-top:.3rem">{name} becomes the customer’s first name and {order} their order. “Hi name,” is added at the start and, if they were refunded, a line saying so at the end. <a href="#" id="rmReset">Use the standard message</a></small>
    <small class="muted" style="display:block;margin-top:.7rem">The customer will get (in the app, on their phone, by email and on Telegram):</small>
    <p style="margin:.35rem 0 0" id="rmPreview"></p></div>`;
}
function wireRetryEditor(root) {
  const box = root.querySelector('.rm-edit'); if (!box) return;
  const s = box.dataset, fill = v => v.replace(/\{name\}/gi, s.sampleName).replace(/\{order\}/gi, `“${s.sampleOrder}”`);
  const draw = () => {
    const t = $('#rmTitle').value.trim(), x = $('#rmText').value.trim();
    $('#rmPreview').innerHTML = `<b>${esc(fill(t))}</b><br>Hi ${esc(s.sampleName)}, ${esc(fill(x)).replace(/\n/g, '<br>')}${s.sampleRefunded ? ' The money from your earlier order was returned to your wallet.' : ''} <b style="color:var(--brand)">[Try again now]</b>`;
  };
  $('#rmTitle').addEventListener('input', draw); $('#rmText').addEventListener('input', draw);
  $('#rmReset').addEventListener('click', e => { e.preventDefault(); $('#rmTitle').value = RETRY_DEFAULT.title; $('#rmText').value = RETRY_DEFAULT.text; draw(); });
  draw();
}
const readRetryEditor = () => ({ title: $('#rmTitle').value.trim(), text: $('#rmText').value.trim() });

function retryModal(list, done, message) {
  const name = s => SVC[s]?.label || s;
  const when = t => new Date(t).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const draw = rows => openModal(`<h3 style="margin-top:0">Waiting to try again</h3>
    <p class="m-sub">These customers’ orders failed on our side (low supplier wallet, network down, service paused). <b>Ready</b> means the service has worked again since. Nothing is sent until you approve it. After a top-up or a fix you can also send to those still waiting.</p>
    ${rows.length ? `<div class="lv-list">${rows.map(r => `<div class="lv-item" style="display:flex;align-items:center;gap:.6rem"><div style="flex:1;min-width:0"><strong>${esc(name(r.service))}</strong>
        <small class="muted" style="display:block">${r.ready ? `<span style="color:var(--success);font-weight:700">${r.ready} ready</span> · ` : ''}${r.customers - r.ready ? `${r.customers - r.ready} still waiting · ` : ''}since ${esc(when(r.since))}</small></div>
        <button class="btn ${r.ready ? 'btn-primary' : 'btn-soft'} btn-sm" data-tell="${esc(r.service)}">Approve &amp; send</button></div>`).join('')}</div>
      ${retryEditor(message, { name: 'Chioma', order: 'MTN ₦500 airtime', refunded: true })}
      <button class="btn btn-primary btn-block" data-tell="" style="margin-top:1rem"><i class="fa-solid fa-paper-plane"></i> Approve &amp; send to all</button>` : '<p class="muted">Nobody is waiting.</p>'}`);
  draw(list);
  const modal = document.querySelector('.modal');
  if (modal) wireRetryEditor(modal);
  modal?.addEventListener('click', async e => {
    const b = e.target.closest('[data-tell]'); if (!b) return;
    setBusy(b, true, 'Sending…');
    try {
      const r = await api('/admin/retry-alerts/tell', { method: 'POST', body: { ...(b.dataset.tell ? { service: b.dataset.tell } : {}), ...readRetryEditor() } });
      toast(`Sent to ${r.sent} customer${r.sent === 1 ? '' : 's'}: they can try again now.`);
      closeModal(); done?.();
    } catch (err) { setBusy(b, false); toast(err.message, 'error'); }
  });
}

async function remindersModal() {
  const r = await api('/admin/expiry-reminders?days=30');
  const day = s => new Date(s + 'T12:00:00').toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
  const when = t => new Date(t).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
  const pct = (a, b) => (b ? ` (${Math.round(a / b * 100)}%)` : '');
  openModal(`<h3 style="margin-top:0">Data renewal reminders</h3>
    <p class="m-sub">Last 30 days. A reminder goes to the customer’s bell (and phone notifications) about a day before a plan of 7 days or longer runs out, between 8am and 9pm. “Renewed” means they bought data for the same number within 3 days.</p>
    <div class="metrics" style="grid-template-columns:repeat(2,minmax(0,1fr))">
      <div class="card stat" style="--c:var(--brand)"><div class="st-lbl">Sent</div><div class="st-val">${r.totals.sent}</div></div>
      <div class="card stat" style="--c:var(--success)"><div class="st-lbl">Renewed after</div><div class="st-val">${r.totals.renewed}<small class="faint" style="font-size:.7rem">${pct(r.totals.renewed, r.totals.sent)}</small></div></div></div>
    <p class="faint" style="font-size:.8rem">${r.totals.alreadyRenewed} not needed (they had already bought again) · ${r.dueSoon} due in the next 2 days.</p>
    ${r.daily.length ? `<h4 style="margin:1rem 0 .4rem">By day</h4><div class="lv-list">${r.daily.map(d => `<div class="lv-item" style="display:flex;justify-content:space-between;gap:.5rem"><span>${esc(day(d.date))}</span><span class="mono">${d.sent} sent · ${d.renewed} renewed</span></div>`).join('')}</div>
      <h4 style="margin:1rem 0 .4rem">Latest</h4><div class="lv-list">${r.recent.map(x => `<div class="lv-item" style="display:flex;justify-content:space-between;gap:.5rem;align-items:center"><div style="min-width:0"><strong style="font-size:.85rem">${esc(x.plan || 'Data')}</strong><small class="muted" style="display:block">${esc(x.phone || '')} · ${esc(when(x.at))}</small></div>${x.renewed ? '<span class="pill success">Renewed</span>' : '<span class="pill neutral">Not yet</span>'}</div>`).join('')}</div>`
      : '<p class="muted">No reminders sent in the last 30 days yet.</p>'}`);
}

async function adminOverview(isStale) {
  const d = await api('/admin/overview');
  if (isStale()) return;
  const max = Math.max(...Object.values(d.bySvc), 1);
  const s = d.status;
  const offList = Object.entries(s.services).filter(([, on]) => !on).map(([k]) => SVC[k]?.label || k);
  $('#adminBody').innerHTML = `
    <div class="metrics">
      <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-users"></i>Customers</div><div class="st-val">${d.customers} <small class="faint" style="font-size:.7rem">(+${d.newToday} today)</small></div></div>
      <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-chart-line"></i>Total sales</div><div class="st-val">${fmt(d.totalSales)} <small class="faint" style="font-size:.7rem">(${d.orders})</small></div></div>
      <div class="card stat" style="--c:var(--accent)"><div class="st-lbl"><i class="fa-solid fa-calendar-day"></i>Sales today</div><div class="st-val">${fmt(d.todaySales)} <small class="faint" style="font-size:.7rem">(${d.todayOrders})</small></div></div>
      <div class="card stat" style="--c:var(--warn)"><div class="st-lbl"><i class="fa-solid fa-wallet"></i>Wallet balances</div><div class="st-val">${fmt(d.walletTotal)}</div></div>
    </div>
    ${d.rewards && (d.rewards.outstanding || d.rewards.agents || d.rewards.paidToWallets) ? `<div class="card pad savings-owed">
      <span class="txn-ic" style="--c:var(--success)"><i class="fa-solid fa-coins"></i></span>
      <div><strong>Rewards: ${fmt(d.rewards.outstanding)} customers can still claim · ${d.rewards.agents} agent${d.rewards.agents === 1 ? '' : 's'}</strong>
        <span class="muted">Cashback and referral commission not yet moved to wallets (money you owe). ${fmt(d.rewards.paidToWallets)} moved to wallets so far.</span></div>
      <button class="btn btn-ghost btn-sm" data-go="admin/services">Rates <i class="fa-solid fa-chevron-right"></i></button></div>` : ''}
    ${d.savings && (d.savings.activePlans || d.savings.profitPaid) ? `<div class="card pad savings-owed">
      <span class="txn-ic" style="--c:${SVC.savings.color}"><i class="fa-solid fa-piggy-bank"></i></span>
      <div><strong>Invest & Earn: ${fmt(d.savings.held)} held in ${d.savings.activePlans} plan${d.savings.activePlans === 1 ? '' : 's'}</strong>
        <span class="muted">You owe <b>${fmt(d.savings.profitOwed)}</b> in profit when they end · ${fmt(d.savings.profitPaid)} profit paid so far. Keep this money available.</span></div>
      <button class="btn btn-ghost btn-sm" data-go="admin/services">Rates <i class="fa-solid fa-chevron-right"></i></button></div>` : ''}
    ${d.reminders ? `<div class="card pad savings-owed">
      <span class="txn-ic" style="--c:${SVC.data?.color || 'var(--brand)'}"><i class="fa-solid fa-hourglass-half"></i></span>
      <div><strong>Data renewal reminders: ${d.reminders.sent} sent in 7 days · ${d.reminders.renewed} renewed${d.reminders.sent ? ` (${Math.round(d.reminders.renewed / d.reminders.sent * 100)}%)` : ''}</strong>
        <span class="muted">Sent a day before a 7-day-or-longer plan runs out (8am–9pm). ${d.reminders.dueSoon ? `${d.reminders.dueSoon} due in the next 2 days.` : 'None due in the next 2 days.'}</span></div>
      <button class="btn btn-ghost btn-sm" id="remindBtn">Details <i class="fa-solid fa-chevron-right"></i></button></div>` : ''}
    <div class="admin-alerts">
      ${(d.retryWaiting || []).length ? (() => { const ready = d.retryWaiting.reduce((s, x) => s + x.ready, 0), all = d.retryWaiting.reduce((s, x) => s + x.customers, 0); return `<button class="alert-chip ${ready ? 'bad' : 'warn'}" id="retryChip"><i class="fa-solid fa-bell"></i>${ready ? `${ready} ready to be told to try again: approve` : `${all} waiting to try again`}</button>`; })() : ''}
      ${d.pendingOrders ? `<button class="alert-chip warn" data-go="admin/transactions"><i class="fa-solid fa-hourglass-half"></i>${d.pendingOrders} pending order${d.pendingOrders === 1 ? '' : 's'}</button>` : ''}
      ${d.openTickets ? `<button class="alert-chip warn" data-go="admin/support"><i class="fa-solid fa-headset"></i>${d.openTickets} support request${d.openTickets === 1 ? '' : 's'} waiting</button>` : ''}
      ${d.remindersWaiting ? `<button class="alert-chip" data-go="admin/reminders"><i class="fa-solid fa-envelope-open-text"></i>${d.remindersWaiting} reminder email${d.remindersWaiting === 1 ? '' : 's'} to approve</button>` : ''}
      ${d.pendingWithdrawals ? `<button class="alert-chip warn" data-go="admin/withdrawals"><i class="fa-solid fa-building-columns"></i>${d.pendingWithdrawals} withdrawal${d.pendingWithdrawals === 1 ? '' : 's'} to pay</button>` : ''}
      ${d.pendingSales ? `<button class="alert-chip warn" data-go="admin/sales"><i class="fa-solid fa-money-bill-transfer"></i>${d.pendingSales} airtime sale${d.pendingSales === 1 ? '' : 's'} to handle</button>` : ''}
      ${d.failedOrders ? `<button class="alert-chip bad" data-go="admin/transactions"><i class="fa-solid fa-circle-xmark"></i>${d.failedOrders} failed order${d.failedOrders === 1 ? '' : 's'}</button>` : ''}
      ${d.unverified ? `<button class="alert-chip" data-go="admin/users"><i class="fa-solid fa-envelope"></i>${d.unverified} unverified account${d.unverified === 1 ? '' : 's'}</button>` : ''}
      ${d.suspended ? `<button class="alert-chip" data-go="admin/users"><i class="fa-solid fa-ban"></i>${d.suspended} suspended</button>` : ''}
    </div>
    <div class="card pad status-card">
      <div class="card-head"><h3>Store status</h3><button class="btn btn-ghost btn-sm" data-go="admin/services">Manage <i class="fa-solid fa-chevron-right"></i></button></div>
      <div class="status-grid">
        <div><span class="dot ${s.maintenance ? 'bad' : 'ok'}"></span>${s.maintenance ? 'Maintenance mode ON' : 'Store open'}</div>
        <div><span class="dot ${s.signupsOpen ? 'ok' : 'bad'}"></span>Sign-ups ${s.signupsOpen ? 'open' : 'paused'}</div>
        <div><span class="dot ${offList.length ? 'warn' : 'ok'}"></span>${offList.length ? 'Paused: ' + esc(offList.join(', ')) : 'All services live'}</div>
        <div><span class="dot ${s.demoMode ? 'warn' : 'ok'}"></span>${s.demoMode ? 'Demo mode (simulated)' : 'Active payments'} · provider: ${esc(s.provider)}</div>
      </div>
    </div>
    <div class="two-col">
      <div class="card pad-sm"><div class="card-head" style="padding:.3rem .5rem 0"><h3>Latest activity</h3><button class="btn btn-ghost btn-sm" data-go="admin/transactions">View all</button></div>
        <div class="txn-list">${d.recent.length ? d.recent.map(t => txnRow(t, true)).join('') : emptyState('fa-receipt', 'No activity yet', 'Orders will appear here.')}</div></div>
      <div class="card pad"><div class="card-head"><h3>Sales by service</h3></div>
        <div class="hbar">${BUY_SERVICES.map(k => `<div class="hb-row"><span>${esc(SVC[k].label)}</span><div class="hb-track"><div class="hb-fill" style="width:${(d.bySvc[k] || 0) / max * 100}%; --c:${SVC[k].color}"></div></div><span class="mono">${fmt(d.bySvc[k] || 0)}</span></div>`).join('')}</div></div>
    </div>`;
  $('#remindBtn')?.addEventListener('click', () => remindersModal().catch(err => toast(err.message, 'error')));
  $('#retryChip')?.addEventListener('click', () => api('/admin/retry-alerts').then(r => retryModal(r.waiting, () => render(), r.message), err => toast(err.message, 'error')));
}
/* ---------- Money summary ---------- */
/** Admin › Money: money Paystack still owes you, and its payouts to your bank (straight from Paystack). Kept short. */
async function paystackSettlements() {
  const box = $('#psSettle'); if (!box) return;
  const card = inner => `<div class="card pad ps-card" style="margin-bottom:1rem"><div class="card-head"><h3>🏦 Paystack payouts</h3><button type="button" class="btn btn-ghost btn-sm" id="psRefresh" aria-label="Refresh"><i class="fa-solid fa-rotate"></i></button></div>${inner}</div>`;
  box.innerHTML = card(loadingView());
  let d;
  try { d = await api('/admin/paystack/settlements'); } catch (err) { box.innerHTML = card(`<p class="muted">${esc(err.message)}</p>`); $('#psRefresh')?.addEventListener('click', paystackSettlements); return; }
  if (!d.enabled) { box.innerHTML = ''; return; }
  const label = s => ({ success: 'Paid', processing: 'Processing', pending: 'Pending', failed: 'Failed' }[s] || s);
  const pill = s => `<span class="pill ${s === 'success' ? 'success' : s === 'failed' ? 'failed' : 'pending'}">${esc(label(s))}</span>`;
  const day = v => (v ? new Date(v).toLocaleDateString('en-NG', { day: 'numeric', month: 'short' }) : '');
  const waitDays = d.oldestPending ? Math.floor((Date.now() - Date.parse(d.oldestPending)) / 86_400_000) : null;
  box.innerHTML = card(`
    <div class="ps-stats">
      <div><small>Waiting to be paid to you</small><strong>${fmt2(d.owed)}</strong>${d.pendingTotal && d.balance ? `<span>${fmt2(d.pendingTotal)} pending + ${fmt2(d.balance)} new</span>` : d.owed ? '<span>Comes to your bank with the next payout</span>' : ''}</div>
      <div><small>Last paid to your bank</small><strong>${d.lastPaid != null ? fmt2(d.lastPaid) : '—'}</strong><span>${d.lastSettled ? esc(day(d.lastSettled)) : 'None yet'}</span></div>
    </div>
    ${waitDays >= 2 ? `<p class="ps-warn"><i class="fa-solid fa-triangle-exclamation"></i> Pending for ${waitDays} days. Payouts come the next working day; weekends and holidays add delay. Longer than that? Contact Paystack.</p>` : ''}
    ${d.error ? `<p class="faint" style="font-size:.78rem;margin:.4rem 0 0">Some details couldn’t load: ${esc(d.error)}</p>` : ''}
    ${d.settlements.length ? `<details class="ps-list"><summary>Recent payouts (${d.settlements.length})</summary>${d.settlements.slice(0, 8).map(x => `<div class="ps-row"><span>${esc(day(x.date))}</span><strong>${fmt2(x.amount)}</strong>${pill(x.status)}</div>`).join('')}</details>` : ''}`);
  $('#psRefresh')?.addEventListener('click', paystackSettlements);
}
// Admin › Settings: the customer Telegram bot at a glance, its daily send limit and the one-time announcement.
async function adminTelegramCard() {
  const box = $('#tgAdmin'); if (!box) return;
  let t; try { t = await api('/admin/tgbot'); } catch { return; }
  if (!$('#tgAdmin')) return;
  box.hidden = false;
  if (!t.ready) { box.innerHTML = '<div class="card-head"><h3><i class="fa-brands fa-telegram" style="color:#229ED9"></i> Telegram bot for customers</h3></div><p class="muted" style="font-size:.88rem">Off. Create a bot with @BotFather and set <span class="mono">TG_BOT_TOKEN</span> on Railway to switch it on.</p>'; return; }
  box.innerHTML = `<div class="card-head"><h3><i class="fa-brands fa-telegram" style="color:#229ED9"></i> Telegram bot for customers</h3>${t.bot ? `<a class="btn btn-ghost btn-sm" href="https://t.me/${esc(t.bot)}" target="_blank" rel="noopener">@${esc(t.bot)}</a>` : ''}</div>
    <div class="kv"><div><span>Customers connected</span><strong>${t.linked.toLocaleString()}${t.linkedToday ? ` (+${t.linkedToday} today)` : ''}</strong></div><div><span>Paid in Telegram today</span><strong>${t.ordersToday} order${t.ordersToday === 1 ? '' : 's'}</strong></div><div><span>Sent from Telegram today</span><strong class="mono">${fmt2(t.sentToday)}</strong></div></div>
    <form class="settings-row" id="tgLimitForm" novalidate><div class="sr-txt"><strong>Daily send limit per customer</strong><small>Transfers, request payments and money links made in Telegram. 0 = no sending from Telegram.</small></div>
      <div style="display:flex;gap:.4rem;align-items:center;flex-shrink:0"><span class="faint">₦</span><input class="input mono" name="sendDaily" inputmode="numeric" data-digits maxlength="6" value="${esc(String(t.sendDaily))}" style="width:6.4rem;height:38px" aria-label="Daily limit in naira"><button class="btn btn-soft btn-sm" type="submit">Save</button></div></form>
    <div class="settings-row"><div class="sr-txt"><strong>Tell customers about it</strong><small>${t.announced ? `Sent ${esc(timeAgo(t.announced.at))} by ${esc(t.announced.by || 'admin')}: ${t.announced.bell.toLocaleString()} notifications, ${t.announced.emails.toLocaleString()} emails.` : 'Once: a notification to every verified customer who hasn’t connected yet, and an email to those who get reminders.'}</small></div>
      ${t.announced ? '<span class="pill">Sent</span>' : '<button class="btn btn-primary btn-sm" type="button" id="tgAnnounce">Send now</button>'}</div>`;
  $('#tgLimitForm', box).addEventListener('submit', async e => {
    e.preventDefault();
    const v = Number(e.target.elements.sendDaily.value || 0);
    try { await api('/admin/tgbot', { method: 'POST', body: { sendDaily: v } }); toast(v ? `Telegram limit set to ${fmt(v)} a day.` : 'Sending money from Telegram is off.'); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#tgAnnounce', box)?.addEventListener('click', async e => {
    if (!(await confirmDialog({ title: 'Tell all customers?', message: 'Every verified customer who hasn’t connected Telegram gets a notification, and an email if they get reminders. This can only be sent once.', okText: 'Send now' }))) return;
    setBusy(e.currentTarget, true, 'Sending…');
    try { const r = await api('/admin/tgbot/announce', { method: 'POST', body: {} }); toast(`Sent: ${r.bell} notifications, ${r.emails} emails (going out over the next minutes).`); adminTelegramCard(); }
    catch (err) { setBusy(e.currentTarget, false); toast(err.message, 'error'); }
  });
}
async function adminMoney(isStale) {
  const st = { period: 'month', from: '', to: '' };
  $('#adminBody').innerHTML = `
    <div class="filters money-filters">
      <div class="seg" id="mnSeg">${[['today', 'Today'], ['7d', '7 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['all', 'All time']].map(([k, l]) => `<button type="button" data-p="${k}" class="${k === st.period ? 'active' : ''}">${l}</button>`).join('')}</div>
      <div class="mn-custom"><input type="date" class="input" id="mnFrom" aria-label="From"><span class="faint">to</span><input type="date" class="input" id="mnTo" aria-label="To"><button class="btn btn-outline btn-sm" id="mnApply" style="height:44px">Apply</button></div>
      <button class="btn btn-outline btn-sm" id="mnCsv" style="height:44px"><i class="fa-solid fa-download"></i> Export</button>
    </div>
    <div id="psSettle"></div>
    <div id="mnBody">${loadingView()}</div>`;
  paystackSettlements();
  const qs = () => new URLSearchParams(Object.entries(st).filter(([, v]) => v)).toString();
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    $('#mnBody').innerHTML = loadingView();
    let d;
    try { d = await api('/admin/money?' + qs()); } catch (err) { if (my === seq) $('#mnBody').innerHTML = errorView(err, 'admin/money'); return; }
    if (my !== seq || isStale()) return;
    draw(d.report, d.now);
  };
  const line = (label, value, cls = '', hint = '') => `<div class="mn-line ${cls}"><span>${label}${hint ? `<small>${hint}</small>` : ''}</span><strong class="mono">${value}</strong></div>`;
  const signed = n => (n < 0 ? '−' : '') + fmt2(Math.abs(n));
  const draw = (r, now) => {
    const short = now.providerBalance != null && now.providerBalance < now.owed.wallets;
    $('#mnBody').innerHTML = `
      <div class="metrics${now.pairgate ? ' m5' : ''}">
        <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-plug"></i>${esc(now.provider === 'clubkonnect' ? 'ClubKonnect balance' : 'Provider balance')}</div><div class="st-val">${now.providerBalance != null ? fmt2(now.providerBalance) : '—'}</div></div>
        ${now.pairgate ? `<div class="card stat" style="--c:#0EA5E9"><div class="st-lbl"><i class="fa-solid fa-code-branch"></i>Pairgate balance${now.pairgate.enabled ? '' : ' (off)'}</div><div class="st-val">${now.pairgate.balance != null ? fmt2(now.pairgate.balance) : '—'}</div>${now.pairgate.balance != null && now.pairgate.balance < 1000 && now.pairgate.enabled ? '<small style="color:var(--danger);font-size:.74rem">Low: data orders will use ClubKonnect</small>' : ''}</div>` : ''}
        <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-building-columns"></i>Paystack (on its way to your bank)</div><div class="st-val">${now.paystackBalance != null ? fmt2(now.paystackBalance) : '—'}</div></div>
        <div class="card stat" style="--c:var(--warn)"><div class="st-lbl"><i class="fa-solid fa-wallet"></i>Customers’ wallets (you owe)</div><div class="st-val">${fmt2(now.owed.wallets)}</div></div>
        <div class="card stat" style="--c:var(--accent)"><div class="st-lbl"><i class="fa-solid fa-coins"></i>Rewards not yet claimed</div><div class="st-val">${fmt2(now.owed.rewards)}</div></div>
      </div>
      ${now.suppliers?.length ? `<div class="metrics sup-metrics">${now.suppliers.map(s => `<div class="card stat" style="--c:#7C3AED"><div class="st-lbl"><i class="fa-solid fa-plug-circle-bolt"></i>${esc(s.name)} balance</div><div class="st-val">${s.balance != null ? fmt2(s.balance) : '—'}</div><small class="faint" style="font-size:.74rem">${esc(s.use)}</small>${s.note ? `<small class="faint" style="font-size:.72rem;display:block;font-style:italic">${esc(s.note)}</small>` : ''}${s.error ? `<small style="color:var(--danger);font-size:.72rem;display:block">Couldn’t check: ${esc(s.error)}</small>` : s.balance != null && s.balance < 1000 ? '<small style="color:var(--danger);font-size:.74rem;display:block">Low: top it up so orders don’t fail</small>' : ''}</div>`).join('')}</div>` : ''}
      ${short ? `<div class="notice" style="word-break:normal"><i class="fa-solid fa-triangle-exclamation"></i> Customers can spend <b>${fmt2(now.owed.wallets)}</b>, but your ClubKonnect balance is only <b>${fmt2(now.providerBalance)}</b>. Top up ClubKonnect from your bank so orders don’t fail.</div>` : ''}
      ${now.owed.pendingOrders || now.owed.bankPayouts ? `<p class="faint" style="font-size:.82rem;margin:-.4rem 0 1rem">Also waiting: ${now.owed.pendingOrders ? `${fmt2(now.owed.pendingOrders)} in pending orders` : ''}${now.owed.pendingOrders && now.owed.bankPayouts ? ' · ' : ''}${now.owed.bankPayouts ? `${fmt2(now.owed.bankPayouts)} airtime-to-cash bank transfers to send` : ''}.</p>` : ''}
      ${now.owed.heldLinks ? `<div class="card pad" id="mnHeld" style="margin-bottom:1rem"><div class="card-head"><h3><i class="fa-solid fa-link"></i> Held in links: ${fmt2(now.owed.heldLinks)}</h3></div><p class="faint" style="font-size:.82rem;margin:-.3rem 0 .6rem">${now.owed.heldLinksCount} money link${now.owed.heldLinksCount === 1 ? '' : 's'} or gift${now.owed.heldLinksCount === 1 ? '' : 's'} not claimed yet. This money is already out of the senders’ wallets; it goes to whoever claims it, or back to the sender after 7 days.</p><div id="mnHeldList">${loadingView()}</div></div>` : ''}
      <div class="mn-grid">
        <div class="card pad mn-profit">
          <div class="card-head"><h3>Profit · ${esc(r.period.label)}</h3></div>
          <div class="mn-big mono ${r.profit < 0 ? 'neg' : ''}">${signed(r.profit)}</div>
          ${line('Sales', fmt2(r.sales.revenue), '', `${r.sales.orders} order${r.sales.orders === 1 ? '' : 's'}`)}
          ${line('− Cost at ' + (now.provider === 'clubkonnect' ? 'ClubKonnect' : 'provider'), signed(-r.sales.cost))}
          ${line('= Profit on sales', signed(r.sales.grossProfit), 'sub')}
          ${line('+ Funding charges − Paystack fees', signed(r.otherIncome.fundingMargin))}
          ${r.otherIncome.agentFees ? line('+ Agent upgrade fees', fmt2(r.otherIncome.agentFees)) : ''}
          ${r.otherIncome.storeFees ? line('+ Store fees', fmt2(r.otherIncome.storeFees)) : ''}
          ${r.givenAway.storeEarnings ? line('− Paid to store owners', signed(-r.givenAway.storeEarnings)) : ''}
          ${line('− Cashback & referral commission', signed(-r.givenAway.rewards))}
          ${line('− Welcome & referral bonuses', signed(-r.givenAway.bonuses))}
          ${r.givenAway.savingsInterest ? line('− Savings interest', signed(-r.givenAway.savingsInterest)) : ''}
          ${line('= Profit', signed(r.profit), 'total')}
          ${r.sales.ordersWithoutCost ? `<p class="faint" style="font-size:.78rem;margin-top:.6rem">${r.sales.ordersWithoutCost} older order${r.sales.ordersWithoutCost === 1 ? ' has' : 's have'} no recorded cost (made before cost tracking), so ${r.sales.ordersWithoutCost === 1 ? 'it isn’t' : 'they aren’t'} counted in profit.</p>` : ''}
        </div>
        <div class="card pad">
          <div class="card-head"><h3>Money in · Paystack</h3></div>
          ${line('Customers paid', fmt2(r.moneyIn.customersPaid), '', `${r.moneyIn.payments} payment${r.moneyIn.payments === 1 ? '' : 's'}`)}
          ${line('− Paystack fees', signed(-r.moneyIn.paystackFees))}
          ${line('= Paid to your bank', fmt2(r.moneyIn.received), 'total')}
          ${line('Added to customers’ wallets', fmt2(r.moneyIn.creditedToWallets), 'sub', 'they spend this on your services')}
          <div class="divider"></div>
          <div class="card-head"><h3>Airtime to cash</h3></div>
          ${line('Airtime received on your SIM', fmt2(r.airtimeToCash.airtimeReceived), '', `${r.airtimeToCash.sales} sale${r.airtimeToCash.sales === 1 ? '' : 's'}`)}
          ${line('Paid to sellers', fmt2(r.airtimeToCash.paidOut))}
          ${r.adjustments.adminCredits || r.adjustments.adminDebits ? `<div class="divider"></div>${line('Manual wallet credits', fmt2(r.adjustments.adminCredits), '', 'by admins')}${line('Manual wallet debits', fmt2(r.adjustments.adminDebits))}` : ''}
        </div>
      </div>
      <div class="card tbl-wrap" style="margin-top:1.2rem"><table class="tbl"><thead><tr><th>Service</th><th style="text-align:right">Orders</th><th style="text-align:right">Sales</th><th style="text-align:right">Cost</th><th style="text-align:right">Profit</th></tr></thead><tbody>
        ${Object.entries(r.sales.bySvc).map(([k, v]) => `<tr><td><div style="display:flex;gap:.6rem;align-items:center">${svcIcon(k, 'txn-ic xs')}${esc(SVC[k]?.label || k)}</div></td><td class="mono" style="text-align:right">${v.orders}</td><td class="mono" style="text-align:right">${fmt2(v.revenue)}</td><td class="mono muted" style="text-align:right">${fmt2(v.cost)}</td><td class="mono" style="text-align:right;color:${v.profit < 0 ? 'var(--danger)' : 'var(--success)'}">${signed(v.profit)}</td></tr>`).join('')}
      </tbody></table></div>
      <div class="card tbl-wrap" style="margin-top:1.2rem"><table class="tbl"><thead><tr><th>Day</th><th style="text-align:right">Money in</th><th style="text-align:right">Orders</th><th style="text-align:right">Sales</th><th style="text-align:right">Cost</th><th style="text-align:right">Profit</th></tr></thead><tbody>
        ${r.days.length ? r.days.map(d => `<tr><td>${esc(new Date(d.date).toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' }))}</td><td class="mono" style="text-align:right">${fmt2(d.moneyIn)}</td><td class="mono" style="text-align:right">${d.orders}</td><td class="mono" style="text-align:right">${fmt2(d.sales)}</td><td class="mono muted" style="text-align:right">${fmt2(d.cost)}</td><td class="mono" style="text-align:right;color:${d.profit < 0 ? 'var(--danger)' : 'var(--success)'}">${signed(d.profit)}</td></tr>`).join('')
          : `<tr><td colspan="6">${emptyState('fa-sack-dollar', 'No activity', 'Nothing happened in this period.')}</td></tr>`}
      </tbody></table></div>`;
    if (now.owed.heldLinks) heldLinks();
  };
  const heldLinks = async () => {
    const box = $('#mnHeldList'); if (!box) return;
    let d; try { d = await api('/admin/cashlinks'); } catch (err) { box.innerHTML = `<p class="muted">${esc(err.message)}</p>`; return; }
    if (!$('#mnHeldList')) return;
    box.innerHTML = d.links.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>From</th><th style="text-align:right">Amount</th><th>Made</th><th>Note</th><th></th></tr></thead><tbody>${d.links.map(l => `<tr>
      <td><strong>${esc(l.from.name)}</strong><br><small class="faint">${esc(l.from.email)} · ${esc(l.from.phone)}${l.via === 'telegram' ? ' · Telegram' : ''}</small></td>
      <td class="mono" style="text-align:right">${fmt2(l.amount)}</td><td><small>${esc(timeAgo(l.createdAt))}</small></td><td><small>${esc(l.note)}</small></td>
      <td><button class="btn btn-soft btn-sm" data-lcancel="${esc(l.id)}" style="color:var(--danger)">Cancel &amp; refund</button></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="muted" style="font-size:.88rem">No money links waiting (the rest are data or airtime gifts).</p>';
    box.addEventListener('click', async e => {
      const b = e.target.closest('[data-lcancel]'); if (!b) return;
      if (!(await confirmDialog({ title: 'Cancel this money link?', message: 'The link stops working and the sender gets the full amount back in their wallet. They’ll be told our team cancelled it.', okText: 'Cancel & refund', danger: true }))) return;
      setBusy(b, true, '');
      try { await api(`/admin/cashlinks/${encodeURIComponent(b.dataset.lcancel)}/cancel`, { method: 'POST', body: { reason: 'cancelled for safety' } }); toast('Cancelled. The sender has been refunded.'); load(); }
      catch (err) { setBusy(b, false); toast(err.message, 'error'); }
    });
  };
  $('#mnSeg').addEventListener('click', e => {
    const b = e.target.closest('[data-p]'); if (!b) return;
    Object.assign(st, { period: b.dataset.p, from: '', to: '' });
    $$('#mnSeg button').forEach(x => x.classList.toggle('active', x === b));
    load();
  });
  $('#mnApply').addEventListener('click', () => {
    if (!$('#mnFrom').value) { pointTo($('#mnFrom'), 'Choose a start date.'); $('#mnFrom').focus({ preventScroll: true }); return; }
    Object.assign(st, { period: 'custom', from: $('#mnFrom').value, to: $('#mnTo').value || $('#mnFrom').value });
    $$('#mnSeg button').forEach(x => x.classList.remove('active'));
    load();
  });
  $('#mnCsv').addEventListener('click', () => downloadFile('/api/admin/money.csv?' + qs()));
  await load();
}
/* ---------- Customers ---------- */
async function adminUsers(isStale) {
  const st = { q: '', filter: '' };
  let users = [];
  $('#adminBody').innerHTML = `<div class="filters"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="auQ" placeholder="Search name, email, phone or account no."></div>
      <select class="select" id="auF"><option value="">All customers</option><option value="admins">Admins</option><option value="agents">Agents</option><option value="unverified">Unverified</option><option value="deleted">Deleted</option><option value="suspended">Suspended</option></select>
      <button class="btn btn-outline btn-sm" id="auCsv" style="height:44px"><i class="fa-solid fa-download"></i> Export</button>
      <button class="btn btn-outline btn-sm" id="auLeave" style="height:44px"><i class="fa-solid fa-user-xmark"></i> Why customers leave</button></div>
    <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Customer</th><th>Phone</th><th>Wallet</th><th>Orders</th><th>Status</th><th>Joined</th><th></th></tr></thead><tbody id="auBody"><tr><td colspan="7">${loadingView()}</td></tr></tbody></table></div>`;
  const draw = () => {
    $('#auBody').innerHTML = users.length ? users.map(u => `<tr data-id="${esc(u.id)}" style="cursor:pointer">
      <td><div class="u-cell">${avatarHTML(u)}<div><strong>${esc(u.name)}</strong>${u.isOwner ? ' <span class="pill owner">owner</span>' : u.role === 'admin' ? ' <span class="pill admin">admin</span>' : ''}${!u.emailVerified ? ' <span class="pill pending">unverified</span>' : ''}<small>${esc(u.email)}</small></div></div></td>
      <td class="mono">${esc(u.phone)}</td><td class="mono"><strong>${fmt2(u.wallet)}</strong></td><td>${u.orders}</td>
      <td><span class="pill ${u.status === 'suspended' ? 'suspended' : 'success'}">${esc(u.status)}</span></td><td class="muted">${esc(new Date(u.createdAt).toLocaleDateString('en-NG'))}</td>
      <td><div class="row-actions"><button class="btn btn-soft btn-sm" data-manage>Manage</button></div></td></tr>`).join('')
      : `<tr><td colspan="7">${emptyState('fa-users', 'No customers found', 'Try a different search or filter.')}</td></tr>`;
  };
  let seq = 0;
  const qs = () => `q=${encodeURIComponent(st.q)}&filter=${encodeURIComponent(st.filter)}`;
  const load = async () => {
    const my = ++seq;
    try { const r = await api('/admin/users?' + qs()); if (my !== seq || isStale()) return; users = r.users; draw(); }
    catch (err) { toast(err.message, 'error'); }
  };
  $('#auQ').addEventListener('input', debounce(e => { st.q = e.target.value.trim(); load(); }, 250));
  $('#auF').addEventListener('change', e => { st.filter = e.target.value; load(); });
  $('#auCsv').addEventListener('click', () => downloadFile('/api/admin/users.csv?' + qs()));
  $('#auLeave').addEventListener('click', leaveReasons);
  $('#auBody').addEventListener('click', e => { const tr = e.target.closest('tr[data-id]'); if (tr) userDetail(tr.dataset.id, load); });
  await load();
}
/** Reasons customers gave when they deleted their own account. */
async function leaveReasons() {
  let d;
  try { d = await api('/admin/deletions'); } catch (err) { return toast(err.message, 'error'); }
  const top = d.counts[0]?.n || 1;
  openModal(`<h3 style="margin-top:0">Why customers leave</h3>
    <p class="m-sub">${d.total ? `${d.total} customer${d.total === 1 ? '' : 's'} deleted their account (${d.recent} in the last 90 days). Fix the top reasons first.` : 'No customer has deleted their account yet.'}</p>
    ${d.counts.length ? `<div class="leave-bars">${d.counts.map(c => `<div class="lv-row"><span class="lv-name">${esc(c.reason)}</span><span class="lv-bar"><i style="width:${Math.max(4, c.n / top * 100)}%"></i></span><b class="mono">${c.n}</b></div>`).join('')}</div>` : ''}
    ${d.list.length ? `<h4 style="margin:1.2rem 0 .5rem">Latest</h4><div class="lv-list">${d.list.map(x => `<div class="lv-item"><div><strong>${esc(x.reason)}</strong><small class="muted"> · ${esc(x.tier === 'agent' ? 'Agent' : 'Customer')} · ${esc(new Date(x.at).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }))}</small></div>${x.detail ? `<p>“${esc(x.detail)}”</p>` : ''}</div>`).join('')}</div>` : ''}`);
}

async function userDetail(id, onChange) {
  let d;
  try { d = await api('/admin/users/' + encodeURIComponent(id)); } catch (err) { return toast(err.message, 'error'); }
  const u = d.user, self = u.id === me.id;
  const locked = u.isOwner && !ADMIN_IS_OWNER; // other admins can't change the owner's account
  const box = openModal(`
    <div class="ud-head">${avatarHTML(u, '', 'width:52px;height:52px;font-size:1rem')}
      <div style="min-width:0"><h3 style="margin:0">${esc(u.name)}</h3><div class="muted" style="font-size:.86rem;word-break:break-all">${esc(u.email)} · <span class="mono">${esc(u.phone)}</span></div>
      <div class="chips" style="margin-top:.5rem">${u.isOwner ? '<span class="pill owner">store owner</span>' : u.role === 'admin' ? '<span class="pill admin">admin</span>' : '<span class="pill user">customer</span>'}<span class="pill ${u.status === 'suspended' ? 'suspended' : 'success'}">${esc(u.status)}</span><span class="pill ${u.emailVerified ? 'success' : 'pending'}">${u.emailVerified ? 'email verified' : 'unverified'}</span>${u.pinLocked ? '<span class="pill failed">PIN locked</span>' : ''}${u.tier === 'agent' ? '<span class="pill brand"><i class="fa-solid fa-store"></i> agent</span>' : ''}</div></div></div>
    <div class="ud-stats">
      <div><small>Wallet</small><strong class="mono">${fmt2(u.wallet)}</strong></div><div><small>Spent</small><strong class="mono">${fmt(d.stats.spent)}</strong></div>
      <div><small>Funded</small><strong class="mono">${fmt(d.stats.funded)}</strong></div><div><small>Orders</small><strong>${u.orders}</strong></div>
    </div>
    <div class="kv" style="margin:1rem 0">
      <div><span>Customer ID</span><strong class="mono">${esc(u.accountNumber)}</strong></div>
      <div><span>Referral code</span><strong class="mono">${esc(u.referralCode)} · ${d.stats.referrals} referred</strong></div>
      ${d.referredBy ? `<div><span>Referred by</span><strong>${esc(d.referredBy.name)}</strong></div>` : ''}
      <div><span>Transaction PIN</span><strong>${u.hasPin ? 'Set' : 'Not set'}</strong></div>
      <div><span>Bank account</span><strong>${u.dva?.number ? `${esc(u.dva.bank || '')} <span class="mono">${esc(u.dva.number)}</span>` : u.dva ? `<span class="pill pending">${esc(u.dva.status === 'needs_id' ? 'Needs ID check' : 'Not created yet')}</span> <span class="faint" style="font-size:.78rem">${esc(u.dva.error || '')}</span>` : '—'}</strong></div>
      <div><span>Joined</span><strong>${esc(fmtDate(u.createdAt))}</strong></div>
      <div><span>Last login</span><strong>${u.lastLogin ? esc(fmtDate(u.lastLogin)) : '—'}</strong></div>
      <div><span>Active sessions</span><strong>${d.stats.sessions}</strong></div>
      <div><span>Rewards</span><strong>${d.rewards ? `${fmt2(d.rewards.balance)} to claim · ${fmt(d.rewards.cashbackEarned)} cashback · ${fmt(d.rewards.commissionEarned)} commission` : '—'}</strong></div>
      <div><span>Invest & Earn</span><strong>${d.savings?.active ? `${fmt(d.savings.saved)} in ${d.savings.active} plan${d.savings.active === 1 ? '' : 's'} · +${fmt(d.savings.pendingProfit)} due` : 'No active savings'}${d.savings?.earned ? ` · ${fmt(d.savings.earned)} earned` : ''}</strong></div>
    </div>
    ${d.loan ? `<div class="label">Loan eligibility <span class="faint" style="text-transform:none;letter-spacing:0;font-weight:600">(private: customers only see whether they qualify)</span></div>
    <div class="loan-admin"><div class="lp-months">${d.loan.months.map(m => `<span class="${m.active ? 'on' : ''}" title="${m.purchases} purchase${m.purchases === 1 ? '' : 's'}"><i class="fa-solid ${m.active ? 'fa-circle-check' : 'fa-circle-xmark'}"></i>${esc(m.month)}</span>`).join('')}</div>
      <div class="lp-row"><span>Total spent</span><strong class="mono">${fmt2(d.loan.totalSpent)}</strong></div>
      <div class="lp-row"><span>Loan limit (${Math.round(d.loan.share * 100)}%)</span><strong class="mono">${fmt2(d.loan.loanLimit)}</strong></div>
      <div class="lp-row"><span>Status</span><strong>${d.loan.eligible ? '<span class="pill success">Eligible</span>' : '<span class="pill neutral">Not yet</span>'}</strong></div></div>` : ''}
    <div class="label">Actions</div>
    ${u.status === 'deleted' ? '<div class="notice"><i class="fa-solid fa-user-slash"></i> This account was deleted. Its orders stay in the records; nobody can log in to it.</div><div class="ud-actions" hidden>' : locked ? '<div class="notice"><i class="fa-solid fa-crown"></i> This is the store owner’s account. Only the owner can change it.</div><div class="ud-actions" hidden>' : '<div class="ud-actions">'}
      <button class="btn btn-soft btn-sm" data-act="wallet"><i class="fa-solid fa-wallet"></i> Credit / debit</button>
      <button class="btn btn-soft btn-sm" data-act="edit"><i class="fa-solid fa-pen"></i> Edit details</button>
      ${self && u.emailVerified ? '' : `<button class="btn btn-soft btn-sm" data-act="verify"><i class="fa-solid fa-envelope-circle-check"></i> ${u.emailVerified ? 'Mark unverified' : 'Mark verified'}</button>`}
      <button class="btn btn-soft btn-sm" data-act="pin" ${u.hasPin || u.pinLocked ? '' : 'disabled'}><i class="fa-solid fa-fingerprint"></i> Reset PIN</button>
      <button class="btn btn-soft btn-sm" data-act="idcheck"><i class="fa-solid fa-id-card"></i> ${u.idCheckedAt ? 'ID checked ✓ (undo)' : 'Mark ID checked'}</button>
      <button class="btn btn-soft btn-sm" data-act="tier"><i class="fa-solid fa-store"></i> ${u.tier === 'agent' ? 'Remove agent' : 'Make agent (free)'}</button>
      ${self ? '' : `<button class="btn btn-soft btn-sm" data-act="logout"><i class="fa-solid fa-right-from-bracket"></i> Sign out everywhere</button>
      ${ADMIN_IS_OWNER ? `<button class="btn btn-soft btn-sm" data-act="role"><i class="fa-solid fa-user-shield"></i> ${u.role === 'admin' ? 'Remove admin' : 'Make admin'}</button>` : ''}
      <button class="btn ${u.status === 'suspended' ? 'btn-soft' : 'btn-danger-soft'} btn-sm" data-act="status"><i class="fa-solid ${u.status === 'suspended' ? 'fa-circle-check' : 'fa-ban'}"></i> ${u.status === 'suspended' ? 'Activate' : 'Suspend'}</button>
      ${u.role === 'admin' || u.isOwner ? '' : '<button class="btn btn-danger-soft btn-sm" data-act="delete"><i class="fa-solid fa-trash"></i> Delete account</button>'}`}
    </div>
    <div class="label" style="margin-top:1.2rem">Recent transactions</div>
    <div class="txn-list ud-txns">${d.transactions.length ? d.transactions.map(t => txnRow(t)).join('') : '<p class="faint" style="font-size:.86rem">No transactions yet.</p>'}</div>
    ${d.sessions.length ? `<div class="label" style="margin-top:1rem">Signed-in devices</div><div class="ud-sessions">${d.sessions.map(s => `<div><i class="fa-solid fa-display"></i><span>${esc(shortUA(s.userAgent))}<small>${esc(s.ip || 'unknown IP')} · since ${esc(fmtDate(s.createdAt))}</small></span></div>`).join('')}</div>` : ''}`, { wide: true });
  const reopen = () => { onChange?.(); userDetail(id, onChange); };
  const call = async (path, body, method = 'POST', msg) => {
    try { await api(path, { method, body }); toast(msg); reopen(); } catch (err) { toast(err.message, 'error'); }
  };
  const base = '/admin/users/' + encodeURIComponent(u.id);
  $('.ud-actions', box).addEventListener('click', async e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'wallet') return walletModal(u, reopen);
    if (act === 'tier') {
      const toAgent = u.tier !== 'agent';
      if (!(await confirmDialog({ title: toAgent ? 'Make this customer an agent?' : 'Remove agent prices?', message: toAgent ? `${u.name} will buy at agent prices without paying the upgrade fee.` : `${u.name} will go back to normal prices and earn cashback again. The upgrade fee is not refunded automatically.`, okText: toAgent ? 'Make agent' : 'Remove agent' }))) return;
      return call(base, { tier: toAgent ? 'agent' : 'customer' }, 'PATCH', toAgent ? 'Now an agent.' : 'Agent prices removed.');
    }
    if (act === 'edit') return editUserModal(u, reopen);
    if (act === 'verify') return call(base, { emailVerified: !u.emailVerified }, 'PATCH', u.emailVerified ? 'Marked as unverified.' : 'Email marked as verified.');
    if (act === 'idcheck') {
        if (await confirmDialog(u.idCheckedAt
          ? { title: 'Undo ID check?', message: `${u.name} goes back to the lower limits for customers who aren’t ID-checked (withdrawals and Send money).`, okText: 'Undo' }
          : { title: `Mark ${u.name}’s ID as checked?`, message: 'Only after you’ve seen their ID (NIN slip, driver’s licence, voter’s card or passport) and the name matches their account. They then get your normal withdrawal and Send money limits instead of the lower ones.', okText: 'Mark checked' }))
          call(base + '/id-check', { checked: !u.idCheckedAt }, 'POST', u.idCheckedAt ? 'ID check undone.' : 'ID checked: normal limits.');
        else reopen();
        return;
      }
    if (act === 'pin') {
      if (await confirmDialog({ title: 'Reset transaction PIN?', message: `${u.name} will have to create a new PIN before their next purchase.`, okText: 'Reset PIN' })) call(base + '/reset-pin', {}, 'POST', 'PIN reset.');
      else reopen();
      return;
    }
    if (act === 'logout') {
      if (await confirmDialog({ title: 'Sign out everywhere?', message: `${u.name} will be signed out on every device.`, okText: 'Sign out' })) call(base + '/logout', {}, 'POST', 'Signed out on all devices.');
      else reopen();
      return;
    }
    if (act === 'role') {
      const make = u.role !== 'admin';
      if (await confirmDialog({ title: make ? `Make ${u.name} an admin?` : `Remove admin from ${u.name}?`, message: make ? 'They’ll get full control of the store, prices, customers and money. Only do this for people you trust.' : 'They’ll lose access to the admin panel immediately.', okText: make ? 'Make admin' : 'Remove admin', danger: make }))
        call(base, { role: make ? 'admin' : 'user' }, 'PATCH', make ? `${u.name} is now an admin.` : 'Admin access removed.');
      else reopen();
      return;
    }
    if (act === 'delete') return deleteUserModal(u, () => { onChange?.(); closeModal(); });
    if (act === 'status') {
      const suspend = u.status !== 'suspended';
      if (await confirmDialog({ title: suspend ? `Suspend ${u.name}?` : `Activate ${u.name}?`, message: suspend ? 'They’ll be signed out and won’t be able to log in or make purchases.' : 'They’ll regain full access to their account.', okText: suspend ? 'Suspend' : 'Activate', danger: suspend }))
        call(base, { status: suspend ? 'suspended' : 'active' }, 'PATCH', suspend ? 'Account suspended.' : 'Account activated.');
      else reopen();
    }
  });
}
/** Admin › Settings: celebrations of the year. Each one shows customers a greeting card and sends wishes on the day
 *  (8am). Switch any off; Islamic dates follow the moon, so they can be moved a day or two after the announcement. */
async function seasonsCard() {
  const box = $('#seasonsCard'); if (!box) return;
  const today = new Date(Date.now() + 3600_000).toISOString().slice(0, 10); // Nigeria's date
  const day = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-NG', { weekday: 'short', day: 'numeric', month: 'short' });
  const draw = r => {
    box.innerHTML = `<div class="card-head"><h3>🎉 Celebrations ${r.year}</h3><span style="display:flex;gap:.3rem"><button class="btn btn-ghost btn-sm" data-yr="${r.year - 1}" aria-label="Previous year">‹ ${r.year - 1}</button><button class="btn btn-ghost btn-sm" data-yr="${r.year + 1}" aria-label="Next year">${r.year + 1} ›</button></span></div>
      <p class="muted" style="font-size:.84rem;margin-bottom:.7rem">On each day, customers see a greeting card when they open the app, and get the wishes in their notifications at 8am (that day’s daily update is skipped). Islamic dates follow the moon: after the official announcement, move them a day if needed (for that year only).</p>
      ${r.list.map(o => `<div class="settings-row" style="${o.send < today ? 'opacity:.55' : ''}"><div class="sr-txt"><strong>${esc(o.label)}</strong><small>${day(o.send)}${o.show.length > 1 ? ` · card ${day(o.show[0])} – ${day(o.show[o.show.length - 1])}` : ''}${o.moon ? ` · 🌙 moon date${o.shift ? ` (moved ${o.shift > 0 ? '+' : ''}${o.shift} day${Math.abs(o.shift) > 1 ? 's' : ''})` : ''}` : ''}</small></div>
        <span style="display:flex;gap:.3rem;align-items:center">${o.moon ? `<button class="btn btn-ghost btn-sm" data-sh="${o.id}" data-n="${o.shift - 1}" aria-label="One day earlier">−1</button><button class="btn btn-ghost btn-sm" data-sh="${o.id}" data-n="${o.shift + 1}" aria-label="One day later">+1</button>` : ''}
        <label class="switch"><input type="checkbox" data-on="${o.id}" ${o.on ? 'checked' : ''}><span></span></label></span></div>`).join('')}`;
  };
  let cur;
  const save = async body => { try { cur = await api('/admin/seasons', { method: 'POST', body: { ...body, year: cur.year } }); draw(cur); toast('Saved.'); } catch (err) { toast(err.message, 'error'); } };
  box.addEventListener('click', async e => {
    const yb = e.target.closest('[data-yr]');
    if (yb) { try { cur = await api('/admin/seasons?year=' + yb.dataset.yr); draw(cur); } catch (err) { toast(err.message, 'error'); } return; }
    const b = e.target.closest('[data-sh]'); if (b) save({ shift: { [b.dataset.sh]: +b.dataset.n } });
  });
  box.addEventListener('change', e => { const c = e.target.closest('[data-on]'); if (!c) return; const off = cur.list.filter(o => !o.on).map(o => o.id).filter(id => id !== c.dataset.on); if (!c.checked) off.push(c.dataset.on); save({ off }); });
  try { cur = await api('/admin/seasons'); draw(cur); } catch (err) { box.querySelector('p').textContent = err.message; }
}
/** Admin › Settings: real customer reviews shown on the home page (only real ones, with permission). */
async function reviewsCard() {
  const box = $('#reviewsCard'); if (!box) return;
  const draw = list => {
    box.innerHTML = `<div class="card-head"><h3><i class="fa-solid fa-star" style="color:#F59E0B"></i> Customer reviews</h3><span class="pill neutral">${list.length}</span></div>
      <p class="muted" style="font-size:.84rem;margin-bottom:.7rem">Customers are asked for a review after 5 successful purchases. Approve the ones you want on the website; 1–3 star feedback is private and never shown. You can also add reviews yourself (with the customer’s permission).</p>
      ${list.map(v => { const priv = /^\[Private feedback\]/.test(v.text); return `<div class="settings-row"><div class="sr-txt"><strong>${'★'.repeat(v.rating)} ${esc(v.name)}${v.location ? ' · ' + esc(v.location) : ''} ${priv ? '<span class="pill neutral">Private feedback</span>' : v.active ? '<span class="pill success">On the website</span>' : '<span class="pill pending">Waiting for approval</span>'}</strong><small>${esc(v.text.replace(/^\[Private feedback\]\s*/, ''))}</small></div><span style="display:flex;gap:.3rem">${!priv && !v.active ? `<button class="btn btn-primary btn-sm" data-rv-on="${esc(v.id)}">Approve</button>` : ''}${!priv && v.active && v.user_id ? `<button class="btn btn-ghost btn-sm" data-rv-off="${esc(v.id)}">Hide</button>` : ''}<button class="btn btn-ghost btn-sm" data-rv="${esc(v.id)}">Remove</button></span></div>`; }).join('')}
      <form id="rvForm" novalidate style="margin-top:.8rem">
        <div class="row2"><div class="field"><label>Name</label><input class="input" name="name" maxlength="60" placeholder="e.g. Chioma E."><div class="err"></div></div><div class="field"><label>Town (optional)</label><input class="input" name="location" maxlength="60" placeholder="e.g. Enugu"></div></div>
        <div class="field"><label>What they said</label><textarea class="input" name="text" rows="2" maxlength="400" style="height:auto;padding:.7rem .9rem;resize:vertical"></textarea><div class="err"></div></div>
        <div class="row2"><div class="field"><label>Stars</label><select class="select input" name="rating">${[5, 4, 3].map(n => `<option value="${n}">${'★'.repeat(n)} (${n})</option>`).join('')}</select></div><div class="field" style="display:flex;align-items:flex-end"><button class="btn btn-primary btn-block" type="submit">Add review</button></div></div>
      </form>`;
    const f = $('#rvForm', box);
    f.addEventListener('submit', async e => {
      e.preventDefault(); clearErrors(f);
      try { const r = await api('/admin/reviews', { method: 'POST', body: { name: f.elements.name.value, location: f.elements.location.value, text: f.elements.text.value, rating: f.elements.rating.value } }); toast('Review added.'); draw(r.reviews); await refreshConfig(); }
      catch (err) { if (err.field && f.elements[err.field]) fieldError(f, err.field, err.message); else toast(err.message, 'error'); }
    });
  };
  box.addEventListener('click', async e => {
    const on = e.target.closest('[data-rv-on],[data-rv-off]');
    if (on) { const id = on.dataset.rvOn || on.dataset.rvOff; const r = await api('/admin/reviews/' + encodeURIComponent(id), { method: 'PATCH', body: { active: !!on.dataset.rvOn } }); toast(on.dataset.rvOn ? 'Review approved. It’s on the website now.' : 'Review hidden.'); draw(r.reviews); await refreshConfig(); return; }
    const b = e.target.closest('[data-rv]'); if (!b) return;
    const r = await api('/admin/reviews/' + encodeURIComponent(b.dataset.rv), { method: 'DELETE' }); toast('Review removed.'); draw(r.reviews); await refreshConfig();
  });
  try { draw((await api('/admin/reviews')).reviews); } catch (err) { box.querySelector('p').textContent = err.message; }
}
/** Admin › Settings: connect the owner's Telegram and choose which alerts arrive there. */
async function telegramCard() {
  const box = $('#tgCard'); if (!box) return;
  let t;
  try { t = (await api('/admin/telegram')).telegram; } catch (err) { box.querySelector('p').textContent = err.message; return; }
  const head = '<div class="card-head"><h3><i class="fa-brands fa-telegram" style="color:#229ED9"></i> Telegram alerts</h3></div>';
  if (!t.configured) {
    box.innerHTML = head + `<p class="muted" style="font-size:.86rem">Get instant alerts on your phone (new help requests, low ClubKonnect balance, big deposits, failed orders…). They arrive in seconds and never go to spam.</p>
      <ol style="font-size:.85rem;color:var(--text-2);margin:.6rem 0 0 1.1rem;display:flex;flex-direction:column;gap:.35rem">
        <li>In Telegram, open <b>@BotFather</b>, send <code>/newbot</code>, and choose a name (e.g. “Master VTU Alerts”).</li>
        <li>BotFather gives you a <b>token</b> like <code>123456789:AA…</code>.</li>
        <li>Put it on the server as <code>TELEGRAM_BOT_TOKEN</code> (Railway › Variables), then come back here and press Connect.</li></ol>`;
    return;
  }
  if (!t.linked) {
    box.innerHTML = head + `<p class="muted" style="font-size:.86rem">Your bot is ready. Connect your Telegram to start receiving alerts.</p>
      <button class="btn btn-primary btn-sm" id="tgConnect"><i class="fa-brands fa-telegram"></i> Connect my Telegram</button><div id="tgStep"></div>`;
    $('#tgConnect', box).addEventListener('click', async e => {
      const btn = e.currentTarget; setBusy(btn, true, 'Preparing…');
      try {
        const l = await api('/admin/telegram/link', { method: 'POST', body: {} });
        $('#tgStep', box).innerHTML = `<ol style="font-size:.86rem;color:var(--text-2);margin:.8rem 0 .8rem 1.1rem;display:flex;flex-direction:column;gap:.35rem">
            <li><a href="${esc(l.url)}" target="_blank" rel="noopener"><b>Tap here to open @${esc(l.bot)}</b></a> in Telegram.</li>
            <li>Press <b>Start</b> (or send <code>${esc(l.code)}</code> to the bot).</li>
            <li>Come back and press the button below.</li></ol>
          <button class="btn btn-primary btn-sm" id="tgCheck">I’ve pressed Start</button>`;
        btn.hidden = true;
        $('#tgCheck', box).addEventListener('click', async ev => {
          const cb = ev.currentTarget; setBusy(cb, true, 'Checking…');
          try {
            const c = await api('/admin/telegram/check', { method: 'POST', body: {} });
            if (c.linked) { toast(`Telegram connected: ${c.chatName}. Check your phone!`); telegramCard(); }
            else { setBusy(cb, false); toast('Not found yet. Make sure you pressed Start in the bot, then try again.', 'info'); }
          } catch (err) { setBusy(cb, false); toast(err.message, 'error'); }
        });
      } catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
    });
    return;
  }
  box.innerHTML = head + `<p style="font-size:.86rem;margin-bottom:.7rem"><span class="pill success"><i class="fa-solid fa-circle-check"></i> Connected</span> to <b>${esc(t.chatName || 'your Telegram')}</b>${t.bot ? ` via @${esc(t.bot)}` : ''}</p>
    <form id="tgForm" novalidate>
      ${Object.entries(t.labels).map(([k, l]) => `<label class="check" style="margin:.25rem 0"><input type="checkbox" name="ev_${k}" ${t.events[k] ? 'checked' : ''}> ${esc(l)}</label>`).join('')}
      <div class="field" style="margin-top:.6rem"><label>Alert me for deposits of at least (₦)</label><input class="input mono" name="depositMin" data-digits maxlength="8" inputmode="numeric" value="${t.depositMin}"><div class="err"></div></div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap"><button class="btn btn-primary btn-sm" type="submit">Save</button><button class="btn btn-ghost btn-sm" type="button" id="tgTest"><i class="fa-solid fa-paper-plane"></i> Send test alert</button><button class="btn btn-ghost btn-sm" type="button" id="tgOff">Disconnect</button></div>
    </form>`;
  const f = $('#tgForm', box);
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const events = Object.fromEntries(Object.keys(t.labels).map(k => [k, f.elements['ev_' + k].checked]));
    try { await api('/admin/telegram', { method: 'PATCH', body: { events, depositMin: parseInt(f.elements.depositMin.value || '0', 10) } }); toast('Telegram alerts saved.'); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#tgTest', box).addEventListener('click', async e => {
    const tb = e.currentTarget; setBusy(tb, true, 'Sending…');
    try { await api('/admin/telegram/test', { method: 'POST', body: {} }); toast('Test alert sent. Check Telegram.'); } catch (err) { toast(err.message, 'error'); }
    setBusy(tb, false);
  });
  $('#tgOff', box).addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Disconnect Telegram?', message: 'You’ll stop getting alerts on Telegram until you connect again.', okText: 'Disconnect', danger: true }))) return;
    await api('/admin/telegram', { method: 'DELETE' }); toast('Telegram disconnected.', 'info'); telegramCard();
  });
}
const POSTER_THEME_NAMES = { purple: 'Purple', blue: 'Blue', green: 'Green', orange: 'Orange', dark: 'Black' };
/** Admin: edit the poster's wording and colour, preview it, save it. Empty boxes are written automatically. */
function posterEditor() {
  const P = { ...(CFG.poster || {}) };
  const svc = [...(P.services || []), ...Array(6).fill(['', ''])].slice(0, 6);
  const ben = [...(P.benefits || []), ...Array(3).fill('')].slice(0, 3);
  const box = openModal(`<h3>Customise poster</h3><p class="muted" style="font-size:.86rem;margin:.3rem 0 1rem">Leave a box empty to let us write it (with your live prices). Customers’ referral posters use the same wording, plus their own code.</p>
    <form id="pstForm" novalidate>
      <div class="field"><label>Headline</label><input class="input" name="headline" maxlength="80" value="${esc(P.headline || '')}" placeholder="1GB data from {price}"><div class="hint">Type <b>{price}</b> to show your cheapest 1GB price.</div><div class="err"></div></div>
      <div class="field"><label>Sub-heading</label><input class="input" name="subheading" maxlength="140" value="${esc(P.subheading || '')}" placeholder="Data, airtime and bills for the whole family, in seconds."><div class="err"></div></div>
      <label class="check"><input type="checkbox" name="showPrices" ${P.showPrices !== false ? 'checked' : ''}> Show the 1GB price for each network</label>
      <div class="field" style="margin-top:.8rem"><label>Picture</label>
        <div style="display:flex;gap:.9rem;align-items:center;flex-wrap:wrap">
          <img id="pstPic" src="/poster-picture?v=${encodeURIComponent(P.picture || 'family')}" alt="Poster picture" style="width:96px;height:96px;object-fit:contain;border-radius:12px;background:linear-gradient(150deg,#1B1146,#5B34F0)">
          <div style="display:flex;flex-direction:column;gap:.45rem;align-items:flex-start">
            <label class="btn btn-soft btn-sm" style="cursor:pointer" id="pstPicLbl"><i class="fa-solid fa-image"></i> Upload picture<input type="file" id="pstPicFile" accept="image/jpeg,image/png,image/webp" hidden></label>
            <button type="button" class="btn btn-ghost btn-sm" id="pstPicReset" ${P.picture ? '' : 'hidden'}>Use our family picture</button>
            <label class="check" style="margin:0"><input type="checkbox" name="showPicture" ${P.showPicture !== false ? 'checked' : ''}> Show a picture on the poster</label>
          </div>
        </div>
        <div class="hint">Also shown on your home page. A square picture works best; a PNG with a see-through background looks great on the coloured top.</div><div class="err" id="pstPicErr"></div></div>
      <div class="field"><label>Colour</label><div class="seg" id="pstTheme">${Object.entries(POSTER_THEME_NAMES).map(([k, l]) => `<button type="button" data-theme-pick="${k}" class="${(P.theme || 'purple') === k ? 'active' : ''}"><span style="display:inline-block;width:10px;height:10px;border-radius:50%;background:${POSTER_THEMES[k][2]};margin-right:.35rem"></span>${l}</button>`).join('')}</div></div>
      <div class="field"><label>Services (up to 6, short names)</label><div class="row2">${svc.map(([t], i) => `<input class="input" data-svc-t="${i}" maxlength="22" value="${esc(t)}" placeholder="${i === 0 ? 'e.g. 📶 Data' : ''}" style="margin-bottom:.4rem">`).join('')}</div><div class="hint">Leave all empty to list your services automatically.</div></div>
      <div class="field"><label>Why choose us (up to 3, short)</label>${ben.map((b, i) => `<input class="input" data-ben="${i}" maxlength="34" value="${esc(b)}" style="margin-bottom:.4rem" placeholder="${i === 0 ? 'e.g. Instant, automatic delivery' : ''}">`).join('')}</div>
      <div class="field"><label>Offer (the highlighted strip)</label><input class="input" name="offer" maxlength="160" value="${esc(P.offer || '')}" placeholder="New here? Sign up free and start your welcome gift."><div class="err"></div></div>
      <div class="field"><label>Extra line (optional)</label><input class="input" name="note" maxlength="120" value="${esc(P.note || '')}" placeholder="e.g. Shop 12, Main Market, Onitsha · Open every day"><div class="err"></div></div>
      <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.6rem"><button type="button" class="btn btn-ghost" id="pstPreview"><i class="fa-solid fa-eye"></i> Preview</button><button type="button" class="btn btn-ghost" id="pstReset">Use automatic wording</button><button type="submit" class="btn btn-primary" style="margin-left:auto">Save poster</button></div>
    </form>`, { wide: true });
  const f = $('#pstForm', box);
  let theme = P.theme || 'purple';
  $('#pstTheme', box).addEventListener('click', e => { const b = e.target.closest('[data-theme-pick]'); if (!b) return; theme = b.dataset.themePick; $$('#pstTheme button', box).forEach(x => x.classList.toggle('active', x === b)); });
  const values = () => ({
    headline: f.elements.headline.value.trim(), subheading: f.elements.subheading.value.trim(), showPrices: f.elements.showPrices.checked, showPicture: f.elements.showPicture.checked, theme,
    services: [...Array(6).keys()].map(i => [$(`[data-svc-t="${i}"]`, box).value.trim(), '']).filter(([t]) => t),
    benefits: [...Array(3).keys()].map(i => $(`[data-ben="${i}"]`, box).value.trim()).filter(Boolean),
    offer: f.elements.offer.value.trim(), note: f.elements.note.value.trim(),
  });
  $('#pstPreview', box).addEventListener('click', () => printQrPoster({ overrides: { ...values(), picture: CFG.poster?.picture || null } }));
  // Picture: saved straight away (it isn't part of the Save button), shrunk on the phone first.
  const picDone = async picture => { await refreshConfig(); $('#pstPic', box).src = `/poster-picture?v=${encodeURIComponent(picture || 'family')}`; $('#pstPicReset', box).hidden = !picture; $('#pstPicErr', box).textContent = ''; };
  $('#pstPicFile', box).addEventListener('change', async e => {
    const file = e.target.files?.[0]; e.target.value = ''; if (!file) return;
    const lbl = $('#pstPicLbl', box); lbl.style.opacity = '.55'; lbl.style.pointerEvents = 'none';
    try {
      const blob = await posterPicture(file);
      const res = await fetch('/api/admin/poster-picture', { method: 'PUT', credentials: 'same-origin', headers: { 'X-MT-Client': 'web', 'Content-Type': blob.type }, body: blob });
      const d = await res.json().catch(() => null);
      if (!res.ok) throw new Error(d?.error || (res.status === 413 ? 'That picture is too large.' : 'Upload failed. Please try again.'));
      await picDone(d.picture); f.elements.showPicture.checked = true; toast('Picture updated. It’s on your poster now.');
    } catch (err) { $('#pstPicErr', box).textContent = err.message; }
    lbl.style.opacity = ''; lbl.style.pointerEvents = '';
  });
  $('#pstPicReset', box).addEventListener('click', async () => {
    try { await api('/admin/poster-picture', { method: 'DELETE' }); await picDone(null); toast('Back to our family picture.'); } catch (err) { toast(err.message, 'error'); }
  });
  $('#pstReset', box).addEventListener('click', async () => {
    if (!await confirmDialog({ title: 'Use automatic wording?', message: 'Your custom poster text and colour will be removed.', okText: 'Reset' })) return;
    try { await api('/admin/settings/reset', { method: 'POST', body: { keys: ['poster'] } }); await refreshConfig(); toast('Poster reset to automatic wording.'); }
    catch (err) { toast(err.message, 'error'); }
  });
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/settings', { method: 'PATCH', body: { poster: values() } }); await refreshConfig(); closeModal(); toast('Poster saved. Print it any time.'); }
    catch (err) { const k = String(err.field || '').replace('poster.', ''); if (f.elements[k]) fieldError(f, k, err.message); else toast(err.message, 'error'); }
    finally { setBusy(btn, false); }
  });
}
/** Admin: delete (close) a customer account, after a clear warning. */
function deleteUserModal(u, done) {
  const money = round2((u.wallet || 0) + (u.rewards || 0));
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--danger)"><i class="fa-solid fa-trash"></i></span><div><h3>Delete ${esc(u.name)}’s account?</h3><p>${esc(u.email)} · ${esc(u.phone)}</p></div></div>
    <ul style="font-size:.88rem;color:var(--text-2);display:flex;flex-direction:column;gap:.4rem;margin:.6rem 0 1rem 1rem">
      <li>They are signed out and can never log in to this account again.</li>
      <li>Their name, email, phone, password, PIN and saved numbers are wiped.</li>
      <li>Their past orders and payments stay in your records (needed for your accounts).</li>
      <li>This can’t be undone. The email and phone can be used to sign up again later.</li></ul>
    <form id="delForm" novalidate>
      ${money > 0 ? `<div class="notice" style="word-break:normal"><i class="fa-solid fa-triangle-exclamation"></i> This account still holds <b>${fmt2(money)}</b>${u.rewards ? ' (wallet and rewards)' : ''}. Refund it to the customer first, or tick below to remove it.</div>
        <label class="check"><input type="checkbox" name="removeBalance"> Remove the ${fmt2(money)} balance (recorded in the money history)</label>` : ''}
      <div class="field"><label>Reason (for the audit log)</label><input class="input" name="note" maxlength="140" placeholder="e.g. Customer asked to close the account"></div>
      <div class="field"><label>Type DELETE to confirm</label><input class="input mono" name="confirm" autocomplete="off"><div class="err"></div></div>
      <button class="btn btn-danger btn-block" type="submit"><i class="fa-solid fa-trash"></i> Delete account</button>
    </form>`);
  const f = $('#delForm', box);
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    if (f.elements.confirm.value.trim().toUpperCase() !== 'DELETE') return fieldError(f, 'confirm', 'Type DELETE to confirm.');
    if (money > 0 && !f.elements.removeBalance.checked) return toast('Refund the balance first, or tick “Remove the balance”.', 'error');
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Deleting…');
    try {
      await api(`/admin/users/${encodeURIComponent(u.id)}/delete`, { method: 'POST', body: { confirm: true, removeBalance: money > 0, note: f.elements.note.value.trim() } });
      toast('Account deleted.'); done?.();
    } catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
  });
}
function shortUA(ua) {
  if (!ua) return 'Unknown device';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  return `${br} on ${os}`;
}
function walletModal(u, done) {
  const box = openModal(`<h3>Adjust wallet</h3><p class="m-sub">${esc(u.name)} · current balance <strong class="mono">${fmt2(u.wallet)}</strong></p>
    <form id="adjForm" novalidate>
      <div class="field"><label>Action</label><div class="seg" id="adjSeg"><button type="button" class="active" data-d="credit">Credit</button><button type="button" data-d="debit">Debit</button></div></div>
      <div class="field"><label>Amount (₦)</label><input class="input mono" name="amount" data-digits maxlength="8" inputmode="numeric"><div class="err"></div></div>
      <div class="field"><label>Reason (saved in the audit log)</label><input class="input" name="note" maxlength="140" placeholder="e.g. Manual bank deposit"><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Apply</button></form>`);
  let dir = 'credit';
  $('#adjSeg', box).addEventListener('click', ev => { const b = ev.target.closest('[data-d]'); if (!b) return; dir = b.dataset.d; $$('#adjSeg button', box).forEach(x => x.classList.toggle('active', x === b)); });
  const f = $('#adjForm', box);
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); clearErrors(f);
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Applying…');
    try {
      const r = await api(`/admin/users/${encodeURIComponent(u.id)}/wallet`, { method: 'POST', body: { direction: dir, amount: f.elements.amount.value, note: f.elements.note.value } });
      if (u.id === me.id) { me.wallet = r.wallet; refreshChrome(); }
      toast(`${fmt(r.transaction.total)} ${dir === 'credit' ? 'credited to' : 'debited from'} ${u.name}.`); done();
    } catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
function editUserModal(u, done) {
  const box = openModal(`<h3>Edit customer</h3><p class="m-sub">Email can’t be changed: it’s the verified sign-in address.</p>
    <form id="euForm" novalidate>
      <div class="field"><label>Name / username</label><input class="input" name="name" value="${esc(u.name)}"><div class="err"></div></div>
      <div class="field"><label>Phone number</label><input class="input mono" name="phone" type="tel" value="${esc(u.phone)}"><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">Save changes</button></form>`);
  const f = $('#euForm', box);
  f.addEventListener('submit', async ev => {
    ev.preventDefault(); clearErrors(f);
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/users/' + encodeURIComponent(u.id), { method: 'PATCH', body: { name: f.elements.name.value, phone: normalizePhone(f.elements.phone.value) } }); toast('Customer updated.'); done(); }
    catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
/* ---------- Transactions ---------- */
async function adminTxns(isStale) {
  const st = { q: '', service: '', status: '' };
  let txns = [];
  $('#adminBody').innerHTML = `<div class="filters"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="atQ" placeholder="Search customer, description or reference"></div>
    <select class="select" id="atSvc"><option value="">All services</option>${Object.entries(SVC).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('')}</select>
    <select class="select" id="atStatus"><option value="">Any status</option><option value="success">Successful</option><option value="pending">Pending</option><option value="failed">Failed</option><option value="refunded">Refunded</option></select>
    <button class="btn btn-outline btn-sm" id="atCsv" style="height:44px"><i class="fa-solid fa-download"></i> Export</button></div>
    <div id="payPending"></div><div id="failedBox"></div>
    <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Date</th><th>Customer</th><th>Description</th><th>Reference</th><th style="text-align:right">Amount</th><th>Status</th><th></th></tr></thead><tbody id="atBody"><tr><td colspan="7">${loadingView()}</td></tr></tbody></table></div>`;
  const qs = () => new URLSearchParams(Object.entries(st).filter(([, v]) => v)).toString();
  const canRefund = t => t.direction === 'debit' && ['success', 'pending'].includes(t.status) && BUY_SERVICES.includes(t.service);
  const draw = () => {
    $('#atBody').innerHTML = txns.length ? txns.map(t => `<tr data-id="${esc(t.id)}" style="cursor:pointer">
      <td class="muted" style="white-space:nowrap">${esc(fmtDate(t.createdAt))}</td><td>${esc(t.userName || '')}</td>
      <td><div style="display:flex;gap:.6rem;align-items:center">${svcIcon(t.service, 'txn-ic xs')}<span>${esc(t.title)}${t.status === 'failed' && (t.failReason || t.failError) ? `<small style="display:block;font-size:.74rem;color:var(--danger)">${t.failReason ? `Customer saw: ${esc(t.failReason)}` : ''}${t.failError ? `<br><span class="faint">${t.supplier ? esc(t.supplier) + ' said' : 'Supplier said'}: ${esc(t.failError)}</span>` : ''}</small>` : ''}${t.supplier && t.status !== 'failed' ? `<small class="faint" style="display:block;font-size:.74rem">via ${esc(t.supplier)}${t.cost != null ? ` · cost ${fmt2(t.cost)} · profit <span style="color:${t.profit < 0 ? 'var(--danger)' : 'var(--success)'}">${fmt2(t.profit)}</span>` : ' · waiting for the supplier'}</small>` : ''}</span></div></td>
      <td class="mono muted" style="font-size:.8rem">${esc(t.ref)}</td>
      <td class="mono" style="text-align:right; white-space:nowrap; ${t.direction === 'credit' ? 'color:var(--success)' : ''}"><strong>${t.direction === 'credit' ? '+' : '−'}${fmt2(t.total)}</strong></td>
      <td><span class="pill ${esc(t.status)}">${esc(statusLabel(t.status))}</span></td>
      <td><div class="row-actions">${t.status === 'pending' && t.direction === 'debit' && t.service !== 'withdrawal' ? '<button class="btn btn-soft btn-sm" data-complete>Mark delivered</button>' : t.status === 'pending' && t.service === 'withdrawal' ? '<button class="btn btn-soft btn-sm" data-go="admin/withdrawals">Withdrawals</button>' : ''}${canRefund(t) ? `<button class="btn btn-ghost btn-sm" data-refund>${t.status === 'pending' ? 'Fail & refund' : 'Refund'}</button>` : ''}${t.status === 'failed' && t.direction === 'debit' ? (t.toldAvailable ? '<span class="pill success">Told ✓</span>' : '<button class="btn btn-soft btn-sm" data-tellrow title="Tell the customer it works again, so they can try again">Try again now</button>') : ''}</div></td></tr>`).join('')
      : `<tr><td colspan="7">${emptyState('fa-receipt', 'No transactions', 'Nothing matches these filters.')}</td></tr>`;
  };
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    try { const r = await api('/admin/transactions?' + qs()); if (my !== seq || isStale()) return; txns = cacheTxns(r.transactions); draw(); }
    catch (err) { toast(err.message, 'error'); }
  };
  // Paystack payments started but not confirmed yet: the owner sees them and can check one with Paystack at once.
  const drawPending = list => {
    const box = $('#payPending'); if (!box) return;
    box.innerHTML = list.length ? `<div class="card pad" style="margin-bottom:1rem">
      <div class="card-head"><h3>⏳ Paystack payments waiting · ${list.length}</h3></div>
      <p class="muted" style="font-size:.84rem;margin-bottom:.6rem">Started in the last 3 days but not confirmed yet: the customer may still be paying, a bank transfer may be processing, or they closed the page. We check them with Paystack every 5 minutes and credit the wallet once paid. Tap <b>Check now</b> if a customer says they paid.</p>
      ${list.map(p => `<div class="settings-row"><div class="sr-txt"><strong>${esc(p.user.name)} · ${fmt2(p.amount)}</strong><small>${esc(p.kind)} · pays ${fmt2(p.total)}${p.fee ? ` (incl. ${fmt2(p.fee)} charge)` : ''} · ${esc(fmtDate(p.createdAt))} · <span class="mono">${esc(p.reference)}</span> · ${esc(p.user.phone || p.user.email || '')}</small></div>
        <button type="button" class="btn btn-soft btn-sm" data-paycheck="${esc(p.reference)}">Check now</button></div>`).join('')}</div>` : '';
  };
  const loadPending = () => api('/admin/payments/pending').then(r => { if (!isStale()) drawPending(r.payments); }).catch(() => {});
  $('#payPending').addEventListener('click', async e => {
    const b = e.target.closest('[data-paycheck]'); if (!b) return;
    b.disabled = true; b.textContent = 'Checking…';
    try {
      const r = await api(`/admin/payments/${encodeURIComponent(b.dataset.paycheck)}/check`, { method: 'POST', body: {} });
      toast(r.credited ? 'Paid! The wallet has been credited.' : { success: 'Already credited.', pending: 'Not paid yet: Paystack is still waiting for this payment.', abandoned: 'Not paid: the customer left the payment page.', failed: 'This payment failed at Paystack.' }[r.status] || 'Paystack has no final answer yet. Try again later.', r.credited ? 'success' : 'info');
      drawPending(r.payments); if (r.credited) load();
    } catch (err) { toast(err.message, 'error'); b.disabled = false; b.textContent = 'Check now'; }
  });
  loadPending();
  // Orders that failed in the last 24 hours: what the customer was told and what the supplier said.
  api('/admin/transactions?status=failed').then(r => {
    const box = $('#failedBox'); if (!box || isStale()) return;
    const day = Date.now() - 86_400_000;
    const list = r.transactions.filter(t => t.direction === 'debit' && Date.parse(t.createdAt) >= day);
    if (!list.length) return;
    box.innerHTML = `<div class="card pad" style="margin-bottom:1rem"><details class="ps-list" open><summary><strong>❌ Failed orders in the last 24 hours · ${list.length}</strong> <span class="faint" style="font-size:.82rem">(all refunded)</span></summary>
      ${list.slice(0, 20).map(t => `<div class="settings-row"><div class="sr-txt"><strong>${esc(t.title)} · ${fmt2(t.total)} · ${esc(t.userName || '')}</strong>
        <small>${esc(fmtDate(t.createdAt))} · <span class="mono">${esc(t.ref)}</span>${t.supplier ? ' · ' + esc(t.supplier) : ''}</small>
        ${t.failError ? `<small style="color:var(--danger)">Supplier said: ${esc(t.failError)}</small>` : ''}
        ${t.failReason ? `<small>Customer saw: ${esc(t.failReason)}</small>` : ''}
        <div style="margin-top:.45rem">${t.toldAvailable ? '<span class="pill success">Told ✓</span>' : `<button class="btn btn-soft btn-sm" data-tellav="${esc(t.id)}">Tell them it’s available now</button>`}</div></div></div>`).join('')}</details></div>`;
    box.addEventListener('click', e => {
      const b = e.target.closest('[data-tellav]'); if (!b) return;
      const t = list.find(x => x.id === b.dataset.tellav); if (!t) return;
      tellAvailable(t, () => { b.outerHTML = '<span class="pill success">Told ✓</span>'; const row = txns.find(x => x.id === t.id); if (row) { row.toldAvailable = true; draw(); } });
    });
  }).catch(() => {});
  $('#atQ').addEventListener('input', debounce(e => { st.q = e.target.value.trim(); load(); }, 250));
  $('#atSvc').addEventListener('change', e => { st.service = e.target.value; load(); });
  $('#atStatus').addEventListener('change', e => { st.status = e.target.value; load(); });
  $('#atCsv').addEventListener('click', () => downloadFile('/api/admin/transactions.csv?' + qs()));
  $('#atBody').addEventListener('click', async e => {
    const tr = e.target.closest('tr[data-id]'); if (!tr) return;
    const t = txns.find(x => x.id === tr.dataset.id); if (!t) return;
    if (e.target.closest('[data-complete]')) {
      e.stopPropagation();
      if (!(await confirmDialog({ title: 'Mark this order as delivered?', message: `Only do this after confirming with your VTU provider that ${t.title} was delivered. No money moves; the order is marked successful.`, okText: 'Mark delivered' }))) return;
      try { await api(`/admin/transactions/${encodeURIComponent(t.id)}/complete`, { method: 'POST', body: {} }); toast('Order marked as delivered.'); load(); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }
    if (e.target.closest('[data-tellrow]')) {
      e.stopPropagation();
      tellAvailable(t, () => { t.toldAvailable = true; draw(); const fb = document.querySelector(`#failedBox [data-tellav="${CSS.escape(t.id)}"]`); if (fb) fb.outerHTML = '<span class="pill success">Told ✓</span>'; });
      return;
    }
    if (e.target.closest('[data-refund]')) {
      e.stopPropagation();
      const pending = t.status === 'pending';
      if (!(await confirmDialog({ title: pending ? 'Fail and refund this order?' : 'Refund this order?', message: `${fmt2(t.total)} will be returned to ${t.userName}’s wallet and the order marked as ${pending ? 'failed' : 'refunded'}.`, okText: 'Refund' }))) return;
      try { await api(`/admin/transactions/${encodeURIComponent(t.id)}/refund`, { method: 'POST', body: {} }); toast('Order refunded.'); load(); }
      catch (err) { toast(err.message, 'error'); }
      return;
    }
    showReceipt(t);
  });
  await load();
}
/** "Try again now": lets the owner read and edit the message, then tells the customer that a failed order works again. */
async function tellAvailable(t, done) {
  let saved = null; try { saved = (await api('/admin/retry-alerts')).message; } catch { /* the standard message */ }
  openModal(`<h3 style="margin-top:0">Tell ${esc(t.userName || 'the customer')} it’s available now</h3>
    <p class="m-sub">Only send it once ${esc(t.title)} works again. You can change the message first.</p>
    ${retryEditor(saved, { name: String(t.userName || 'there').split(' ')[0], order: t.title, refunded: true })}
    <button class="btn btn-primary btn-block" id="rmSend" style="margin-top:1rem"><i class="fa-solid fa-paper-plane"></i> Approve &amp; send</button>`);
  wireRetryEditor(document.querySelector('.modal'));
  $('#rmSend').addEventListener('click', async () => {
    const s = $('#rmSend'); setBusy(s, true, 'Sending…');
    try {
      await api(`/admin/transactions/${encodeURIComponent(t.id)}/tell-available`, { method: 'POST', body: readRetryEditor() });
      closeModal(); toast('Sent. They can try again now.'); done?.();
    } catch (err) { setBusy(s, false); toast(err.message, 'error'); }
  });
}
/* ---------- Airtime to cash ---------- */
async function adminSales(isStale) {
  const [{ settings }, first] = await Promise.all([api('/admin/settings'), api('/admin/airtime-sales?status=open')]);
  if (isStale()) return;
  const sa = settings.sellAirtime;
  const st = { status: 'open', q: '' };
  let sales = first.sales, totals = first.totals;
  $('#adminBody').innerHTML = `
    <div class="metrics" id="saleMetrics"></div>
    <div class="filters"><div class="seg" id="saleSeg">${[['open', 'To do'], ['paid', 'Paid'], ['rejected', 'Declined'], ['', 'All']].map(([k, l]) => `<button type="button" data-s="${k}" class="${k === 'open' ? 'active' : ''}">${l}</button>`).join('')}</div>
      <div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="saleQ" placeholder="Search customer, number or reference"></div></div>
    <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Date</th><th>Customer</th><th>Airtime</th><th>Pay to</th><th style="text-align:right">Payout</th><th>Status</th><th></th></tr></thead><tbody id="saleBody"></tbody></table></div>
    <form class="card pad" id="saleCfg" novalidate style="margin-top:1.3rem">
      <div class="card-head"><h3>Airtime to cash settings</h3><label class="switch" title="Turn the whole service on or off"><input type="checkbox" name="enabled" ${sa.enabled ? 'checked' : ''}><span></span></label></div>
      <p class="muted" style="font-size:.86rem;margin-bottom:1rem">Customers send airtime to these SIMs. Keep each SIM in a phone you can check, and only approve after you see the airtime arrive. The rate is the share of the airtime value you pay out.</p>
      <div class="sale-nets">${Object.entries(sa.networks).map(([n, c]) => `<div class="sale-net">
        <div class="sn-head">${netLogo(n)}<strong>${esc(n)}</strong><label class="switch"><input type="checkbox" data-n="${esc(n)}" data-k="enabled" ${c.enabled ? 'checked' : ''}><span></span></label></div>
        <div class="field"><label>Receiving number</label><input class="input mono" name="${esc(n)}.number" data-n="${esc(n)}" data-k="number" data-digits maxlength="11" inputmode="numeric" placeholder="Not set" value="${esc(c.number)}"><div class="err"></div></div>
        <div class="field"><label>Payout rate (%)</label><input class="input mono" name="${esc(n)}.rate" data-n="${esc(n)}" data-k="rate" inputmode="decimal" maxlength="5" value="${Math.round(c.rate * 1000) / 10}"><div class="err"></div></div></div>`).join('')}</div>
      <div class="row3">
        <div class="field"><label>Minimum per request (₦)</label><input class="input mono" name="min" data-digits maxlength="7" value="${sa.min}"><div class="err"></div></div>
        <div class="field"><label>Maximum per request (₦)</label><input class="input mono" name="max" data-digits maxlength="7" value="${sa.max}"><div class="err"></div></div>
        <div class="field"><label>Daily limit per customer (₦)</label><input class="input mono" name="dailyLimit" data-digits maxlength="8" value="${sa.dailyLimit}"><div class="err"></div></div>
      </div>
      <button class="btn btn-primary" type="submit">Save settings</button>
    </form>`;
  const drawMetrics = () => {
    $('#saleMetrics').innerHTML = `
      <div class="card stat" style="--c:var(--warn)"><div class="st-lbl"><i class="fa-solid fa-hourglass-half"></i>Waiting to check</div><div class="st-val">${totals.pending}</div></div>
      <div class="card stat" style="--c:var(--brand)"><div class="st-lbl"><i class="fa-solid fa-building-columns"></i>Bank transfers to send</div><div class="st-val">${totals.toTransfer} <small class="faint" style="font-size:.7rem">(${fmt(totals.toTransferAmount)})</small></div></div>
      <div class="card stat" style="--c:var(--success)"><div class="st-lbl"><i class="fa-solid fa-sim-card"></i>Airtime bought</div><div class="st-val">${fmt(totals.airtimeReceived)}</div></div>
      <div class="card stat" style="--c:var(--accent)"><div class="st-lbl"><i class="fa-solid fa-coins"></i>Your margin</div><div class="st-val">${fmt(totals.margin)}</div></div>`;
  };
  const draw = () => {
    drawMetrics();
    $('#saleBody').innerHTML = sales.length ? sales.map(s => `<tr data-id="${esc(s.id)}">
      <td class="muted" style="white-space:nowrap">${esc(fmtDate(s.createdAt))}<div class="mono faint" style="font-size:.72rem">${esc(s.ref)}</div></td>
      <td><strong>${esc(s.userName)}</strong><div class="faint" style="font-size:.76rem">${esc(s.userEmail)}</div>${s.priorPaid ? `<div class="faint" style="font-size:.74rem">${s.priorPaid} paid before</div>` : '<span class="pill pending" title="This customer has never sold airtime before: check carefully">First sale</span>'}</td>
      <td style="white-space:nowrap">${netLogo(s.network, 'xs')} <strong class="mono">${fmt(s.amount)}</strong>${s.received != null && s.received !== s.amount ? `<div class="faint" style="font-size:.74rem">received ${fmt(s.received)}</div>` : ''}<div class="faint mono" style="font-size:.76rem">from ${esc(s.senderPhone)}</div><div class="faint mono" style="font-size:.72rem">to ${esc(s.receiverPhone)}</div>${simBadge(s)}</td>
      <td>${s.method === 'bank' ? `<strong>${esc(s.bankName)}</strong><div class="mono" style="font-size:.82rem">${esc(s.accountNumber)}</div><div style="font-size:.78rem">${esc(s.accountName)} ${s.nameMatch ? '<i class="fa-solid fa-circle-check" style="color:var(--success)" title="Matches the customer’s name"></i>' : '<span class="pill failed">Name differs</span>'}</div>` : '<span class="pill neutral">Wallet</span>'}</td>
      <td class="mono" style="text-align:right;white-space:nowrap"><strong>${fmt2(s.payout)}</strong><div class="faint" style="font-size:.72rem">${pct(s.rate)}</div></td>
      <td>${salePill(s.status)}${s.note ? `<div class="faint" style="font-size:.74rem;max-width:180px">${esc(s.note)}</div>` : ''}${s.payoutRef ? `<div class="faint mono" style="font-size:.72rem">${esc(s.payoutRef)}</div>` : ''}${s.reviewedBy ? `<div class="faint" style="font-size:.72rem">by ${esc(s.reviewedBy)}</div>` : ''}</td>
      <td><div class="row-actions">
        ${s.status === 'pending' && s.simName && s.simCheck !== 'matched' ? `<button class="btn ${s.simCheck === 'mismatch' ? 'btn-ghost' : 'btn-primary'} btn-sm" data-act="sim">${s.simCheck === 'mismatch' ? 'Re-check SIM' : 'Verify SIM'}</button>` : ''}
        ${s.status === 'pending' && (!s.simName || s.simCheck === 'matched') ? '<button class="btn btn-soft btn-sm" data-act="approve">Approve</button>' : ''}
        ${s.status === 'approved' ? '<button class="btn btn-soft btn-sm" data-act="paid">Mark paid</button>' : ''}
        ${['pending', 'approved'].includes(s.status) ? '<button class="btn btn-ghost btn-sm" data-act="reject">Decline</button>' : ''}</div></td></tr>`).join('')
      : `<tr><td colspan="7">${emptyState('fa-money-bill-transfer', st.status === 'open' ? 'Nothing to do' : 'No requests', st.status === 'open' ? 'New airtime sales will appear here.' : 'Nothing matches these filters.')}</td></tr>`;
  };
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    try {
      const r = await api('/admin/airtime-sales?' + new URLSearchParams(Object.entries(st).filter(([, v]) => v)).toString());
      if (my !== seq || isStale()) return;
      sales = r.sales; totals = r.totals; draw();
    } catch (err) { toast(err.message, 'error'); }
  };
  draw();
  $('#saleSeg').addEventListener('click', e => { const b = e.target.closest('[data-s]'); if (!b) return; st.status = b.dataset.s; $$('#saleSeg button').forEach(x => x.classList.toggle('active', x === b)); load(); });
  $('#saleQ').addEventListener('input', debounce(e => { st.q = e.target.value.trim(); load(); }, 250));
  $('#saleBody').addEventListener('click', e => {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const s = sales.find(x => x.id === b.closest('tr').dataset.id); if (!s) return;
    ({ approve: saleApproveModal, paid: salePaidModal, reject: saleRejectModal, sim: saleSimModal })[b.dataset.act](s, load);
  });

  const cfgForm = $('#saleCfg');
  cfgForm.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(cfgForm);
    const networks = {};
    for (const inp of $$('[data-n]', cfgForm)) {
      const n = (networks[inp.dataset.n] ||= {});
      n[inp.dataset.k] = inp.dataset.k === 'enabled' ? inp.checked : inp.dataset.k === 'rate' ? Number(inp.value) / 100 : inp.value.trim();
    }
    const patch = { sellAirtime: { enabled: cfgForm.elements.enabled.checked, min: cfgForm.elements.min.value, max: cfgForm.elements.max.value, dailyLimit: cfgForm.elements.dailyLimit.value, networks } };
    const btn = cfgForm.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try {
      await api('/admin/settings', { method: 'PATCH', body: patch });
      await refreshConfig(); toast('Airtime to cash settings saved.');
    } catch (err) {
      const f = err.field?.replace(/^sellAirtime\./, '');
      if (f && cfgForm.elements[f]) fieldError(cfgForm, f, err.message); else toast(err.message, 'error');
    } finally { setBusy(btn, false); }
  });
}
/** SIM-name line for the admin queue: the declared name, whether it matches the profile, and the admin check. */
function simBadge(s) {
  if (!s.simName) return '';
  const check = { matched: '<span class="pill success" title="Verified by an admin">SIM verified</span>', mismatch: '<span class="pill failed">SIM name mismatch</span>', pending: '<span class="pill pending">SIM not verified</span>' }[s.simCheck] || '';
  return `<div class="sim-line"><i class="fa-solid fa-id-card"></i> ${esc(s.simName)} ${s.simNameMatch ? '' : '<span class="pill failed">≠ profile</span>'}</div>${check}${s.simCheckNote ? `<div class="faint" style="font-size:.72rem;white-space:normal;max-width:200px">${esc(s.simCheckNote)}</div>` : ''}`;
}
function saleSimModal(s, done) {
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-id-card"></i></span><div><h3>Verify the SIM name</h3><p>Check who ${esc(s.senderPhone)} is registered to before paying.</p></div></div>
    <div class="kv"><div><span>Customer (profile)</span><strong>${esc(s.userName)}</strong></div><div><span>Name they gave for the SIM</span><strong>${esc(s.simName)}</strong></div>
      <div><span>Number</span><strong class="mono" style="display:flex;gap:.4rem;align-items:center">${esc(s.senderPhone)}<button class="icon-btn sm" data-copy="${esc(s.senderPhone)}" aria-label="Copy"><i class="fa-regular fa-copy"></i></button></strong></div>
      ${s.method === 'bank' ? `<div><span>Bank account name</span><strong>${esc(s.accountName)}</strong></div>` : ''}</div>
    <div class="sim-how"><strong>Ways to check</strong>
      <ol><li><b>KYC phone lookup</b> (most reliable): look the number up with your identity-check service (e.g. Dojah, Prembly, Youverify). It returns the name on the SIM’s NIN record.</li>
        <li><b>Bank app name check</b>: in OPay, PalmPay or Moniepoint, start a transfer to the number as the account number (${esc(s.senderPhone.slice(1))}). The name shown is usually the SIM owner’s. Don’t send money.</li>
        <li><b>Call the number</b> and ask the caller to confirm their full name and the amount they sent.</li></ol></div>
    <form id="simForm" novalidate>
      <div class="field"><label>What did you find? <span class="faint">(required if it doesn’t match)</span></label><input class="input" name="note" maxlength="200" placeholder="e.g. KYC lookup: CHIDI EMMANUEL OKEKE"><div class="err"></div></div>
      <div class="row2"><button class="btn btn-primary btn-lg" type="submit" data-r="matched"><i class="fa-solid fa-circle-check"></i> Name matches</button>
        <button class="btn btn-danger-soft btn-lg" type="submit" data-r="mismatch"><i class="fa-solid fa-circle-xmark"></i> Doesn’t match</button></div>
    </form>`);
  const f = $('#simForm', box);
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const result = e.submitter?.dataset.r || 'matched';
    if (result === 'mismatch' && !f.elements.note.value.trim()) return fieldError(f, 'note', 'Write the name you found (or why it doesn’t match).');
    const btn = e.submitter; setBusy(btn, true, 'Saving…');
    try {
      const r = await api(`/admin/airtime-sales/${encodeURIComponent(s.id)}/sim-check`, { method: 'POST', body: { result, note: f.elements.note.value } });
      closeModal(); done();
      if (result === 'matched') { toast('SIM name verified. Now check the airtime arrived, then approve.'); saleApproveModal({ ...s, ...r.sale }, done); }
      else toast('Marked as a mismatch. Decline this sale unless the customer can explain.', 'info');
    } catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
function saleSummary(s) {
  return `<div class="kv"><div><span>Customer</span><strong>${esc(s.userName)}</strong></div><div><span>Network</span><strong>${esc(s.network)}</strong></div>
    <div><span>Sent from</span><strong class="mono">${esc(s.senderPhone)}</strong></div><div><span>Should arrive on</span><strong class="mono">${esc(s.receiverPhone)}</strong></div>
    ${s.simName ? `<div><span>SIM registered to</span><strong>${esc(s.simName)} ${s.simCheck === 'matched' ? '<i class="fa-solid fa-circle-check" style="color:var(--success)"></i>' : ''}</strong></div>` : ''}
    <div><span>Amount claimed</span><strong class="mono">${fmt2(s.amount)}</strong></div><div><span>Pay to</span><strong>${esc(payoutLabel(s))}</strong></div></div>`;
}
function saleApproveModal(s, done) {
  const box = openModal(`<div class="sheet-head">${svcIcon('sellairtime')}<div><h3>Approve airtime sale</h3><p>Only approve after you’ve seen the airtime arrive on ${esc(s.receiverPhone)}.</p></div></div>
    ${saleSummary(s)}
    <form id="apForm" novalidate>
      <div class="field"><label>Airtime that actually arrived (₦)</label><input class="input mono" name="received" data-digits maxlength="7" inputmode="numeric" value="${s.amount}"><div class="hint">Lower it if the customer sent less. The payout follows it.</div><div class="err"></div></div>
      <div class="field"><label>Note (optional)</label><input class="input" name="note" maxlength="200" placeholder="e.g. Confirmed by SMS at 10:42"><div class="err"></div></div>
      <div class="total-row"><span>${s.method === 'bank' ? 'You’ll transfer' : 'Wallet credit'}</span><strong id="apPay"></strong></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">${s.method === 'bank' ? 'Approve (then send the transfer)' : 'Approve and credit wallet'}</button>
    </form>`);
  const f = $('#apForm', box);
  const sync = () => { $('#apPay', box).textContent = fmt2(Math.floor((parseInt(f.elements.received.value || '0', 10)) * s.rate * 100) / 100); };
  f.elements.received.addEventListener('input', sync); sync();
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Approving…');
    try {
      const r = await api(`/admin/airtime-sales/${encodeURIComponent(s.id)}/approve`, { method: 'POST', body: { received: f.elements.received.value, note: f.elements.note.value } });
      closeModal();
      if (r.sale.status === 'approved') { toast('Approved. Now send the bank transfer, then click Mark paid.'); salePaidModal(r.sale, done); } else toast(`${fmt2(r.sale.payout)} added to ${s.userName}’s wallet.`);
      done();
    } catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
function salePaidModal(s, done) {
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--brand)"><i class="fa-solid fa-building-columns"></i></span><div><h3>Send ${fmt2(s.payout)}</h3><p>Transfer from your bank app, then record it here.</p></div></div>
    <div class="acct-box" style="margin-bottom:1rem"><div class="kv">
      <div><span>Bank</span><strong>${esc(s.bankName)}</strong></div>
      <div><span>Account number</span><strong class="mono" style="display:flex;gap:.4rem;align-items:center">${esc(s.accountNumber)}<button class="icon-btn sm" data-copy="${esc(s.accountNumber)}" aria-label="Copy"><i class="fa-regular fa-copy"></i></button></strong></div>
      <div><span>Account name</span><strong>${esc(s.accountName)}</strong></div>
      <div><span>Amount</span><strong class="mono" style="display:flex;gap:.4rem;align-items:center">${fmt2(s.payout)}<button class="icon-btn sm" data-copy="${s.payout}" aria-label="Copy"><i class="fa-regular fa-copy"></i></button></strong></div>
    </div></div>
    ${s.nameMatch === false ? '<div class="notice" style="word-break:normal"><i class="fa-solid fa-triangle-exclamation"></i> The account name doesn’t match the customer’s name. Check the name your bank app shows before sending.</div>' : ''}
    <form id="pdForm" novalidate>
      <div class="field"><label>Transfer reference (optional)</label><input class="input mono" name="payoutRef" maxlength="80" placeholder="From your bank receipt"><div class="err"></div></div>
      <button class="btn btn-primary btn-lg btn-block" type="submit">I’ve sent the transfer: mark paid</button>
    </form>`);
  const f = $('#pdForm', box);
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api(`/admin/airtime-sales/${encodeURIComponent(s.id)}/paid`, { method: 'POST', body: { payoutRef: f.elements.payoutRef.value } }); closeModal(); toast('Marked as paid. The customer has been emailed.'); done(); }
    catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
function saleRejectModal(s, done) {
  const reasons = ['Airtime not received', 'SIM not registered in your name', 'Amount received doesn’t match', 'Sent from a different number', 'Suspected stolen or borrowed airtime'];
  const box = openModal(`<div class="sheet-head"><span class="txn-ic" style="--c:var(--danger)"><i class="fa-solid fa-ban"></i></span><div><h3>Decline this sale?</h3><p>Nothing is paid. The customer sees your reason.</p></div></div>
    ${saleSummary(s)}
    <form id="rjForm" novalidate>
      <div class="chips" id="rjChips" style="margin-bottom:.6rem">${reasons.map(r => `<button type="button" class="chip" data-r="${esc(r)}">${esc(r)}</button>`).join('')}</div>
      <div class="field"><label>Reason</label><input class="input" name="reason" maxlength="200"><div class="err"></div></div>
      <button class="btn btn-danger btn-lg btn-block" type="submit">Decline</button>
    </form>`);
  const f = $('#rjForm', box);
  $('#rjChips', box).addEventListener('click', e => { const b = e.target.closest('[data-r]'); if (b) f.elements.reason.value = b.dataset.r; });
  f.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(f);
    if (!f.elements.reason.value.trim()) return fieldError(f, 'reason', 'Give a reason.');
    const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Declining…');
    try { await api(`/admin/airtime-sales/${encodeURIComponent(s.id)}/reject`, { method: 'POST', body: { reason: f.elements.reason.value } }); closeModal(); toast('Sale declined.', 'info'); done(); }
    catch (err) { setBusy(btn, false); showFormError(f, err); }
  });
}
/* ---------- Data plans ---------- */
/** Admin › Data plans: the VTU provider (ClubKonnect) status, balance and product sync. */
async function providerCard(onSynced) {
  const box = $('#providerCard'); if (!box) return;
  box.innerHTML = `<div class="card pad provider-card">${loadingView()}</div>`;
  let p;
  try { p = await api('/admin/provider'); } catch (err) { box.innerHTML = ''; return toast(err.message, 'error'); }
  if (!$('#providerCard')) return;
  const live = p.active === 'clubkonnect';
  const ls = p.lastSync;
  box.innerHTML = `<div class="card pad provider-card">
    <div class="card-head"><h3><i class="fa-solid fa-plug" style="color:var(--brand);margin-right:.4rem"></i>ClubKonnect</h3>
      <span class="pill ${live ? 'success' : 'pending'}">${live ? 'Active: real orders' : 'Not active: orders are simulated'}</span></div>
    <div class="pv-stats">
      <div><small>ClubKonnect balance</small><strong class="mono">${p.balance != null ? fmt2(p.balance) : '—'}</strong>${p.balanceError ? `<span class="faint">${esc(p.balanceError)}</span>` : p.balance != null && p.balance < 1000 ? '<span style="color:var(--danger)">Fund it before taking orders</span>' : ''}</div>
      <div><small>Last sync</small><strong>${ls ? esc(timeAgo(ls.at)) : 'Never'}</strong>${ls ? `<span class="faint">${ls.markupPercent}% markup · min ₦${ls.minProfit} profit</span>` : ''}</div>
      <div><small>Pending orders</small><strong>${p.pending}</strong>${live && p.pending ? '<button class="btn btn-ghost btn-sm" id="pvCheck">Check now</button>' : ''}</div>
      <div><small>Plans below cost</small><strong style="color:${p.belowCost ? 'var(--danger)' : 'inherit'}">${p.belowCost}</strong></div>
    </div>
    ${p.clubkonnectConfigured ? `<form id="pvSync" class="pv-sync" novalidate>
      <div class="field"><label>Markup on cost (%)</label><input class="input mono" name="markupPercent" inputmode="decimal" maxlength="5" value="${ls?.markupPercent ?? 5}"></div>
      <div class="field"><label>Minimum profit per plan (₦)</label><input class="input mono" name="minProfit" data-digits maxlength="5" value="${ls?.minProfit ?? 10}"></div>
      <label class="check"><input type="checkbox" name="updatePrices" ${ls ? '' : 'checked'}> Re-price plans I already have</label>
      <button class="btn btn-primary" type="submit"><i class="fa-solid fa-rotate"></i> Sync from ClubKonnect</button>
    </form>
    <p class="faint" style="font-size:.8rem;margin-top:.6rem">Loads ClubKonnect’s current data plans (with their costs), cable packages and exam PINs. Selling price = cost + markup, rounded up to ₦5. Plans ClubKonnect doesn’t sell are hidden. Cable prices are set by the TV companies; your profit there is ClubKonnect’s discount plus your cable fee.</p>`
    : '<div class="notice" style="word-break:normal">Add CLUBKONNECT_USER_ID and CLUBKONNECT_API_KEY to .env and restart to connect ClubKonnect.</div>'}
  </div>`;
  $('#pvCheck')?.addEventListener('click', async e => {
    setBusy(e.currentTarget, true, 'Checking…');
    try { const r = await api('/admin/provider/check-pending', { method: 'POST', body: {} }); toast(`Checked ${r.checked}: ${r.completed} delivered, ${r.refunded} refunded.`); providerCard(onSynced); }
    catch (err) { toast(err.message, 'error'); setBusy(e.currentTarget, false); }
  });
  $('#pvSync')?.addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target, btn = f.querySelector('[type=submit]');
    const body = { markupPercent: Number(f.elements.markupPercent.value), minProfit: Number(f.elements.minProfit.value), updatePrices: f.elements.updatePrices.checked };
    if (!(await confirmDialog({ title: 'Sync from ClubKonnect?', message: `Your data plans will be replaced by ClubKonnect’s current plans${body.updatePrices ? `, all priced at cost + ${body.markupPercent}% (at least ₦${body.minProfit} profit)` : ''}. Cable packages and exam PINs are updated too.`, okText: 'Sync now' }))) return;
    setBusy(btn, true, 'Loading from ClubKonnect…');
    try {
      const r = await api('/admin/provider/sync', { method: 'POST', body });
      const s = r.summary;
      toast(`Synced: ${s.plansAdded} new plans, ${s.plansUpdated} updated, ${s.plansHidden} hidden, ${s.cablePackages} cable packages.`);
      await refreshConfig(); await onSynced(); providerCard(onSynced);
    } catch (err) { setBusy(btn, false); toast(err.message, 'error'); }
  });
}
/** Admin › Data plans: Pairgate, the second (cheaper) supplier for data, with ClubKonnect as the backup. */
async function pairgateCard() {
  const box = $('#pairgateCard'); if (!box) return;
  let p;
  try { p = await api('/admin/pairgate'); } catch { box.innerHTML = ''; return; }
  if (!$('#pairgateCard') || !p.configured) { box.innerHTML = ''; return; }
  const ls = p.lastSync, n = p.plans.length;
  box.innerHTML = `<div class="card pad provider-card">
    <div class="card-head"><h3><i class="fa-solid fa-code-branch" style="color:var(--brand);margin-right:.4rem"></i>Pairgate (your data supplier)</h3>
      <span class="pill ${p.enabled ? 'success' : 'pending'}">${p.enabled ? `On: ${esc(p.networks.join(', '))} data` : 'Off: ClubKonnect sells all data'}</span></div>
    <div class="pv-stats">
      <div><small>Pairgate balance</small><strong class="mono">${p.balance != null ? fmt2(p.balance) : '—'}</strong>${p.balanceError ? `<span class="faint">${esc(p.balanceError)}</span>` : p.balance != null && p.balance < 1000 ? '<span style="color:var(--danger)">Low: orders fall back to ClubKonnect</span>' : ''}</div>
      <div><small>Last plan match</small><strong>${ls ? esc(timeAgo(ls.at)) : 'Never'}</strong></div>
      <div><small>Plans on sale</small><strong>${n}</strong></div>
      <div><small>Backup</small><strong>${p.husmodata?.enabled ? 'Husmodata + ClubKonnect' : 'ClubKonnect'}</strong></div>
    </div>
    ${p.husmodata ? `<p class="faint" style="font-size:.82rem;margin:.2rem 0 .6rem"><i class="fa-solid fa-bolt" style="color:var(--brand)"></i> Husmodata: ${p.husmodata.enabled ? `on — each order goes to the cheaper of Husmodata and Pairgate${p.husmodata.lastSync?.offers ? ` (${p.husmodata.lastSync.cheaper} plans cheaper on Husmodata, ${p.husmodata.lastSync.added} Husmodata-only added)` : ''}` : 'off (set HUSMODATA_ENABLED=true on the server to use it)'}</p>` : ''}
    ${(p.extra || []).map(e => `<p class="faint" style="font-size:.82rem;margin:.2rem 0 .6rem"><i class="fa-solid fa-bolt" style="color:var(--brand)"></i> ${esc(e.name)}: ${e.enabled ? `on — linked to ${e.lastSync?.linked ?? 0} plans${e.lastSync?.cheapest ? `, cheapest on ${e.lastSync.cheapest}` : ''}` : `off (set ${e.who.toUpperCase()}_ENABLED=true on the server to use it)`}</p>`).join('')}
    ${n ? `<div class="table-wrap" style="max-height:320px;overflow:auto"><table class="table"><thead><tr><th>Plan</th><th>You sell</th><th>Pairgate cost</th>${p.husmodata ? '<th>Husmodata cost</th>' : ''}${(p.extra || []).map(e => `<th>${esc(e.name)} cost</th>`).join('')}<th>Profit</th><th>ClubKonnect (backup)</th></tr></thead><tbody>
      ${p.plans.map(x => `<tr><td>${esc(x.network)} ${esc(x.pgName || x.size)} <span class="faint">${esc(x.type)} · ${esc(x.validity)}</span></td><td class="mono">${fmt2(x.price)}</td><td class="mono">${x.pgCost != null ? fmt2(x.pgCost) : '—'}</td>${p.husmodata ? `<td class="mono"${x.hmCost != null && x.hmCost < (x.pgCost ?? Infinity) ? ' style="color:var(--success);font-weight:600"' : ''}>${x.hmCost != null ? fmt2(x.hmCost) : '—'}</td>` : ''}${(p.extra || []).map(e => { const c = e.who === 'gsubz' ? x.gsCost : e.who === 'vtuagent' ? x.vaCost : x.dgCost; return `<td class="mono"${c != null && c <= x.cost ? ' style="color:var(--success);font-weight:600"' : ''}>${c != null ? fmt2(c) : '—'}</td>`; }).join('')}<td class="mono" style="color:var(--success)">${fmt2(x.price - x.cost)}</td><td class="mono">${x.ckCost != null ? fmt2(x.ckCost) : '—'}</td></tr>`).join('')}
    </tbody></table></div>` : ''}
    <div style="display:flex;gap:.6rem;flex-wrap:wrap;margin-top:.9rem"><button class="btn btn-primary" id="pgSync"><i class="fa-solid fa-rotate"></i> Load prices from Pairgate</button></div>
    <p class="faint" style="font-size:.8rem;margin-top:.6rem">Every Pairgate data plan is put on sale at Pairgate’s cost plus your markup (at least ₦${esc(String(p.minProfit ?? 10))} profit). Prices you set yourself are kept unless they would lose money. ClubKonnect plans Pairgate doesn’t sell are hidden; when ClubKonnect sells the same plan, it delivers if Pairgate refuses an order, but only without a loss. Runs by itself every morning.</p>
  </div>`;
  $('#pgSync')?.addEventListener('click', async e => {
    setBusy(e.currentTarget, true, 'Loading from Pairgate…');
    try { const r = await api('/admin/pairgate/sync', { method: 'POST', body: {} }); toast(`${r.summary.plans} Pairgate plans on sale (${r.summary.added} new, ${r.summary.repriced} re-priced, ${r.summary.hidden} ClubKonnect plans hidden)${r.summary.husmodata?.offers ? `; Husmodata cheaper on ${r.summary.husmodata.cheaper}, ${r.summary.husmodata.added} added` : ''}.`); pairgateCard(); }
    catch (err) { setBusy(e.currentTarget, false); toast(err.message, 'error'); }
  });
}
async function adminPlans(isStale) {
  let { plans } = await api('/admin/plans');
  if (isStale()) return;
  const st = { net: 'all', type: 'all' };
  const refreshCatalog = async () => { try { CAT = await api('/catalog'); } catch { /* keep old */ } };
  $('#adminBody').innerHTML = `
    <div id="providerCard"></div>
    <div id="pairgateCard"></div>
    <div class="filters"><select class="select" id="apNet"><option value="all">All networks</option>${NET_KEYS.map(n => `<option>${esc(n)}</option>`).join('')}</select>
      <select class="select" id="apType"><option value="all">All types</option>${CAT.planTypes.map(t => `<option>${esc(t)}</option>`).join('')}</select>
      <div style="flex:1"></div>
      <button class="btn btn-outline btn-sm" id="apBulk" style="height:44px"><i class="fa-solid fa-percent"></i> Bulk price</button>
      <button class="btn btn-outline btn-sm" id="apReset" style="height:44px"><i class="fa-solid fa-rotate-left"></i> Reset defaults</button>
      <button class="btn btn-primary btn-sm" id="apAdd" style="height:44px"><i class="fa-solid fa-plus"></i> Add plan</button></div>
    <div class="card tbl-wrap"><table class="tbl"><thead><tr><th>Network</th><th>Plan</th><th>Type</th><th>Validity</th><th>Cost (₦)</th><th>Price (₦)</th><th>Profit</th><th>Active</th><th></th></tr></thead><tbody id="apBody"></tbody></table></div>
    <p class="faint" style="font-size:.8rem;margin-top:.7rem">Tip: change a price or validity and press Enter or click away to save. Hidden plans stay in the list but customers can’t buy them.</p>`;
  const draw = () => {
    const list = plans.filter(p => (st.net === 'all' || p.network === st.net) && (st.type === 'all' || p.type === st.type))
      .sort((a, b) => NET_KEYS.indexOf(a.network) - NET_KEYS.indexOf(b.network) || CAT.planTypes.indexOf(a.type) - CAT.planTypes.indexOf(b.type) || a.price - b.price);
    $('#apBody').innerHTML = list.length ? list.map(p => `<tr data-id="${esc(p.id)}">
      <td><div style="display:flex;gap:.6rem;align-items:center">${netLogo(p.network, 'sm')}${esc(p.network)}</div></td><td><strong>${esc(p.size)}</strong>${p.providerName ? `<small style="display:block;max-width:220px;white-space:normal">${esc(p.providerName)}</small>` : ''}</td>
      <td><select class="price-input" data-type style="width:120px">${CAT.planTypes.map(t => `<option ${t === p.type ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></td>
      <td><input class="price-input" data-validity value="${esc(p.validity)}" maxlength="30" style="width:110px;font-family:var(--font)" aria-label="Validity"></td>
      <td class="mono muted" title="${esc(p.providerName || '')}">${p.cost != null ? fmt(p.cost) : '—'}</td>
      <td><input class="price-input" data-price value="${p.price}" inputmode="numeric" data-digits maxlength="7" aria-label="Price"></td>
      <td class="mono" style="white-space:nowrap;color:${p.cost == null ? 'var(--text-3)' : p.price > p.cost ? 'var(--success)' : 'var(--danger)'}">${p.cost == null ? '—' : (p.price > p.cost ? '+' : '') + fmt(Math.round((p.price - p.cost) * 100) / 100)}</td>
      <td><label class="switch"><input type="checkbox" data-active ${p.active ? 'checked' : ''}><span></span></label></td>
      <td><div class="row-actions"><button class="icon-btn sm" data-del aria-label="Delete plan"><i class="fa-solid fa-trash"></i></button></div></td></tr>`).join('')
      : `<tr><td colspan="9">${emptyState('fa-wifi', 'No plans', 'Add a plan to start selling.')}</td></tr>`;
  };
  providerCard(async () => { plans = (await api('/admin/plans')).plans; draw(); await refreshCatalog(); });
  pairgateCard();
  $('#apNet').addEventListener('change', e => { st.net = e.target.value; draw(); });
  $('#apType').addEventListener('change', e => { st.type = e.target.value; draw(); });
  $('#apBody').addEventListener('change', async e => {
    const tr = e.target.closest('tr[data-id]'); if (!tr) return;
    const p = plans.find(x => x.id === tr.dataset.id); if (!p) return;
    const t = e.target;
    const body = t.matches('[data-price]') ? { price: t.value } : t.matches('[data-active]') ? { active: t.checked } : t.matches('[data-validity]') ? { validity: t.value } : t.matches('[data-type]') ? { type: t.value } : null;
    if (!body) return;
    try {
      const r = await api('/admin/plans/' + encodeURIComponent(p.id), { method: 'PATCH', body });
      Object.assign(p, r.plan); await refreshCatalog();
      toast(body.active !== undefined ? `${p.network} ${p.size} ${p.active ? 'enabled' : 'hidden'}.` : `${p.network} ${p.size} updated.`, body.active !== undefined ? 'info' : 'success');
    } catch (err) { toast(err.message, 'error'); draw(); }
  });
  $('#apBody').addEventListener('keydown', e => { if (e.key === 'Enter' && e.target.matches('input.price-input')) e.target.blur(); });
  $('#apBody').addEventListener('click', async e => {
    const b = e.target.closest('[data-del]'); if (!b) return;
    const p = plans.find(x => x.id === b.closest('tr').dataset.id);
    if (!(await confirmDialog({ title: 'Delete plan?', message: `${p.network} ${p.size} (${p.type}) will be removed from the store.`, okText: 'Delete', danger: true }))) return;
    try { await api('/admin/plans/' + encodeURIComponent(p.id), { method: 'DELETE' }); plans = plans.filter(x => x.id !== p.id); await refreshCatalog(); toast('Plan deleted.'); draw(); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#apReset').addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Reset all plans?', message: 'This replaces every plan and price with the defaults.', okText: 'Reset', danger: true }))) return;
    try { ({ plans } = await api('/admin/plans/reset', { method: 'POST', body: {} })); await refreshCatalog(); toast('Plans reset to defaults.'); draw(); }
    catch (err) { toast(err.message, 'error'); }
  });
  $('#apBulk').addEventListener('click', () => {
    const box = openModal(`<h3>Bulk price change</h3><p class="m-sub">Raise or lower many plan prices at once. Prices are rounded to the nearest naira.</p>
      <form id="bpForm" novalidate>
        <div class="row2"><div class="field"><label>Network</label><select class="select" name="network"><option value="all">All networks</option>${NET_KEYS.map(n => `<option ${st.net === n ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>
        <div class="field"><label>Type</label><select class="select" name="type"><option value="all">All types</option>${CAT.planTypes.map(t => `<option ${st.type === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div></div>
        <div class="field"><label>Change by</label><div class="seg" id="bpMode"><button type="button" class="active" data-m="percent">Percent (%)</button><button type="button" data-m="amount">Naira (₦)</button></div></div>
        <div class="field"><label id="bpLbl">Percentage (use a minus sign to lower prices)</label><input class="input mono" name="value" inputmode="decimal" placeholder="e.g. 5 or -3"><div class="err"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">Apply to matching plans</button></form>`);
    let mode = 'percent';
    $('#bpMode', box).addEventListener('click', ev => { const b = ev.target.closest('[data-m]'); if (!b) return; mode = b.dataset.m; $$('#bpMode button', box).forEach(x => x.classList.toggle('active', x === b)); $('#bpLbl', box).textContent = mode === 'percent' ? 'Percentage (use a minus sign to lower prices)' : 'Naira amount per plan (use a minus sign to lower prices)'; });
    const f = $('#bpForm', box);
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const val = f.elements.value.value.trim();
      if (!/^-?\d+(\.\d+)?$/.test(val)) return fieldError(f, 'value', 'Enter a number, e.g. 5 or -3.');
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Updating…');
      try {
        const r = await api('/admin/plans/bulk', { method: 'POST', body: { network: f.elements.network.value, type: f.elements.type.value, [mode]: val } });
        plans = r.plans; await refreshCatalog(); closeModal(); toast(`${r.changed} plan price${r.changed === 1 ? '' : 's'} updated.`); draw();
      } catch (err) { setBusy(btn, false); err.field = 'value'; showFormError(f, err); }
    });
  });
  $('#apAdd').addEventListener('click', () => {
    const box = openModal(`<h3>Add data plan</h3><p class="m-sub">New plans appear in the store immediately.</p>
      <form id="apForm" novalidate>
        <div class="row2"><div class="field"><label>Network</label><select class="select" name="network">${NET_KEYS.map(n => `<option>${esc(n)}</option>`).join('')}</select><div class="err"></div></div>
        <div class="field"><label>Type</label><select class="select" name="type">${CAT.planTypes.map(t => `<option>${esc(t)}</option>`).join('')}</select><div class="err"></div></div></div>
        <div class="row2"><div class="field"><label>Size</label><input class="input" name="size" placeholder="e.g. 3GB"><div class="err"></div></div>
        <div class="field"><label>Validity</label><input class="input" name="validity" value="30 days"><div class="err"></div></div></div>
        <div class="field"><label>Price (₦)</label><input class="input mono" name="price" data-digits maxlength="7" inputmode="numeric" placeholder="1500"><div class="err"></div></div>
        <button class="btn btn-primary btn-lg btn-block" type="submit">Add plan</button></form>`);
    const f = $('#apForm', box);
    f.addEventListener('submit', async ev => {
      ev.preventDefault(); clearErrors(f);
      const btn = f.querySelector('[type=submit]'); setBusy(btn, true, 'Adding…');
      try {
        const r = await api('/admin/plans', { method: 'POST', body: { network: f.elements.network.value, type: f.elements.type.value, size: f.elements.size.value, validity: f.elements.validity.value, price: f.elements.price.value } });
        plans.push(r.plan); await refreshCatalog(); closeModal(); toast('Plan added.'); draw();
      } catch (err) { setBusy(btn, false); showFormError(f, err); }
    });
  });
  draw();
}
/* ---------- Services & prices ---------- */
async function adminServices(isStale) {
  const { settings: s } = await api('/admin/settings');
  if (isStale()) return;
  const save = async (patch, msg) => {
    try { await api('/admin/settings', { method: 'PATCH', body: patch }); await refreshConfig(); toast(msg); return true; }
    catch (err) { toast(err.message, 'error'); return false; }
  };
  $('#adminBody').innerHTML = `
    <div class="adm-grid">
      <div class="card pad">
        <div class="card-head"><h3>Store switches</h3></div>
        <div class="settings-row"><div class="sr-txt"><strong>Maintenance mode</strong><small>Pauses every purchase for customers. Admins can still buy, to test.</small></div><label class="switch"><input type="checkbox" data-flag="maintenance" ${s.maintenance ? 'checked' : ''}><span></span></label></div>
        <div class="settings-row"><div class="sr-txt"><strong>Allow new sign-ups</strong><small>Turn off to stop new accounts being created.</small></div><label class="switch"><input type="checkbox" data-flag="signupsOpen" ${s.signupsOpen ? 'checked' : ''}><span></span></label></div>
        <div class="settings-row"><div class="sr-txt"><strong>AI assistant</strong><small>${CFG.assistant || s.assistantEnabled ? 'The chat helper that answers customers and guides them through the app.' : ''}${!CFG.assistant && s.assistantEnabled ? ' Hidden until an AI key is set in .env (free: GEMINI_API_KEY from aistudio.google.com).' : ''}</small></div><label class="switch"><input type="checkbox" data-flag="assistantEnabled" ${s.assistantEnabled ? 'checked' : ''}><span></span></label></div>
        ${CFG.whatsapp ? `<div class="settings-row"><div class="sr-txt"><strong>Buying in WhatsApp</strong><small>Linked customers can buy data and airtime by chatting. Off: WhatsApp only shows balance and account number.</small></div><label class="switch"><input type="checkbox" data-flag="whatsappBuying" ${s.whatsappBuying !== false ? 'checked' : ''}><span></span></label></div>` : ''}
        <form class="settings-row" id="lossForm" novalidate><div class="sr-txt"><strong>Faster supplier: allowed loss per data order</strong><small>When the cheapest supplier is slow on a network, a faster one may take new orders for up to this much more than the customer paid. 0 = never at a loss.</small></div>
          <div style="display:flex;gap:.4rem;align-items:center;flex-shrink:0"><span class="faint">₦</span><input class="input mono" name="backupMaxLoss" inputmode="numeric" data-digits maxlength="3" value="${esc(String(s.backupMaxLoss ?? 30))}" style="width:4.6rem;height:38px" aria-label="Allowed loss in naira"><button class="btn btn-soft btn-sm" type="submit">Save</button></div></form>
        <form class="settings-row" id="lowLossForm" novalidate><div class="sr-txt"><strong>Save a data order from failing: allowed loss</strong><small>If the cheapest supplier refuses or has no money left, another supplier delivers it; if every supplier of that plan is down, the same size from another plan type (e.g. CG for SME, same or longer validity) is sent. Each may cost up to this much more than the customer paid. You get a Telegram alert each time.</small></div>
          <div style="display:flex;gap:.4rem;align-items:center;flex-shrink:0"><span class="faint">₦</span><input class="input mono" name="lowWalletMaxLoss" inputmode="numeric" data-digits maxlength="4" value="${esc(String(s.lowWalletMaxLoss ?? 200))}" style="width:4.6rem;height:38px" aria-label="Allowed loss when a wallet is empty, in naira"><button class="btn btn-soft btn-sm" type="submit">Save</button></div></form>
        <div class="label" style="margin-top:1.2rem">Services</div>
        ${BUY_SERVICES.map(k => `<div class="settings-row"><div class="sr-txt" style="display:flex;gap:.7rem;align-items:center">${svcIcon(k, 'txn-ic xs')}<div><strong>${esc(SVC[k].label)}</strong><small>${s.services[k] ? 'Active: customers can buy' : 'Paused: hidden from purchase'}</small></div></div><label class="switch"><input type="checkbox" data-svc="${k}" ${s.services[k] ? 'checked' : ''}><span></span></label></div>`).join('')}
      </div>
      <div class="card pad">
        <div class="card-head"><h3>Announcement banner</h3></div>
        <p class="muted" style="font-size:.86rem;margin-bottom:.8rem">Shown at the top of the website and the app for everyone. Leave empty to hide it.</p>
        <form id="annForm" novalidate><div class="field"><textarea class="input" name="announcement" maxlength="240" rows="3" style="height:auto;padding:.8rem .95rem;resize:vertical" placeholder="e.g. MTN data is 10% off this weekend!">${esc(s.announcement)}</textarea><div class="hint"><span id="annCount">${s.announcement.length}</span>/240</div><div class="err"></div></div>
          <div style="display:flex;gap:.6rem;flex-wrap:wrap"><button class="btn btn-primary" type="submit">${s.announcement ? 'Update announcement' : 'Publish announcement'}</button>
          ${s.announcement ? '<button class="btn btn-danger-soft" type="button" id="annDelete"><i class="fa-solid fa-trash"></i> Delete announcement</button>' : ''}</div></form>
        <div class="divider"></div>
        <div class="card-head"><h3>Exam PIN prices</h3></div>
        <form id="examForm" novalidate>${CAT.exams.map(e => `<div class="price-row"><span>${esc(e.name)}</span><input class="price-input" name="${esc(e.id)}" value="${s.examPrices[e.id]}" data-digits maxlength="7" inputmode="numeric"></div>`).join('')}
          <button class="btn btn-primary" type="submit" style="margin-top:.8rem">Save exam prices</button></form>
        <div class="divider"></div>
        <div class="card-head"><h3><i class="fa-solid fa-print" style="color:${SVC.recharge.color};margin-right:.4rem"></i>Print recharge card</h3></div>
        <form id="rcForm" novalidate>
          <div class="price-row"><span>Your profit per card (₦, at least 3)</span><input class="price-input" name="profit" value="${s.recharge.profit}" data-digits maxlength="3" inputmode="numeric"></div>
          ${Object.keys(s.recharge.networks).map(n => `<label class="check" style="margin:.35rem 0"><input type="checkbox" name="net_${esc(n)}" ${s.recharge.networks[n] ? 'checked' : ''}> Sell ${esc(n)} cards</label>`).join('')}
          ${CAT.recharge ? `<div class="hint" style="margin-top:.5rem">Customers pay now: ${Object.entries(CAT.recharge.prices).map(([n, pr]) => `${esc(n)} ${Object.entries(pr).map(([v, p]) => `₦${v}→${fmt2(p)}`).join(', ')}`).join(' · ')}. Price = ClubKonnect’s cost + your profit. No referral commission is paid on cards.</div>` : ''}
          <button class="btn btn-primary" type="submit" style="margin-top:.8rem">Save recharge card settings</button></form>
      </div>
    </div>
    <form class="card pad" id="rewardsForm" novalidate style="margin-top:1.3rem">
      <div class="card-head"><h3><i class="fa-solid fa-coins" style="color:var(--success);margin-right:.4rem"></i>Rewards & agents</h3><label class="switch" title="Cashback, referral commission and agent prices"><input type="checkbox" name="enabled" ${s.rewards.enabled ? 'checked' : ''}><span></span></label></div>
      <p class="muted" style="font-size:.86rem;margin-bottom:1rem">All of this is paid from your profit margin, so keep the rates below your margin on each service. Percentages of each purchase.</p>
      <div class="rw-grid">
        <div><div class="label">Cashback (customers)</div>${Object.keys(SVC_NAMES).map(k => `<div class="price-row"><span>${esc(SVC_NAMES[k])}</span><input class="price-input" name="cb_${k}" inputmode="decimal" maxlength="5" value="${Math.round(s.rewards.cashback[k] * 10000) / 100}"><span class="faint">%</span></div>`).join('')}
          <div class="price-row" style="margin-top:.6rem"><span>Referral commission</span><input class="price-input" name="commission" inputmode="decimal" maxlength="5" value="${Math.round(s.rewards.referralCommission * 10000) / 100}"><span class="faint">%</span></div>
          <div class="price-row"><span>Minimum to move to wallet (₦)</span><input class="price-input" name="minRedeem" data-digits maxlength="6" value="${s.rewards.minRedeem}"></div></div>
        <div><div class="label" style="display:flex;justify-content:space-between;align-items:center">Agent accounts <label class="switch"><input type="checkbox" name="agEnabled" ${s.rewards.agent.enabled ? 'checked' : ''}><span></span></label></div>
          <div class="price-row"><span>Upgrade fee (₦, 0 = free)</span><input class="price-input" name="agFee" data-digits maxlength="6" value="${s.rewards.agent.fee}"></div>
          ${['data', 'airtime', 'cable', 'exam'].map(k => `<div class="price-row"><span>${esc(SVC_NAMES[k])} discount${k === 'airtime' ? ' (total)' : ''}</span><input class="price-input" name="ag_${k}" inputmode="decimal" maxlength="5" value="${Math.round(s.rewards.agent.discounts[k] * 10000) / 100}"><span class="faint">%</span></div>`).join('')}
          <label class="check" style="margin-top:.7rem"><input type="checkbox" name="waive" ${s.rewards.agent.waiveElectricityFee ? 'checked' : ''}> No electricity service fee for agents</label></div>
      </div>
      <button class="btn btn-primary" type="submit" style="margin-top:.6rem">Save rewards settings</button>
    </form>
    <form class="card pad" id="savingsForm" novalidate style="margin-top:1.3rem">
      <div class="card-head"><h3><i class="fa-solid fa-chart-line" style="color:${SVC.savings.color};margin-right:.4rem"></i>Invest & Earn</h3><label class="switch" title="Let customers start new plans (saves straight away)"><input type="checkbox" name="enabled" id="svEnabled" ${s.savings.enabled ? 'checked' : ''}><span></span></label></div>
      <div class="notice" style="word-break:normal"><i class="fa-solid fa-triangle-exclamation"></i> The profit is paid from <b>your own money</b>. Holding customers’ savings and paying interest may need a CBN licence or a licensed partner (e.g. a microfinance bank); check before offering it widely. Changes apply to <b>new</b> plans only; running plans keep their rate.</div>
      <div class="label">Periods and profit (for the whole period)</div>
      <div id="svPlans" class="sv-plans"></div>
      <button class="btn btn-ghost btn-sm" type="button" id="svAdd" style="margin:.2rem 0 1rem"><i class="fa-solid fa-plus"></i> Add a period</button>
      <div class="row3">
        <div class="field"><label>Minimum (₦)</label><input class="input mono" name="minAmount" data-digits maxlength="8" value="${s.savings.minAmount}"><div class="err"></div></div>
        <div class="field"><label>Maximum per plan (₦)</label><input class="input mono" name="maxAmount" data-digits maxlength="9" value="${s.savings.maxAmount}"><div class="err"></div></div>
        <div class="field"><label>Early withdrawal</label><label class="check" style="margin:.6rem 0 0"><input type="checkbox" name="allowEarlyWithdrawal" ${s.savings.allowEarlyWithdrawal ? 'checked' : ''}> Allowed (without profit)</label></div>
      </div>
      <button class="btn btn-primary" type="submit">Save Invest & Earn settings</button>
    </form>
    <div class="card pad" id="tgAdmin" style="margin-top:1.3rem" hidden></div>
    <div class="card pad" style="margin-top:1.3rem">
      <div class="card-head"><h3>Cable TV package prices</h3><span class="faint" style="font-size:.8rem">Service fee is set in Settings</span></div>
      <form id="cableForm" novalidate><div class="cable-grid">${Object.entries(s.cablePrices).map(([prov, pkgs]) => `<div><div class="label" style="color:${CABLE_COLOR[prov] || 'inherit'}">${esc(prov)}</div>${Object.entries(pkgs).map(([n, p]) => `<div class="price-row"><span>${esc(n)}</span><input class="price-input" data-prov="${esc(prov)}" data-pkg="${esc(n)}" value="${p}" data-digits maxlength="7" inputmode="numeric"></div>`).join('')}</div>`).join('')}</div>
        <button class="btn btn-primary" type="submit" style="margin-top:1rem">Save cable prices</button></form>
    </div>`;
  $('#adminBody').addEventListener('change', async e => {
    const t = e.target;
    if (t.dataset.flag) {
      const on = t.checked;
      if (t.dataset.flag === 'maintenance' && on && !(await confirmDialog({ title: 'Turn on maintenance mode?', message: 'Customers won’t be able to buy anything until you turn it off.', okText: 'Turn on', danger: true }))) { t.checked = false; return; }
      const msgs = { maintenance: on ? 'Maintenance mode on.' : 'Store is open again.', signupsOpen: on ? 'Sign-ups open.' : 'Sign-ups paused.', assistantEnabled: on ? 'AI assistant switched on.' : 'AI assistant switched off.', whatsappBuying: on ? 'WhatsApp buying on.' : 'WhatsApp buying off.' };
      if (!(await save({ [t.dataset.flag]: on }, msgs[t.dataset.flag]))) t.checked = !on;
    }
    if (t.dataset.svc) {
      const ok = await save({ services: { [t.dataset.svc]: t.checked } }, `${SVC[t.dataset.svc].label} ${t.checked ? 'is active' : 'paused'}.`);
      if (!ok) t.checked = !t.checked; else t.closest('.settings-row').querySelector('small').textContent = t.checked ? 'Active: customers can buy' : 'Paused: hidden from purchase';
    }
  });
  adminTelegramCard();
  $('#lossForm').addEventListener('submit', async e => {
    e.preventDefault();
    const v = Number(e.target.elements.backupMaxLoss.value);
    if (!Number.isFinite(v) || v < 0 || v > 500) return toast('Enter an amount from ₦0 to ₦500.', 'error');
    await save({ backupMaxLoss: v }, v ? `Backups may now cost up to ₦${v} more than the customer paid.` : 'Backups will never sell at a loss.');
  });
  $('#lowLossForm').addEventListener('submit', async e => {
    e.preventDefault();
    const v = Number(e.target.elements.lowWalletMaxLoss.value);
    if (!Number.isFinite(v) || v < 0 || v > 2000) return toast('Enter an amount from ₦0 to ₦2,000.', 'error');
    await save({ lowWalletMaxLoss: v }, `To save an order from failing, a backup may now cost up to ₦${v} more than the customer paid.`);
  });
  const ann = $('#annForm');
  ann.elements.announcement.addEventListener('input', e => { $('#annCount').textContent = e.target.value.length; });
  ann.addEventListener('submit', async e => {
    e.preventDefault();
    const text = ann.elements.announcement.value.trim();
    if (!text) return fieldError(ann, 'announcement', 'Type an announcement, or use Delete announcement to remove it.');
    if (await save({ announcement: text }, 'Announcement published.')) render();
  });
  $('#annDelete')?.addEventListener('click', async () => {
    if (!(await confirmDialog({ title: 'Delete the announcement?', message: 'It will disappear from the website and the app for everyone.', okText: 'Delete', danger: true }))) return;
    if (await save({ announcement: '' }, 'Announcement deleted.')) render();
  });
  $('#examForm').addEventListener('submit', async e => {
    e.preventDefault();
    const examPrices = Object.fromEntries(CAT.exams.map(x => [x.id, e.target.elements[x.id].value]));
    await save({ examPrices }, 'Exam prices saved.');
  });
  $('#rcForm').addEventListener('submit', async e => {
    e.preventDefault();
    const el = e.target.elements;
    const profit = parseInt(el.profit.value, 10);
    if (!(profit >= 3 && profit <= 100)) return toast('Profit per card must be from ₦3 to ₦100.', 'error');
    const networks = Object.fromEntries(Object.keys(s.recharge.networks).map(n => [n, el['net_' + n].checked]));
    if (await save({ recharge: { profit, networks } }, 'Recharge card settings saved.')) render();
  });
  $('#cableForm').addEventListener('submit', async e => {
    e.preventDefault();
    const cablePrices = {};
    for (const inp of $$('[data-prov]', e.target)) (cablePrices[inp.dataset.prov] ||= {})[inp.dataset.pkg] = inp.value;
    await save({ cablePrices }, 'Cable prices saved.');
  });

  // Rewards & agents
  const rwForm = $('#rewardsForm');
  rwForm.addEventListener('submit', async e => {
    e.preventDefault();
    const el = rwForm.elements, pc = n => Number(el[n].value) / 100;
    const vals = [...Object.keys(SVC_NAMES).map(k => pc('cb_' + k)), pc('commission'), ...['data', 'airtime', 'cable', 'exam'].map(k => pc('ag_' + k))];
    if (vals.some(v => !Number.isFinite(v) || v < 0)) return toast('Enter percentages as numbers, e.g. 1 or 0.5.', 'error');
    const ok = await save({ rewards: {
      enabled: el.enabled.checked, referralCommission: pc('commission'), minRedeem: el.minRedeem.value,
      cashback: Object.fromEntries(Object.keys(SVC_NAMES).map(k => [k, pc('cb_' + k)])),
      agent: { enabled: el.agEnabled.checked, fee: el.agFee.value, waiveElectricityFee: el.waive.checked, discounts: Object.fromEntries(['data', 'airtime', 'cable', 'exam'].map(k => [k, pc('ag_' + k)])) },
    } }, 'Rewards settings saved.');
    if (ok) render();
  });

  // Save & Earn: editable list of periods (days) and profit rates (%)
  const svForm = $('#savingsForm');
  $('#svEnabled').addEventListener('change', async e => {
    e.stopPropagation();
    const on = e.target.checked;
    if (!(await save({ savings: { enabled: on } }, on ? 'Invest & Earn is on: customers can see it now.' : 'Invest & Earn is off for new plans.'))) e.target.checked = !on;
  });
  let svPlans = s.savings.plans.map(p => ({ days: p.days, pct: Math.round(p.rate * 10000) / 100 }));
  const drawPlans = () => {
    $('#svPlans').innerHTML = svPlans.map((p, i) => `<div class="sv-plan" data-i="${i}">
      <div class="field"><label>Days</label><input class="input mono" data-k="days" data-digits maxlength="3" inputmode="numeric" value="${p.days}"></div>
      <div class="field"><label>Profit %</label><input class="input mono" data-k="pct" inputmode="decimal" maxlength="5" value="${p.pct}"></div>
      <span class="sv-ex faint">₦10,000 → <b class="mono">${fmt(10000 + Math.floor(10000 * (Number(p.pct) || 0) / 100))}</b></span>
      <button class="icon-btn sm" type="button" data-rm="${i}" aria-label="Remove period" ${svPlans.length <= 1 ? 'disabled' : ''}><i class="fa-solid fa-trash"></i></button></div>`).join('');
    $('#svAdd').disabled = svPlans.length >= 6;
  };
  drawPlans();
  $('#svPlans').addEventListener('input', e => {
    const row = e.target.closest('[data-i]'); if (!row) return;
    svPlans[+row.dataset.i][e.target.dataset.k] = e.target.value;
    row.querySelector('.sv-ex b').textContent = fmt(10000 + Math.floor(10000 * (Number(svPlans[+row.dataset.i].pct) || 0) / 100));
  });
  $('#svPlans').addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (!b) return; svPlans.splice(+b.dataset.rm, 1); drawPlans(); });
  $('#svAdd').addEventListener('click', () => { svPlans.push({ days: '', pct: '' }); drawPlans(); $('#svPlans .sv-plan:last-child input')?.focus(); });
  svForm.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(svForm);
    const plans = svPlans.map(p => ({ days: Number(p.days), rate: Number(p.pct) / 100 }));
    if (plans.some(p => !(p.days >= 7 && p.days <= 730))) return toast('Each period must be 7 to 730 days.', 'error');
    if (plans.some(p => !(p.rate >= 0 && p.rate <= 0.3))) return toast('Profit must be between 0% and 30%.', 'error');
    const ok = await save({ savings: { enabled: svForm.elements.enabled.checked, allowEarlyWithdrawal: svForm.elements.allowEarlyWithdrawal.checked, minAmount: svForm.elements.minAmount.value, maxAmount: svForm.elements.maxAmount.value, plans } }, 'Save & Earn settings saved.');
    if (ok) render();
  });
}
/* ---------- Settings ---------- */
async function adminSettings(isStale) {
  const { settings: s, defaults, info } = await api('/admin/settings');
  if (isStale()) return;
  const feeFields = [
    ['welcomeBonus', 'Welcome bonus (₦)', 'Given when a new customer verifies their email (locked until the friends below have bought).'],
    ['welcomeReferrals', 'Friends needed to unlock it', 'Referred friends who must buy before the welcome bonus can be used. 0 = usable straight away.'],
    ['welcomeMinSpend', 'Each friend must spend (₦)', 'Total successful purchases each referred friend needs.'],
    ['firstBuyBonus', 'First purchase bonus (₦)', 'Put in a new customer’s wallet after their first successful purchase, once. Can be spent, not withdrawn. 0 = off.'],
    ['firstBuyMinSpend', 'First purchase must be at least (₦)', 'The smallest first order that earns the bonus.'],
    ['referralBonus', 'Referral bonus (₦)', 'Paid to the referrer once their friend has bought the amount below.'],
    ['referralMinSpend', 'Friend must buy (₦) for the referral bonus', 'Total successful purchases the referred friend needs. 0 = paid on their first purchase.'],
    ['airtimeDiscount', 'Airtime discount (%)', 'Customers pay this much less than the airtime value.'],
    ['electricityFee', 'Electricity service fee (₦)', 'Added to every electricity payment.'],
    ['cableFee', 'Cable TV service fee (₦)', 'Added to every cable subscription.'],
    ['bettingFee', 'Betting top-up service fee (₦)', 'Added to every betting top-up (your profit: the provider discount is only 0.05%).'],
    ['smsPrice', 'Bulk SMS price per page (₦)', 'What customers pay for each SMS page sent to one number.'],
    ['smsCost', 'Bulk SMS cost per page (₦)', 'What BulkSMSNigeria charges you (₦6.49 + VAT), for profit reports.'],
    ['minFunding', 'Minimum wallet top-up (₦)', ''], ['maxFunding', 'Maximum wallet top-up (₦)', ''],
    ['tariffPerKwh', 'Electricity tariff (₦ per kWh)', 'Used to estimate units on receipts.'],
    ['fundingFeePercent', 'Card/bank funding charge (%)', 'Added to Paystack payments to cover Paystack’s fee. Match your Paystack pricing.'],
    ['fundingFeeFlat', 'Funding charge flat part (₦)', 'Added on top of the % for larger payments.'],
    ['fundingFeeWaiveBelow', 'No flat part below (₦)', 'Payments smaller than this skip the flat part.'],
    ['fundingFeeCap', 'Funding charge cap (₦)', 'The charge never goes above this (0 = no cap).'],
  ];
  const fv = k => k === 'airtimeDiscount' ? +(s.fees[k] * 100).toFixed(2) : s.fees[k];
  const yes = (b, good = true) => `<span class="pill ${b === good ? 'success' : 'pending'}">${b ? 'On' : 'Off'}</span>`;
  $('#adminBody').innerHTML = `
    <div class="adm-grid">
      <form class="card pad" id="feeForm" novalidate>
        <div class="card-head"><h3>Fees & bonuses</h3><button type="button" class="btn btn-ghost btn-sm" data-reset="fees"><i class="fa-solid fa-rotate-left"></i> Defaults</button></div>
        ${feeFields.map(([k, l, h]) => `<div class="field"><label>${esc(l)}</label><input class="input mono" name="${k}" value="${fv(k)}" inputmode="decimal">${h ? `<div class="hint">${esc(h)} Default: ${k === 'airtimeDiscount' ? (defaults.fees[k] * 100) + '%' : k === 'fundingFeePercent' ? defaults.fees[k] + '%' : k === 'welcomeReferrals' ? `${defaults.fees[k]} friends` : k.startsWith('sms') ? fmt2(defaults.fees[k]) : fmt(defaults.fees[k])}</div>` : ''}<div class="err"></div></div>`).join('')}
        <button class="btn btn-primary btn-block" type="submit">Save fees</button>
      </form>
      <div style="display:flex;flex-direction:column;gap:1.3rem">
        <form class="card pad" id="supForm" novalidate>
          <div class="card-head"><h3>Support contacts</h3><button type="button" class="btn btn-ghost btn-sm" data-reset="support"><i class="fa-solid fa-rotate-left"></i> Defaults</button></div>
          <div class="field"><label>Phone (calls)</label><input class="input" name="phone" value="${esc(s.support.phone)}"><div class="err"></div></div>
          <div class="field"><label>Second phone, calls only (optional)</label><input class="input" name="phone2" value="${esc(s.support.phone2 || '')}" placeholder="Leave empty to hide"><div class="err"></div></div>
          <div class="field"><label>Email</label><input class="input" name="email" value="${esc(s.support.email)}"><div class="err"></div></div>
          <div class="field"><label>WhatsApp number (digits with country code)</label><input class="input mono" name="whatsapp" value="${esc(s.support.whatsapp)}" placeholder="2348012345678"><div class="err"></div></div>
          <div class="field"><label>Address</label><input class="input" name="address" value="${esc(s.support.address)}"><div class="err"></div></div>
          <div class="field"><label>Registered business (e.g. Softlife Technologies, BN 1234567)</label><input class="input" name="cac" value="${esc(s.support.cac || '')}" placeholder="Leave empty to hide"><div class="err"></div></div>
          ${[['waChannel', 'WhatsApp channel or community'], ['instagram', 'Instagram'], ['facebook', 'Facebook'], ['twitter', 'X (Twitter)'], ['tiktok', 'TikTok']].map(([k, l]) => `<div class="field"><label>${l} link</label><input class="input" name="${k}" value="${esc(s.support[k] || '')}" placeholder="https://…  (leave empty to hide)"><div class="err"></div></div>`).join('')}
          <button class="btn btn-primary btn-block" type="submit">Save contacts</button>
        </form>
        <div class="card pad">
          <div class="card-head"><h3><i class="fa-solid fa-qrcode" style="color:var(--brand)"></i> Website QR code</h3></div>
          <div style="display:flex;gap:1rem;align-items:center;flex-wrap:wrap">
            <img src="${qrSrc('/')}" alt="QR code to your website" width="120" height="120" style="border-radius:10px;border:1px solid var(--border);background:#fff;padding:6px">
            <div style="flex:1;min-width:180px"><p class="muted" style="font-size:.86rem;margin:0 0 .7rem">People scan it with their phone camera to open <b>${esc(location.host)}</b>. Print the poster for your shop, or download the code for flyers and WhatsApp.</p>
              <div style="display:flex;gap:.5rem;flex-wrap:wrap"><button type="button" class="btn btn-primary btn-sm" id="qrPoster"><i class="fa-solid fa-print"></i> Print poster</button><button type="button" class="btn btn-soft btn-sm" id="qrPosterEdit"><i class="fa-solid fa-pen"></i> Customise poster</button><a class="btn btn-ghost btn-sm" href="${qrSrc('/')}" download="mastervtu-qr.svg"><i class="fa-solid fa-download"></i> Download QR</a></div></div>
          </div>
        </div>
        <div class="card pad" id="seasonsCard"><div class="card-head"><h3>🎉 Celebrations</h3></div><p class="faint" style="font-size:.85rem">Loading…</p></div>
        <div class="card pad" id="reviewsCard"><div class="card-head"><h3><i class="fa-solid fa-star" style="color:#F59E0B"></i> Customer reviews</h3></div><p class="faint" style="font-size:.85rem">Loading…</p></div>
        <div class="card pad" id="tgCard"><div class="card-head"><h3><i class="fa-brands fa-telegram" style="color:#229ED9"></i> Telegram alerts</h3></div><p class="faint" style="font-size:.85rem">Loading…</p></div>
        <form class="card pad" id="alForm" novalidate>
          <div class="card-head"><h3><i class="fa-solid fa-bell" style="color:var(--brand)"></i> Alerts & emails</h3></div>
          <div class="field"><label>Warn me when the ${esc(info.provider)} balance is below (₦, 0 = off)</label><input class="input mono" name="lowBalance" data-digits maxlength="8" inputmode="numeric" value="${s.alerts.lowBalance}"><div class="hint">You get an email, at most every 6 hours while it stays low, so orders don’t start failing.</div><div class="err"></div></div>
          <label class="check"><input type="checkbox" name="dailyReport" ${s.alerts.dailyReport ? 'checked' : ''}> Email me a daily summary each morning (yesterday’s sales, profit, problems)</label>
          <label class="check"><input type="checkbox" name="receipts" ${s.alerts.receipts ? 'checked' : ''}> Email customers a receipt after purchases and top-ups (they can turn it off)</label>
          <div class="label" style="margin-top:1rem">Price protection (every supplier: ClubKonnect, Pairgate, Husmodata, AirtimeNigeria…)</div>
          <div class="row2">
            <div class="field"><select class="select input" name="priceGuard"><option value="raise" ${s.alerts.priceGuard === 'raise' ? 'selected' : ''}>Raise prices that would lose money</option><option value="alert" ${s.alerts.priceGuard === 'alert' ? 'selected' : ''}>Only email me</option><option value="off" ${s.alerts.priceGuard === 'off' ? 'selected' : ''}>Off</option></select></div>
            <div class="field"><input class="input mono" name="priceMinProfit" data-digits maxlength="4" inputmode="numeric" value="${s.alerts.priceMinProfit}" title="Minimum profit per data plan, exam PIN or cable package (₦)"><div class="hint">Minimum profit per order (₦)</div><div class="err"></div></div>
          </div>
          <p class="faint" style="font-size:.78rem;margin:-.4rem 0 .3rem">Checks every data plan, exam PIN, cable package and the Bulk SMS price against what it costs at the supplier that delivers it, each morning and after the suppliers’ price updates. A data plan found under cost is also re-priced at checkout before it can sell. Social Boost, virtual numbers and Buy accounts are always priced from the supplier’s live cost.${info.priceCheckAll ? ` Last all-supplier check ${esc(timeAgo(info.priceCheckAll.at))}: ${info.priceCheckAll.raised} raised${info.priceCheckAll.losing ? `, <b style="color:var(--danger)">${info.priceCheckAll.losing} below cost</b>` : ''}.` : ''}</p>
          <p class="faint" style="font-size:.78rem;margin:0 0 .6rem">${info.priceCheck ? `Last check ${esc(timeAgo(info.priceCheck.at))}: ${info.priceCheck.checked} plans checked, ${info.priceCheck.raised} raised, ${info.priceCheck.hidden} hidden${info.priceCheck.losing ? `, <b style="color:var(--danger)">${info.priceCheck.losing} below cost</b>` : ''}.` : 'Not run yet. It runs every morning from 6am.'}</p>
          <label class="check"><input type="checkbox" name="winback" ${s.alerts.winback ? 'checked' : ''}> Remind customers who haven’t bought anything for a while</label>
          <label class="check" style="margin-left:1.7rem"><input type="checkbox" name="winbackApproval" ${s.alerts.winbackApproval ? 'checked' : ''}> Let me see and approve each reminder before it’s sent (in the <a href="#admin/reminders">Reminders</a> tab)</label>
          <div class="field" style="margin:-.2rem 0 .3rem 1.7rem"><div style="display:flex;align-items:center;gap:.5rem"><span class="faint" style="font-size:.85rem">after</span><input class="input mono" name="winbackDays" data-digits maxlength="2" inputmode="numeric" value="${s.alerts.winbackDays}" style="width:4.5rem"><span class="faint" style="font-size:.85rem">days without buying</span></div><div style="display:flex;align-items:center;gap:.5rem;margin-top:.5rem;flex-wrap:wrap"><span class="faint" style="font-size:.85rem">Signed up, never bought: on day</span><input class="input mono" name="newbieDays" maxlength="20" value="${esc((s.alerts.newbieDays || [3, 15, 25]).join(', '))}" style="width:8rem"><span class="faint" style="font-size:.85rem">after sign-up</span></div><div class="hint">Customers who bought before: one friendly email per quiet spell. Signed up but never bought: one on each of those days, showing their next step (set a PIN, fund the wallet, first purchase). Daytime only, with their wallet balance and your cheapest 1GB price. Customers can unsubscribe in one tap.${info.winback ? ` ${info.winback.sent30} sent in the last 30 days · ${info.winback.due} due now · ${info.winback.off} unsubscribed.` : ''}</div><div class="err"></div></div>
          <label class="check"><input type="checkbox" name="dailyNotice" ${s.alerts.dailyNotice !== false ? 'checked' : ''}> Send every customer one notification a day about the services, with today’s prices (9am)</label>
          <label class="check"><input type="checkbox" name="emailBackup" ${s.alerts.emailBackup ? 'checked' : ''}> Email me an encrypted backup of the whole database every night</label>
          ${info.backupPasswordSet ? '' : '<p class="faint" style="font-size:.78rem;margin:-.3rem 0 .6rem;color:var(--danger)">BACKUP_PASSWORD isn’t set on the server yet, so backups can’t be sent.</p>'}
          <button class="btn btn-primary btn-block" type="submit">Save alert settings</button>
          <div style="display:flex;gap:.5rem;flex-wrap:wrap;margin-top:.7rem"><button type="button" class="btn btn-ghost btn-sm" data-test="balance"><i class="fa-solid fa-wallet"></i> Check balance now</button><button type="button" class="btn btn-ghost btn-sm" data-test="report"><i class="fa-solid fa-envelope"></i> Email me yesterday’s summary now</button><button type="button" class="btn btn-ghost btn-sm" data-test="prices"><i class="fa-solid fa-scale-balanced"></i> Check prices now</button><button type="button" class="btn btn-ghost btn-sm" data-test="backup"><i class="fa-solid fa-box-archive"></i> Email me a backup now</button><button type="button" class="btn btn-ghost btn-sm" data-go="admin/reminders"><i class="fa-solid fa-envelope-open-text"></i> Open reminders</button></div>
          ${info.mailLive ? '' : '<p class="faint" style="font-size:.78rem;margin-top:.6rem">Email is not set up, so these are only printed in the server log.</p>'}
        </form>
        ${goLiveCard(info.readiness)}
        <div class="card pad">
          <div class="card-head"><h3><i class="fa-solid fa-shield-halved" style="color:var(--brand)"></i> Security & system</h3></div>
          <div class="kv">
            <div><span>Email verification for new accounts</span><strong>${yes(info.requireEmailVerification)}</strong></div>
            <div><span>Email delivery</span><strong>${info.mailLive ? `<span class="pill success">${esc(info.mailProvider)}</span>` : '<span class="pill pending" title="Codes are shown on screen until email is set up">Not set up</span>'}</strong></div>
            <div><span>Admin auto-lock</span><strong>${info.adminSessionMinutes} min idle</strong></div>
            <div><span>Admin IP allow-list</span><strong>${info.adminIps.length ? esc(info.adminIps.join(', ')) : 'Any IP'}</strong></div>
            <div><span>Secure (HTTPS-only) cookies</span><strong>${yes(info.secureCookies)}</strong></div>
            <div><span>Customer sessions</span><strong>${info.sessionDays} days, auto-extended</strong></div>
            <div><span>Daily backups kept</span><strong>${info.backupKeep || 'Off'}</strong></div>
            <div><span>Payments</span><strong>${info.demoMode ? '<span class="pill pending">Demo (simulated)</span>' : '<span class="pill success">Active</span>'}</strong></div>
            <div><span>Paystack webhook</span><strong>${(w => !w ? '<span class="pill pending">Nothing received yet</span>' : w.badAt && (!w.okAt || w.badAt > w.okAt) ? '<span class="pill failed" title="Paystack’s signing secret doesn’t match PAYSTACK_WEBHOOK_SECRET on the server">Wrong secret · ' + esc(timeAgo(w.badAt)) + '</span>' : '<span class="pill success">Working · last ' + esc(timeAgo(w.okAt)) + '</span>')(info.paystackWebhook)}</strong></div>
            <div><span>VTU provider</span><strong>${esc(info.provider)}</strong></div>
          </div>
          <p class="faint" style="font-size:.78rem">These are set in the server’s <code>.env</code> file, so a stolen admin login can’t switch them off. See the README.</p>
        </div>
      </div>
    </div>`;
  $('#qrPoster').addEventListener('click', () => printQrPoster());
  $('#qrPosterEdit').addEventListener('click', posterEditor);
  telegramCard();
  reviewsCard();
  seasonsCard();
  const al = $('#alForm');
  al.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(al);
    const lowBalance = parseInt(al.elements.lowBalance.value || '0', 10);
    const priceMinProfit = parseInt(al.elements.priceMinProfit.value || '0', 10);
    if (!(priceMinProfit >= 1)) return fieldError(al, 'priceMinProfit', 'At least ₦1.');
    try { await api('/admin/settings', { method: 'PATCH', body: { alerts: { lowBalance, dailyReport: al.elements.dailyReport.checked, receipts: al.elements.receipts.checked, winback: al.elements.winback.checked, winbackApproval: al.elements.winbackApproval.checked, winbackDays: Number(al.elements.winbackDays.value) || 3, newbieDays: al.elements.newbieDays.value, dailyNotice: al.elements.dailyNotice.checked, priceGuard: al.elements.priceGuard.value, priceMinProfit, emailBackup: al.elements.emailBackup.checked } } }); toast('Alert settings saved.'); }
    catch (err) { if (String(err.field || '').includes('lowBalance')) fieldError(al, 'lowBalance', err.message); else toast(err.message, 'error'); }
  });
  al.addEventListener('click', async e => {
    const b = e.target.closest('[data-test]'); if (!b) return;
    setBusy(b, true, 'Working…');
    try {
      const r = await api('/admin/alerts/test', { method: 'POST', body: { what: b.dataset.test } });
      if (b.dataset.test === 'balance') {
        const x = r.result;
        toast(x.checked ? `${info.provider} balance: ${fmt2(x.balance)}${x.low ? ` (below your alert level; email ${r.mailLive ? 'sent to ' + r.to : 'printed in the server log'})` : ' (fine)'}` : `Couldn’t check the balance${x.error ? ': ' + x.error : ' with this provider.'}`, x.checked ? (x.low ? 'error' : 'success') : 'error');
      } else if (b.dataset.test === 'prices') {
        const x = r.result;
        toast(x.error || x.skipped || `Checked ${x.checked} plans: ${x.raised.length} raised, ${x.hidden.length} hidden${x.losing.length ? `, ${x.losing.length} below cost (email sent)` : ''}${x.costChanged ? `, ${x.costChanged} costs updated` : ''}.`, x.error || x.losing?.length ? 'error' : 'success');
        if (!x.error && !x.skipped) render();
      } else if (b.dataset.test === 'backup') {
        toast(r.result.sent ? `Encrypted backup ${r.mailLive ? 'emailed to ' + r.to : 'printed in the server log'}.` : `Backup not sent: ${r.result.reason}`, r.result.sent ? 'success' : 'error');
      } else toast(r.result.sent ? `Summary ${r.mailLive ? 'emailed to ' + r.to : 'printed in the server log'}.` : 'No owner email set (ADMIN_EMAIL).', r.result.sent ? 'success' : 'error');
    } catch (err) { toast(err.message, 'error'); }
    setBusy(b, false);
  });
  const fee = $('#feeForm');
  fee.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(fee);
    const fees = {};
    for (const [k] of feeFields) {
      const v = fee.elements[k].value.trim();
      if (v === '' || Number.isNaN(Number(v))) return fieldError(fee, k, 'Enter a number.');
      fees[k] = k === 'airtimeDiscount' ? Number(v) / 100 : Number(v);
    }
    const btn = fee.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/settings', { method: 'PATCH', body: { fees } }); await refreshConfig(); toast('Fees saved.'); }
    catch (err) { const k = String(err.field || '').replace('fees.', ''); if (fee.elements[k]) fieldError(fee, k, err.message); else toast(err.message, 'error'); }
    setBusy(btn, false);
  });
  const sup = $('#supForm');
  sup.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(sup);
    const support = Object.fromEntries(['phone', 'phone2', 'email', 'whatsapp', 'address', 'cac', 'waChannel', 'instagram', 'facebook', 'twitter', 'tiktok'].map(k => [k, sup.elements[k].value.trim()]));
    const btn = sup.querySelector('[type=submit]'); setBusy(btn, true, 'Saving…');
    try { await api('/admin/settings', { method: 'PATCH', body: { support } }); await refreshConfig(); $('#waFab').href = `https://wa.me/${encodeURIComponent(CFG.support.whatsapp)}`; toast('Contacts saved.'); }
    catch (err) { const k = String(err.field || '').replace('support.', ''); if (sup.elements[k]) fieldError(sup, k, err.message); else toast(err.message, 'error'); }
    setBusy(btn, false);
  });
  $$('[data-reset]', $('#adminBody')).forEach(b => b.addEventListener('click', async () => {
    const key = b.dataset.reset;
    if (!(await confirmDialog({ title: 'Restore defaults?', message: `The ${key === 'fees' ? 'fees and bonuses' : 'support contacts'} go back to the values in the server’s .env file.`, okText: 'Restore' }))) return;
    try { await api('/admin/settings/reset', { method: 'POST', body: { keys: [key] } }); await refreshConfig(); toast('Defaults restored.'); render(); }
    catch (err) { toast(err.message, 'error'); }
  }));
}
function goLiveCard(r) {
  if (!r) return '';
  const items = [...r.blockers.map(t => ['bad', 'fa-circle-xmark', t]), ...r.warnings.map(t => ['warn', 'fa-triangle-exclamation', t])];
  return `<div class="card pad"><div class="card-head"><h3><i class="fa-solid fa-rocket" style="color:var(--accent)"></i> Go-live checklist</h3>${items.length ? `<span class="pill ${r.blockers.length ? 'failed' : 'pending'}">${items.length} to fix</span>` : '<span class="pill success">Ready</span>'}</div>
    ${items.length ? `<ul class="golive">${items.map(([c, i, t]) => `<li class="${c}"><i class="fa-solid ${i}"></i><span>${esc(t)}</span></li>`).join('')}</ul>
      <p class="faint" style="font-size:.78rem;margin-top:.8rem">${r.blockers.length ? 'Red items stop the server starting in production (NODE_ENV=production). ' : ''}Fix these in the server’s .env file, then restart.</p>`
    : '<p class="muted" style="font-size:.88rem">No problems found. The store is configured for real customers.</p>'}</div>`;
}
/* ---------- Admins (owner approves who can use the admin panel) ---------- */
async function adminAdmins(isStale) {
  const d = await api('/admin/admins');
  if (isStale()) return;
  const owner = d.youAreOwner;
  $('#adminBody').innerHTML = `
    <div class="adm-grid">
      <div class="card pad">
        <div class="card-head"><h3>Who can use the admin panel</h3><span class="pill brand">${d.admins.length} admin${d.admins.length === 1 ? '' : 's'}</span></div>
        <div class="admin-list">${d.admins.map(a => `<div class="admin-item">
          ${avatarHTML(a)}
          <div class="ai-txt"><strong>${esc(a.name)} ${a.isOwner ? '<span class="pill owner">owner</span>' : ''} ${!a.emailVerified ? '<span class="pill pending">unverified</span>' : ''}</strong><small>${esc(a.email)}</small></div>
          ${owner && !a.isOwner ? `<button class="btn btn-danger-soft btn-sm" data-revoke="${esc(a.email)}">Remove</button>` : ''}</div>`).join('')}</div>
        ${d.invites.length ? `<div class="label" style="margin-top:1.2rem">Approved, waiting to sign up</div>
          <div class="admin-list">${d.invites.map(i => `<div class="admin-item"><span class="avatar" style="background:var(--surface-3);color:var(--text-2)"><i class="fa-solid fa-envelope"></i></span>
            <div class="ai-txt"><strong>${esc(i.email)}</strong><small>Approved ${esc(timeAgo(i.createdAt))}. Becomes admin when they sign up and verify this email.</small></div>
            ${owner ? `<button class="btn btn-ghost btn-sm" data-revoke="${esc(i.email)}">Cancel</button>` : ''}</div>`).join('')}</div>` : ''}
      </div>
      <div class="card pad">
        <div class="card-head"><h3><i class="fa-solid fa-crown" style="color:var(--warn)"></i> Approve a new admin</h3></div>
        ${owner ? `<p class="muted" style="font-size:.88rem;margin-bottom:1rem">Enter the email of someone you trust. If they already have an account, they become an admin now. If not, they become one when they sign up with this email and verify it.</p>
          <form id="invForm" novalidate><div class="field"><label>Email address</label><div class="input-wrap"><i class="fa-solid fa-envelope lead"></i><input class="input" name="email" type="email" placeholder="person@example.com"></div><div class="err"></div></div>
          <button class="btn btn-primary btn-block" type="submit"><i class="fa-solid fa-user-plus"></i> Approve as admin</button></form>
          <div class="notice" style="margin-top:1rem;word-break:normal"><strong>Admins can:</strong> manage customers, wallets, prices, services, settings and refunds. <strong>Only you (the owner) can:</strong> approve or remove admins. Nobody else can change your account.</div>`
        : `<div class="notice" style="word-break:normal"><i class="fa-solid fa-lock"></i> Only the store owner${d.ownerEmail ? ` (<strong>${esc(d.ownerEmail)}</strong>)` : ''} can approve or remove admins.</div>`}
      </div>
    </div>`;
  const form = $('#invForm');
  form?.addEventListener('submit', async e => {
    e.preventDefault(); clearErrors(form);
    const email = form.elements.email.value.trim().toLowerCase();
    if (!isEmail(email)) return fieldError(form, 'email', 'Enter a valid email address.');
    if (!(await confirmDialog({ title: `Approve ${email} as admin?`, message: 'They’ll get full control of customers, money, prices and settings. Only approve people you trust.', okText: 'Approve', danger: true }))) return;
    try {
      const r = await api('/admin/admins', { method: 'POST', body: { email } });
      toast(r.promoted ? `${r.name} is now an admin.` : `${email} approved. They’ll become admin when they sign up.`);
      render();
    } catch (err) { showFormError(form, err); }
  });
  $('#adminBody').addEventListener('click', async e => {
    const b = e.target.closest('[data-revoke]'); if (!b) return;
    const email = b.dataset.revoke;
    if (!(await confirmDialog({ title: `Remove admin access for ${email}?`, message: 'They’ll lose access to the admin panel immediately. Their customer account stays.', okText: 'Remove', danger: true }))) return;
    try { await api('/admin/admins/' + encodeURIComponent(email), { method: 'DELETE' }); toast('Admin access removed.'); render(); }
    catch (err) { toast(err.message, 'error'); }
  });
}
/* ---------- Audit log ---------- */
const AUDIT_LABELS = {
  'admin.unlock': ['Unlocked admin panel', 'success'], 'admin.unlock_failed': ['Failed admin unlock', 'failed'], 'admin.lock': ['Locked admin panel', 'neutral'],
  'settings.update': ['Changed settings', 'brand'], 'settings.reset': ['Restored default settings', 'brand'],
  'plan.create': ['Added plan', 'brand'], 'plan.update': ['Edited plan', 'brand'], 'plan.delete': ['Deleted plan', 'failed'], 'plan.bulk_price': ['Bulk price change', 'brand'], 'plan.reset_all': ['Reset all plans', 'failed'],
  'user.update': ['Edited customer', 'brand'], 'user.force_logout': ['Signed customer out', 'pending'], 'user.reset_pin': ['Reset customer PIN', 'pending'],
  'wallet.credit': ['Credited wallet', 'success'], 'wallet.debit': ['Debited wallet', 'pending'], 'transaction.refund': ['Refunded order', 'pending'],
  'admin.grant': ['Made admin', 'failed'], 'admin.invite': ['Approved admin email', 'failed'], 'admin.invite_cancel': ['Cancelled admin approval', 'neutral'], 'admin.revoke': ['Removed admin', 'pending'],
  'users.export': ['Exported customers', 'neutral'], 'transactions.export': ['Exported transactions', 'neutral'],
};
function auditDetails(d) {
  const parts = [];
  for (const [k, v] of Object.entries(d || {})) {
    if (Array.isArray(v) && v.length === 2) parts.push(`${k}: ${JSON.stringify(v[0])} → ${JSON.stringify(v[1])}`);
    else if (k === 'before' || k === 'after') continue;
    else parts.push(`${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`);
  }
  if (d?.after !== undefined) parts.push(`new value: ${JSON.stringify(d.after)}`);
  return parts.join(' · ');
}
async function adminAudit(isStale) {
  let entries = [], q = '';
  $('#adminBody').innerHTML = `<div class="filters"><div class="input-wrap"><i class="fa-solid fa-magnifying-glass lead"></i><input class="input" id="alQ" placeholder="Search admin, action or target"></div></div>
    <p class="faint" style="font-size:.82rem;margin:-.3rem 0 1rem"><i class="fa-solid fa-circle-info"></i> Every admin action is recorded here and can’t be edited or deleted from the panel.</p>
    <div class="card pad-sm"><div id="alList">${loadingView()}</div></div>`;
  const draw = () => {
    $('#alList').innerHTML = entries.length ? entries.map(e => {
      const [label, tone] = AUDIT_LABELS[e.action] || [e.action, 'neutral'];
      return `<div class="audit-row"><div class="al-when"><strong>${esc(timeAgo(e.createdAt))}</strong><small>${esc(fmtDate(e.createdAt))}</small></div>
        <div class="al-main"><div><span class="pill ${tone}">${esc(label)}</span> ${e.target ? `<strong>${esc(e.target)}</strong>` : ''}</div>
        <small>${esc(e.adminName || 'System')} · IP ${esc(e.ip || '—')}${Object.keys(e.details || {}).length ? ' · ' + esc(auditDetails(e.details)) : ''}</small></div></div>`;
    }).join('') : emptyState('fa-clipboard-list', 'Nothing yet', 'Admin actions will appear here.');
  };
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    try { const r = await api('/admin/audit?q=' + encodeURIComponent(q)); if (my !== seq || isStale()) return; entries = r.entries; draw(); }
    catch (err) { toast(err.message, 'error'); }
  };
  $('#alQ').addEventListener('input', debounce(e => { q = e.target.value.trim(); load(); }, 250));
  await load();
}
