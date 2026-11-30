import path from 'node:path';
import express from 'express';
import config from './src/config.js';
import { db, get } from './src/db.js';
import './src/settings.js'; // loads admin-saved settings over the .env defaults
import { securityHeaders, csrfGuard } from './src/security.js';
import { HttpError } from './src/util.js';
import publicRoutes from './src/routes/public.js';
import authRoutes from './src/routes/auth.js';
import accountRoutes from './src/routes/account.js';
import serviceRoutes from './src/routes/services.js';
import sellRoutes from './src/routes/sell.js';
import assistantRoutes from './src/routes/assistant.js';
import extrasRoutes from './src/routes/extras.js';
import webhookRoutes from './src/routes/webhooks.js';
import adminRoutes from './src/routes/admin.js';
import adminAuthRoutes from './src/routes/adminAuth.js';
import provider from './src/providers/index.js';
import { readinessChecks } from './src/readiness.js';
import { startPendingChecker } from './src/pending.js';
import { startPaymentReconciler } from './src/paystack.js';
import { startAlerts } from './src/alerts.js';
import supportRoutes from './src/routes/support.js';
import importDbRoutes from './src/routes/importDb.js';

export const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

app.use(securityHeaders);
app.use(express.json({ limit: '100kb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

/* ---------------- API ---------------- */
const api = express.Router();
api.use(csrfGuard);
api.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
api.use('/system/import-db', importDbRoutes); // one-time database move to a new server (off unless IMPORT_TOKEN is set)
api.use('/', publicRoutes);
api.use('/auth', authRoutes);
api.use('/webhooks', webhookRoutes);
api.use('/admin-auth', adminAuthRoutes); // unlock / lock the admin panel
api.use('/admin', adminRoutes);
api.use('/', assistantRoutes); // /assistant/chat              (visitors and customers)
api.use('/', sellRoutes);      // /sell-airtime                  (auth required)
api.use('/', extrasRoutes);    // /loan, /savings (Save & Earn)  (auth required)
api.use('/', supportRoutes);   // /support (help requests)      (auth required)
api.use('/', serviceRoutes);   // /verify/*, /purchase   (auth required)
api.use('/', accountRoutes);   // /me, /dashboard, /transactions, /referrals, /wallet (auth required)
api.use((_req, _res, next) => next(new HttpError(404, 'Not found.')));
app.use('/api', api);

/* ---------------- Frontend ---------------- */
const publicDir = path.join(config.root, 'public');
app.use(express.static(publicDir, {
  index: 'index.html',
  // Pages, scripts and styles are always revalidated (cheap 304s) so a new release is picked up at once;
  // icons can be cached for a day.
  setHeaders: (res, file) => res.set('Cache-Control', /\.(png|svg|ico|jpe?g|webp)$/.test(file) ? 'public, max-age=86400' : 'no-cache'),
}));
app.use((req, res, next) => (req.method === 'GET' ? res.sendFile(path.join(publicDir, 'index.html')) : next()));

/* ---------------- Errors ---------------- */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err.type === 'entity.parse.failed') err = new HttpError(400, 'Invalid JSON body.');
  if (err.type === 'entity.too.large') err = new HttpError(413, 'Request body too large.');
  if (err instanceof HttpError) {
    return res.status(err.status).json({ error: err.message, code: err.code, field: err.field, ...(err.extra || {}) });
  }
  // Two requests racing to create the same unique record (e.g. double-clicked sign-up).
  if (/UNIQUE constraint failed: users\.(email|phone)/.test(err?.message || '')) {
    const field = /email/.test(err.message) ? 'email' : 'phone';
    return res.status(409).json({ error: `This ${field === 'email' ? 'email' : 'number'} is already registered.`, field });
  }
  console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(config.root, 'server.js')) {
  const { blockers, warnings } = readinessChecks();
  for (const w of warnings) console.warn(`  [warning] ${w}`);
  if (blockers.length) {
    for (const b of blockers) console.error(`  [blocker] ${b}`);
    if (config.isProd) {
      console.error('\n  Refusing to start in production until the blockers above are fixed.\n');
      process.exit(1);
    }
  }
  startPendingChecker(); // finishes orders the provider confirms late
  startPaymentReconciler(); // confirms Paystack payments whose customer never came back to the site
  startAlerts(); // low provider balance alert + daily summary email to the owner
  const server = app.listen(config.port, () => {
    console.log(`\n  ${config.brand} is running → ${config.publicUrl}`);
    console.log(`  Mode: ${config.isProd ? 'production' : 'development'} · Demo: ${config.demoMode ? 'on' : 'off'} · VTU provider: ${provider.name}`);
    console.log(`  Database: ${config.dbFile} · ${get('SELECT COUNT(*) AS n FROM users').n} saved account(s)\n`);
  });
  // Close the database cleanly on Ctrl+C / platform shutdown so every write is flushed to disk.
  let closing = false;
  const shutdown = sig => {
    if (closing) return; closing = true;
    console.log(`\n  ${sig} received, saving data and shutting down…`);
    server.close();
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close(); } catch { /* already closed */ }
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
