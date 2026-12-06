// My Business (agents): report, CSV, selling prices and price list. See src/business.js.
import { Router } from 'express';
import { requireAuth } from '../security.js';
import { HttpError, toCSV, toNaira } from '../util.js';
import { canUseBusiness, businessReport, businessRows, getPrices, savePrices, priceList, nameCustomer } from '../business.js';

const router = Router();
router.use('/business', requireAuth, (req, _res, next) => {
  if (!canUseBusiness(req.user)) return next(new HttpError(403, 'My Business is for agents. Become an agent in Earn to unlock it.', { code: 'NOT_AGENT' }));
  next();
});

router.get('/business/report', (req, res) => res.json(businessReport(req.user, { days: req.query.days })));
router.get('/business/prices', (req, res) => res.json({ prices: getPrices(req.user) }));
router.put('/business/prices', (req, res) => res.json({ prices: savePrices(req.user, req.body || {}) }));
router.get('/business/price-list', (req, res) => res.json(priceList(req.user)));
router.put('/business/customer-name', (req, res) => res.json({ name: nameCustomer(req.user, req.body || {}) }));
router.get('/business/report.csv', (req, res) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
  const rows = businessRows(req.user, days);
  const head = ['Date', 'Reference', 'Service', 'Description', 'Customer', 'You paid (₦)', 'You charge (₦)', 'Profit (₦)'];
  const body = rows.map(r => [r.created_at, r.ref, r.service, r.title, r.recipient?.number || '', toNaira(r.paidKobo), toNaira(r.sellKobo), toNaira(r.profitKobo)]);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="my-business-${days}-days-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send(toCSV([head, ...body]));
});

export default router;
