import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import config from './config.js';
import { DEFAULT_PLANS } from './catalog.js';
import { newId } from './util.js';

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });

export const db = new DatabaseSync(config.dbFile);
db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  email            TEXT NOT NULL UNIQUE,
  phone            TEXT NOT NULL UNIQUE,
  pass_hash        TEXT NOT NULL,
  pin_hash         TEXT,
  pin_attempts     INTEGER NOT NULL DEFAULT 0,
  pin_locked_until TEXT,
  wallet_kobo      INTEGER NOT NULL DEFAULT 0 CHECK (wallet_kobo >= 0),
  role             TEXT NOT NULL DEFAULT 'user',
  status           TEXT NOT NULL DEFAULT 'active',
  referral_code    TEXT NOT NULL UNIQUE,
  referred_by      TEXT REFERENCES users(id),
  account_number   TEXT NOT NULL UNIQUE,
  created_at       TEXT NOT NULL,
  last_login       TEXT
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS plans (
  id         TEXT PRIMARY KEY,
  network    TEXT NOT NULL,
  type       TEXT NOT NULL,
  size       TEXT NOT NULL,
  price_kobo INTEGER NOT NULL CHECK (price_kobo > 0),
  validity   TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS transactions (
  id                  TEXT PRIMARY KEY,
  ref                 TEXT NOT NULL UNIQUE,
  user_id             TEXT NOT NULL REFERENCES users(id),
  service             TEXT NOT NULL,
  title               TEXT NOT NULL,
  amount_kobo         INTEGER NOT NULL,
  fee_kobo            INTEGER NOT NULL DEFAULT 0,
  total_kobo          INTEGER NOT NULL,
  direction           TEXT NOT NULL CHECK (direction IN ('credit','debit')),
  status              TEXT NOT NULL,
  fields              TEXT NOT NULL DEFAULT '[]',
  secret              TEXT,
  again               TEXT,
  balance_before_kobo INTEGER NOT NULL,
  balance_after_kobo  INTEGER NOT NULL,
  provider_ref        TEXT UNIQUE,
  created_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_txn_user ON transactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_txn_created ON transactions(created_at DESC);
CREATE TABLE IF NOT EXISTS beneficiaries (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  number     TEXT NOT NULL,
  network    TEXT,
  provider   TEXT,
  extra      TEXT,
  label      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (user_id, kind, number, provider)
);
-- One-time codes: email verification and admin sign-in (stored hashed, never in plain text).
CREATE TABLE IF NOT EXISTS codes (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL,
  code_hash  TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  used       INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_codes_user ON codes(user_id, purpose, created_at DESC);
-- Store settings edited from the admin panel (fees, services on/off, prices, contacts…).
CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT
);
-- Every admin action, for accountability.
CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  admin_id   TEXT,
  admin_name TEXT,
  action     TEXT NOT NULL,
  target     TEXT,
  details    TEXT NOT NULL DEFAULT '{}',
  ip         TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
-- Airtime-to-cash: customers send airtime to the store's SIM and are paid to their wallet or bank account
-- after an admin confirms the airtime arrived. status: pending → (approved →) paid, or rejected / cancelled.
CREATE TABLE IF NOT EXISTS airtime_sales (
  id             TEXT PRIMARY KEY,
  ref            TEXT NOT NULL UNIQUE,
  user_id        TEXT NOT NULL REFERENCES users(id),
  network        TEXT NOT NULL,
  sender_phone   TEXT NOT NULL,
  receiver_phone TEXT NOT NULL,
  amount_kobo    INTEGER NOT NULL CHECK (amount_kobo > 0),
  rate           REAL NOT NULL,
  payout_kobo    INTEGER NOT NULL CHECK (payout_kobo >= 0),
  received_kobo  INTEGER,
  method         TEXT NOT NULL CHECK (method IN ('wallet','bank')),
  bank_name      TEXT,
  account_number TEXT,
  account_name   TEXT,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','paid','rejected','cancelled')),
  note           TEXT,
  payout_ref     TEXT,
  txn_id         TEXT,
  reviewed_by    TEXT,
  reviewed_at    TEXT,
  paid_at        TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sales_status ON airtime_sales(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sales_user ON airtime_sales(user_id, created_at DESC);
-- Emails the owner has approved as admins before they sign up.
CREATE TABLE IF NOT EXISTS admin_invites (
  email      TEXT PRIMARY KEY,
  invited_by TEXT,
  created_at TEXT NOT NULL
);
`);

/* ---------------- Migrations for databases created by earlier versions ---------------- */
function addColumn(table, column, definition, afterAdd) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (cols.includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  afterAdd?.();
}
// Accounts that existed before email verification was introduced count as verified.
addColumn('users', 'email_verified_at', 'TEXT', () => db.exec('UPDATE users SET email_verified_at = created_at'));
addColumn('users', 'bonus_paid', 'INTEGER NOT NULL DEFAULT 0', () => db.exec('UPDATE users SET bonus_paid = 1'));
addColumn('users', 'id_checked_at', 'TEXT'); // the owner checked this customer's ID: normal money-out limits (src/idLimits.js)
// Referral bonus for this user's referrer: now paid after the user's first purchases. Accounts verified under the old
// rule (bonus paid at verification) are marked as already paid, so no referrer is paid twice.
addColumn('users', 'ref_bonus_paid', 'INTEGER NOT NULL DEFAULT 0', () => db.exec('UPDATE users SET ref_bonus_paid = bonus_paid'));
addColumn('sessions', 'admin_until', 'TEXT');
addColumn('sessions', 'ip', 'TEXT');
addColumn('sessions', 'user_agent', 'TEXT');
// Airtime to cash: the name the SIM is registered to, and the admin's check of it.
addColumn('airtime_sales', 'sim_name', 'TEXT');
addColumn('airtime_sales', 'sim_check', `TEXT NOT NULL DEFAULT 'pending'`); // pending | matched | mismatch
addColumn('airtime_sales', 'sim_check_note', 'TEXT');
addColumn('airtime_sales', 'sim_checked_by', 'TEXT');
addColumn('airtime_sales', 'sim_checked_at', 'TEXT');
// Save & Earn: money locked for a period, paid back with a fixed profit when the period ends.
db.exec(`CREATE TABLE IF NOT EXISTS savings (
  id            TEXT PRIMARY KEY,
  ref           TEXT NOT NULL UNIQUE,
  user_id       TEXT NOT NULL REFERENCES users(id),
  amount_kobo   INTEGER NOT NULL CHECK (amount_kobo > 0),
  days          INTEGER NOT NULL CHECK (days > 0),
  rate          REAL NOT NULL CHECK (rate >= 0),
  interest_kobo INTEGER NOT NULL CHECK (interest_kobo >= 0),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paid','withdrawn')),
  payout_kobo   INTEGER,
  created_at    TEXT NOT NULL,
  matures_at    TEXT NOT NULL,
  closed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_savings_user ON savings(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_savings_due ON savings(status, matures_at);`);
// Rewards: cashback and referral commission collect in users.rewards_kobo until the customer moves them to the wallet.
// Agents (users.tier = 'agent') buy at lower prices instead of earning cashback.
addColumn('plans', 'provider_code', 'TEXT'); // the VTU provider's product code for this plan (e.g. ClubKonnect DataPlan)
addColumn('plans', 'cost_kobo', 'INTEGER'); // what the plan costs you at the provider (set by the provider sync)
addColumn('transactions', 'cost_kobo', 'INTEGER'); // what a purchase cost you at the VTU provider (for the Money report)
addColumn('plans', 'provider_name', 'TEXT');
// Second supplier (Pairgate) for data: the matching Pairgate plan and what it costs there (set by the Pairgate sync).
addColumn('plans', 'pg_plan_id', 'TEXT');
addColumn('plans', 'pg_cost_kobo', 'INTEGER');
addColumn('plans', 'pg_name', 'TEXT');
addColumn('plans', 'ck_cost_kobo', 'INTEGER'); // ClubKonnect's cost for a Pairgate plan (the backup), so a fallback never sells at a loss
addColumn('plans', 'price_manual', 'INTEGER'); // 1 = the admin set this price; the Pairgate sync keeps it (only raising it if it would lose money)
addColumn('plans', 'hidden_by_pg', 'INTEGER'); // 1 = hidden because Pairgate sells this network's data (shown again if Pairgate is switched off)
// Dedicated bank account (Paystack DVA) for wallet funding by transfer.
addColumn('users', 'dva_customer', 'TEXT');   // Paystack customer_code
addColumn('users', 'dva_bank', 'TEXT');
addColumn('users', 'dva_number', 'TEXT');
addColumn('users', 'dva_name', 'TEXT');
addColumn('users', 'dva_status', 'TEXT');     // active | failed | needs_id
addColumn('users', 'dva_error', 'TEXT');
addColumn('users', 'dva_at', 'TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_dva_number ON users(dva_number) WHERE dva_number IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_dva_customer ON users(dva_customer);
CREATE TABLE IF NOT EXISTS dva_payments (
  reference   TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  amount_kobo INTEGER NOT NULL,
  fee_kobo    INTEGER NOT NULL,
  txn_id      TEXT,
  sender      TEXT,
  created_at  TEXT NOT NULL
);`);
// Third supplier (Husmodata): its matching plan, network id and cost (set by the Husmodata sync).
addColumn('plans', 'hm_plan_id', 'TEXT');
addColumn('plans', 'hm_network', 'INTEGER');
addColumn('plans', 'hm_cost_kobo', 'INTEGER');
addColumn('plans', 'hm_name', 'TEXT');
addColumn('plans', 'an_code', 'TEXT');         // AirtimeNigeria package_code linked to this plan
addColumn('plans', 'an_cost_kobo', 'INTEGER');
addColumn('plans', 'an_name', 'TEXT');
// Gsubz (serviceID + plan value) and Datagift (dataplan_id + network id) linked to this plan, with their costs.
addColumn('plans', 'gs_service', 'TEXT');
addColumn('plans', 'gs_plan', 'TEXT');
addColumn('plans', 'gs_cost_kobo', 'INTEGER');
addColumn('plans', 'gs_name', 'TEXT');
addColumn('plans', 'dg_plan_id', 'TEXT');
addColumn('plans', 'dg_network', 'INTEGER');
addColumn('plans', 'dg_cost_kobo', 'INTEGER');
addColumn('plans', 'va_plan_id', 'TEXT'); // VTUAgent's plan_id (linkSync.js)
addColumn('plans', 'va_cost_kobo', 'INTEGER');
addColumn('plans', 'va_name', 'TEXT');
addColumn('plans', 'paused_until', 'TEXT'); // every supplier kept refusing it: off sale until then (planPause.js)
addColumn('plans', 'dg_name', 'TEXT');
// AirtimeNigeria delivery reports (its API has no status lookup), by our order reference.
db.exec(`CREATE TABLE IF NOT EXISTS an_reports (ref TEXT PRIMARY KEY, state TEXT NOT NULL, message TEXT, an_ref TEXT, created_at TEXT NOT NULL)`);
// Which supplier handled each order (so a pending order is checked with the right one).
db.exec(`CREATE TABLE IF NOT EXISTS provider_orders (
  ref          TEXT PRIMARY KEY,
  provider     TEXT NOT NULL,
  provider_ref TEXT,
  created_at   TEXT NOT NULL
);`); // the provider's own name for the plan, e.g. "1GB - Monthly (SME Data)"
// Cable TV packages loaded from the VTU provider (replace the built-in list once synced).
db.exec(`CREATE TABLE IF NOT EXISTS cable_packages (
  provider   TEXT NOT NULL,
  name       TEXT NOT NULL,
  code       TEXT NOT NULL,
  cost_kobo  INTEGER NOT NULL,
  price_kobo INTEGER NOT NULL,
  sort       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, code)
)`);
addColumn('users', 'rewards_kobo', 'INTEGER NOT NULL DEFAULT 0 CHECK (rewards_kobo >= 0)');
addColumn('users', 'tier', `TEXT NOT NULL DEFAULT 'customer'`); // customer | agent
// The shop's own pictures (e.g. 'poster': the picture on the printable poster). Kept in the database so they survive redeploys.
db.exec(`CREATE TABLE IF NOT EXISTS site_images (
  key        TEXT PRIMARY KEY,
  mime       TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS avatars (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime       TEXT NOT NULL,
  data       BLOB NOT NULL,
  updated_at TEXT NOT NULL
)`);
addColumn('users', 'avatar_at', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS notifications (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL DEFAULT 'info',
  title      TEXT NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  link       TEXT,
  read_at    TEXT,
  created_at TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, created_at)');
db.exec(`CREATE TABLE IF NOT EXISTS page_views (
  id         INTEGER PRIMARY KEY,
  day        TEXT NOT NULL,
  path       TEXT NOT NULL,
  visitor    TEXT NOT NULL,
  referrer   TEXT,
  device     TEXT,
  signed_in  INTEGER NOT NULL DEFAULT 0,
  entry      INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_page_views_day ON page_views(day)');
db.exec(`CREATE TABLE IF NOT EXISTS api_keys (
  key_hash     TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id),
  prefix       TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id)');
db.exec(`CREATE TABLE IF NOT EXISTS api_orders (
  user_id    TEXT NOT NULL,
  request_id TEXT NOT NULL,
  txn_id     TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id, request_id)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS withdrawals (
  id             TEXT PRIMARY KEY,
  ref            TEXT NOT NULL UNIQUE,
  user_id        TEXT NOT NULL REFERENCES users(id),
  amount_kobo    INTEGER NOT NULL,
  fee_kobo       INTEGER NOT NULL DEFAULT 0,
  bank_code      TEXT,
  bank_name      TEXT NOT NULL,
  account_number TEXT NOT NULL,
  account_name   TEXT NOT NULL,
  name_match     INTEGER NOT NULL DEFAULT 0,
  status         TEXT NOT NULL CHECK (status IN ('pending','paid','rejected')),
  txn_id         TEXT NOT NULL,
  note           TEXT,
  paid_ref       TEXT,
  reviewed_by    TEXT,
  created_at     TEXT NOT NULL,
  reviewed_at    TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status, created_at)');
// Bulk SMS: sender names customers asked for, and each message sent (one per SMS order, keyed by the order ref).
db.exec(`CREATE TABLE IF NOT EXISTS sms_senders (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender      TEXT NOT NULL,
  purpose     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  note        TEXT,
  created_at  TEXT NOT NULL,
  decided_at  TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_sms_senders_user ON sms_senders(user_id, status)');
db.exec(`CREATE TABLE IF NOT EXISTS sms_messages (
  ref         TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sender      TEXT NOT NULL,
  numbers     TEXT NOT NULL,
  body        TEXT NOT NULL,
  pages       INTEGER NOT NULL,
  recipients  INTEGER NOT NULL,
  message_id  TEXT,
  created_at  TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_sms_messages_user ON sms_messages(user_id, created_at)');
addColumn('sms_messages', 'refunded_kobo', 'INTEGER NOT NULL DEFAULT 0'); // refund for numbers the gateway failed to send to
addColumn('sms_messages', 'settled_at', 'TEXT');  // delivery checked and any refund made: no more checks
addColumn('sms_messages', 'checked_at', 'TEXT');
addColumn('sms_messages', 'supplier', 'TEXT'); // termii | gsubz | bigisub | bulksmsnigeria | demo (old rows: empty)
addColumn('sms_messages', 'failed_count', 'INTEGER'); // Gsubz: how many numbers it couldn't send to (it doesn't say which)
addColumn('sms_messages', 'unsent', 'TEXT');   // JSON list of numbers a later batch surely failed to send (refunded by the checker)
// Bulk SMS phone groups, message templates and saved drafts (one table, told apart by kind).
db.exec(`CREATE TABLE IF NOT EXISTS sms_saved (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('group','template','draft')),
  name        TEXT NOT NULL,
  sender      TEXT,
  numbers     TEXT,
  body        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_sms_saved_user ON sms_saved(user_id, kind, updated_at)');
db.exec(`CREATE TABLE IF NOT EXISTS bulk_jobs (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service      TEXT NOT NULL,
  title        TEXT NOT NULL,
  spec         TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('queued','running','done')),
  total        INTEGER NOT NULL,
  done_count   INTEGER NOT NULL DEFAULT 0,
  ok_count     INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  finished_at  TEXT
)`);
db.exec(`CREATE TABLE IF NOT EXISTS bulk_items (
  job_id  TEXT NOT NULL REFERENCES bulk_jobs(id) ON DELETE CASCADE,
  idx     INTEGER NOT NULL,
  phone   TEXT NOT NULL,
  network TEXT,
  status  TEXT NOT NULL,
  ref     TEXT,
  message TEXT,
  PRIMARY KEY (job_id, idx)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS schedules (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  service     TEXT NOT NULL,
  payload     TEXT NOT NULL,
  title       TEXT NOT NULL,
  amount_kobo INTEGER NOT NULL,
  every       TEXT NOT NULL CHECK (every IN ('weekly','monthly')),
  next_run_at TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('active','paused','deleted')),
  failures    INTEGER NOT NULL DEFAULT 0,
  runs        INTEGER NOT NULL DEFAULT 0,
  last_run_at TEXT,
  last_result TEXT,
  created_at  TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(status, next_run_at)');
db.exec(`CREATE TABLE IF NOT EXISTS reviews (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  location   TEXT,
  text       TEXT NOT NULL,
  rating     INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS promos (
  code              TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('percent','fixed')),
  value             REAL NOT NULL,
  max_discount_kobo INTEGER,
  min_order_kobo    INTEGER NOT NULL DEFAULT 0,
  services          TEXT,
  max_uses          INTEGER,
  per_user          INTEGER,
  starts_at         TEXT,
  ends_at           TEXT,
  active            INTEGER NOT NULL DEFAULT 1,
  note              TEXT,
  created_at        TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS promo_uses (
  id            TEXT PRIMARY KEY,
  code          TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  txn_id        TEXT NOT NULL,
  discount_kobo INTEGER NOT NULL,
  created_at    TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_promo_uses_code ON promo_uses(code, user_id)');
// Today's Deals (see src/deals.js)
db.exec(`CREATE TABLE IF NOT EXISTS deals (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  service           TEXT NOT NULL,
  target            TEXT,
  plan_id           TEXT,
  kind              TEXT NOT NULL CHECK (kind IN ('percent','fixed')),
  value             REAL NOT NULL,
  max_discount_kobo INTEGER,
  starts_at         TEXT,
  ends_at           TEXT,
  max_uses          INTEGER,
  per_user          INTEGER,
  active            INTEGER NOT NULL DEFAULT 1,
  note              TEXT,
  notified_at       TEXT,
  created_at        TEXT NOT NULL
)`);
db.exec(`CREATE TABLE IF NOT EXISTS deal_uses (
  id            TEXT PRIMARY KEY,
  deal_id       TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  txn_id        TEXT NOT NULL,
  discount_kobo INTEGER NOT NULL,
  created_at    TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_deal_uses ON deal_uses(deal_id, user_id)');
db.exec(`CREATE TABLE IF NOT EXISTS passkeys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cred_id      TEXT NOT NULL UNIQUE,
  public_key   BLOB NOT NULL,
  counter      INTEGER NOT NULL DEFAULT 0,
  transports   TEXT,
  name         TEXT,
  created_at   TEXT NOT NULL,
  last_used_at TEXT
)`);
db.exec(`CREATE TABLE IF NOT EXISTS known_devices (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_hash TEXT NOT NULL,
  ua          TEXT,
  ip          TEXT,
  first_seen  TEXT NOT NULL,
  last_seen   TEXT NOT NULL,
  PRIMARY KEY (user_id, device_hash)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS push_subs (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL UNIQUE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  ua         TEXT,
  created_at TEXT NOT NULL
)`); // when the profile photo last changed (null = no photo)
addColumn('users', 'email_receipts', 'INTEGER NOT NULL DEFAULT 1'); // 0 = customer turned receipt emails off
db.exec(`CREATE TABLE IF NOT EXISTS tickets (
  id          TEXT PRIMARY KEY,
  ref         TEXT NOT NULL UNIQUE,
  user_id     TEXT NOT NULL REFERENCES users(id),
  txn_id      TEXT REFERENCES transactions(id),
  topic       TEXT NOT NULL,
  message     TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('open','answered','closed')),
  reply       TEXT,
  replied_by  TEXT,
  replied_at  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_user ON tickets(user_id, created_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status, created_at)');
addColumn('users', 'invest_terms_at', 'TEXT'); // when the customer accepted the Invest & Earn terms (null = not yet)
addColumn('users', 'invest_terms_version', 'TEXT');
addColumn('users', 'gift_locked_kobo', 'INTEGER NOT NULL DEFAULT 0 CHECK (gift_locked_kobo >= 0)'); // welcome gift waiting for referrals
db.exec(`CREATE TABLE IF NOT EXISTS rewards_ledger (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  kind        TEXT NOT NULL CHECK (kind IN ('cashback','commission','redeem','reversal','adjust')),
  amount_kobo INTEGER NOT NULL,
  txn_id      TEXT,
  note        TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (txn_id, user_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_rewards_user ON rewards_ledger(user_id, created_at DESC);`);
// Wallet funding through Paystack: one row per payment attempt. The wallet is credited once, after Paystack confirms.
db.exec(`CREATE TABLE IF NOT EXISTS payments (
  reference        TEXT PRIMARY KEY,
  user_id          TEXT NOT NULL REFERENCES users(id),
  amount_kobo      INTEGER NOT NULL CHECK (amount_kobo > 0),  -- credited to the wallet
  fee_kobo         INTEGER NOT NULL DEFAULT 0,               -- funding charge added on top
  total_kobo       INTEGER NOT NULL,                          -- what the customer pays Paystack
  status           TEXT NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized','success','failed','abandoned')),
  gateway_fee_kobo INTEGER,
  channel          TEXT,
  txn_id           TEXT,
  created_at       TEXT NOT NULL,
  paid_at          TEXT
);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(status, created_at);`);
// (Retired) emergency data: kept so older databases and their history still load; any money left is refunded on start-up.
addColumn('users', 'reserve_kobo', 'INTEGER NOT NULL DEFAULT 0 CHECK (reserve_kobo >= 0)');
db.exec(`CREATE TABLE IF NOT EXISTS data_reserves (
  user_id    TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  plan_id    TEXT NOT NULL,
  network    TEXT NOT NULL,
  phone      TEXT NOT NULL,
  label      TEXT NOT NULL,
  amount_kobo INTEGER NOT NULL CHECK (amount_kobo > 0),
  created_at TEXT NOT NULL
)`);
// Sign-ups waiting for their email code. No account exists until the code is entered; rows expire after an hour.
db.exec(`CREATE TABLE IF NOT EXISTS pending_signups (
  id              TEXT PRIMARY KEY,
  token_hash      TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  email           TEXT NOT NULL,
  phone           TEXT NOT NULL,
  pass_hash       TEXT NOT NULL,
  referrer_id     TEXT,
  code_hash       TEXT NOT NULL,
  code_expires_at TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  sends           TEXT NOT NULL DEFAULT '[]',
  expires_at      TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pending_email ON pending_signups(email);
CREATE INDEX IF NOT EXISTS idx_pending_phone ON pending_signups(phone);`);
// Sign-up codes can go by SMS instead of email: how this sign-up gets its code, and accounts proven by phone.
addColumn('pending_signups', 'via', "TEXT NOT NULL DEFAULT 'email'");
// A failed order: what the supplier said (admin only; the customer sees the plain reason in the 'Reason' field).
addColumn('transactions', 'fail_error', 'TEXT');
/* WhatsApp assistant (src/whatsapp.js): a linked WhatsApp number per customer, link codes, orders waiting for Confirm
   or the PIN, short chat state, and message ids already handled (Meta may deliver a webhook twice). */
db.exec(`CREATE TABLE IF NOT EXISTS wa_links (
  user_id TEXT PRIMARY KEY REFERENCES users(id), wa_id TEXT NOT NULL UNIQUE, linked_at TEXT NOT NULL,
  buy_on INTEGER NOT NULL DEFAULT 1, daily_limit_kobo INTEGER NOT NULL DEFAULT 500000, last_msg_at TEXT
);
CREATE TABLE IF NOT EXISTS wa_link_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wa_orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, wa_id TEXT NOT NULL, body TEXT NOT NULL, title TEXT NOT NULL, amount_kobo INTEGER NOT NULL,
  mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', ref TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wa_orders_user ON wa_orders (user_id, created_at);
CREATE TABLE IF NOT EXISTS wa_state (wa_id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wa_seen (msg_id TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS wa_tries (wa_id TEXT NOT NULL, at TEXT NOT NULL);
-- Request money: one customer asks another (or anyone with the link) to send money. Paying always needs the payer's PIN.
CREATE TABLE IF NOT EXISTS money_requests (id TEXT PRIMARY KEY, from_user TEXT NOT NULL REFERENCES users(id), to_user TEXT, link_token TEXT UNIQUE,
  amount_kobo INTEGER NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'open', paid_by TEXT, paid_ref TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, closed_at TEXT);
CREATE INDEX IF NOT EXISTS idx_mreq_to ON money_requests (to_user, status);
CREATE INDEX IF NOT EXISTS idx_mreq_from ON money_requests (from_user, created_at);
CREATE TABLE IF NOT EXISTS request_blocks (user_id TEXT NOT NULL, blocked_id TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (user_id, blocked_id));`);

// Send money by link (src/routes/transfer.js): the money is held ('held' transaction) until someone claims it once,
// or it goes back to the sender (cancelled, or not claimed within 7 days). Only the token's hash is stored.
db.exec(`CREATE TABLE IF NOT EXISTS cash_links (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL REFERENCES users(id),
  txn_id TEXT NOT NULL, amount_kobo INTEGER NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'open', claimed_by TEXT, via TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, closed_at TEXT);
CREATE INDEX IF NOT EXISTS idx_cash_user ON cash_links (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_cash_open ON cash_links (status, expires_at);`);

// Telegram customer bot (src/tgbot.js): one Telegram account per customer, linked with a one-time link from the app.
db.exec(`CREATE TABLE IF NOT EXISTS tg_links (user_id TEXT PRIMARY KEY REFERENCES users(id), tg_id TEXT UNIQUE NOT NULL, tg_name TEXT,
  linked_at TEXT NOT NULL, buy_on INTEGER NOT NULL DEFAULT 1, send_on INTEGER NOT NULL DEFAULT 1, alerts_on INTEGER NOT NULL DEFAULT 1, last_msg_at TEXT);
CREATE TABLE IF NOT EXISTS tg_link_tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tg_state (tg_id TEXT PRIMARY KEY, state TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tg_orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, tg_id TEXT NOT NULL, kind TEXT NOT NULL, body TEXT NOT NULL,
  title TEXT NOT NULL, amount_kobo INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'open', ref TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_tg_orders_user ON tg_orders (user_id, created_at);
CREATE TABLE IF NOT EXISTS tg_seen (update_id TEXT PRIMARY KEY, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tg_tries (tg_id TEXT NOT NULL, at TEXT NOT NULL);`);
addColumn('users', 'installed_at', 'TEXT'); // first time the customer opened the installed app (Get started step 1)
addColumn('password_resets', 'via', "TEXT NOT NULL DEFAULT 'email'"); // where the reset link went (email | sms)
addColumn('users', 'phone_verified_at', 'TEXT');
// Every sign-up SMS sent (they cost the shop money): per-number and per-day limits.
db.exec(`CREATE TABLE IF NOT EXISTS code_sms (phone TEXT NOT NULL, sent_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_code_sms ON code_sms(phone, sent_at);`);
addColumn('pending_signups', 'completed_at', 'TEXT'); // finished by tapping the link in the email
addColumn('pending_signups', 'completed_user_id', 'TEXT');
addColumn('users', 'email_reminders', 'INTEGER NOT NULL DEFAULT 1');
// Social Boost orders (Bigisub). status follows Bigisub; refunded_kobo = what went back to the wallet.
db.exec(`CREATE TABLE IF NOT EXISTS boost_orders (ref TEXT PRIMARY KEY, user_id TEXT NOT NULL, service_id INTEGER NOT NULL, service_name TEXT NOT NULL,
  platform TEXT NOT NULL, link TEXT NOT NULL, quantity INTEGER NOT NULL, order_id TEXT, status TEXT NOT NULL DEFAULT 'pending',
  refunded_kobo INTEGER NOT NULL DEFAULT 0, checked_at TEXT, created_at TEXT NOT NULL)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_boost_user ON boost_orders(user_id, created_at DESC)`);
addColumn('boost_orders', 'supplier', "TEXT NOT NULL DEFAULT 'bigisub'"); // bigisub | sizzle | demo
// Buy accounts orders (Sizzle): the email the details go to, and refunds for anything not delivered.
db.exec(`CREATE TABLE IF NOT EXISTS account_orders (ref TEXT PRIMARY KEY, user_id TEXT NOT NULL, service_id TEXT NOT NULL, service_name TEXT NOT NULL,
  grp TEXT, quantity INTEGER NOT NULL, email TEXT NOT NULL, instant INTEGER NOT NULL DEFAULT 1, order_id TEXT, status TEXT NOT NULL DEFAULT 'pending',
  refunded_kobo INTEGER NOT NULL DEFAULT 0, checked_at TEXT, created_at TEXT NOT NULL)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_account_orders_user ON account_orders(user_id, created_at DESC)`);
// Virtual numbers (Peyflex). status: waiting → received | cancelled | expired | failed.
db.exec(`CREATE TABLE IF NOT EXISTS otp_orders (ref TEXT PRIMARY KEY, user_id TEXT NOT NULL, service_id INTEGER NOT NULL, service_name TEXT NOT NULL,
  country_id INTEGER NOT NULL, country_name TEXT NOT NULL, flag TEXT, px_ref TEXT, number TEXT, code TEXT, sms TEXT, status TEXT NOT NULL DEFAULT 'waiting',
  expires_at TEXT NOT NULL, refunded_kobo INTEGER NOT NULL DEFAULT 0, checked_at TEXT, raw TEXT, created_at TEXT NOT NULL)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_otp_user ON otp_orders(user_id, created_at DESC)`);
addColumn('otp_orders', 'supplier', "TEXT NOT NULL DEFAULT 'peyflex'"); // who sold the number: peyflex | fivesim
addColumn('users', 'google_sub', 'TEXT'); // Google account id, once the customer has used "Continue with Google"
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_sub) WHERE google_sub IS NOT NULL`);
// A Google sign-in for a new customer, waiting for their phone number (the browser holds the token in a cookie).
db.exec(`CREATE TABLE IF NOT EXISTS google_pending (token_hash TEXT PRIMARY KEY, sub TEXT NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL, ref TEXT, expires_at TEXT NOT NULL)`);
addColumn('users', 'daily_notice', 'INTEGER NOT NULL DEFAULT 1'); // 0 = customer turned the daily service notification off // 0 = customer turned "haven't bought in a while" reminders off
addColumn('users', 'winback_at', 'TEXT');   // when the last reminder was sent
addColumn('users', 'unsub_token', 'TEXT');  // secret in the unsubscribe link
addColumn('users', 'biz_prices', 'TEXT'); // My Business: the agent's selling-price rules (JSON)
// Daily check-in points (see src/checkin.js)
addColumn('users', 'points', 'INTEGER NOT NULL DEFAULT 0 CHECK (points >= 0)');
addColumn('users', 'streak', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'last_checkin', 'TEXT'); // Nigeria date (YYYY-MM-DD) of the last check-in
// Withdrawals paid through Paystack Transfers (src/withdrawPay.js): sending | sent | otp | done, when, by whom, the last problem.
addColumn('withdrawals', 'payout_state', 'TEXT');
addColumn('withdrawals', 'payout_at', 'TEXT');
addColumn('withdrawals', 'payout_by', 'TEXT');
addColumn('withdrawals', 'payout_error', 'TEXT');
addColumn('withdrawals', 'transfer_code', 'TEXT');
// Agents' own stores (src/sites.js): an agent's branded site at <slug>.<your domain> (or their own domain), with
// their own prices. Customers who sign up there belong to that store (users.site_id); the store owner earns the
// difference between what the customer paid and the owner's own agent price (site_earnings, paid after a hold).
db.exec(`CREATE TABLE IF NOT EXISTS sites (
  id               TEXT PRIMARY KEY,
  owner_id         TEXT NOT NULL UNIQUE REFERENCES users(id),
  slug             TEXT NOT NULL UNIQUE,
  domain           TEXT UNIQUE,
  domain_status    TEXT NOT NULL DEFAULT 'none' CHECK (domain_status IN ('none','requested','waiting','active')),
  domain_target    TEXT,
  name             TEXT NOT NULL,
  tagline          TEXT,
  color            TEXT NOT NULL DEFAULT '#4F2BD9',
  logo_mime        TEXT,
  logo             BLOB,
  logo_at          TEXT,
  whatsapp         TEXT,
  email            TEXT,
  markups          TEXT NOT NULL DEFAULT '{}',
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','suspended','closed')),
  status_note      TEXT,
  setup_fee_kobo   INTEGER,
  monthly_fee_kobo INTEGER,
  paid_until       TEXT,
  limits           TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL,
  approved_at      TEXT,
  updated_at       TEXT
)`);
db.exec(`CREATE TABLE IF NOT EXISTS site_earnings (
  id          TEXT PRIMARY KEY,
  site_id     TEXT NOT NULL REFERENCES sites(id),
  owner_id    TEXT NOT NULL REFERENCES users(id),
  txn_id      TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('sale','clawback')),
  amount_kobo INTEGER NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('held','paid','reversed')),
  release_at  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  paid_at     TEXT,
  UNIQUE (txn_id, kind)
)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_site_earnings_due ON site_earnings(status, release_at)');
db.exec('CREATE INDEX IF NOT EXISTS idx_site_earnings_site ON site_earnings(site_id, created_at)');
addColumn('users', 'site_id', 'TEXT');
addColumn('pending_signups', 'site_id', 'TEXT');
addColumn('transactions', 'site_id', 'TEXT');
addColumn('transactions', 'site_cost_kobo', 'INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_users_site ON users(site_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_txn_site ON transactions(site_id, created_at)');
db.exec(`CREATE TABLE IF NOT EXISTS points_ledger (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('checkin','spend','return','adjust')),
  points     INTEGER NOT NULL,
  day        TEXT,
  txn_id     TEXT,
  created_at TEXT NOT NULL
)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_points_checkin_day ON points_ledger(user_id, day) WHERE kind = 'checkin'`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_points_txn ON points_ledger(txn_id, kind) WHERE txn_id IS NOT NULL`);

const cache = new Map();
const stmt = sql => {
  let s = cache.get(sql);
  if (!s) { s = db.prepare(sql); cache.set(sql, s); }
  return s;
};
export const get = (sql, ...params) => stmt(sql).get(...params);
export const all = (sql, ...params) => stmt(sql).all(...params);
export const run = (sql, ...params) => stmt(sql).run(...params);

/** Run fn inside a write transaction. fn must be synchronous. */
export function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw err;
  }
}

export function seedPlans({ replace = false } = {}) {
  tx(() => {
    if (replace) run('DELETE FROM plans');
    for (const [network, type, size, price, validity] of DEFAULT_PLANS) {
      run('INSERT INTO plans (id, network, type, size, price_kobo, validity, active) VALUES (?,?,?,?,?,?,1)',
        newId('p'), network, type, size, price * 100, validity);
    }
  });
}

if (get('SELECT COUNT(*) AS n FROM plans').n === 0) seedPlans();

/**
 * Snapshot of the whole database (accounts, wallets, history) into <db folder>/backups/, one file per day,
 * refreshed on every start-up and every 6 hours.
 * Keeps the newest BACKUP_KEEP files (default 7, 0 turns backups off). Safe while the app is running.
 */
export function backupDatabase() {
  if (!config.backupKeep) return null;
  const dir = path.join(path.dirname(config.dbFile), 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(config.dbFile, path.extname(config.dbFile));
  const file = path.join(dir, `${base}-${new Date().toISOString().slice(0, 10)}.db`);
  try {
    // Refresh today's snapshot each run (write to a temp file, then swap it in) so it is never stale.
    const temp = file + '.tmp';
    fs.rmSync(temp, { force: true });
    db.exec(`VACUUM INTO '${temp.replace(/'/g, "''")}'`);
    fs.renameSync(temp, file);
    const old = fs.readdirSync(dir).filter(f => f.startsWith(base + '-') && f.endsWith('.db')).sort().reverse().slice(config.backupKeep);
    for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
    return file;
  } catch (err) {
    console.error('[backup] failed:', err.message);
    return null;
  }
}
backupDatabase();
setInterval(backupDatabase, 6 * 3600_000).unref();

// The owner (ADMIN_EMAIL) is always an admin. Nobody else becomes admin automatically.
if (config.adminEmail) {
  run(`UPDATE users SET role = 'admin' WHERE email = ? AND role <> 'admin'`, config.adminEmail);
} else if (process.env.NODE_ENV !== 'test') {
  console.warn('[config] ADMIN_EMAIL is not set: no account can become the store owner. Set it in .env.');
}

// Gift by link (src/giftLinks.js). Created here because the pending-order checker reads it too.
run(`CREATE TABLE IF NOT EXISTS gift_links (
  id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id), txn_id TEXT NOT NULL,
  service TEXT NOT NULL, plan_id TEXT, network TEXT, amount_kobo INTEGER, label TEXT NOT NULL, message TEXT,
  status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
  claimed_at TEXT, claim_phone TEXT, claiming_at TEXT)`);
run('CREATE INDEX IF NOT EXISTS gift_links_user ON gift_links (user_id, created_at)');
run('CREATE INDEX IF NOT EXISTS gift_links_status ON gift_links (status, expires_at)');

// Why customers deleted their accounts (no personal details; user_id points at the wiped row).
run(`CREATE TABLE IF NOT EXISTS account_deletions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, detail TEXT, tier TEXT, created_at TEXT NOT NULL)`);

// Housekeeping: drop expired sessions and reset tokens on start-up.
run('DELETE FROM sessions WHERE expires_at < ?', new Date().toISOString());
run('DELETE FROM password_resets WHERE expires_at < ? OR used = 1', new Date().toISOString());
run('DELETE FROM codes WHERE expires_at < ? OR used = 1', new Date(Date.now() - 86400_000).toISOString());

// One-time price fix the owner asked for (23 Dec 2026): MTN 2.5GB 1-day at ₦750. Marked as an admin price, so the
// syncs keep it (they only raise it if the cheapest supplier's cost ever leaves less than the minimum profit).
if (!get(`SELECT 1 FROM settings WHERE key = 'fix:mtn-2.5gb-750'`)) {
  const at = new Date().toISOString();
  run(`UPDATE plans SET price_kobo = 75000, price_manual = 1 WHERE network = 'MTN' AND size = '2.5GB' AND validity = '1 day' AND active = 1
       AND COALESCE(cost_kobo, 0) < 75000`);
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('fix:mtn-2.5gb-750', ?, ?, 'owner request')`, at, at);
}

// Plan labels read wrongly from supplier names: "day Plan - 2 days" → "2 days", "Month Plan - 60 days" → "60 days";
// and the supplier's typo "Alwavs-on" → "Always-on". Safe to run every start (only touches those rows).
for (const p of all(`SELECT id, validity FROM plans WHERE validity LIKE '%Plan%day%'`)) {
  const d = [...String(p.validity).matchAll(/(\d+)\s*days?\b/gi)].pop();
  if (d) run('UPDATE plans SET validity = ? WHERE id = ?', `${+d[1]} day${+d[1] === 1 ? '' : 's'}`, p.id);
}
run(`UPDATE plans SET size = REPLACE(size, 'Alwavs', 'Always') WHERE size LIKE '%Alwavs%'`);

// Hot deals the owner asked for (23 Dec 2026): MTN 2.5GB 1 day for ₦726 and MTN 2.5GB 2 days for ₦729, for 7 days.
// A fixed amount off the plan's current price; the deal rules still never sell below the supplier's cost + ₦1.
if (!get(`SELECT 1 FROM settings WHERE key = 'seed:deals-mtn-2.5gb'`)) {
  const at = new Date().toISOString(), ends = '2026-12-30T22:59:00.000Z'; // 30 Dec, 11:59pm Nigeria time
  for (const [validity, target] of [['1 day', 726], ['2 days', 729]]) {
    const p = get(`SELECT * FROM plans WHERE network = 'MTN' AND size = '2.5GB' AND active = 1 AND (validity = ? OR validity LIKE ?) ORDER BY price_kobo LIMIT 1`,
      validity, `%${validity}`);
    if (!p || p.price_kobo <= target * 100 || ends <= at) continue;
    run(`INSERT INTO deals (id, title, service, target, plan_id, kind, value, starts_at, ends_at, max_uses, per_user, active, note, created_at)
         VALUES (?, ?, 'data', 'MTN', ?, 'fixed', ?, ?, ?, NULL, NULL, 1, 'Owner request', ?)`,
      newId('deal'), `MTN 2.5GB (${validity}) for ₦${target}`, p.id, (p.price_kobo - target * 100) / 100, at, ends, at);
  }
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('seed:deals-mtn-2.5gb', ?, ?, 'owner request')`, at, at);
}
// ₦50 off for 48 hours on Airtel, Glo and 9mobile (owner request, 1 Jan 2027), so the deals aren't only MTN. Per network
// up to 2 everyday plans (1GB+, 7 days or more, ₦1,000 to ₦6,000), best value per GB first, and only plans whose supplier
// cost is known and leaves at least ₦10 profit after the ₦50 (the deal rules also never go below cost + ₦1).
if (!get(`SELECT 1 FROM settings WHERE key = 'seed:deals-50-other-networks'`)) {
  const at = new Date().toISOString(), ends = new Date(Date.now() + 48 * 3600_000).toISOString();
  const gbOf = s => { const m = /([\d.]+)\s*(MB|GB|TB)/i.exec(String(s)); return m ? Number(m[1]) * ({ MB: 1 / 1024, GB: 1, TB: 1024 })[m[2].toUpperCase()] : 0; };
  const daysOf = v => { const m = /(\d+)\s*(day|week|month)/i.exec(String(v || '')); return !m ? 30 : /^w/i.test(m[2]) ? +m[1] * 7 : /^m/i.test(m[2]) ? +m[1] * 30 : +m[1]; };
  const special = /night|social|youtube|tiktok|whatsapp|instagram|facebook|router|mifi/i;
  for (const network of ['Airtel', 'Glo', '9mobile']) {
    const picks = [];
    const list = all(`SELECT * FROM plans WHERE network = ? AND active = 1 AND cost_kobo IS NOT NULL AND price_kobo - cost_kobo >= 6000
                      AND price_kobo BETWEEN 100000 AND 600000`, network)
      .filter(p => gbOf(p.size) >= 1 && daysOf(p.validity) >= 7 && !special.test(`${p.size} ${p.provider_name || ''} ${p.hm_name || ''} ${p.pg_name || ''}`))
      .sort((a, b) => a.price_kobo / gbOf(a.size) - b.price_kobo / gbOf(b.size));
    for (const p of list) { if (picks.length < 2 && !picks.some(x => x.size === p.size)) picks.push(p); }
    for (const p of picks) {
      run(`INSERT INTO deals (id, title, service, target, plan_id, kind, value, starts_at, ends_at, max_uses, per_user, active, note, created_at)
           VALUES (?, ?, 'data', ?, ?, 'fixed', 50, ?, ?, NULL, NULL, 1, 'Owner request: 48-hour ₦50 off', ?)`,
        newId('deal'), `${network} ${p.size} 48-hour deal`, network, p.id, at, ends, at);
    }
  }
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('seed:deals-50-other-networks', ?, ?, 'owner request')`, at, at);
}
// The 2-day plan costs more than ₦729 at the supplier, so its deal stops at cost + ₦1: don't promise ₦729 in the name.
run(`UPDATE deals SET title = 'MTN 2.5GB (2 days) deal' WHERE title = 'MTN 2.5GB (2 days) for ₦729'`);
// Below OPay (owner request, 1 Jan 2027): plans sold at or above the network's official price (what OPay charges) go
// ₦10 below it, or ₦5 below when that is all the profit allows. Only when the plan's real cost still leaves the
// minimum profit (PRICE_MIN_PROFIT); plans already cheaper than the official price are left alone. The new price is
// kept by the syncs (price_manual). Each plan's old price is saved in the setting, so the change can be undone.
if (!get(`SELECT 1 FROM settings WHERE key = 'seed:below-opay-2027-01'`)) {
  const at = new Date().toISOString(), minKobo = Math.round((Number(config.alerts?.priceMinProfit) || 10) * 100);
  const OFFICIAL = [
  ['p_IGh_dw58uMWo', 100], // MTN 110MB 1d Gifting
  ['p_KokfcwvTPCWD', 200], // MTN 230MB 1d Gifting
  ['p_qLsEa8FCsSQc', 750], // MTN 2.5GB 1d Gifting
  ['p_1RbgXY-2Uf6F', 900], // MTN 2.5GB 2d Gifting
  ['p_187t46huDnWy', 1000], // MTN 3.2GB 2d Gifting
  ['p_zeqabi0qyTI4', 500], // MTN 500MB 7d Gifting
  ['p_CdEqk6go9AaC', 1000], // MTN 1.5GB 7d Gifting
  ['p_1hlOpNTcl0Dq', 1500], // MTN 3.5GB 7d Gifting
  ['p_DWToEodrQZQ_', 2500], // MTN 6GB 7d Gifting
  ['p_gF1igDYpCNeO', 3500], // MTN 7GB 30d Gifting
  ['p_UPRFm4iSU4Rh', 40000], // MTN 150GB 60d Gifting
  ['p_jFibahU9uJjs', 500], // Glo 2GB 1d Gifting
  ['p_9_SBZGOYgPpS', 200], // 9mobile 250MB 1d Gifting
  ['p_FkJqJymdvnO7', 500], // Airtel 1GB 1d Gifting
  ['p_aw3-eatCHM_N', 30000], // Airtel 160GB 30d Gifting
  ['p_BRhiGVGFEHYY', 40000], // Airtel 210GB 30d Gifting
  ['p_wksi8ThyOEUL', 600], // MTN 1.5GB 2d Gifting
  ['p_PCp9a6XVfLBb', 750], // MTN 2GB 2d Gifting
  ['p_SMWIXLgT29MU', 1000], // MTN 1GB 30d Gifting
  ['p_JL9Q8XuNWobO', 1200], // MTN 5GB 2d Gifting
  ['p_3BPXfupJ2Wjt', 1500], // MTN 2GB 30d Gifting
  ['p_bKsClbd6cLMf', 1500], // MTN 1.8GB 30d Gifting
  ['p_JQGumUMn9vOL', 1800], // MTN 7GB 2d Gifting
  ['p_2FEOP6pd6_B8', 2000], // MTN 3GB 30d Gifting
  ['p_-gqOKjhqYn_4', 3000], // MTN 2.7GB 30d Gifting
  ['p_JSYU7vZwTRzN', 3000], // MTN 6.75GB 30d Gifting
  ['p_Fo_Kszf9-9Qw', 5000], // MTN 14.5GB 30d Gifting
  ['p_z51vbj3I60uJ', 10000], // MTN 34GB 30d Gifting
  ['p_AvL4V7Mkw5dH', 225000], // MTN 1.5TB 365d Gifting
  ['p_SszLYr-IS3Z7', 1200], // MTN 5GB 2d Awoof
  ['p_KCV0LN-K6lX9', 1500], // MTN 6.5GB 2d Awoof
  ['p_B2wQlzbegKFi', 1800], // MTN 8GB 2d Awoof
  ['p_NAy-OL6Z-is6', 600], // Glo 3.55GB 2d Gifting
  ['p_qaqBa4qKBkbm', 1000], // Glo 5.1GB 2d Gifting
  ['p_tYEp9uxpfTzE', 60000], // Glo 355GB 60d Gifting
  ['p_6RiCh_Bsmrwf', 200], // Glo 750MB 1d Awoof
  ['p_DA4pXp1BaSnN', 75], // Airtel 75MB 1d Gifting
  ['p_szKZk3q_TDYg', 100], // Airtel 110MB 1d Gifting
  ['p_WHLuk4pKVDvd', 500], // Airtel 500MB 7d Gifting
  ['p_K2Yq3el04tcQ', 800], // Airtel 1GB 7d Gifting
  ['p_GmEhYEPZuEXQ', 1500], // Airtel 2GB 30d Gifting
  ['p_YS0Dy1mx7pR5', 2000], // Airtel 3GB 30d Gifting
  ['p_LpALu39o7WCd', 1000], // 9mobile 2GB 30d Gifting
  ['p_5mCeo7akJf6l', 1200], // 9mobile 2.3GB 30d Gifting
  ['p_HPHFsaysdH8p', 1500], // 9mobile 3.4GB 7d Gifting
  ['p_5B_vAcfR3Zw4', 2500], // 9mobile 5.2GB 30d Gifting
  ['p_ZWo_TPV9o_vW', 3000], // 9mobile 6.2GB 30d Gifting
  ['p_WvQvlXrMAZnd', 4000], // 9mobile 8.4GB 30d Gifting
  ['p_WrjyJIv36CQq', 5000], // 9mobile 11.4GB 30d Gifting
  ['p_JHQq16Kg_-Ts', 350], // MTN 500MB 1d Gifting
  ['p_zFthIPdgYAI3', 1000], // MTN 3.2GB 2d Awoof
  ['p_b-iBDphIX9qB', 1500], // MTN 6.5GB 2d Gifting
  ['p_5_mz0JM1yby6', 1800], // MTN 7GB 2d Awoof
  ['p_GS1LU3d16wBC', 1800], // MTN 8GB 2d Gifting
  ['p_05TMmSSbQ1vS', 3000], // MTN 6.75GB 30d Awoof
  ['p_wb3NFL0r_h6S', 3500], // MTN 11GB 7d Awoof
  ['p_SVNTA8ANHoyu', 5000], // MTN 14.5GB 30d Awoof
  ['p_bLy5EdPxU9A6', 5500], // MTN 12.5GB 30d Gifting
  ['p_bNb-j9j_my-G', 75], // Airtel 75MB 1d Awoof
  ['p_YYRgWC8OueGl', 100], // Airtel 100MB 1d Gifting
  ['p_eHXVTT7koB8Q', 300], // Airtel 300MB 2d Gifting
  ['p_-YiEcz6R_kch', 1000], // Airtel 1.5GB 7d Awoof
  ['p_2tVwS2bOA-8J', 1500], // Airtel 3.5GB 7d Gifting
  ['p_ODFaiJj7b0rr', 1500], // Airtel 3.5GB 7d Awoof
  ['p_4UmsN1oJqAtz', 3000], // Airtel 10GB 7d Awoof
  ['p_TGcD8H1saDWk', 5000], // Airtel 13GB 30d Awoof
  ['p_0H_XIJo2PkVR', 5000], // Airtel 18GB 7d Awoof
  ['p_a7v834y-U5u-', 10000], // Airtel 35GB 30d Awoof
  ['p__ub3Fz7Unklg', 15000], // Airtel 60GB 30d Awoof
  ['p_8ipAnXFNedVt', 20000], // Airtel 100GB 30d Awoof
  ['p_Jd1DXfSRXCXV', 750], // 9mobile 1.5GB 30d Gifting
  ];
  const done = [], skipped = [];
  for (const [id, official] of OFFICIAL) {
    const p = get('SELECT id, network, size, validity, price_kobo, cost_kobo, active FROM plans WHERE id = ?', id);
    if (!p || !p.active || p.cost_kobo == null || p.price_kobo < official * 100) { skipped.push([id, !p ? 'gone' : !p.active ? 'hidden' : p.cost_kobo == null ? 'cost unknown' : 'already cheaper']); continue; }
    const target = [official - 10, official - 5].map(n => n * 100).find(k => k >= p.cost_kobo + minKobo);
    if (!target) { skipped.push([id, 'too little profit']); continue; }
    run('UPDATE plans SET price_kobo = ?, price_manual = 1 WHERE id = ?', target, id);
    done.push([id, p.price_kobo, target]);
  }
  console.log(`[prices] below OPay: ${done.length} plans lowered, ${skipped.length} left as they were.`);
  run(`INSERT INTO settings (key, value, updated_at, updated_by) VALUES ('seed:below-opay-2027-01', ?, ?, 'owner request')`, JSON.stringify({ at, done, skipped }), at);
}
