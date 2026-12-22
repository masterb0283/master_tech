// Social Boost pages: the services the customer can order, and their boost orders with delivery status.
// Ordering itself goes through POST /purchase { service: 'boost' } (PIN check, wallet hold, refunds).
import { Router } from 'express';
import config from '../config.js';
import { all } from '../db.js';
import { requireAuth, rateLimit } from '../security.js';
import { boostReady, publicBoost, publicBoostOrder, boostMinChargeKobo } from '../boost.js';

export const boostRoutes = Router();
boostRoutes.use('/boost', requireAuth);
boostRoutes.get('/boost', rateLimit({ name: 'boostList', windowMs: 60_000, max: 30 }), async (req, res) => {
  const ready = boostReady() && config.services.boost !== false;
  res.json({
    ready, platforms: ready ? await publicBoost() : [], minCharge: boostMinChargeKobo() / 100,
    orders: all(`SELECT b.*, t.total_kobo FROM boost_orders b JOIN transactions t ON t.ref = b.ref WHERE b.user_id = ? AND t.status <> 'failed' ORDER BY b.created_at DESC LIMIT 20`, req.user.id).map(publicBoostOrder),
  });
});
