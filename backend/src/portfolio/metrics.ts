/**
 * Portfolio per-row metrics: pure compute helpers + a batch context loader.
 *
 * Both /api/portfolio (Holdings) and /api/portfolio/by-security routes call
 * loadMetricsContext once per request to pre-fetch every security's daily
 * prices, dividends, FX rates, realized totals, and lifetime income, then
 * call the four pure compute helpers per row.
 */
import { Op } from 'sequelize';
import {
  InvestmentActivity,
  Security,
  SecurityDailyPrice,
  SecurityDividend,
  SecurityPrice,
} from '../models';
import { DEFAULT_TIMEZONE, todayInZone } from '../time/householdToday';
import { exchange, loadRatesToCad, type RateToCad } from './ratesToCad';

export type DailyRow = { close: number; adjClose: number; date: string };

/** Null: at least one amount could not be converted, so the total is not known. */
type AmountBySecurity = Map<number, number | null>;

/**
 * Prices, dividends, income and gains are in the security's own currency. A row's
 * value and cost can be in another one (see `valueHolding`), so what compares the
 * two takes the row's currency and converts.
 */
export type MetricsContext = {
  latestDaily: Map<number, DailyRow>
  /** The close today's change is measured from; see `previousClose`. */
  prevDaily: Map<number, DailyRow>
  /**
   * Unadjusted close ~30 days ago. The 30-day return adds the window's
   * dividends explicitly (divPerUnit30d), so the base must be the raw close —
   * adjClose is already deflated by those dividends and would double-count.
   */
  daily30dAgo: Map<number, { close: number }>
  latestQuotes: Map<number, { price: number; currency: string }>
  divPerUnit30d: AmountBySecurity
  divPerUnit365d: AmountBySecurity
  fxRates: Map<string, RateToCad>
  securityCurrency: Map<number, string>
  realizedBySec: AmountBySecurity
  dividendsBySec: AmountBySecurity
  interestBySec: AmountBySecurity
};

export type RowMetrics = {
  todayChangePct: number | null
  thirtyDayReturnPct: number | null
  yieldOnCostPct: number | null
};

/** No entry means nothing was paid; a null entry means the total is not known. */
function amountFor(amounts: AmountBySecurity, securityId: number): number | null {
  const amount = amounts.get(securityId);
  return amount === undefined ? 0 : amount;
}

function addAmount(amounts: AmountBySecurity, securityId: number, amount: number | null): void {
  const soFar = amountFor(amounts, securityId);
  amounts.set(securityId, soFar == null || amount == null ? null : soFar + amount);
}

/** An amount in the security's currency, expressed in the row's. */
function inRowCurrency(ctx: MetricsContext, securityId: number, amount: number | null, currency: string): number | null {
  if (amount == null) return null;
  return exchange(amount, ctx.securityCurrency.get(securityId) ?? currency, currency, ctx.fxRates);
}

export function computeRowMetrics(args: {
  ctx: MetricsContext
  securityId: number
  qty: number
  costBasis: number | null
  /** What `costBasis` is in. */
  currency: string
}): RowMetrics {
  const { ctx, securityId, qty, costBasis, currency } = args;
  const quote = ctx.latestQuotes.get(securityId);
  const prev = ctx.prevDaily.get(securityId);
  const today30 = ctx.daily30dAgo.get(securityId);
  const latestForReturn = quote?.price ?? ctx.latestDaily.get(securityId)?.adjClose ?? null;
  const div30 = amountFor(ctx.divPerUnit30d, securityId);
  const div365 = inRowCurrency(ctx, securityId, amountFor(ctx.divPerUnit365d, securityId), currency);

  const todayChangePct =
    quote != null && prev != null && prev.adjClose !== 0
      ? ((quote.price - prev.adjClose) / prev.adjClose) * 100
      : null;

  const thirtyDayReturnPct =
    latestForReturn != null && today30 != null && today30.close !== 0 && div30 != null
      ? ((latestForReturn + div30 - today30.close) / today30.close) * 100
      : null;

  const yieldOnCostPct =
    costBasis != null && costBasis !== 0 && qty > 0 && div365 != null && div365 > 0
      ? ((div365 * qty) / costBasis) * 100
      : null;

  return { todayChangePct, thirtyDayReturnPct, yieldOnCostPct };
}

