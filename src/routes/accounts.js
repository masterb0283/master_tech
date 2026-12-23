// Buy accounts pages: the listings (grouped: Instagram, Facebook, Outlook…) and the customer's orders.
// Buying goes through POST /purchase { service: 'accounts' } (PIN check, wallet hold, refunds).
import { Router } from 'express';
import config from '../config.js';
import { all } from '../db.js';
import { requireAuth, rateLimit } from '../security.js';
import { accountsReady, publicAccounts, publicAccountOrder } from '../accounts.js';

export const buyAccountRoutes = Router();
buyAccountRoutes.use('/accounts', requireAuth);
buyAccountRoutes.get('/accounts', rateLimit({ name: 'accountsList', windowMs: 60_000, max: 30 }), async (req, res) => {
  const ready = accountsReady() && config.services.accounts !== false;
  res.json({
    ready, groups: ready ? await publicAccounts() : [], email: req.user.email || '',
    orders: all(`SELECT a.*, t.total_kobo FROM account_orders a JOIN transactions t ON t.ref = a.ref WHERE a.user_id = ? AND t.status <> 'failed' ORDER BY a.created_at DESC LIMIT 20`, req.user.id).map(publicAccountOrder),
  });
});
