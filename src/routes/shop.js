// Game top-ups and gift cards: the lists (search), one game or brand with its products and required fields, and the
// free player-ID check. Buying goes through POST /purchase { service: 'games' | 'giftcards' } (PIN, wallet, refunds).
import { Router } from 'express';
import { requireAuth, rateLimit } from '../security.js';
import { HttpError } from '../util.js';
import { KINDS, shopOn, shopList, shopItem, publicItem, findProduct, requirementValues, validatePlayer } from '../shop.js';

export const shopRoutes = Router();
const kindOf = req => {
  const kind = req.params.kind;
  if (!KINDS[kind]) throw new HttpError(404, 'Not found.');
  if (!shopOn(kind)) throw new HttpError(503, `${KINDS[kind].label}s are not available right now.`, { code: 'SERVICE_OFF' });
  return kind;
};
const browse = rateLimit({ name: 'shopBrowse', windowMs: 60_000, max: 60 });
shopRoutes.get('/shop/:kind', requireAuth, browse, async (req, res) => {
  const kind = kindOf(req);
  res.json({ items: await shopList(kind, String(req.query.q || '').slice(0, 40)) });
});
shopRoutes.get('/shop/:kind/:id', requireAuth, browse, async (req, res) => {
  const kind = kindOf(req);
  res.json({ item: publicItem(await shopItem(kind, req.params.id)) });
});
// Gsubz allows 20 checks every 10 minutes for the whole shop: a few per customer.
shopRoutes.post('/shop/games/validate', requireAuth, rateLimit({ name: 'shopValidate', windowMs: 10 * 60_000, max: 6 }), async (req, res) => {
  req.params.kind = 'games'; kindOf(req);
  const { line, product } = await findProduct('games', req.body?.itemId, req.body?.productID);
  res.json(await validatePlayer(product.id, requirementValues(line, req.body?.fields || {})));
});
