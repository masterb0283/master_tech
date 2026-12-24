// Price alerts for data plans (see src/priceAlerts.js).
import { Router } from 'express';
import { requireAuth, rateLimit } from '../security.js';
import { listAlerts, createAlert, deleteAlert, ALERTS_MAX } from '../priceAlerts.js';

const router = Router();
const limit = rateLimit({ name: 'price-alerts', windowMs: 60_000, max: 20 });

router.get('/price-alerts', requireAuth, (req, res) => res.json({ alerts: listAlerts(req.user), max: ALERTS_MAX }));
router.post('/price-alerts', requireAuth, limit, (req, res) => {
  createAlert(req.user, { planId: req.body?.planId, target: req.body?.target });
  res.json({ alerts: listAlerts(req.user) });
});
router.delete('/price-alerts/:id', requireAuth, (req, res) => { deleteAlert(req.user, req.params.id); res.json({ alerts: listAlerts(req.user) }); });

export default router;
