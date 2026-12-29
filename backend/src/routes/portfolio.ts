import { Router, type Request, type Response } from 'express';
import { Op, col, fn } from 'sequelize';
import { logger } from '../observability/logger';
import {
  Account,
  HoldingSnapshot,
  InvestmentActivity,
  Security,
  SecurityPrice,
  SecurityDailyPrice,
  SecurityDividend,
  sequelize,
} from '../models';
import crypto from 'crypto';
import type { Transaction as SequelizeTransaction } from 'sequelize';
import { validateCorporateAction } from '../portfolio/corporateActionValidation';
import { ensureDailyPrices, ensureDividends, ensureOverview } from '../portfolio/backfill';
import {
  loadMetricsContext,
  computeRowMetrics,
  computeWeightPct,
  computeTotalReturnPct,
  computeUnifiedTodayDelta,
  previousClose,
  quoteDay,
} from '../portfolio/metrics';
import { parseOptionContract } from '../portfolio/optionContract';
import { currentAuth } from '../auth/middleware';
import { visibleAccountWhere } from '../auth/scope';
import { resolveHouseholdToday } from '../time/householdToday';
import { apiReadLimiter } from './apiRateLimit';
import { computeAcb, type AcbActivity, type AcbResult } from '../portfolio/acb';
import { latestActivePositions } from '../portfolio/latestHoldings';
import { inOneCurrency, quoteForHolding, valueHolding, type ValuedHolding } from '../portfolio/valuation';
import { exchange, loadRatesToCad, type RatesToCad } from '../portfolio/ratesToCad';
import { normalizeActivitiesToCad } from '../portfolio/normalizeActivitiesCurrency';
import { ensureFxRate } from '../fx/bankOfCanada';
import {
  YAHOO_PROVIDER,
  YahooFinanceError,
  fetchNews,
  fetchQuote,
} from '../integrations/yahoo/client';
import { toYahooSymbol } from '../integrations/yahoo/symbol';
import { recordCall } from '../integrations/yahoo/jobLog';
import { enumerateYahooSymbols } from '../integrations/yahoo/symbol';
import {
  TAX_STATUS_LABELS,
  TAX_STATUS_ORDER,
  rowFlags,
  harvestCandidate,
  type RowFlag,
} from '../portfolio/tax-buckets';
import { PortfolioForwardProjection } from '../models/PortfolioForwardProjection';
import { rebuildForwardProjectionsForHousehold } from '../portfolio/forwardIncomeBuilder';
import { PortfolioDailySnapshot } from '../models/PortfolioDailySnapshot';
import { Household } from '../models/Household';
import { FxRate } from '../models/FxRate';
import {
  computeTwr,
  computeXirr,
  buildCashFlowSeries,
  computeBenchmarkSeries,
  type DailyPoint,
  type AggregatedDailySnapshot,
} from '../portfolio/returns';
import type {
  PortfolioForwardIncome,
  PortfolioPerformance,
  PortfolioPerformanceRange,
  PortfolioPerformanceStats,
} from '@cashflow/shared';

const router = Router();
const PRICE_CACHE_MS = 60 * 60 * 1000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function n(raw: unknown): number | null {
  if (raw == null || raw === '') return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

async function latestPricesBySecurity(securityIds: number[]) {
  if (securityIds.length === 0) return new Map<number, SecurityPrice>();
  const rows = await SecurityPrice.findAll({
    where: { securityId: securityIds },
    order: [['pricedAt', 'DESC']],
  });
  const out = new Map<number, SecurityPrice>();
  for (const row of rows) {
    if (!out.has(row.securityId)) out.set(row.securityId, row);
  }
  return out;
}

/**
 * Convert per-currency market values to a single CAD total using the Bank of
 * Canada daily rate. Returns null if any currency-to-CAD conversion fails so
 * we never show a misleading partial total.
 */
async function buildUnifiedCadTotal(
  perCurrency: Array<{ currency: string; marketValue: number }>,
  asOfDate: string
): Promise<{
  baseCurrency: 'CAD';
  marketValue: number;
  ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }>;
} | null> {
  let total = 0;
  const ratesUsed: Array<{ from: string; to: string; rate: number; ratedDate: string }> = [];

  for (const row of perCurrency) {
    if (row.currency === 'CAD') {
      total += row.marketValue;
      // No need to add a rate entry for identity conversion.
      continue;
    }
    const fxResult = await ensureFxRate(row.currency, 'CAD', asOfDate);
    if (!fxResult) {
      // Hard failure on any currency — abort and return null.
      logger.warn(
        { fromCurrency: row.currency, toCurrency: 'CAD', asOfDate, module: 'portfolio' },
        'portfolio_unified_cad_total_missing_fx_rate',
      );
      return null;
    }
    total += row.marketValue * fxResult.rate;
    // Deduplicate: only record each currency pair once.
    if (!ratesUsed.some((r) => r.from === row.currency && r.to === 'CAD')) {
      ratesUsed.push({
        from: row.currency,
        to: 'CAD',
        rate: fxResult.rate,
        ratedDate: fxResult.ratedDate,
      });
    }
  }

  return { baseCurrency: 'CAD', marketValue: total, ratesUsed };
}

/** Every currency these holdings are printed or quoted in. */
function holdingCurrencies(holdings: HoldingSnapshot[], prices: Map<number, SecurityPrice>): string[] {
  return [...new Set(holdings.flatMap((h) => [h.currency, prices.get(h.securityId)?.currency ?? h.currency]))];
}

type RateUsed = { from: string; to: string; rate: number; ratedDate: string };

/** The rates of these currencies, for a response that shows converted amounts. */
function ratesUsedFor(currencies: Iterable<string>, rates: RatesToCad): RateUsed[] {
  return [...new Set(currencies)].flatMap((from) => {
    const rate = from === 'CAD' ? undefined : rates.get(from);
    return rate ? [{ from, to: 'CAD', ...rate }] : [];
  });
}

/** The rates behind the holdings shown in CAD that are printed or quoted in another currency. */
function holdingRatesUsed(
  holdings: HoldingSnapshot[],
  prices: Map<number, SecurityPrice>,
  shownIn: (holding: HoldingSnapshot) => string | undefined,
  rates: RatesToCad,
): RateUsed[] {
  return ratesUsedFor(holdingCurrencies(holdings.filter((h) => shownIn(h) === 'CAD'), prices), rates);
}

/** Add the rates the rows were converted at to those of the total. */
function mergeRates(total: RateUsed[], rows: RateUsed[]): RateUsed[] {
  return [...total, ...rows.filter((row) => !total.some((used) => used.from === row.from))];
}

/** Answer 502 when one of the currencies cannot be converted: at parity the figures would be wrong. */
function refuseWithoutRates(res: Response, currencies: Iterable<string>, rates: RatesToCad): boolean {
  const missing = [...currencies].find((currency) => currency !== 'CAD' && !rates.has(currency));
  if (!missing) return false;
  logger.warn({ fromCurrency: missing, toCurrency: 'CAD', module: 'portfolio' }, 'portfolio_missing_fx_rate');
  res.status(502).json({ error: `FX rate unavailable for ${missing}→CAD` });
  return true;
}

/**
 * Pull the most-recent HoldingSnapshot row for every (account, security)
 * tuple in the caller's visible scope. Returns the rows AND a parallel
 * map of accountId → Account so callers can attach an account name.
 *
 * Positions absent from their account's newest statement are excluded
 * (fully sold — see latestActivePositions), matching net worth's
 * portfolioMarketValueAt so the Portfolio page never disagrees with it.
 */
async function loadVisibleLatestHoldings(req: Request): Promise<{
  accounts: Account[];
  latestHoldings: HoldingSnapshot[];
}> {
  const today = resolveHouseholdToday(currentAuth(req).household);
  const accounts = await Account.findAll({
    where: {
      ...visibleAccountWhere(req),
      accountType: 'investment',
      [Op.or]: [{ closedAt: null }, { closedAt: { [Op.gt]: today } }],
    },
    order: [['name', 'ASC']],
  });
  const accountIds = accounts.map((row) => row.id);
  if (accountIds.length === 0) return { accounts, latestHoldings: [] };
  const snapshots = await HoldingSnapshot.findAll({
    where: { accountId: accountIds },
    include: [{ model: Security, as: 'security' }],
    order: [
      ['statementDate', 'DESC'],
      ['id', 'DESC'],
    ],
  });
  return { accounts, latestHoldings: latestActivePositions(snapshots) };
}

