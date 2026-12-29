import { Router, type Request } from 'express';
import { Op } from 'sequelize';
import { Account, LiabilityAccount } from '../models';
import { visibleAccountWhere } from '../auth/scope';
import { currentAuth } from '../auth/middleware';
import { buildNetWorthAt, buildSeries } from '../networth/aggregate';
import { currentOwed, utilizationPct } from '../cards/utilization';
import { resolveHouseholdToday } from '../time/householdToday';

const router = Router();
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAILY_MAX_BUCKETS = 90;
const MONTHLY_MAX_BUCKETS = 240;

/** "Today" in the caller's household zone (not UTC), so as-of defaults and the
 *  future-date guard match the user's calendar day. */
function todayIso(req: Request): string {
  return resolveHouseholdToday(currentAuth(req).household);
}

async function visibleAccountIds(req: Request): Promise<number[]> {
  const where = visibleAccountWhere(req);
  const accounts = await Account.findAll({ where, attributes: ['id'] });
  return accounts.map((a) => a.id);
}

router.get('/current', async (req, res, next) => {
  try {
    const asOf = (req.query.asOf as string | undefined) ?? todayIso(req);
    if (!DATE_RE.test(asOf)) {
      res.status(400).json({ error: 'asOf must be YYYY-MM-DD' });
      return;
    }
    if (asOf > todayIso(req)) {
      res.status(400).json({ error: 'asOf cannot be in the future' });
      return;
    }
    const accountIds = await visibleAccountIds(req);
    const result = await buildNetWorthAt(asOf, accountIds);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.get('/series', async (req, res, next) => {
  try {
    const from = req.query.from as string | undefined;
    let to = req.query.to as string | undefined;
    const granularity = (req.query.granularity as string | undefined) ?? 'monthly';
    if (!from || !DATE_RE.test(from)) {
      res.status(400).json({ error: 'from must be YYYY-MM-DD' });
      return;
    }
    if (!to || !DATE_RE.test(to)) {
      res.status(400).json({ error: 'to must be YYYY-MM-DD' });
      return;
    }
    if (granularity !== 'monthly' && granularity !== 'daily') {
      res.status(400).json({ error: "granularity must be 'monthly' or 'daily'" });
      return;
    }
    const today = todayIso(req);
    if (to > today) to = today;

    if (granularity === 'daily') {
      const ms = new Date(to).getTime() - new Date(from).getTime();
      const days = Math.floor(ms / 86_400_000) + 1;
      if (days > DAILY_MAX_BUCKETS) {
        res.status(400).json({ error: 'daily granularity limited to 90 days; use monthly' });
        return;
      }
    } else {
      const months =
        (new Date(to).getUTCFullYear() - new Date(from).getUTCFullYear()) * 12 +
        (new Date(to).getUTCMonth() - new Date(from).getUTCMonth()) +
        1;
      if (months > MONTHLY_MAX_BUCKETS) {
        res.status(400).json({ error: 'monthly granularity limited to 240 buckets' });
        return;
      }
    }

    const accountIds = await visibleAccountIds(req);
    const result = await buildSeries(from, to, granularity, accountIds);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * Per-currency credit-utilization summary (#437). Aggregates only credit_card
 * accounts that have a credit_limit set and are not closed as-of today. Each
 * currency bucket reports the sum of balances / sum of limits × 100, plus a
 * per-card breakdown so the Dashboard can drill in.
 */
router.get('/credit-utilization', async (req, res, next) => {
  try {
    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'credit_card' },
    });
    if (accounts.length === 0) {
      res.json([]);
      return;
    }
    const profiles = await LiabilityAccount.findAll({
      where: { accountId: { [Op.in]: accounts.map((a) => a.id) } },
    });
    const profileByAccount = new Map<number, InstanceType<typeof LiabilityAccount>>();
    for (const p of profiles) profileByAccount.set(p.accountId, p);

    const today = todayIso(req);
    type CardSummary = {
      accountId: number;
      name: string;
      currentBalance: number;
      creditLimit: number;
      utilizationPct: number;
    };
    type CurrencyBucket = {
      currency: string;
      totalBalance: number;
      totalLimit: number;
      cards: CardSummary[];
    };
    const byCurrency = new Map<string, CurrencyBucket>();
    for (const account of accounts) {
      if (account.closedAt && account.closedAt <= today) continue;
      const profile = profileByAccount.get(account.id);
      const limit = profile && profile.creditLimit != null ? Number(profile.creditLimit) : null;
      if (limit == null || !Number.isFinite(limit) || limit <= 0) continue;
      const balance = await currentOwed(account, today);
      const pct = utilizationPct(balance, limit);
      if (pct == null) continue;
      const currency = (account.defaultCurrency ?? 'CAD').toUpperCase();
      const bucket =
        byCurrency.get(currency) ??
        ({ currency, totalBalance: 0, totalLimit: 0, cards: [] } as CurrencyBucket);
      bucket.totalBalance += balance;
      bucket.totalLimit += limit;
      bucket.cards.push({
        accountId: account.id,
        name: account.name,
        currentBalance: balance,
        creditLimit: limit,
        utilizationPct: pct,
      });
      byCurrency.set(currency, bucket);
    }

    const result = Array.from(byCurrency.values())
      .map((b) => ({
        currency: b.currency,
        utilizationPct: b.totalLimit > 0 ? (b.totalBalance / b.totalLimit) * 100 : 0,
        cardCount: b.cards.length,
        totalBalance: b.totalBalance,
        totalLimit: b.totalLimit,
        byCard: b.cards.sort((a, c) => c.utilizationPct - a.utilizationPct),
      }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
    res.json(result);
  } catch (err) {
    next(err);
  }
});

/**
 * Partial update: a field left out keeps its stored value. The balance and its
 * date anchor each other (see balanceAtDate), so editing one must never reset
 * the other. Clearing is explicit: `openingBalanceDate: null`, together with
 * `openingBalance: 0` to unset the opening balance altogether.
 */
router.patch('/accounts/:id/opening-balance', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'invalid id' });
      return;
    }
    const account = await Account.findOne({
      where: { id, ...(visibleAccountWhere(req) as object) },
    });
    if (!account) {
      res.status(403).json({ error: 'forbidden' });
      return;
    }
    const { openingBalance, openingBalanceDate } = req.body as {
      openingBalance?: unknown;
      openingBalanceDate?: unknown;
    };
    if (openingBalance === undefined && openingBalanceDate === undefined) {
      res.status(400).json({ error: 'openingBalance or openingBalanceDate is required' });
      return;
    }
    if (openingBalance !== undefined) {
      if (typeof openingBalance !== 'number' || !Number.isFinite(openingBalance)) {
        res.status(400).json({ error: 'openingBalance must be a number' });
        return;
      }
      account.openingBalance = String(openingBalance);
    }
    if (openingBalanceDate !== undefined) {
      if (
        openingBalanceDate !== null &&
        (typeof openingBalanceDate !== 'string' || !DATE_RE.test(openingBalanceDate))
      ) {
        res.status(400).json({ error: 'openingBalanceDate must be YYYY-MM-DD or null' });
        return;
      }
      account.openingBalanceDate = openingBalanceDate;
    }
    await account.save();
    res.json(account.toJSON());
  } catch (err) {
    next(err);
  }
});

export default router;