export function computeWeightPct(args: {
  ctx: MetricsContext
  cadMarketValue: number
  unifiedTotalCad: number | null
}): number | null {
  const { cadMarketValue, unifiedTotalCad } = args;
  if (unifiedTotalCad == null || unifiedTotalCad === 0) return null;
  return (cadMarketValue / unifiedTotalCad) * 100;
}

export function computeTotalReturnPct(args: {
  ctx: MetricsContext
  securityId: number
  currentMV: number
  costBasis: number | null
  /** What `currentMV` and `costBasis` are in. */
  currency: string
}): number | null {
  const { ctx, securityId, currentMV, costBasis, currency } = args;
  if (costBasis == null || costBasis === 0) return null;
  let gain = currentMV - costBasis;
  for (const amounts of [ctx.realizedBySec, ctx.dividendsBySec, ctx.interestBySec]) {
    const amount = inRowCurrency(ctx, securityId, amountFor(amounts, securityId), currency);
    if (amount == null) return null;
    gain += amount;
  }
  return (gain / costBasis) * 100;
}

export function computeUnifiedTodayDelta(args: {
  ctx: MetricsContext
  holdings: Array<{ securityId: number; quantity: number }>
}): { todayChangePct: number | null; todayChangeCad: number | null } {
  const { ctx, holdings } = args;
  let sumToday = 0;
  let sumPrev = 0;
  let any = false;
  for (const h of holdings) {
    const quote = ctx.latestQuotes.get(h.securityId);
    const prev = ctx.prevDaily.get(h.securityId);
    if (!quote || !prev) continue;
    // The quote's own currency: a row valued in CAD can still have a USD quote.
    const today = exchange(quote.price * h.quantity, quote.currency, 'CAD', ctx.fxRates);
    const before = exchange(prev.adjClose * h.quantity, quote.currency, 'CAD', ctx.fxRates);
    if (today == null || before == null) continue;
    sumToday += today;
    sumPrev += before;
    any = true;
  }
  if (!any || sumPrev === 0) {
    return { todayChangePct: null, todayChangeCad: null };
  }
  const delta = sumToday - sumPrev;
  return {
    todayChangePct: (delta / sumPrev) * 100,
    todayChangeCad: delta,
  };
}

const DAY_MS = 86400000;

/** Longest gap between a quote and the close before it. Covers any holiday break. */
const PREVIOUS_CLOSE_MAX_DAYS = 10;

/**
 * The day a quote belongs to, dated the way daily closes are: Toronto and New
 * York share a clock, and crypto closes are cut at UTC midnight.
 */
export function quoteDay(pricedAt: Date, assetType: string | null | undefined): string {
  return todayInZone(assetType === 'cryptocurrency' ? 'UTC' : DEFAULT_TIMEZONE, pricedAt);
}

/**
 * The close a quote's change is measured from: the newest one before the quote's
 * own day. Null when the series stopped too long before the quote, because the
 * difference would then be months of movement shown as today's.
 */
