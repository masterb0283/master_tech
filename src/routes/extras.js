// Customer routes: loan eligibility and Save & Earn.
import { Router } from 'express';
import { all, get } from '../db.js';
import { rewardsSummary, publicRewardsConfig, redeemRewards, upgradeToAgent } from '../rewards.js';
import { requireAuth, requireVerified, rateLimit } from '../security.js';
import { checkPin, agentExamples } from './services.js';
import { getUser, publicUser } from '../ledger.js';
import { INVEST_TERMS_VERSION, investTermsAccepted, acceptInvestTerms, loanStatus, publicSavingsConfig, publicSaving, savingsSummary, checkSavingInput, createSaving, payMaturedSavings, withdrawSaving } from '../extras.js';
import { HttpError, parseAmount } from '../util.js';

const router = Router();
router.use(['/loan', '/savings', '/rewards', '/agent'], requireAuth);
const savingsLimit = rateLimit({ name: 'savings', windowMs: 15 * 60_000, max: 30 });

// Customers only learn whether they qualify; the rules and amounts stay private (admins see them in Customers).
router.get('/loan', (req, res) => res.json({ loan: { eligible: loanStatus(req.user.id).eligible } }));

const savingsPayload = userId => ({
  settings: publicSavingsConfig(),
  termsAccepted: investTermsAccepted(userId), termsVersion: INVEST_TERMS_VERSION,
  summary: savingsSummary(userId),
  savings: all('SELECT * FROM savings WHERE user_id = ? ORDER BY created_at DESC LIMIT 50', userId).map(publicSaving),
});

router.get('/savings', (req, res) => {
  payMaturedSavings(req.user.id); // pay anything that has just matured before showing the list
  res.json({ ...savingsPayload(req.user.id), user: publicUser(getUser(req.user.id)) });
});

/** Accept the Invest & Earn terms (needed once, and again if the terms change). */
router.post('/savings/terms', savingsLimit, requireVerified, (req, res) => {
  if (req.body?.agree !== true) throw new HttpError(400, 'Tick the box to accept the terms.', { field: 'agree', code: 'VALIDATION' });
  acceptInvestTerms(req.user.id);
  res.json(savingsPayload(req.user.id));
});

/** Start a plan: { amount, days, pin }. */
router.post('/savings', savingsLimit, requireVerified, async (req, res) => {
  if (!investTermsAccepted(req.user.id)) throw new HttpError(409, 'Please read and accept the Invest & Earn terms first.', { code: 'TERMS_REQUIRED' });
  const b = req.body || {};
  const amount = parseAmount(b.amount);
  const days = parseInt(b.days, 10);
  // Validate before asking for the PIN, so a typo doesn't use up a PIN attempt.
  checkSavingInput(amount, days);
  await checkPin(req.user, b.pin);
  const s = createSaving(req.user, { amountNaira: amount, days });
  res.status(201).json({ saving: publicSaving(s), ...savingsPayload(req.user.id), user: publicUser(getUser(req.user.id)) });
});

/* ---------------- Earn: rewards and agent accounts ---------------- */
router.get('/rewards', (req, res) => res.json({
  rewards: rewardsSummary(req.user.id), settings: publicRewardsConfig(), agentExamples: (() => { try { return agentExamples(); } catch { return []; } })(),
  referralCode: req.user.referral_code,
  referred: get('SELECT COUNT(*) AS n FROM users WHERE referred_by = ?', req.user.id).n,
}));

/** Move the rewards balance to the wallet (it's the customer's own money moving between their balances). */
router.post('/rewards/redeem', savingsLimit, requireVerified, (req, res) => {
  const amount = redeemRewards(req.user);
  res.json({ amount, rewards: rewardsSummary(req.user.id), user: publicUser(getUser(req.user.id)) });
});

/** Become an agent: { pin }. Pays the one-off fee from the wallet. */
router.post('/agent/upgrade', savingsLimit, requireVerified, async (req, res) => {
  await checkPin(req.user, req.body?.pin);
  const u = upgradeToAgent(req.user);
  res.json({ user: publicUser(u), rewards: rewardsSummary(u.id) });
});

/** Withdraw early (no profit): { pin }. */
router.post('/savings/:id/withdraw', savingsLimit, async (req, res) => {
  await checkPin(req.user, req.body?.pin);
  const s = withdrawSaving(req.user, req.params.id);
  res.json({ saving: publicSaving(s), ...savingsPayload(req.user.id), user: publicUser(getUser(req.user.id)) });
});

export default router;