router.get('/', apiReadLimiter, async (req, res, next) => {
  try {
    const { accounts, latestHoldings } = await loadVisibleLatestHoldings(req);
    const accountIds = accounts.map((row) => row.id);
    const prices = await latestPricesBySecurity([
      ...new Set(latestHoldings.map((h) => h.securityId)),
    ]);
    const securityIds = [...new Set(latestHoldings.map((h) => h.securityId))];
    const accountIdsForCtx = accounts.map((a) => a.id);
    const metricsCtx = await loadMetricsContext({
      securityIds,
      currencies: holdingCurrencies(latestHoldings, prices),
      accountIds: accountIdsForCtx,
    });

    const totals = new Map<string, number>();
    const holdingDtos = latestHoldings.map((holding) => {
      const security = holding.get('security') as Security | undefined;
      const latestPrice = quoteForHolding(holding, prices.get(holding.securityId));
      const quantity = n(holding.quantity) ?? 0;
      const { marketValue, costBasis, currency: cur } = valueHolding(
        holding, prices.get(holding.securityId), metricsCtx.fxRates,
      );
      totals.set(cur, (totals.get(cur) ?? 0) + marketValue);
      const rowMetrics = computeRowMetrics({
        ctx: metricsCtx,
        securityId: holding.securityId,
        qty: quantity,
        costBasis,
        currency: cur,
      });
      return {
        id: holding.id,
        accountId: holding.accountId,
        securityId: holding.securityId,
        statementDate: holding.statementDate,
        quantity,
        price: n(holding.price),
        marketValue,
        importedMarketValue: n(holding.marketValue),
        costBasis,
        // From the market value beside it. The broker's own figure is as old as
        // the statement and would not add up with a live price.
        unrealizedGainLoss: costBasis != null ? marketValue - costBasis : null,
        currency: cur,
        sourceReference: holding.sourceReference,
        importBatch: holding.importBatch,
        security: security
          ? {
              id: security.id,
              symbol: security.symbol,
              name: security.name,
              assetType: security.assetType,
              currency: security.currency,
            }
          : null,
        latestPrice: latestPrice
          ? {
              id: latestPrice.id,
              provider: latestPrice.provider,
              symbol: latestPrice.symbol,
              pricedAt: latestPrice.pricedAt.toISOString(),
              price: n(latestPrice.price),
              currency: latestPrice.currency,
              fetchedAt: latestPrice.fetchedAt.toISOString(),
            }
          : null,
        todayChangePct: rowMetrics.todayChangePct,
        thirtyDayReturnPct: rowMetrics.thirtyDayReturnPct,
        yieldOnCostPct: rowMetrics.yieldOnCostPct,
        weightPct: null as number | null, // populated after unifiedTotal known
      };
    });

    const recentActivities = accountIds.length
      ? await InvestmentActivity.findAll({
          where: { accountId: accountIds },
          include: [{ model: Security, as: 'security' }],
          order: [
            ['tradeDate', 'DESC'],
            ['id', 'DESC'],
          ],
          limit: 30,
        })
      : [];

    const totalsByCurrency = [...totals.entries()].map(([currency, marketValue]) => ({
      currency,
      marketValue,
    }));

    const todayDate = resolveHouseholdToday(currentAuth(req).household);
    const unifiedTotal = await buildUnifiedCadTotal(totalsByCurrency, todayDate);

    // Per-row weight pct now that unifiedTotal is known.
    if (unifiedTotal) {
      for (const dto of holdingDtos) {
        const cadMV = exchange(dto.marketValue, dto.currency, 'CAD', metricsCtx.fxRates);
        if (cadMV == null) continue;
        dto.weightPct = computeWeightPct({
          ctx: metricsCtx,
          cadMarketValue: cadMV,
          unifiedTotalCad: unifiedTotal.marketValue,
        });
      }
    }

    const todayDelta = computeUnifiedTodayDelta({
      ctx: metricsCtx,
      holdings: latestHoldings.map((h) => ({ securityId: h.securityId, quantity: n(h.quantity) ?? 0 })),
    });
    const shownIn = new Map(holdingDtos.map((dto) => [dto.id, dto.currency]));
    const rowRates = holdingRatesUsed(latestHoldings, prices, (h) => shownIn.get(h.id), metricsCtx.fxRates);
    const unifiedTotalWithDelta = unifiedTotal
      ? {
          ...unifiedTotal,
          ratesUsed: mergeRates(unifiedTotal.ratesUsed, rowRates),
          todayChangePct: todayDelta.todayChangePct,
          todayChangeCad: todayDelta.todayChangeCad,
        }
      : null;

    res.json({
      accounts,
      holdings: holdingDtos,
      totalsByCurrency,
      unifiedTotal: unifiedTotalWithDelta,
      recentActivities: recentActivities.map((activity) => {
        const security = activity.get('security') as Security | undefined;
        return {
          id: activity.id,
          accountId: activity.accountId,
          securityId: activity.securityId,
          activityType: activity.activityType,
          tradeDate: activity.tradeDate,
          settlementDate: activity.settlementDate,
          description: activity.description,
          quantity: n(activity.quantity),
          price: n(activity.price),
          amount: n(activity.amount),
          fees: n(activity.fees),
          currency: activity.currency,
          sourceReference: activity.sourceReference,
          importBatch: activity.importBatch,
          security: security
            ? {
                id: security.id,
                symbol: security.symbol,
                name: security.name,
                assetType: security.assetType,
                currency: security.currency,
              }
            : null,
        };
      }),
      quoteProvider: YAHOO_PROVIDER,
      quoteConfigured: true,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/portfolio/allocation — current asset allocation by asset
 * type, security, and account. Percentages are computed per currency
 * bucket so we never mix CAD and USD into one denominator.
 */
router.get('/allocation', async (req, res, next) => {
  try {
    const { accounts, latestHoldings } = await loadVisibleLatestHoldings(req);
    const prices = await latestPricesBySecurity([
      ...new Set(latestHoldings.map((h) => h.securityId)),
    ]);
    const accountById = new Map(accounts.map((a) => [a.id, a]));

    // Rates only for the holdings whose statement and quote disagree.
    const mixed = latestHoldings
      .map((h) => holdingCurrencies([h], prices))
      .filter((currencies) => currencies.length > 1)
      .flat();
    const rates = await loadRatesToCad(
      mixed.filter((currency) => currency !== 'CAD'),
      resolveHouseholdToday(currentAuth(req).household),
    );
    const valued = latestHoldings.map((holding) => {
      const security = holding.get('security') as Security | undefined;
      const { marketValue, currency } = valueHolding(holding, prices.get(holding.securityId), rates);
      return { holding, security, marketValue, currency };
    });

    // Per-currency totals — used as denominator for percentages.
    const totalsByCurrency = new Map<string, number>();
    for (const v of valued) {
      totalsByCurrency.set(
        v.currency,
        (totalsByCurrency.get(v.currency) ?? 0) + v.marketValue
      );
    }
    const pct = (currency: string, value: number): number => {
      const total = totalsByCurrency.get(currency) ?? 0;
      return total > 0 ? (value / total) * 100 : 0;
    };

    // By asset type, partitioned by currency.
    const assetTypeBuckets = new Map<
      string,
      { assetType: string; currency: string; marketValue: number }
    >();
    for (const v of valued) {
      const assetType = v.security?.assetType ?? 'Unknown';
      const key = `${assetType}|${v.currency}`;
      const existing = assetTypeBuckets.get(key);
      if (existing) {
        existing.marketValue += v.marketValue;
      } else {
        assetTypeBuckets.set(key, {
          assetType,
          currency: v.currency,
          marketValue: v.marketValue,
        });
      }
    }
    const byAssetType = [...assetTypeBuckets.values()]
      .map((row) => ({
        ...row,
        percentage: pct(row.currency, row.marketValue),
      }))
      .sort((a, b) => b.marketValue - a.marketValue);

    // By security.
    const securityBuckets = new Map<
      string,
      {
        securityId: number;
        symbol: string;
        name: string | null;
        marketValue: number;
        currency: string;
      }
    >();
    for (const v of valued) {
      if (!v.security) continue;
      const key = `${v.security.id}|${v.currency}`;
      const existing = securityBuckets.get(key);
      if (existing) {
        existing.marketValue += v.marketValue;
      } else {
        securityBuckets.set(key, {
          securityId: v.security.id,
          symbol: v.security.symbol,
          name: v.security.name,
          marketValue: v.marketValue,
          currency: v.currency,
        });
      }
    }
    const ALLOC_SORT_FIELDS = ['symbol', 'marketValue', 'pctOfPortfolio'] as const;
    type AllocSortField = typeof ALLOC_SORT_FIELDS[number];

    const sortParam = req.query.sort as string | undefined;
    const dirParam = req.query.dir as string | undefined;

    if (sortParam !== undefined && !ALLOC_SORT_FIELDS.includes(sortParam as AllocSortField)) {
      res.status(400).json({ error: 'INVALID_SORT_FIELD' });
      return;
    }
    if (dirParam !== undefined && dirParam !== 'asc' && dirParam !== 'desc') {
      res.status(400).json({ error: 'INVALID_SORT_FIELD' });
      return;
    }

    const allocSortField = sortParam as AllocSortField | undefined;
    const allocDir = (dirParam ?? 'desc') as 'asc' | 'desc';
    const allocMul = allocDir === 'asc' ? 1 : -1;

    const bySecurityRaw = [...securityBuckets.values()].map((row) => ({
      ...row,
      percentage: pct(row.currency, row.marketValue),
    }));

    const bySecurity = allocSortField
      ? bySecurityRaw.sort((a, b) => {
          if (allocSortField === 'symbol') return a.symbol.localeCompare(b.symbol) * allocMul;
          if (allocSortField === 'pctOfPortfolio') return (a.percentage - b.percentage) * allocMul;
          return (a.marketValue - b.marketValue) * allocMul;
        })
      : bySecurityRaw.sort((a, b) => b.marketValue - a.marketValue);

    // By account.
    const accountBuckets = new Map<
      string,
      {
        accountId: number;
        accountName: string;
        marketValue: number;
        currency: string;
      }
    >();
    for (const v of valued) {
      const key = `${v.holding.accountId}|${v.currency}`;
      const existing = accountBuckets.get(key);
      if (existing) {
        existing.marketValue += v.marketValue;
      } else {
        accountBuckets.set(key, {
          accountId: v.holding.accountId,
          accountName:
            accountById.get(v.holding.accountId)?.name ??
            String(v.holding.accountId),
          marketValue: v.marketValue,
          currency: v.currency,
        });
      }
    }
    const byAccount = [...accountBuckets.values()]
      .map((row) => ({
        ...row,
        percentage: pct(row.currency, row.marketValue),
      }))
      .sort((a, b) => b.marketValue - a.marketValue);

    res.json({ byAssetType, bySecurity, byAccount });
  } catch (e) {
    next(e);
  }
});

function parseDateRange(req: Request): { dateFrom: string | null; dateTo: string | null } {
  const dateFrom =
    typeof req.query.dateFrom === 'string' && DATE_RE.test(req.query.dateFrom)
      ? req.query.dateFrom
      : null;
  const dateTo =
    typeof req.query.dateTo === 'string' && DATE_RE.test(req.query.dateTo)
      ? req.query.dateTo
      : null;
  return { dateFrom, dateTo };
}

/**
 * GET /api/portfolio/income — dividend and interest income, grouped by
 * month, security, and account. Optional ?dateFrom=YYYY-MM-DD&dateTo=...
 */
router.get('/income', async (req, res, next) => {
  try {
    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'investment' },
      order: [['name', 'ASC']],
    });
    const accountIds = accounts.map((a) => a.id);
    if (accountIds.length === 0) {
      res.json({ byMonth: [], bySecurity: [], byAccount: [], totals: [] });
      return;
    }
    const { dateFrom, dateTo } = parseDateRange(req);
    const where: Record<string, unknown> = {
      accountId: accountIds,
      activityType: ['dividend', 'interest'],
    };
    if (dateFrom || dateTo) {
      const cond: Record<symbol, string> = {};
      if (dateFrom) cond[Op.gte] = dateFrom;
      if (dateTo) cond[Op.lte] = dateTo;
      where.tradeDate = cond;
    }
    const activities = await InvestmentActivity.findAll({
      where,
      include: [{ model: Security, as: 'security' }],
      order: [['tradeDate', 'ASC']],
    });
    const accountById = new Map(accounts.map((a) => [a.id, a]));

    type IncomeBucket = { dividend: number; interest: number; total: number };
    const blank = (): IncomeBucket => ({ dividend: 0, interest: 0, total: 0 });

    const monthMap = new Map<string, { month: string; currency: string } & IncomeBucket>();
    const securityMap = new Map<
      string,
      {
        securityId: number | null;
        symbol: string | null;
        currency: string;
        activityCount: number;
      } & IncomeBucket
    >();
    const accountMap = new Map<
      string,
      { accountId: number; accountName: string; currency: string } & IncomeBucket
    >();
    const totalsMap = new Map<string, { currency: string } & IncomeBucket>();

    for (const row of activities) {
      // Preserve sign: interest *charges* (e.g. margin interest) arrive as
      // negative amounts and must NOT be flipped into positive income (#554).
      const amount = n(row.amount) ?? 0;
      if (amount === 0) continue;
      const security = row.get('security') as Security | undefined;
      const currency = row.currency;
      const month = row.tradeDate.slice(0, 7);
      const isDiv = row.activityType === 'dividend';

      const apply = (b: IncomeBucket) => {
        if (isDiv) b.dividend += amount;
        else b.interest += amount;
        b.total += amount;
      };

      const monthKey = `${month}|${currency}`;
      const monthBucket =
        monthMap.get(monthKey) ?? Object.assign(blank(), { month, currency });
      apply(monthBucket);
      monthMap.set(monthKey, monthBucket);

      const secKey = `${security?.id ?? 'null'}|${currency}`;
      const secBucket =
        securityMap.get(secKey) ??
        Object.assign(blank(), {
          securityId: security?.id ?? null,
          symbol: security?.symbol ?? null,
          currency,
          activityCount: 0,
        });
      apply(secBucket);
      secBucket.activityCount += 1;
      securityMap.set(secKey, secBucket);

      const accKey = `${row.accountId}|${currency}`;
      const accBucket =
        accountMap.get(accKey) ??
        Object.assign(blank(), {
          accountId: row.accountId,
          accountName: accountById.get(row.accountId)?.name ?? String(row.accountId),
          currency,
        });
      apply(accBucket);
      accountMap.set(accKey, accBucket);

      const totalsBucket =
        totalsMap.get(currency) ?? Object.assign(blank(), { currency });
      apply(totalsBucket);
      totalsMap.set(currency, totalsBucket);
    }

    res.json({
      byMonth: [...monthMap.values()].sort((a, b) =>
        a.month === b.month ? a.currency.localeCompare(b.currency) : a.month.localeCompare(b.month)
      ),
      bySecurity: [...securityMap.values()].sort((a, b) => b.total - a.total),
      byAccount: [...accountMap.values()].sort((a, b) => b.total - a.total),
      totals: [...totalsMap.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/portfolio/by-security — cross-account aggregate per ticker.
 * Sums quantity, cost basis, and market value across every account
 * that currently holds the security.
 */
router.get('/by-security', apiReadLimiter, async (req, res, next) => {
  try {
    const { accounts, latestHoldings } = await loadVisibleLatestHoldings(req);
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const prices = await latestPricesBySecurity([
      ...new Set(latestHoldings.map((h) => h.securityId)),
    ]);

    type Row = {
      securityId: number;
      symbol: string;
      name: string | null;
      assetType: string | null;
      currency: string;
      totalQuantity: number;
      totalCostBasis: number | null;
      totalMarketValue: number;
      unrealizedGainLoss: number | null;
      accountBreakdown: Array<{
        accountId: number;
        accountName: string;
        quantity: number;
        costBasis: number | null;
        marketValue: number;
      }>;
      latestPrice: {
        price: number;
        pricedAt: string;
        provider: string;
        currency: string;
      } | null;
    };

    // Slice A — metrics enrichment
    const securityIds = [...new Set(latestHoldings.map((h) => h.securityId))];
    const accountIdsForCtx = accounts.map((a) => a.id);
    const metricsCtx = await loadMetricsContext({
      securityIds,
      currencies: holdingCurrencies(latestHoldings, prices),
      accountIds: accountIdsForCtx,
    });

    // One row adds up several accounts, so their amounts must be in one currency.
    const valuedById = new Map<number, ValuedHolding>();
    for (const securityId of securityIds) {
      const held = latestHoldings.filter((h) => h.securityId === securityId);
      const valued = inOneCurrency(
        held.map((h) => valueHolding(h, prices.get(securityId), metricsCtx.fxRates)), metricsCtx.fxRates,
      );
      if (valued) held.forEach((h, i) => valuedById.set(h.id, valued[i]));
      else if (refuseWithoutRates(res, holdingCurrencies(held, prices), metricsCtx.fxRates)) return;
    }

    const map = new Map<number, Row>();
    for (const holding of latestHoldings) {
      const security = holding.get('security') as Security | undefined;
      const valued = valuedById.get(holding.id);
      if (!security || !valued) continue;
      const latestPrice = prices.get(holding.securityId);
      const { marketValue, costBasis: cost, currency } = valued;
      const qty = n(holding.quantity) ?? 0;
      const accountName = accountById.get(holding.accountId)?.name ?? String(holding.accountId);

      const existing = map.get(security.id);
      if (existing) {
        existing.totalQuantity += qty;
        existing.totalMarketValue += marketValue;
        // null-propagation: if any account has no cost basis we report null for the total.
        if (cost == null || existing.totalCostBasis == null) {
          existing.totalCostBasis = null;
        } else {
          existing.totalCostBasis += cost;
        }
        existing.accountBreakdown.push({
          accountId: holding.accountId,
          accountName,
          quantity: qty,
          costBasis: cost,
          marketValue,
        });
      } else {
        const priceDto = latestPrice
          ? {
              price: n(latestPrice.price) ?? 0,
              pricedAt: latestPrice.pricedAt.toISOString(),
              provider: latestPrice.provider,
              currency: latestPrice.currency,
            }
          : null;
        map.set(security.id, {
          securityId: security.id,
          symbol: security.symbol,
          name: security.name,
          assetType: security.assetType,
          currency,
          totalQuantity: qty,
          totalCostBasis: cost,
          totalMarketValue: marketValue,
          unrealizedGainLoss: null,
          accountBreakdown: [
            {
              accountId: holding.accountId,
              accountName,
              quantity: qty,
              costBasis: cost,
              marketValue,
            },
          ],
          latestPrice: priceDto,
        });
      }
    }
    const baseRows = [...map.values()].map((row) => ({
      ...row,
      unrealizedGainLoss:
        row.totalCostBasis != null ? row.totalMarketValue - row.totalCostBasis : null,
    }));

    const rows: typeof baseRows = [];
    for (const row of baseRows) {
      rows.push(row);
    }
    rows.sort((a, b) => b.totalMarketValue - a.totalMarketValue);

    // Populate realizedBySec by computing ACB per security
    for (const row of rows) {
      const acts = await InvestmentActivity.findAll({
        where: { securityId: row.securityId, accountId: accountIdsForCtx },
        order: [['tradeDate', 'ASC'], ['id', 'ASC']],
      });
      const acbInput: AcbActivity[] = acts.map((a) => ({
        id: a.id,
        activityType: a.activityType,
        tradeDate: a.tradeDate,
        quantity: n(a.quantity),
        amount: n(a.amount),
        fees: n(a.fees),
        currency: a.currency,
        splitRatio: n(a.splitRatio),
        costBasisAllocationPct: n(a.costBasisAllocationPct),
        cashComponent: n(a.cashComponent),
        recipientSecurityId: a.recipientSecurityId ?? null,
      }));
      const { normalized } = await normalizeActivitiesToCad(acbInput);
      const acb = computeAcb(normalized);
      const own = metricsCtx.securityCurrency.get(row.securityId) ?? acb.currency;
      metricsCtx.realizedBySec.set(
        row.securityId, exchange(acb.realizedTotal, acb.currency || own, own, metricsCtx.fxRates),
      );
    }

    // Build totals-by-currency map for unifiedTotal
    const bySecTotals = new Map<string, number>();
    for (const row of rows) {
      bySecTotals.set(row.currency, (bySecTotals.get(row.currency) ?? 0) + row.totalMarketValue);
    }
    const totalsByCurrency = [...bySecTotals.entries()].map(([currency, marketValue]) => ({
      currency,
      marketValue,
    }));
    const todayDate = resolveHouseholdToday(currentAuth(req).household);
    const unifiedTotal = await buildUnifiedCadTotal(totalsByCurrency, todayDate);

    // Per-row metrics + weightPct + totalReturnPct
    const rowsWithMetrics = rows.map((row) => {
      const cadMV = exchange(row.totalMarketValue, row.currency, 'CAD', metricsCtx.fxRates);
      const m = computeRowMetrics({
        ctx: metricsCtx,
        securityId: row.securityId,
        qty: row.totalQuantity,
        costBasis: row.totalCostBasis,
        currency: row.currency,
      });
      return {
        ...row,
        todayChangePct: m.todayChangePct,
        thirtyDayReturnPct: m.thirtyDayReturnPct,
        weightPct:
          cadMV != null
            ? computeWeightPct({
                ctx: metricsCtx,
                cadMarketValue: cadMV,
                unifiedTotalCad: unifiedTotal?.marketValue ?? null,
              })
            : null,
        totalReturnPct: computeTotalReturnPct({
          ctx: metricsCtx,
          securityId: row.securityId,
          currentMV: row.totalMarketValue,
          costBasis: row.totalCostBasis,
          currency: row.currency,
        }),
      };
    });

    const todayDelta = computeUnifiedTodayDelta({
      ctx: metricsCtx,
      holdings: rows.map((r) => ({
        securityId: r.securityId,
        quantity: r.totalQuantity,
      })),
    });
    const rowRates = holdingRatesUsed(
      latestHoldings, prices, (h) => valuedById.get(h.id)?.currency, metricsCtx.fxRates,
    );
    const unifiedTotalWithDelta = unifiedTotal
      ? {
          ...unifiedTotal,
          ratesUsed: mergeRates(unifiedTotal.ratesUsed, rowRates),
          todayChangePct: todayDelta.todayChangePct,
          todayChangeCad: todayDelta.todayChangeCad,
        }
      : null;

    res.json({ rows: rowsWithMetrics, unifiedTotal: unifiedTotalWithDelta });
  } catch (e) {
    next(e);
  }
});

type RealizedRunRow = {
  accountId: number;
  accountName: string;
  /** Null for an option contract: its trades are not linked to a security. */
  securityId: number | null;
  symbol: string;
  name: string | null;
  acb: AcbResult;
};

/** Trades of one position: one security, or one option contract, in one account. */
type RealizedGroup = Omit<RealizedRunRow, 'acb' | 'accountName'> & { rows: InvestmentActivity[] };

/**
 * Run the ACB engine once per position (security or option contract, per
 * account) that has at least one SELL within scope. Returns the realized events
 * plus lookups for symbol/account name, and how many sells without a security
 * were left out because no purchase could be matched to them.
 */
async function runAcbForSells(
  accounts: Account[],
  dateFrom: string | null,
  dateTo: string | null
): Promise<{ runs: RealizedRunRow[]; unmatchedSells: number }> {
  const accountIds = accounts.map((a) => a.id);
  if (accountIds.length === 0) return { runs: [], unmatchedSells: 0 };
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  // We need ALL buy+sell activities for any (account, security) pair
  // that has a SELL inside the date window — otherwise ACB-per-unit
  // would be wrong. So: first find the pairs with SELLs in range,
  // then load every activity for those pairs (no date filter on the
  // ACB run itself, but realized events get filtered by date below).
  const sellWhere: Record<string, unknown> = {
    accountId: accountIds,
    activityType: 'sell',
  };
  if (dateFrom || dateTo) {
    const cond: Record<symbol, string> = {};
    if (dateFrom) cond[Op.gte] = dateFrom;
    if (dateTo) cond[Op.lte] = dateTo;
    sellWhere.tradeDate = cond;
  }
  const sells = await InvestmentActivity.findAll({ where: sellWhere });
  if (sells.length === 0) return { runs: [], unmatchedSells: 0 };
  // Rows without a security come in per account and are told apart by contract
  // below, so buys of different contracts are never pooled into one cost.
  const pairs = new Set(sells.map((s) => `${s.accountId}:${s.securityId ?? ''}`));

  // Load every BUY+SELL activity for those pairs (no date filter, so
  // ACB walks from the start of the position).
  const conditions = [...pairs].map((p) => {
    const [a, s] = p.split(':');
    return { accountId: Number(a), securityId: s === '' ? null : Number(s) };
  });
  const allActivities = await InvestmentActivity.findAll({
    where: {
      [Op.or]: conditions,
      activityType: [
        'buy',
        'sell',
        'reinvestment',
        'split',
        'return_of_capital',
        'transfer_in',
        'transfer_out',
      ],
    },
    include: [{ model: Security, as: 'security' }],
    order: [
      ['tradeDate', 'ASC'],
      ['id', 'ASC'],
    ],
  });

  // Group by (account, security or contract) and run ACB.
  const inRange = (date: string) => (!dateFrom || date >= dateFrom) && (!dateTo || date <= dateTo);
  let unmatchedSells = 0;
  const grouped = new Map<string, RealizedGroup>();
  for (const row of allActivities) {
    const security = row.get('security') as Security | undefined;
    const contract = row.securityId == null ? parseOptionContract(row.description) : null;
    if (row.securityId == null && !contract) {
      if (row.activityType === 'sell' && inRange(row.tradeDate)) unmatchedSells += 1;
      continue;
    }
    if (row.securityId != null && !security) continue;
    const key = `${row.accountId}:${row.securityId ?? contract?.key}`;
    const group = grouped.get(key) ?? {
      accountId: row.accountId,
      securityId: row.securityId,
      symbol: security?.symbol ?? contract?.label ?? '',
      name: security?.name ?? null,
      rows: [],
    };
    group.rows.push(row);
    grouped.set(key, group);
  }

  const out: RealizedRunRow[] = [];
  for (const { rows, ...position } of grouped.values()) {
    const acbInput: AcbActivity[] = rows.map((r) => ({
      id: r.id,
      tradeDate: r.tradeDate,
      activityType: r.activityType,
      quantity: n(r.quantity),
      amount: n(r.amount),
      currency: r.currency,
      fees: n(r.fees),
      splitRatio: n(r.splitRatio),
      costBasisAllocationPct: n(r.costBasisAllocationPct),
      cashComponent: n(r.cashComponent),
      recipientSecurityId: r.recipientSecurityId ?? null,
    }));
    const { normalized, warnings: fxWarnings } =
      await normalizeActivitiesToCad(acbInput);
    const acb = computeAcb(normalized);
    acb.warnings.push(...fxWarnings);
    // Filter realized events by date range, if requested.
    acb.realizedEvents = acb.realizedEvents.filter((e) => inRange(e.tradeDate));
    if (position.securityId == null) {
      // An option sold without enough bought was written, or its purchase was
      // never imported. Its proceeds are not a gain either way.
      const soldQty = new Map(rows.map((r) => [r.id, n(r.quantity) ?? 0]));
      const matched = acb.realizedEvents.filter((e) => (soldQty.get(e.activityId) ?? 0) <= e.qtySold + 1e-9);
      const sold = rows.filter((r) => r.activityType === 'sell' && inRange(r.tradeDate));
      unmatchedSells += sold.length - matched.length;
      acb.realizedEvents = matched;
    }
    acb.realizedTotal = acb.realizedEvents.reduce((sum, e) => sum + e.realizedGain, 0);
    out.push({
      ...position,
      accountName: accountById.get(position.accountId)?.name ?? String(position.accountId),
      acb,
    });
  }
  return { runs: out, unmatchedSells };
}

/**
 * GET /api/portfolio/realized — realized gain/loss summary.
 */
router.get('/realized', async (req, res, next) => {
  try {
    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'investment' },
      order: [['name', 'ASC']],
    });
    const { dateFrom, dateTo } = parseDateRange(req);
    const { runs, unmatchedSells } = await runAcbForSells(accounts, dateFrom, dateTo);

    type Totals = { currency: string; realizedGain: number; eventCount: number };
    const totals = new Map<string, Totals>();
    type SecRow = {
      securityId: number | null;
      symbol: string;
      name: string | null;
      currency: string;
      realizedGain: number;
      eventCount: number;
    };
    const bySec = new Map<string, SecRow>();
    const events: Array<{
      activityId: number;
      securityId: number | null;
      symbol: string;
      tradeDate: string;
      qtySold: number;
      proceeds: number;
      acbAtSale: number;
      realizedGain: number;
      currency: string;
      accountId: number;
      accountName: string;
    }> = [];

    for (const run of runs) {
      for (const e of run.acb.realizedEvents) {
        const t = totals.get(e.currency) ?? {
          currency: e.currency,
          realizedGain: 0,
          eventCount: 0,
        };
        t.realizedGain += e.realizedGain;
        t.eventCount += 1;
        totals.set(e.currency, t);

        const secKey = `${run.securityId ?? run.symbol}|${e.currency}`;
        const sr = bySec.get(secKey) ?? {
          securityId: run.securityId,
          symbol: run.symbol,
          name: run.name,
          currency: e.currency,
          realizedGain: 0,
          eventCount: 0,
        };
        sr.realizedGain += e.realizedGain;
        sr.eventCount += 1;
        bySec.set(secKey, sr);

        events.push({
          activityId: e.activityId,
          securityId: run.securityId,
          symbol: run.symbol,
          tradeDate: e.tradeDate,
          qtySold: e.qtySold,
          proceeds: e.proceeds,
          acbAtSale: e.acbPerUnitAtSale,
          realizedGain: e.realizedGain,
          currency: e.currency,
          accountId: run.accountId,
          accountName: run.accountName,
        });
      }
    }

    events.sort((a, b) => (a.tradeDate === b.tradeDate ? a.activityId - b.activityId : a.tradeDate.localeCompare(b.tradeDate)));

    res.json({
      totals: [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
      bySecurity: [...bySec.values()].sort((a, b) => b.realizedGain - a.realizedGain),
      events,
      unmatchedSells,
    });
  } catch (e) {
    next(e);
  }
});

type PriceRange = '1m' | '3m' | '1y' | '5y' | 'all';
const PRICE_RANGES: Record<PriceRange, number | null> = {
  '1m': 30,
  '3m': 92,
  '1y': 365,
  '5y': 365 * 5,
  all: null,
};

function parseRange(raw: unknown): PriceRange {
  if (typeof raw === 'string' && raw in PRICE_RANGES) return raw as PriceRange;
  return '1y';
}

async function loadSecurityScoped(req: Request, idRaw: string) {
  const id = Number(idRaw);
  if (!Number.isFinite(id) || id <= 0) return { error: 400 as const };
  const security = await Security.findByPk(id);
  if (!security) return { error: 404 as const };
  // Household scoping: a security must have at least one activity OR holding
  // visible to the caller. Reuse visibleAccountWhere for the account scope.
  const accounts = await Account.findAll({
    where: { ...visibleAccountWhere(req), accountType: 'investment' },
  });
  const accountIds = accounts.map((a) => a.id);
  if (accountIds.length === 0) return { error: 404 as const };
  const activityCount = await InvestmentActivity.count({
    where: { accountId: accountIds, securityId: id },
  });
  const holdingCount = await HoldingSnapshot.count({
    where: { accountId: accountIds, securityId: id },
  });
  if (activityCount === 0 && holdingCount === 0) return { error: 404 as const };
  return { security, accountIds };
}

/**
 * GET /api/portfolio/security/:id/prices — OHLCV history + trade overlays.
 */
router.get('/security/:id/prices', async (req, res, next) => {
  try {
    const scoped = await loadSecurityScoped(req, req.params.id);
    if ('error' in scoped) {
      res.status(scoped.error as number).json({ error: 'Security not visible' });
      return;
    }
    const { security, accountIds } = scoped;
    const range = parseRange(req.query.range);
    const days = PRICE_RANGES[range];

    const where: Record<string, unknown> = { securityId: security.id };
    if (days != null) {
      const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      where.date = { [Op.gte]: cutoff };
    }
    const rows = await SecurityDailyPrice.findAll({
      where,
      order: [['date', 'ASC']],
    });

    // Trades filtered to same date window for overlay.
    const tradeWhere: Record<string, unknown> = {
      accountId: accountIds,
      securityId: security.id,
      activityType: ['buy', 'sell'],
    };
    if (days != null) {
      const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      tradeWhere.tradeDate = { [Op.gte]: cutoff };
    }
    const trades = await InvestmentActivity.findAll({
      where: tradeWhere,
      include: [{ model: Account, as: 'account' }],
      order: [['tradeDate', 'ASC']],
    });

    const backfill = await ensureDailyPrices(security.id);

    res.json({
      securityId: security.id,
      symbol: security.symbol,
      currency: security.currency,
      range,
      rows: rows.map((r) => ({
        date: r.date,
        open: r.open != null ? Number(r.open) : null,
        high: r.high != null ? Number(r.high) : null,
        low: r.low != null ? Number(r.low) : null,
        close: Number(r.close),
        adjClose: Number(r.adjClose),
        volume: r.volume,
      })),
      trades: trades.map((t) => ({
        date: t.tradeDate,
        type: t.activityType as 'buy' | 'sell',
        quantity: t.quantity != null ? Number(t.quantity) : 0,
        price: t.price != null ? Number(t.price) : null,
        accountName: (t as unknown as { account?: { name: string } }).account?.name ?? '',
      })),
      backfill,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/security/:id/dividends', async (req, res, next) => {
  try {
    const scoped = await loadSecurityScoped(req, req.params.id);
    if ('error' in scoped) {
      res.status(scoped.error as number).json({ error: 'Security not visible' });
      return;
    }
    const { security } = scoped;
    const events = await SecurityDividend.findAll({
      where: { securityId: security.id },
      order: [['exDividendDate', 'ASC']],
    });
    const backfill = await ensureDividends(security.id);
    res.json({
      securityId: security.id,
      currency: security.currency,
      events: events.map((e) => ({
        exDividendDate: e.exDividendDate,
        paymentDate: e.paymentDate,
        recordDate: e.recordDate,
        amount: Number(e.amount),
        currency: e.currency,
      })),
      backfill,
    });
  } catch (e) {
    next(e);
  }
});

const OVERVIEW_NUMBER_FIELDS = [
  'regularMarketPrice',
  'previousClose',
  'marketCap',
  'trailingPE',
  'forwardPE',
  'trailingEps',
  'forwardEps',
  'beta',
  'dayLow',
  'dayHigh',
  'fiftyTwoWeekLow',
  'fiftyTwoWeekHigh',
  'fiftyDayAverage',
  'twoHundredDayAverage',
  'volume',
  'averageVolume',
  'averageVolume10days',
  'sharesOutstanding',
  'priceToBook',
  'bookValue',
  'dividendRate',
  'dividendYield',
  'fiveYearAvgDividendYield',
  'payoutRatio',
  'totalRevenue',
  'revenuePerShare',
  'grossMargins',
  'operatingMargins',
  'profitMargins',
  'ebitdaMargins',
  'returnOnAssets',
  'returnOnEquity',
  'totalCash',
  'totalDebt',
  'debtToEquity',
  'freeCashflow',
  'operatingCashflow',
  'targetMeanPrice',
  'targetHighPrice',
  'targetLowPrice',
  'recommendationMean',
  'numberOfAnalystOpinions',
  // Crypto
  'circulatingSupply',
  'volume24Hr',
  // Fund
  'fundExpenseRatio',
  'fundTotalAssets',
  'fundYield',
  'bondPosition',
  'stockPosition',
  'cashPosition',
  'trailingReturn1y',
  'trailingReturn3y',
  'trailingReturn5y',
  'trailingReturn10y',
  'trailingReturnYtd',
  // Earnings forecast
  'earningsEpsAvg',
  'earningsEpsLow',
  'earningsEpsHigh',
  'earningsRevenueAvg',
  'earningsRevenueLow',
  'earningsRevenueHigh',
] as const;

const OVERVIEW_STRING_FIELDS = [
  'sector',
  'industry',
  'country',
  'exchange',
  'description',
  'exDividendDate',
  'recommendationKey',
  'financialCurrency',
  // Crypto
  'cryptoStartDate',
  'fromCurrency',
  // Fund
  'fundFamily',
  'fundCategory',
  'fundLegalType',
  // Earnings
  'nextEarningsDate',
] as const;

const OVERVIEW_BOOLEAN_FIELDS = ['nextEarningsIsEstimate'] as const;

function pickTopHoldings(
  m: Record<string, unknown>,
): Array<{ symbol: string | null; name: string | null; percent: number | null }> | null {
  const arr = m['topHoldings'];
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr.map((h) => {
    const rec = (h ?? {}) as Record<string, unknown>;
    return {
      symbol: typeof rec['symbol'] === 'string' ? (rec['symbol'] as string) : null,
      name: typeof rec['name'] === 'string' ? (rec['name'] as string) : null,
      percent:
        typeof rec['percent'] === 'number' && Number.isFinite(rec['percent'])
          ? (rec['percent'] as number)
          : null,
    };
  });
}

function pickSectorWeightings(
  m: Record<string, unknown>,
): Record<string, number> | null {
  const obj = m['sectorWeightings'];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return Object.keys(out).length === 0 ? null : out;
}

function pickEarningsHistory(m: Record<string, unknown>): unknown[] | null {
  const arr = m['earningsHistory'];
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr.map((h) => {
    const rec = (h ?? {}) as Record<string, unknown>;
    return {
      period: typeof rec['period'] === 'string' ? rec['period'] : null,
      quarter: typeof rec['quarter'] === 'string' ? rec['quarter'] : null,
      epsActual:
        typeof rec['epsActual'] === 'number' && Number.isFinite(rec['epsActual'])
          ? rec['epsActual']
          : null,
      epsEstimate:
        typeof rec['epsEstimate'] === 'number' && Number.isFinite(rec['epsEstimate'])
          ? rec['epsEstimate']
          : null,
      epsDifference:
        typeof rec['epsDifference'] === 'number' && Number.isFinite(rec['epsDifference'])
          ? rec['epsDifference']
          : null,
      surprisePercent:
        typeof rec['surprisePercent'] === 'number' && Number.isFinite(rec['surprisePercent'])
          ? rec['surprisePercent']
          : null,
    };
  });
}

function pickRecommendationTrend(m: Record<string, unknown>): unknown[] | null {
  const arr = m['recommendationTrend'];
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr.map((r) => {
    const rec = (r ?? {}) as Record<string, unknown>;
    return {
      period: typeof rec['period'] === 'string' ? rec['period'] : null,
      strongBuy: pickNumber(rec, 'strongBuy'),
      buy: pickNumber(rec, 'buy'),
      hold: pickNumber(rec, 'hold'),
      sell: pickNumber(rec, 'sell'),
      strongSell: pickNumber(rec, 'strongSell'),
    };
  });
}

function pickUpgradeDowngrade(m: Record<string, unknown>): unknown[] | null {
  const arr = m['upgradeDowngradeHistory'];
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr.map((r) => {
    const rec = (r ?? {}) as Record<string, unknown>;
    return {
      date: typeof rec['date'] === 'string' ? rec['date'] : null,
      firm: typeof rec['firm'] === 'string' ? rec['firm'] : null,
      fromGrade: typeof rec['fromGrade'] === 'string' ? rec['fromGrade'] : null,
      toGrade: typeof rec['toGrade'] === 'string' ? rec['toGrade'] : null,
      action: typeof rec['action'] === 'string' ? rec['action'] : null,
    };
  });
}

function pickNumber(m: Record<string, unknown>, key: string): number | null {
  const v = m[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function pickString(m: Record<string, unknown>, key: string): string | null {
  const v = m[key];
  return typeof v === 'string' && v.trim() !== '' ? v : null;
}
function pickBoolean(m: Record<string, unknown>, key: string): boolean | null {
  const v = m[key];
  return typeof v === 'boolean' ? v : null;
}

router.get('/security/:id/overview', async (req, res, next) => {
  try {
    const scoped = await loadSecurityScoped(req, req.params.id);
    if ('error' in scoped) {
      res.status(scoped.error as number).json({ error: 'Security not visible' });
      return;
    }
    const { security } = scoped;
    const m = (security.metadata ?? {}) as Record<string, unknown>;
    const backfill = await ensureOverview(security.id);
    const payload: Record<string, unknown> = {
      securityId: security.id,
      metadataFetchedAt: security.metadataFetchedAt?.toISOString() ?? null,
      backfill,
    };
    for (const key of OVERVIEW_STRING_FIELDS) payload[key] = pickString(m, key);
    for (const key of OVERVIEW_NUMBER_FIELDS) payload[key] = pickNumber(m, key);
    for (const key of OVERVIEW_BOOLEAN_FIELDS) payload[key] = pickBoolean(m, key);
    payload['topHoldings'] = pickTopHoldings(m);
    payload['sectorWeightings'] = pickSectorWeightings(m);
    payload['earningsHistory'] = pickEarningsHistory(m);
    payload['recommendationTrend'] = pickRecommendationTrend(m);
    payload['upgradeDowngradeHistory'] = pickUpgradeDowngrade(m);
    res.json(payload);
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/portfolio/security/:id/news — live Yahoo news search.
 *
 * News goes stale fast and the payload is small enough that caching it in
 * Security.metadata isn't worth the schema churn. Fetched live per request.
 * Errors are swallowed into `{ items: [] }` so a transient Yahoo outage
 * doesn't break the ticker page.
 */
router.get('/security/:id/news', async (req, res, next) => {
  try {
    const scoped = await loadSecurityScoped(req, req.params.id);
    if ('error' in scoped) {
      res.status(scoped.error as number).json({ error: 'Security not visible' });
      return;
    }
    const { security } = scoped;
    const yahooSymbol = toYahooSymbol(security.symbol, security.currency, {
      assetType: security.assetType,
      name: security.name,
    });
    if (yahooSymbol === '') {
      res.json({ securityId: security.id, items: [] });
      return;
    }
    let items: unknown[] = [];
    try {
      const news = await fetchNews(yahooSymbol);
      if (news) items = news;
    } catch (err) {
      // Log but don't fail the request — news is a non-essential surface.
      // eslint-disable-next-line no-console
      console.warn('news_fetch_failed', {
        symbol: yahooSymbol,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    res.json({ securityId: security.id, items });
  } catch (e) {
    next(e);
  }
});

/**
 * GET /api/portfolio/security/:id — full per-security drill payload.
 */
router.get('/security/:id', async (req, res, next) => {
  try {
    const securityId = Number(req.params.id);
    if (!Number.isFinite(securityId) || securityId <= 0) {
      res.status(400).json({ error: 'Invalid security id' });
      return;
    }
    const security = await Security.findByPk(securityId);
    if (!security) {
      res.status(404).json({ error: 'Security not found' });
      return;
    }
    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'investment' },
      order: [['name', 'ASC']],
    });
    const accountIds = accounts.map((a) => a.id);
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    if (accountIds.length === 0) {
      res.status(404).json({ error: 'Security not visible' });
      return;
    }

    // All activities for this security across visible accounts.
    const allActivities = await InvestmentActivity.findAll({
      where: { accountId: accountIds, securityId },
      order: [
        ['tradeDate', 'ASC'],
        ['id', 'ASC'],
      ],
    });
    // All holdings (every snapshot, all dates).
    const allHoldings = await HoldingSnapshot.findAll({
      where: { accountId: accountIds, securityId },
      order: [
        ['statementDate', 'DESC'],
        ['id', 'DESC'],
      ],
    });
    if (allActivities.length === 0 && allHoldings.length === 0) {
      res.status(404).json({ error: 'Security not visible' });
      return;
    }

    const priceMap = await latestPricesBySecurity([securityId]);
    const latestPrice = priceMap.get(securityId);

    // Latest holding per account (for current snapshot fields).
    const latestByAccount = new Map<number, HoldingSnapshot>();
    for (const h of allHoldings) {
      if (!latestByAccount.has(h.accountId)) latestByAccount.set(h.accountId, h);
    }

    // allHoldings is scoped to this one security, so the account's newest
    // statement date is not in that result set — load it across ALL
    // securities. A position whose latest snapshot predates its account's
    // newest statement was absent from that statement, i.e. fully sold
    // (imports write no zero-quantity tombstones; same inference as
    // latestActivePositions). Judged per account so a newer statement on one
    // account never zeroes another's position. A closed account holds nothing
    // now either, as in loadVisibleLatestHoldings.
    const today = resolveHouseholdToday(currentAuth(req).household);
    const staleAccountIds = new Set(
      accounts.filter((a) => a.closedAt != null && a.closedAt <= today).map((a) => a.id),
    );
    if (latestByAccount.size > 0) {
      const newestRows = (await HoldingSnapshot.findAll({
        attributes: [
          'accountId',
          [fn('MAX', col('statement_date')), 'maxStatementDate'],
        ],
        where: { accountId: [...latestByAccount.keys()] },
        group: ['account_id'],
        raw: true,
      })) as unknown as Array<{ accountId: number; maxStatementDate: string }>;
      for (const row of newestRows) {
        const latest = latestByAccount.get(row.accountId);
        if (latest && latest.statementDate < row.maxStatementDate) {
          staleAccountIds.add(row.accountId);
        }
      }
    }

    // Group activities by account.
    const actsByAccount = new Map<number, InvestmentActivity[]>();
    for (const a of allActivities) {
      const list = actsByAccount.get(a.accountId) ?? [];
      list.push(a);
      actsByAccount.set(a.accountId, list);
    }

    const involvedAccountIds = new Set<number>([
      ...latestByAccount.keys(),
      ...actsByAccount.keys(),
    ]);

    type PerAccount = {
      accountId: number;
      accountName: string;
      currentQuantity: number;
      currentMarketValue: number;
      currentCostBasis: number;
      currentUnrealizedGainLoss: number | null;
      /** Of the value, the cost and the gain. The ACB history has its own. */
      currency: string;
      acb: AcbResult;
    };

    // The page adds up accounts, income and realized gains. When they are not all
    // in the security's currency, everything is converted to CAD.
    const held = [...latestByAccount.values()].filter((h) => !staleAccountIds.has(h.accountId));
    const incomeActivities = allActivities.filter((a) => a.activityType === 'dividend' || a.activityType === 'interest');
    const cutoff365 = new Date(Date.now() - 365 * 86400000).toISOString().slice(0, 10);
    const divs365 = await SecurityDividend.findAll({
      where: { securityId, exDividendDate: { [Op.gte]: cutoff365 } },
    });
    const currencies = new Set([
      security.currency,
      ...holdingCurrencies(held, priceMap),
      ...incomeActivities.map((a) => a.currency),
      ...divs365.map((d) => d.currency),
      // A realized gain is in the currency of the account's first activity.
      ...[...actsByAccount.values()].map(([first]) => first.currency),
    ]);
    const isMixed = currencies.size > 1;
    currencies.delete('CAD');
    const rates = await loadRatesToCad(isMixed ? currencies : [], today);
    if (isMixed && refuseWithoutRates(res, currencies, rates)) return;
    const combinedCurrency = isMixed ? 'CAD' : security.currency;
    const convertedFrom = new Set<string>();
    const convert = (amount: number, from: string): number => {
      if (amount === 0 || !from || from === combinedCurrency) return amount;
      convertedFrom.add(from);
      return exchange(amount, from, combinedCurrency, rates) ?? 0;
    };

    const valuedByAccount = new Map(held.map((h) => {
      const { marketValue, costBasis, currency } = valueHolding(h, latestPrice, rates);
      return [h.accountId, { marketValue: convert(marketValue, currency), costBasis: convert(costBasis ?? 0, currency) }];
    }));

    const perAccount: PerAccount[] = [];
    let combinedQty = 0;
    let combinedMv = 0;
    let combinedCost = 0;
    let combinedRealized = 0;
    let combinedDividend = 0;
    let combinedInterest = 0;

    for (const accId of involvedAccountIds) {
      const acctName = accountById.get(accId)?.name ?? String(accId);
      // Fully sold → no current holding; ACB history below still applies.
      const latestHolding = staleAccountIds.has(accId)
        ? undefined
        : latestByAccount.get(accId);
      const acts = actsByAccount.get(accId) ?? [];
      const acbInput: AcbActivity[] = acts.map((r) => ({
        id: r.id,
        tradeDate: r.tradeDate,
        activityType: r.activityType,
        quantity: n(r.quantity),
        amount: n(r.amount),
        currency: r.currency,
        fees: n(r.fees),
        splitRatio: n(r.splitRatio),
        costBasisAllocationPct: n(r.costBasisAllocationPct),
        cashComponent: n(r.cashComponent),
        recipientSecurityId: r.recipientSecurityId ?? null,
      }));
      const { normalized, warnings: fxWarnings } =
        await normalizeActivitiesToCad(acbInput);
      const acb = computeAcb(normalized);
      acb.warnings.push(...fxWarnings);

      const currentQuantity = latestHolding ? n(latestHolding.quantity) ?? 0 : 0;
      const current = valuedByAccount.get(accId);
      const currentMarketValue = current?.marketValue ?? 0;
      const currentCostBasis = current?.costBasis ?? 0;
      const currentUnrealizedGainLoss =
        latestHolding && currentCostBasis !== 0
          ? currentMarketValue - currentCostBasis
          : null;

      perAccount.push({
        accountId: accId,
        accountName: acctName,
        currentQuantity,
        currentMarketValue,
        currentCostBasis,
        currentUnrealizedGainLoss,
        currency: combinedCurrency,
        acb,
      });

      combinedQty += currentQuantity;
      combinedMv += currentMarketValue;
      combinedCost += currentCostBasis;
      combinedRealized += convert(acb.realizedTotal, acb.currency);
    }
    for (const a of incomeActivities) {
      // Preserve sign so interest charges aren't counted as income (#554).
      const amt = convert(n(a.amount) ?? 0, a.currency);
      if (a.activityType === 'dividend') combinedDividend += amt;
      else combinedInterest += amt;
    }

    const activitiesDto = allActivities.map((a) => ({
      id: a.id,
      accountId: a.accountId,
      accountName: accountById.get(a.accountId)?.name ?? String(a.accountId),
      activityType: a.activityType,
      tradeDate: a.tradeDate,
      settlementDate: a.settlementDate,
      description: a.description,
      quantity: n(a.quantity),
      price: n(a.price),
      amount: n(a.amount),
      fees: n(a.fees),
      currency: a.currency,
    }));
    const holdingsDto = allHoldings.map((h) => ({
      id: h.id,
      accountId: h.accountId,
      accountName: accountById.get(h.accountId)?.name ?? String(h.accountId),
      statementDate: h.statementDate,
      quantity: n(h.quantity) ?? 0,
      price: n(h.price),
      marketValue: n(h.marketValue),
      costBasis: n(h.costBasis),
      unrealizedGainLoss: n(h.unrealizedGainLoss),
      currency: h.currency,
    }));

    // Today change %: the latest SecurityPrice quote (refreshed via /prices/refresh)
    // against the close before the quote's own day.
    const latestDaily = await SecurityDailyPrice.findOne({
      where: { securityId },
      order: [['date', 'DESC']],
    });
    const todayPriceQuote = latestPrice ? Number(latestPrice.price) : null;
    const quotedOn = latestPrice ? quoteDay(latestPrice.pricedAt, security.assetType) : null;
    const closeBeforeQuote = quotedOn
      ? previousClose(
          await SecurityDailyPrice.findAll({
            where: { securityId, date: { [Op.lt]: quotedOn } },
            order: [['date', 'DESC']],
            limit: 1,
          }),
          quotedOn,
        )
      : null;
    const prevClose = closeBeforeQuote ? Number(closeBeforeQuote.adjClose) : null;
    const todayChangePct =
      todayPriceQuote != null && prevClose != null && prevClose !== 0
        ? ((todayPriceQuote - prevClose) / prevClose) * 100
        : null;

    // 30-day return %: ((todayPrice + dividends_in_30d_per_unit) - price_30d_ago) / price_30d_ago
    const cutoff30 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const price30 = await SecurityDailyPrice.findOne({
      where: { securityId, date: { [Op.lte]: cutoff30 } },
      order: [['date', 'DESC']],
    });
    const divs30 = await SecurityDividend.findAll({
      where: { securityId, exDividendDate: { [Op.gte]: cutoff30 } },
    });
    // Per unit, so in the currency of the security's prices.
    const divPerUnit30 = divs30.reduce(
      (s, d) => s + (exchange(Number(d.amount), d.currency, security.currency, rates) ?? 0), 0,
    );
    // Base must be the raw close: adjClose is already deflated by the window's
    // dividends, and divPerUnit30 adds them explicitly (double count otherwise).
    const price30Val = price30 ? Number(price30.close) : null;
    const todayForReturn = todayPriceQuote ?? (latestDaily ? Number(latestDaily.adjClose) : null);
    const thirtyDayReturnPct =
      price30Val != null && price30Val !== 0 && todayForReturn != null
        ? ((todayForReturn + divPerUnit30 - price30Val) / price30Val) * 100
        : null;

    // Yield on cost (TTM)
    const divPerUnit365 = divs365.reduce((s, d) => s + convert(Number(d.amount), d.currency), 0);
    const yieldOnCostPct =
      combinedCost > 0 && combinedQty > 0
        ? ((divPerUnit365 * combinedQty) / combinedCost) * 100
        : null;

    res.json({
      security: {
        id: security.id,
        symbol: security.symbol,
        name: security.name,
        assetType: security.assetType,
        currency: security.currency,
      },
      perAccount,
      combined: {
        currentQuantity: combinedQty,
        currentMarketValue: combinedMv,
        currentCostBasis: combinedCost,
        realizedTotal: combinedRealized,
        income: { dividend: combinedDividend, interest: combinedInterest },
        currency: combinedCurrency,
        todayChangePct,
        thirtyDayReturnPct,
        yieldOnCostPct,
        ratesUsed: mergeRates(
          holdingRatesUsed(held, priceMap, () => combinedCurrency, rates), ratesUsedFor(convertedFrom, rates),
        ),
      },
      activities: activitiesDto,
      holdings: holdingsDto,
      latestPrice: latestPrice
        ? {
            price: n(latestPrice.price) ?? 0,
            pricedAt: latestPrice.pricedAt.toISOString(),
            provider: latestPrice.provider,
            currency: latestPrice.currency,
          }
        : null,
    });
  } catch (e) {
    next(e);
  }
});

/**
 * Project a security's persisted activities for one account into the ACB
 * engine and return the resulting cost-base state. Used by the corporate-
 * action endpoint to size the basis transferred to a recipient security
 * (spin_off / merger). FX normalization runs so a mixed-currency stream
 * resolves to a single base before the walk.
 */
async function computeAccountSecurityAcb(
  accountId: number,
  securityId: number,
  txn?: SequelizeTransaction
): Promise<AcbResult> {
  const acts = await InvestmentActivity.findAll({
    where: { accountId, securityId },
    order: [
      ['tradeDate', 'ASC'],
      ['id', 'ASC'],
    ],
    transaction: txn,
  });
  const acbInput: AcbActivity[] = acts.map((r) => ({
    id: r.id,
    tradeDate: r.tradeDate,
    activityType: r.activityType,
    quantity: n(r.quantity),
    amount: n(r.amount),
    currency: r.currency,
    fees: n(r.fees),
    splitRatio: n(r.splitRatio),
    costBasisAllocationPct: n(r.costBasisAllocationPct),
    cashComponent: n(r.cashComponent),
    recipientSecurityId: r.recipientSecurityId ?? null,
  }));
  const { normalized } = await normalizeActivitiesToCad(acbInput);
  return computeAcb(normalized);
}

const CORP_ACTION_LABELS: Record<string, string> = {
  dividend_in_kind: 'Dividend in kind (stock dividend)',
  spin_off: 'Spin-off',
  merger: 'Merger / acquisition',
  return_of_capital: 'Return of capital',
};

/**
 * GET /api/portfolio/securities — the caller household's securities as
 * lightweight `{ id, symbol, name }` rows. Backs the recipient-security
 * picker on the manual corporate-action form (spin_off / merger), where
 * the target may be a newly issued security the household does not yet
 * hold, so the held-positions list is not sufficient.
 */
router.get('/securities', async (req, res, next) => {
  try {
    const { household } = currentAuth(req);
    const securities = await Security.findAll({
      where: { householdId: household.id },
      order: [
        ['symbol', 'ASC'],
        ['name', 'ASC'],
      ],
    });
    res.json({
      securities: securities.map((s) => ({
        id: s.id,
        symbol: s.symbol,
        name: s.name,
      })),
    });
  } catch (e) {
    next(e);
  }
});

/**
 * POST /api/portfolio/activities — manual entry of a corporate action
 * (issue #301). Accepts the four corporate-action types and persists the
 * activity with synthesized manual provenance. For the cross-security
 * actions (spin_off / merger) it also writes a `transfer_in` basis
 * injection onto the recipient security's stream inside one transaction,
 * so the single-security ACB engine reflects the moved basis on the next
 * on-read derivation. ACB itself is never persisted — the drill route
 * re-derives it — so there is nothing to recompute here beyond the writes.
 */
router.post('/activities', async (req, res, next) => {
  try {
    const { household } = currentAuth(req);
    const body = (req.body ?? {}) as Record<string, unknown>;

    const accountId = Number(body.accountId);
    const securityId = Number(body.securityId);
    const activityType = typeof body.activityType === 'string' ? body.activityType : '';
    const tradeDate = typeof body.tradeDate === 'string' ? body.tradeDate : '';
    const quantity = n(body.quantity);
    const amount = n(body.amount);
    const recipientSecurityId =
      body.recipientSecurityId == null ? null : Number(body.recipientSecurityId);
    const costBasisAllocationPct = n(body.costBasisAllocationPct);
    const cashComponent = n(body.cashComponent);

    if (!CORP_ACTION_LABELS[activityType]) {
      res.status(400).json({
        error: 'Unsupported activity type for manual entry',
        code: 'UNSUPPORTED_ACTIVITY_TYPE',
      });
      return;
    }
    if (!Number.isFinite(accountId) || accountId <= 0) {
      res.status(400).json({ error: 'Invalid account id', code: 'INVALID_ACCOUNT' });
      return;
    }
    if (!Number.isFinite(securityId) || securityId <= 0) {
      res.status(400).json({ error: 'Invalid security id', code: 'INVALID_SECURITY' });
      return;
    }
    if (!tradeDate) {
      res.status(400).json({ error: 'Trade date is required', code: 'TRADE_DATE_REQUIRED' });
      return;
    }

    // Account must be a visible investment account in the caller's household.
    const account = await Account.findOne({
      where: { ...visibleAccountWhere(req), id: accountId, accountType: 'investment' },
    });
    if (!account) {
      res.status(404).json({ error: 'Account not found', code: 'ACCOUNT_NOT_FOUND' });
      return;
    }

    // Security must belong to the caller's household.
    const security = await Security.findOne({
      where: { id: securityId, householdId: household.id },
    });
    if (!security) {
      res.status(404).json({ error: 'Security not found', code: 'SECURITY_NOT_FOUND' });
      return;
    }

    // Per-type field validation (pure; shared with the form's mirror).
    const verdict = validateCorporateAction({
      activityType,
      quantity,
      amount,
      recipientSecurityId,
      costBasisAllocationPct,
      cashComponent,
    });
    if (!verdict.ok) {
      res.status(400).json({ error: verdict.message, code: verdict.code });
      return;
    }

    // Recipient security (spin_off / merger) must also be in the household.
    let recipientSecurity: Security | null = null;
    if (recipientSecurityId != null) {
      recipientSecurity = await Security.findOne({
        where: { id: recipientSecurityId, householdId: household.id },
      });
      if (!recipientSecurity) {
        res.status(400).json({
          error: 'Pick the new security.',
          code: 'RECIPIENT_SECURITY_NOT_FOUND',
        });
        return;
      }
    }

    const currency = security.currency || 'CAD';
    const manualFingerprint = `manual:${crypto.randomUUID()}`;

    const result = await sequelize.transaction(async (txn) => {
      // For the cross-security actions, size the basis to move to the
      // recipient from the parent's state as of just BEFORE this action.
      // Read it first — the merger branch on the parent's own stream zeros
      // the position, so deriving it after the primary write would lose it.
      let injectedBasis: number | null = null;
      if (recipientSecurityId != null && quantity != null) {
        const parentAcb = await computeAccountSecurityAcb(accountId, securityId, txn);
        const parentBasis = parentAcb.finalState.totalCost;
        const parentQty = parentAcb.finalState.quantity;
        if (activityType === 'spin_off') {
          injectedBasis = parentBasis * (costBasisAllocationPct as number);
        } else {
          // merger: residual basis = parentBasis minus the cash proceeds
          // (cashComponent per source share), floored at zero.
          const cashProceeds = (cashComponent ?? 0) * parentQty;
          injectedBasis = Math.max(parentBasis - cashProceeds, 0);
        }
      }

      const activity = await InvestmentActivity.create(
        {
          accountId,
          householdId: household.id,
          securityId,
          activityType,
          tradeDate,
          settlementDate: null,
          description: CORP_ACTION_LABELS[activityType],
          quantity: quantity != null ? quantity.toString() : null,
          price: null,
          amount: amount != null ? amount.toString() : null,
          fees: null,
          splitRatio: null,
          recipientSecurityId,
          costBasisAllocationPct:
            costBasisAllocationPct != null ? costBasisAllocationPct.toString() : null,
          cashComponent: cashComponent != null ? cashComponent.toString() : null,
          currency,
          sourceReference: null,
          sourceRowFingerprint: manualFingerprint,
          importBatch: 'manual',
        },
        { transaction: txn }
      );

      // Cross-security basis injection: move the allocated/residual basis to
      // the recipient security as a `transfer_in` (book cost added, no
      // realized event). The parent reduction itself is expressed by the
      // spin_off / merger branch of the ACB engine on the parent's stream.
      let recipientActivity: InvestmentActivity | null = null;
      if (recipientSecurityId != null && quantity != null && injectedBasis != null) {
        recipientActivity = await InvestmentActivity.create(
          {
            accountId,
            householdId: household.id,
            securityId: recipientSecurityId,
            activityType: 'transfer_in',
            tradeDate,
            settlementDate: null,
            description: `Basis from ${CORP_ACTION_LABELS[activityType]} of ${security.symbol || securityId}`,
            quantity: quantity.toString(),
            price: null,
            amount: injectedBasis.toString(),
            fees: null,
            splitRatio: null,
            recipientSecurityId: null,
            costBasisAllocationPct: null,
            cashComponent: null,
            currency,
            sourceReference: manualFingerprint,
            sourceRowFingerprint: `manual:${crypto.randomUUID()}`,
            importBatch: 'manual',
          },
          { transaction: txn }
        );
      }

      return { activity, recipientActivity };
    });

    const toDto = (a: InvestmentActivity) => ({
      id: a.id,
      accountId: a.accountId,
      securityId: a.securityId,
      activityType: a.activityType,
      tradeDate: a.tradeDate,
      quantity: n(a.quantity),
      amount: n(a.amount),
      recipientSecurityId: a.recipientSecurityId ?? null,
      costBasisAllocationPct: n(a.costBasisAllocationPct),
      cashComponent: n(a.cashComponent),
      currency: a.currency,
    });

    res.status(201).json({
      activity: toDto(result.activity),
      recipientActivity: result.recipientActivity ? toDto(result.recipientActivity) : null,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/sparklines', async (req, res, next) => {
  try {
    const rawRange = req.query.range;
    if (rawRange !== undefined && rawRange !== '30d') {
      res.status(400).json({ error: 'Unsupported range; only "30d" is currently supported' });
      return;
    }

    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'investment' },
      attributes: ['id'],
    });
    const accountIds = accounts.map((a) => a.id);
    if (accountIds.length === 0) {
      res.json({ range: '30d', bySecurityId: {} });
      return;
    }

    // Securities the caller actually has activity or holdings for.
    const [activitySecIds, holdingSecIds] = await Promise.all([
      InvestmentActivity.findAll({
        where: { accountId: accountIds, securityId: { [Op.ne]: null as any } },
        attributes: ['securityId'],
        group: ['securityId'],
      }),
      HoldingSnapshot.findAll({
        where: { accountId: accountIds, securityId: { [Op.ne]: null as any } },
        attributes: ['securityId'],
        group: ['securityId'],
      }),
    ]);
    const securityIds = Array.from(
      new Set(
        [
          ...activitySecIds.map((a) => a.securityId),
          ...holdingSecIds.map((h) => h.securityId),
        ].filter((id): id is number => typeof id === 'number'),
      ),
    );
    if (securityIds.length === 0) {
      res.json({ range: '30d', bySecurityId: {} });
      return;
    }

    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const rows = await SecurityDailyPrice.findAll({
      where: {
        securityId: securityIds,
        date: { [Op.gte]: cutoff },
      },
      order: [['securityId', 'ASC'], ['date', 'ASC']],
    });

    const bySecurityId: Record<number, Array<{ date: string; close: number }>> = {};
    for (const row of rows) {
      const arr = bySecurityId[row.securityId] ?? (bySecurityId[row.securityId] = []);
      arr.push({ date: row.date, close: Number(row.adjClose) });
    }

    res.json({ range: '30d', bySecurityId });
  } catch (e) {
    next(e);
  }
});

router.get('/by-account-type', async (req, res, next) => {
  try {
    const accounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), accountType: 'investment' },
      order: [['name', 'ASC']],
    });
    if (accounts.length === 0) {
      res.json({ buckets: [], warnings: [], harvestCandidates: [], ratesUsed: [] });
      return;
    }
    const accountIds = accounts.map((a) => a.id);
    const accountById = new Map(accounts.map((a) => [a.id, a]));

    const { latestHoldings } = await loadVisibleLatestHoldings(req);
    const securityIdsRaw = [...new Set(latestHoldings.map((h) => h.securityId))];

    const securities = await Security.findAll({ where: { id: securityIdsRaw } });
    const securityById = new Map(securities.map((s) => [s.id, s]));

    const prices = await latestPricesBySecurity(securityIdsRaw);
    const metricsCtx = await loadMetricsContext({
      securityIds: securityIdsRaw,
      currencies: holdingCurrencies(latestHoldings, prices),
      accountIds,
    });

    const dividendRows = await SecurityDividend.findAll({
      where: { securityId: securityIdsRaw },
      attributes: ['securityId'],
      group: ['securityId'],
    });
    const hasDividendsSet = new Set(dividendRows.map((d) => d.securityId));

    type BucketRow = {
      securityId: number
      symbol: string
      name: string | null
      assetType: string | null
      accountId: number
      accountName: string
      quantity: number
      currency: string
      marketValue: number
      marketValueCad: number | null
      costBasis: number | null
      unrealizedGainCad: number | null
      weightInBucketPct: number | null
      flags: RowFlag[]
    };

    type Bucket = {
      taxStatus: typeof TAX_STATUS_ORDER[number]
      label: string
      accounts: Array<{ id: number; name: string; currency: string }>
      holdingsCount: number
      totalCadMV: number | null
      allocationByAssetType: Array<{ assetType: string | null; marketValueCad: number; percentage: number }>
      rows: BucketRow[]
    };

    const bucketMap = new Map<string, Bucket>();
    for (const acct of accounts) {
      const taxStatus = (acct.taxStatus ?? 'n_a') as typeof TAX_STATUS_ORDER[number];
      let bucket = bucketMap.get(taxStatus);
      if (!bucket) {
        bucket = {
          taxStatus,
          label: TAX_STATUS_LABELS[taxStatus],
          accounts: [],
          holdingsCount: 0,
          totalCadMV: 0,
          allocationByAssetType: [],
          rows: [],
        };
        bucketMap.set(taxStatus, bucket);
      }
      bucket.accounts.push({
        id: acct.id,
        name: acct.name,
        currency: acct.defaultCurrency ?? 'CAD',
      });
    }

    const warnings: Array<{ kind: RowFlag; securityId: number; symbol: string; accountName: string; text: string }> = [];

    for (const holding of latestHoldings) {
      const security = securityById.get(holding.securityId);
      const account = accountById.get(holding.accountId);
      if (!security || !account) continue;
      const acctTaxStatus = (account.taxStatus ?? 'n_a') as typeof TAX_STATUS_ORDER[number];
      const bucket = bucketMap.get(acctTaxStatus);
      if (!bucket) continue;

      const { marketValue, costBasis: cost, currency } = valueHolding(
        holding, prices.get(holding.securityId), metricsCtx.fxRates,
      );
      const qty = n(holding.quantity) ?? 0;
      const marketValueCad = exchange(marketValue, currency, 'CAD', metricsCtx.fxRates);
      const costBasisCad = cost == null ? null : exchange(cost, currency, 'CAD', metricsCtx.fxRates);
      const unrealizedGainCad =
        marketValueCad != null && costBasisCad != null ? marketValueCad - costBasisCad : null;

      const flags = rowFlags({
        security: {
          symbol: security.symbol,
          currency: security.currency,
          assetType: security.assetType,
          metadata: (security.metadata ?? null) as Record<string, unknown> | null,
        },
        account: { taxStatus: acctTaxStatus },
        hasDividends: hasDividendsSet.has(security.id),
      });

      bucket.rows.push({
        securityId: security.id,
        symbol: security.symbol,
        name: security.name,
        assetType: security.assetType,
        accountId: holding.accountId,
        accountName: account.name,
        quantity: qty,
        currency,
        marketValue,
        marketValueCad,
        costBasis: cost,
        unrealizedGainCad,
        weightInBucketPct: null,
        flags,
      });
      bucket.holdingsCount += 1;

      if (bucket.totalCadMV != null && marketValueCad != null) {
        bucket.totalCadMV += marketValueCad;
      } else {
        bucket.totalCadMV = null;
      }

      for (const flag of flags) {
        if (flag === 'fixed_income_in_non_reg' || flag === 'us_payer_in_tfsa') {
          warnings.push({
            kind: flag,
            securityId: security.id,
            symbol: security.symbol,
            accountName: account.name,
            text:
              flag === 'fixed_income_in_non_reg'
                ? `Fixed income (${security.symbol}) held in non-registered account ${account.name} — consider moving to a registered account.`
                : `US dividend payer (${security.symbol}) held in TFSA ${account.name} — 15% US withholding tax cannot be recovered.`,
          });
        }
      }
    }

    for (const bucket of bucketMap.values()) {
      if (bucket.totalCadMV != null && bucket.totalCadMV > 0) {
        for (const row of bucket.rows) {
          if (row.marketValueCad != null) {
            row.weightInBucketPct = (row.marketValueCad / bucket.totalCadMV) * 100;
          }
        }
      }
      const byAssetType = new Map<string, number>();
      let allocatableTotal = 0;
      for (const row of bucket.rows) {
        if (row.marketValueCad == null) continue;
        const key = row.assetType ?? 'Other';
        byAssetType.set(key, (byAssetType.get(key) ?? 0) + row.marketValueCad);
        allocatableTotal += row.marketValueCad;
      }
      bucket.allocationByAssetType = [...byAssetType.entries()].map(([assetType, marketValueCad]) => ({
        assetType: assetType === 'Other' ? null : assetType,
        marketValueCad,
        percentage: allocatableTotal > 0 ? (marketValueCad / allocatableTotal) * 100 : 0,
      }));
    }

    const buckets = TAX_STATUS_ORDER
      .map((status) => bucketMap.get(status))
      .filter((b): b is Bucket => b != null);

    const nrBucket = bucketMap.get('non_registered');
    const candidatesRaw = (nrBucket?.rows ?? [])
      .map((row) => {
        const c = harvestCandidate({
          securityId: row.securityId,
          symbol: row.symbol,
          accountId: row.accountId,
          accountName: row.accountName,
          costBasisCad: row.unrealizedGainCad != null && row.marketValueCad != null
            ? row.marketValueCad - row.unrealizedGainCad
            : null,
          marketValueCad: row.marketValueCad,
        });
        if (!c) return null;
        return { row, unrealizedLossCad: c.unrealizedLossCad };
      })
      .filter((x): x is { row: BucketRow; unrealizedLossCad: number } => x != null);

    const windowStart = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const windowEnd = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const candidateSecIds = candidatesRaw.map((c) => c.row.securityId);
    const recentBuys = candidateSecIds.length > 0
      ? await InvestmentActivity.findAll({
          where: {
            accountId: accountIds,
            securityId: candidateSecIds,
            activityType: ['buy', 'reinvestment'],
            tradeDate: { [Op.between]: [windowStart, windowEnd] },
          },
          attributes: ['securityId', 'accountId', 'tradeDate'],
        })
      : [];
    const buysBySec = new Map<number, Array<{ accountId: number; tradeDate: string }>>();
    for (const b of recentBuys) {
      const sid = b.securityId;
      if (sid == null) continue;
      const arr = buysBySec.get(sid) ?? [];
      arr.push({ accountId: b.accountId, tradeDate: b.tradeDate });
      buysBySec.set(sid, arr);
    }

    const harvestCandidates = candidatesRaw.map(({ row, unrealizedLossCad }) => {
      const buys = buysBySec.get(row.securityId) ?? [];
      const superficialLossWarning = buys.length > 0;
      const detail = superficialLossWarning
        ? `Buy/reinvestment in ${buys.map((b) => {
            const acctName = accountById.get(b.accountId)?.name ?? `account ${b.accountId}`;
            return `${acctName} on ${b.tradeDate}`;
          }).join('; ')} within ±30 days of today.`
        : null;
      return {
        securityId: row.securityId,
        symbol: row.symbol,
        accountId: row.accountId,
        accountName: row.accountName,
        unrealizedLossCad,
        superficialLossWarning,
        superficialLossDetail: detail,
      };
    });

    const ratesUsed = ratesUsedFor(holdingCurrencies(latestHoldings, prices), metricsCtx.fxRates);
    res.json({ buckets, warnings, harvestCandidates, ratesUsed });
  } catch (e) {
    next(e);
  }
});

router.post('/prices/refresh', async (req, res, next) => {
  try {
    const { household } = currentAuth(req);
    const securities = await Security.findAll({
      where: {
        householdId: household.id,
        symbol: { [Op.ne]: '' },
      },
      order: [['symbol', 'ASC']],
    });
    const latest = await latestPricesBySecurity(securities.map((s) => s.id));
    const results = [];

    for (const security of securities) {
      const cached = latest.get(security.id);
      if (
        cached &&
        Date.now() - cached.fetchedAt.getTime() < PRICE_CACHE_MS
      ) {
        results.push({
          symbol: security.symbol,
          status: 'cached',
          price: n(cached.price),
          fetchedAt: cached.fetchedAt.toISOString(),
        });
        continue;
      }
      const candidates = enumerateYahooSymbols(security.symbol, {
        currency: security.currency,
        assetType: security.assetType,
        name: security.name,
      });
      let quoteSettled = false;
      for (let i = 0; i < candidates.length && !quoteSettled; i++) {
        const yahooSymbol = candidates[i];
        const isLast = i === candidates.length - 1;
        try {
          const quote = await fetchQuote(yahooSymbol);
          if (!quote) {
            await recordCall({
              function: 'QUOTE',
              symbol: yahooSymbol,
              status: 'not_found',
            });
            if (isLast) {
              results.push({ symbol: security.symbol, status: 'not_found' });
              quoteSettled = true;
            }
            continue;
          }
          const row = await SecurityPrice.create({
            securityId: security.id,
            provider: YAHOO_PROVIDER,
            symbol: security.symbol,
            pricedAt: quote.pricedAt,
            price: String(quote.price),
            currency: security.currency,
            fetchedAt: new Date(),
          });
          await recordCall({
            function: 'QUOTE',
            symbol: yahooSymbol,
            status: 'ok',
          });
          results.push({
            symbol: security.symbol,
            status: 'refreshed',
            price: quote.price,
            fetchedAt: row.fetchedAt.toISOString(),
          });
          quoteSettled = true;
        } catch (e) {
          const message = e instanceof Error ? e.message : 'Quote refresh failed';
          const isProviderErr = e instanceof YahooFinanceError;
          const isRateLimit =
            isProviderErr && (e.httpStatus === 429 || /rate.?limit/i.test(e.message));
          await recordCall({
            function: 'QUOTE',
            symbol: yahooSymbol,
            status: isRateLimit ? 'rate_limited' : 'error',
            httpStatus: isProviderErr ? e.httpStatus : null,
            errorMessage: message.slice(0, 1024),
          });
          results.push({
            symbol: security.symbol,
            status: isRateLimit ? 'rate_limited' : 'error',
            error: message,
          });
          quoteSettled = true;
        }
      }
    }
    res.json({ provider: YAHOO_PROVIDER, results });
  } catch (e) {
    next(e);
  }
});

router.get('/forward-income', async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    const householdId = auth.household.id;

    // 1. Trigger lazy rebuild if any row stale, or no rows yet but household has holdings
    const [staleCount, totalRows, holdingsResult] = await Promise.all([
      PortfolioForwardProjection.count({
        where: { householdId, staleAt: { [Op.ne]: null } },
      }),
      PortfolioForwardProjection.count({ where: { householdId } }),
      loadVisibleLatestHoldings(req),
    ]);
    const { latestHoldings, accounts } = holdingsResult;
    if (staleCount > 0 || (totalRows === 0 && latestHoldings.length > 0)) {
      await rebuildForwardProjectionsForHousehold(householdId);
    }

    // 2. Per-security qty totals + per (account, security) qty for apportionment.
    // These come from the accounts the caller may see, and everything below is
    // sized by them: the stored projection rows add up the whole household.
    const acctById = new Map(accounts.map((a) => [a.id, a]));
    interface AcctSecPair { accountId: number; securityId: number; qty: number; mvNative: number; costNative: number; currency: string; taxStatus: string; }
    const pairs: AcctSecPair[] = [];
    const totalQtyBySec = new Map<number, number>();
    for (const h of latestHoldings) {
      const qty = Number(h.quantity);
      if (qty === 0) continue;
      const mv = Number(h.marketValue ?? 0);
      const cost = Number(h.costBasis ?? 0);
      const acct = acctById.get(h.accountId);
      const taxStatus = acct?.taxStatus ?? 'n_a';
      pairs.push({
        accountId: h.accountId, securityId: h.securityId, qty,
        mvNative: mv, costNative: cost, currency: h.currency, taxStatus,
      });
      totalQtyBySec.set(h.securityId, (totalQtyBySec.get(h.securityId) ?? 0) + qty);
    }

    // 3. Reload after rebuild, for the per-share rates and payment dates of the
    // securities the caller holds.
    const rows = await PortfolioForwardProjection.findAll({
      where: { householdId, securityId: { [Op.in]: [...totalQtyBySec.keys()] } },
    });
    const securities = await Security.findAll({ where: { id: rows.map((r) => r.securityId) } });
    const secById = new Map(securities.map((s) => [s.id, s]));
    const projectedIncomeNative = (r: PortfolioForwardProjection): number =>
      Math.round(
        (totalQtyBySec.get(r.securityId) ?? 0) *
          (Number(r.annualDividendPerShare) + Number(r.annualInterestPerShare)) *
          100,
      ) / 100;

    // 4. FX rates (today) for what the securities pay in and what the statements
    // are printed in: a US stock's value and cost can be printed in CAD.
    const asOf = new Date();
    const paying = new Set(rows.map((r) => r.securityId));
    const currencies = new Set([
      ...rows.map((r) => r.currency),
      ...pairs.filter((p) => paying.has(p.securityId)).map((p) => p.currency),
    ]);
    currencies.delete('CAD');
    const rates = await loadRatesToCad(currencies, asOf.toISOString().slice(0, 10));
    if (refuseWithoutRates(res, currencies, rates)) return;
    const convert = (amount: number, from: string, to: string) => exchange(amount, from, to, rates) ?? 0;

    // 5. Build per-row output + accumulate totals
    let totalAnnualCad = 0;
    let totalMvCad = 0;
    let totalCostCad = 0;
    const byCurrencyTotal = new Map<string, number>();
    const outRows = rows.map((r) => {
      const sec = secById.get(r.securityId);
      const qty = totalQtyBySec.get(r.securityId) ?? 0;
      const held = pairs.filter((p) => p.securityId === r.securityId);
      const mvNative = held.reduce((sum, p) => sum + convert(p.mvNative, p.currency, r.currency), 0);
      const costNative = held.reduce((sum, p) => sum + convert(p.costNative, p.currency, r.currency), 0);
      const projNative = projectedIncomeNative(r);
      const projCad = convert(projNative, r.currency, 'CAD');
      const forwardYieldPct = mvNative > 0 ? (projNative / mvNative) * 100 : 0;
      const forwardYieldOnCostPct = costNative > 0 ? (projNative / costNative) * 100 : 0;
      totalAnnualCad += projCad;
      totalMvCad += convert(mvNative, r.currency, 'CAD');
      totalCostCad += convert(costNative, r.currency, 'CAD');
      byCurrencyTotal.set(r.currency, (byCurrencyTotal.get(r.currency) ?? 0) + projNative);
      return {
        securityId: r.securityId,
        symbol: sec?.symbol ?? '',
        name: sec?.name ?? '',
        assetType: sec?.assetType ?? null,
        currency: r.currency,
        qty,
        currentMvNative: mvNative,
        costBasisNative: costNative,
        annualDividendPerShare: Number(r.annualDividendPerShare),
        annualInterestPerShare: Number(r.annualInterestPerShare),
        projectedAnnualIncomeNative: projNative,
        projectedAnnualIncomeCad: projCad,
        forwardYieldPct,
        forwardYieldOnCostPct,
        cadenceLabel: r.cadenceLabel,
        cvPct: r.cvPct === null ? null : Number(r.cvPct),
        unreliable: r.unreliable,
        nextExDivDates: r.nextExDivDates.map((d) => ({
          date: d.date,
          estimatedPerShare: d.estimatedPerShare,
          estimatedTotal: d.estimatedPerShare * qty,
          kind: d.kind,
        })),
      };
    });

    // 6. byTaxStatus + byAssetType — apportion per-security income across accounts by qty
    const taxMap = new Map<string, Map<string, number>>();
    const assetMap = new Map<string, Map<string, number>>();
    const projBySec = new Map(rows.map((r) => [r.securityId, projectedIncomeNative(r)]));
    const currencyBySec = new Map(rows.map((r) => [r.securityId, r.currency]));
    for (const p of pairs) {
      const proj = projBySec.get(p.securityId);
      const totalQty = totalQtyBySec.get(p.securityId) ?? 0;
      if (proj == null || totalQty === 0) continue;
      const share = (p.qty / totalQty) * proj;
      const cur = currencyBySec.get(p.securityId) ?? p.currency;
      // tax
      if (!taxMap.has(p.taxStatus)) taxMap.set(p.taxStatus, new Map());
      taxMap.get(p.taxStatus)!.set(cur, (taxMap.get(p.taxStatus)!.get(cur) ?? 0) + share);
      // asset
      const sec = secById.get(p.securityId);
      const assetType = sec?.assetType ?? 'other';
      if (!assetMap.has(assetType)) assetMap.set(assetType, new Map());
      assetMap.get(assetType)!.set(cur, (assetMap.get(assetType)!.get(cur) ?? 0) + share);
    }
    const byTaxStatus = [...taxMap.entries()].map(([taxStatus, byCur]) => ({
      taxStatus: taxStatus as PortfolioForwardIncome['byTaxStatus'][number]['taxStatus'],
      byCurrency: [...byCur.entries()].map(([currency, amount]) => ({ currency, amount })),
      totalCad: [...byCur.entries()].reduce((s, [c, a]) => s + convert(a, c, 'CAD'), 0),
    }));
    const byAssetType = [...assetMap.entries()].map(([assetType, byCur]) => ({
      assetType,
      byCurrency: [...byCur.entries()].map(([currency, amount]) => ({ currency, amount })),
      totalCad: [...byCur.entries()].reduce((s, [c, a]) => s + convert(a, c, 'CAD'), 0),
    }));

    // 7. upcoming90d (flatten + sort)
    const upcoming: PortfolioForwardIncome['upcoming90d'] = [];
    for (const out of outRows) {
      for (const d of out.nextExDivDates) {
        upcoming.push({
          date: d.date,
          securityId: out.securityId,
          symbol: out.symbol,
          estimatedTotalNative: d.estimatedTotal,
          estimatedTotalCad: convert(d.estimatedTotal, out.currency, 'CAD'),
          currency: out.currency,
          kind: d.kind,
        });
      }
    }
    upcoming.sort((a, b) => a.date.localeCompare(b.date));

    // 8. caveats
    const unreliableSecurityIds = outRows.filter((r) => r.unreliable).map((r) => r.securityId);
    const holdingsWithoutHistory = outRows
      .filter((r) => r.cadenceLabel === 'none')
      .map((r) => ({
        securityId: r.securityId,
        symbol: r.symbol,
        reason: 'no_dividend_history' as const,
      }));

    // 9. totals
    const oldestComputedAt = rows.length === 0
      ? asOf.toISOString()
      : rows.reduce((min, r) => (r.computedAt < min ? r.computedAt : min), rows[0].computedAt).toISOString();

    const response: PortfolioForwardIncome = {
      totals: {
        projectedAnnualIncomeCad: totalAnnualCad,
        projectedAnnualIncomeByCurrency: [...byCurrencyTotal.entries()].map(([currency, amount]) => ({ currency, amount })),
        forwardYieldPct: totalMvCad > 0 ? (totalAnnualCad / totalMvCad) * 100 : 0,
        forwardYieldOnCostPct: totalCostCad > 0 ? (totalAnnualCad / totalCostCad) * 100 : 0,
        computedAt: oldestComputedAt,
        fxRateUsedAt: asOf.toISOString(),
      },
      rows: outRows,
      byTaxStatus,
      byAssetType,
      upcoming90d: upcoming,
      caveats: { unreliableSecurityIds, holdingsWithoutHistory },
    };
    res.json(response);
  } catch (err) {
    next(err);
  }
});

router.get('/performance', async (req, res, next) => {
  try {
    const auth = currentAuth(req);
    const householdId = auth.household.id;
    const householdRow = await Household.findByPk(householdId);
    const benchmarkSymbol = householdRow?.benchmarkSymbol ?? 'SPY';

    const range = (req.query.range as PortfolioPerformanceRange) || '1Y';
    const today = resolveHouseholdToday(auth.household);

    function addDaysIso(iso: string, days: number): string {
      const d = new Date(iso);
      d.setDate(d.getDate() + days);
      return d.toISOString().slice(0, 10);
    }

    const presetRanges: Record<'1M' | '3M' | 'YTD' | '1Y' | 'All', { from: string; to: string }> = {
      '1M': { from: addDaysIso(today, -30), to: today },
      '3M': { from: addDaysIso(today, -90), to: today },
      'YTD': { from: `${today.slice(0, 4)}-01-01`, to: today },
      '1Y': { from: addDaysIso(today, -365), to: today },
      'All': { from: '1970-01-01', to: today },
    };
    // Case-insensitive lookup so 'ALL', 'all', 'All' (etc.) all resolve to the
    // canonical preset key. Without this, an unrecognized-casing range yielded
    // `undefined` and the downstream `.from` access threw a 500 (issue #552).
    const presetKeyByLower = new Map(
      (Object.keys(presetRanges) as Array<keyof typeof presetRanges>).map((k) => [k.toLowerCase(), k]),
    );

    let selectedRange = { from: '', to: '' };
    // The canonical range echoed back in the response (normalized casing).
    let resolvedRange: PortfolioPerformanceRange;
    if (typeof range === 'string' && range.toLowerCase() === 'custom') {
      const from = req.query.from as string | undefined;
      const to = req.query.to as string | undefined;
      if (!from || !to) { res.status(400).json({ error: 'from and to required for custom range' }); return; }
      selectedRange = { from, to };
      resolvedRange = 'custom';
    } else {
      const matchedKey = typeof range === 'string' ? presetKeyByLower.get(range.toLowerCase()) : undefined;
      if (!matchedKey) {
        res.status(400).json({
          error: `Unrecognized range '${String(range)}'. Expected one of: 1M, 3M, YTD, 1Y, All, custom.`,
        });
        return;
      }
      selectedRange = presetRanges[matchedKey];
      resolvedRange = matchedKey;
    }

    const widestFrom = (['1M', '3M', 'YTD', '1Y', 'All'] as const).reduce(
      (min, k) => (presetRanges[k].from < min ? presetRanges[k].from : min),
      selectedRange.from || today,
    );

    const visibleAccounts = await Account.findAll({
      where: { ...visibleAccountWhere(req), householdId },
      attributes: ['id', 'name'],
    });
    const accountMap = new Map(visibleAccounts.map((a) => [a.id, a]));
    const allSnapshots = await PortfolioDailySnapshot.findAll({
      where: {
        householdId,
        accountId: { [Op.in]: [...accountMap.keys()] },
        date: { [Op.gte]: widestFrom, [Op.lte]: selectedRange.to },
      },
      order: [['date', 'ASC']],
    });

    const computeStats = (from: string, to: string): PortfolioPerformanceStats => {
      const inRange = allSnapshots.filter((s) => s.date >= from && s.date <= to);
      const byDate = new Map<string, { mvCad: number; cashFlowCad: number }>();
      for (const s of inRange) {
        const cur = byDate.get(s.date) ?? { mvCad: 0, cashFlowCad: 0 };
        cur.mvCad += Number(s.marketValueCad);
        cur.cashFlowCad += Number(s.cashFlowCad);
        byDate.set(s.date, cur);
      }
      const points: DailyPoint[] = [...byDate.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([date, v]) => ({ date, marketValueCad: v.mvCad, cashFlowCad: v.cashFlowCad }));
      // A return needs a valued day and a later one. Without them computeTwr
      // gives 0, which would read as a flat market rather than as no data.
      const firstValued = points.findIndex((p) => p.marketValueCad !== 0);
      const measurable = firstValued !== -1 && firstValued < points.length - 1;
      const twrPct = measurable ? computeTwr(points) : null;
      const aggSnaps: AggregatedDailySnapshot[] = points.map((p) => ({
        date: p.date, marketValueCad: p.marketValueCad, cashFlowCad: p.cashFlowCad,
      }));
      const finalMv = points.length > 0 ? points[points.length - 1].marketValueCad : 0;
      const mwrPct = computeXirr(buildCashFlowSeries(aggSnaps, finalMv));

      return {
        twrPct,
        mwrPct,
        benchmarkTwrPct: null,
        vsBenchmarkDeltaPct: null,
        startDate: points[0]?.date ?? from,
        endDate: points[points.length - 1]?.date ?? to,
        startValueCad: points[0]?.marketValueCad ?? 0,
        endValueCad: finalMv,
        netCashFlowCad: points.reduce((s, p) => s + p.cashFlowCad, 0),
      };
    };

    const benchmarkSecurity = await Security.findOne({ where: { householdId, symbol: benchmarkSymbol } });
    const benchmarkPrices = benchmarkSecurity
      ? await SecurityDailyPrice.findAll({
          where: { securityId: benchmarkSecurity.id, date: { [Op.gte]: widestFrom, [Op.lte]: selectedRange.to } },
          order: [['date', 'ASC']],
        })
      : [];
    const fxByDate = new Map<string, number>();
    if (benchmarkSecurity && benchmarkSecurity.currency !== 'CAD') {
      const fxRows = await FxRate.findAll({
        where: {
          fromCurrency: benchmarkSecurity.currency,
          toCurrency: 'CAD',
          ratedDate: { [Op.gte]: widestFrom, [Op.lte]: selectedRange.to },
        },
      });
      for (const f of fxRows) fxByDate.set(f.ratedDate, Number(f.rate));
    } else if (benchmarkSecurity) {
      benchmarkPrices.forEach((p) => fxByDate.set(p.date, 1));
    }
    const benchmarkIsPartial = !benchmarkSecurity || benchmarkPrices.length === 0;

    const computeBenchmarkStats = (from: string, to: string, initialCad: number) => {
      const inRange = benchmarkPrices
        .filter((p) => p.date >= from && p.date <= to)
        .map((p) => ({ date: p.date, adjClose: Number(p.adjClose) }));
      const series = computeBenchmarkSeries(inRange, fxByDate, initialCad);
      if (series.length < 2) return { twr: null, series };
      const points: DailyPoint[] = series.map((s) => ({
        date: s.date, marketValueCad: s.valueCad, cashFlowCad: 0,
      }));
      return { twr: computeTwr(points), series };
    };

    const fillBenchmark = (stats: PortfolioPerformanceStats, from: string, to: string): PortfolioPerformanceStats => {
      // The return does not depend on the amount, and a $0 start would erase it.
      const { twr } = computeBenchmarkStats(from, to, stats.startValueCad || 1);
      const vsBenchmarkDeltaPct = stats.twrPct != null && twr != null ? stats.twrPct - twr : null;
      return { ...stats, benchmarkTwrPct: twr, vsBenchmarkDeltaPct };
    };

    const presetStats = {
      '1M': fillBenchmark(computeStats(presetRanges['1M'].from, presetRanges['1M'].to), presetRanges['1M'].from, presetRanges['1M'].to),
      '3M': fillBenchmark(computeStats(presetRanges['3M'].from, presetRanges['3M'].to), presetRanges['3M'].from, presetRanges['3M'].to),
      'YTD': fillBenchmark(computeStats(presetRanges['YTD'].from, presetRanges['YTD'].to), presetRanges['YTD'].from, presetRanges['YTD'].to),
      '1Y': fillBenchmark(computeStats(presetRanges['1Y'].from, presetRanges['1Y'].to), presetRanges['1Y'].from, presetRanges['1Y'].to),
      'All': fillBenchmark(computeStats(presetRanges['All'].from, presetRanges['All'].to), presetRanges['All'].from, presetRanges['All'].to),
    };

    const selectedStats = fillBenchmark(
      computeStats(selectedRange.from, selectedRange.to),
      selectedRange.from, selectedRange.to,
    );

    const seriesByDate = new Map<string, { mvCad: number; isPartial: boolean }>();
    for (const s of allSnapshots) {
      if (s.date < selectedRange.from || s.date > selectedRange.to) continue;
      const cur = seriesByDate.get(s.date) ?? { mvCad: 0, isPartial: false };
      cur.mvCad += Number(s.marketValueCad);
      if (s.isPartial) cur.isPartial = true;
      seriesByDate.set(s.date, cur);
    }
    const benchmarkSelected = computeBenchmarkStats(selectedRange.from, selectedRange.to, selectedStats.startValueCad);
    const benchmarkByDate = new Map(benchmarkSelected.series.map((s) => [s.date, s.valueCad]));
    const series = [...seriesByDate.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([date, v]) => ({
        date,
        portfolioValueCad: v.mvCad,
        benchmarkValueCad: benchmarkByDate.get(date) ?? 0,
        isPartial: v.isPartial,
      }));

    const accountIds = [...new Set(allSnapshots
      .filter((s) => s.date >= selectedRange.from && s.date <= selectedRange.to)
      .map((s) => s.accountId))];
    const totalEnd = selectedStats.endValueCad || 1;
    const byAccount = accountIds.map((accountId) => {
      const inRange = allSnapshots.filter((s) => s.accountId === accountId && s.date >= selectedRange.from && s.date <= selectedRange.to);
      const points: DailyPoint[] = inRange.map((s) => ({
        date: s.date,
        marketValueCad: Number(s.marketValueCad),
        cashFlowCad: Number(s.cashFlowCad),
      }));
      const twrPct = computeTwr(points);
      const endValueCad = points[points.length - 1]?.marketValueCad ?? 0;
      return {
        accountId,
        accountName: accountMap.get(accountId)?.name ?? '',
        twrPct,
        endValueCad,
        weightInPortfolioPct: (endValueCad / totalEnd) * 100,
      };
    });

    const partialSnaps = allSnapshots.filter((s) => s.date >= selectedRange.from && s.date <= selectedRange.to && s.isPartial);
    const partialDaysCount = new Set(partialSnaps.map((s) => s.date)).size;
    const reasonSet = new Set<string>();
    for (const s of partialSnaps) {
      for (const r of s.missingDataReasons ?? []) {
        if (reasonSet.size >= 20) break;
        reasonSet.add(r);
      }
      if (reasonSet.size >= 20) break;
    }
    const caveats = {
      partialDaysCount,
      missingDataReasons: [...reasonSet].slice(0, 20),
      benchmarkSymbol,
      benchmarkIsPartial,
    };

    const response: PortfolioPerformance = {
      range: resolvedRange,
      stats: selectedStats,
      presetStats,
      series,
      byAccount,
      caveats,
    };
    res.json(response);
  } catch (err) {
    next(err);
  }
});

export default router;
