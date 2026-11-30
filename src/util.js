import crypto from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message, { code, field, extra } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.field = field;
    this.extra = extra;
  }
}
export const bad = (message, field) => new HttpError(400, message, { field, code: 'VALIDATION' });

/**
 * Thrown by VTU providers. `definite: true` means the provider REJECTED the order (nothing was delivered),
 * so the customer can be refunded. `definite: false` (timeouts, network errors, provider 5xx) means the result
 * is unknown: the order stays pending until it is confirmed, because the provider may have delivered.
 */
export class ProviderError extends Error {
  constructor(message, { definite = true } = {}) { super(message); this.definite = definite; }
}

export const toKobo = naira => Math.round(Number(naira) * 100);
export const toNaira = kobo => Math.round(kobo) / 100;
export const now = () => new Date().toISOString();
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export const newId = prefix => prefix + '_' + crypto.randomBytes(9).toString('base64url');
export const newRef = () => 'MT' + Date.now().toString().slice(-10) + crypto.randomInt(100_000, 1_000_000);
export const randomDigits = n => Array.from({ length: n }, () => crypto.randomInt(0, 10)).join('');

export const isEmail = v => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v) && v.length <= 160;
export const isPhone = v => /^0[789][01]\d{8}$/.test(v);
/** Accepts 08031234567, 0803 123 4567, 0803-123-4567, +2348031234567 or 2348031234567 → 08031234567. */
export function normalizePhone(v) {
  let d = String(v ?? '').trim().replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (/^234[789][01]\d{8}$/.test(d)) d = '0' + d.slice(3);
  return d;
}
export const cleanName = v => String(v ?? '').trim().replace(/\s+/g, ' ');
export const maskPhone = p => (p && p.length === 11 ? p.slice(0, 4) + '•••' + p.slice(-4) : p || '');
export const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';

/** Parse a whole-naira amount from user input. Returns integer naira or NaN. */
export function parseAmount(v) {
  const s = String(v ?? '').trim();
  return /^\d{1,9}$/.test(s) ? Number(s) : NaN;
}

export function pseudoPick(seed, arr) {
  let h = 0;
  for (const c of String(seed)) h = (h * 33 + c.charCodeAt(0)) >>> 0;
  return arr[h % arr.length];
}

/** CSV with protection against spreadsheet formula injection. */
export function toCSV(rows) {
  return '﻿' + rows.map(r => r.map(c => {
    let s = String(c ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n');
}

export const likeEscape = s => String(s).replace(/[\\%_]/g, m => '\\' + m);
