// Admin audit trail: who did what, to what, from where, and when.
import { run } from './db.js';
import { newId, now } from './util.js';

const SECRET_KEYS = /pass|pin|code|token|secret/i;

export function audit(req, action, target = null, details = {}) {
  const clean = Object.fromEntries(Object.entries(details || {}).filter(([k]) => !SECRET_KEYS.test(k)));
  run('INSERT INTO audit_log (id, admin_id, admin_name, action, target, details, ip, created_at) VALUES (?,?,?,?,?,?,?,?)',
    newId('a'), req.user?.id ?? null, req.user?.name ?? null, action, target, JSON.stringify(clean), req.ip ?? null, now());
}