export function previousClose<T extends { date: string }>(newestFirst: T[], quotedOn: string): T | null {
  const row = newestFirst.find((r) => r.date < quotedOn);
  if (!row) return null;
  const gapDays = (Date.parse(quotedOn) - Date.parse(row.date)) / DAY_MS;
  return gapDays <= PREVIOUS_CLOSE_MAX_DAYS ? row : null;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export async function loadMetricsContext(args: {
  securityIds: number[]
  currencies: string[]
  accountIds: number[]
  asOfDate?: string
}): Promise<MetricsContext> {
  const ctx: MetricsContext = {
    latestDaily: new Map(),
    prevDaily: new Map(),
    daily30dAgo: new Map(),
    latestQuotes: new Map(),
    divPerUnit30d: new Map(),
    divPerUnit365d: new Map(),
    fxRates: new Map(),
    securityCurrency: new Map(),
    realizedBySec: new Map(),
    dividendsBySec: new Map(),
    interestBySec: new Map(),
  };
  if (args.securityIds.length === 0) return ctx;

  const today = isoDate(new Date());
  const asOfDate = args.asOfDate ?? today;
  const cutoff30 = isoDate(new Date(Date.now() - 30 * DAY_MS));
  const cutoff365 = isoDate(new Date(Date.now() - 365 * DAY_MS));

  // 1. Daily prices (latest + ~30d ago) per security
  const dailyRows = await SecurityDailyPrice.findAll({
    where: { securityId: args.securityIds },
    order: [['securityId', 'ASC'], ['date', 'DESC']],
  });
  const seenLatest = new Set<number>();
  const dailyBySec = new Map<number, typeof dailyRows>();
  for (const row of dailyRows) {
    const sid = row.securityId;
    const series = dailyBySec.get(sid);
    if (series) series.push(row);
    else dailyBySec.set(sid, [row]);
    if (!seenLatest.has(sid)) {
      ctx.latestDaily.set(sid, {
        close: Number(row.close),
        adjClose: Number(row.adjClose),
        date: row.date,
      });
      seenLatest.add(sid);
      continue;
    }
    // closest >=30d-old row
    if (!ctx.daily30dAgo.has(sid) && row.date <= cutoff30) {
      ctx.daily30dAgo.set(sid, { close: Number(row.close) });
    }
  }

  // 2. Latest quote (SecurityPrice) per security, and the close before it
  const securities = await Security.findAll({
    where: { id: args.securityIds }, attributes: ['id', 'assetType', 'currency'],
  });
  const assetTypeById = new Map(securities.map((s) => [s.id, s.assetType]));
  for (const s of securities) ctx.securityCurrency.set(s.id, s.currency);
  const quoteRows = await SecurityPrice.findAll({
    where: { securityId: args.securityIds },
    order: [['securityId', 'ASC'], ['pricedAt', 'DESC']],
  });
  const seenQuote = new Set<number>();
  for (const row of quoteRows) {
    if (seenQuote.has(row.securityId)) continue;
    ctx.latestQuotes.set(row.securityId, {
      price: Number(row.price),
      currency: row.currency,
    });
    seenQuote.add(row.securityId);
    const prev = previousClose(
      dailyBySec.get(row.securityId) ?? [],
      quoteDay(row.pricedAt, assetTypeById.get(row.securityId)),
    );
    if (prev) {
      ctx.prevDaily.set(row.securityId, {
        close: Number(prev.close),
        adjClose: Number(prev.adjClose),
        date: prev.date,
      });
    }
  }

  // 3. Dividends declared, and dividends and interest received
  const dividends = await SecurityDividend.findAll({
    where: {
      securityId: args.securityIds,
      exDividendDate: { [Op.gte]: cutoff365 },
    },
  });
  const activities = args.accountIds.length > 0
    ? await InvestmentActivity.findAll({
        where: {
          securityId: args.securityIds,
          accountId: args.accountIds,
          activityType: ['dividend', 'interest'],
        },
        attributes: ['securityId', 'activityType', 'amount', 'currency'],
      })
    : [];

  // 4. FX rates for every currency any of these amounts is in
  ctx.fxRates = await loadRatesToCad(
    [...args.currencies, ...ctx.securityCurrency.values(), ...dividends.map((d) => d.currency), ...activities.map((a) => a.currency)]
      .filter((currency) => currency !== 'CAD'),
    asOfDate,
  );
  const inSecurityCurrency = (sid: number, amount: number, currency: string): number | null =>
    exchange(amount, currency, ctx.securityCurrency.get(sid) ?? currency, ctx.fxRates);

  // 5. Dividend sums per security (30d + 365d windows, per unit)
  for (const d of dividends) {
    const sid = d.securityId;
    const amt = inSecurityCurrency(sid, Number(d.amount), d.currency);
    addAmount(ctx.divPerUnit365d, sid, amt);
    if (d.exDividendDate >= cutoff30) addAmount(ctx.divPerUnit30d, sid, amt);
  }

  // 6. Per-security lifetime dividend + interest from InvestmentActivity.
  // Note: realized gain is computed by the ACB engine elsewhere; we leave
  // realizedBySec empty here. The /by-security route populates it after
  // computing ACB per security.
  for (const a of activities) {
    const sid = a.securityId;
    if (sid == null) continue;
    const amt = inSecurityCurrency(sid, Math.abs(Number(a.amount) || 0), a.currency);
    if (a.activityType === 'dividend') addAmount(ctx.dividendsBySec, sid, amt);
    else if (a.activityType === 'interest') addAmount(ctx.interestBySec, sid, amt);
  }

  return ctx;
}
