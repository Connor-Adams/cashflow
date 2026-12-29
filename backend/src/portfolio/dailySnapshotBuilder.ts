import { Op, type CreationAttributes, type Transaction } from 'sequelize';
import { Account } from '../models/Account';
import { Household } from '../models/Household';
import { InvestmentActivity } from '../models/InvestmentActivity';
import { PortfolioDailySnapshot } from '../models/PortfolioDailySnapshot';
import { Security } from '../models/Security';
import { SecurityDailyPrice } from '../models/SecurityDailyPrice';
import { HoldingSnapshot } from '../models/HoldingSnapshot';
import { FxRate } from '../models/FxRate';
import { dividendDedupDays } from '../config/env';
import { toUnits, fromUnits } from '../util/numbers';
import { reinvestmentsWithDividendRow, securityFlowCad } from './securityFlows';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// How many calendar days a daily price may be carried forward before the
// position is treated as unpriced. Keeps a position valued across weekends,
// holidays and short feed gaps without resurrecting arbitrarily stale prices.
const CARRY_FORWARD_MAX_DAYS = 10;

// Float residue left by replaying fractional buys and sells is not a position.
const UNITS_EPSILON = 1e-9;

/** What a rebuild overwrites on a day that is already stored. */
const SNAPSHOT_VALUE_COLUMNS: (keyof CreationAttributes<PortfolioDailySnapshot>)[] = [
  'marketValueNative',
  'currency',
  'fxRateToCad',
  'marketValueCad',
  'cashFlowNative',
  'cashFlowCad',
  'isPartial',
  'missingDataReasons',
  'computedAt',
  'updatedAt',
];

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
  return toIsoDate(new Date(new Date(iso).getTime() + days * MS_PER_DAY));
}

function daysBetween(from: string, to: string): number {
  return Math.round((new Date(to).getTime() - new Date(from).getTime()) / MS_PER_DAY);
}

// Latest element (by ascending `date`) whose date is <= `d`, or null. Binary search.
function floorByDate<T extends { date: string }>(arr: T[] | undefined, d: string): T | null {
  if (!arr || arr.length === 0) return null;
  let lo = 0;
  let hi = arr.length - 1;
  let res: T | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].date <= d) {
      res = arr[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return res;
}

// Apply an activity's quantity delta to the running per-(account,security) map.
// Mirrors the position-changing types the ACB engine recognizes (acb.ts):
// transfer_in is buy-like, transfer_out is sell-like, split multiplies qty.
export function applyActivityQty(qty: Map<string, number>, a: InvestmentActivity): void {
  if (a.securityId == null) return;
  const key = `${a.accountId}:${a.securityId}`;
  const cur = qty.get(key) ?? 0;
  const qChange = Number(a.quantity ?? '0');
  if (a.activityType === 'buy' || a.activityType === 'reinvestment' || a.activityType === 'transfer_in') {
    qty.set(key, cur + qChange);
  } else if (a.activityType === 'sell' || a.activityType === 'transfer_out') {
    qty.set(key, cur - qChange);
  } else if (a.activityType === 'transfer' && qChange > 0) {
    qty.set(key, cur + qChange);
  } else if (a.activityType === 'split') {
    const ratio = Number(a.splitRatio ?? '0');
    if (Number.isFinite(ratio) && ratio > 0 && cur !== 0) {
      qty.set(key, cur * ratio);
    }
  }
}

/** Group rows by key, keeping their order (so date-ordered input stays ordered). */
function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(keyOf(row));
    if (list) list.push(row);
    else out.set(keyOf(row), [row]);
  }
  return out;
}

export interface BuildDailySnapshotsArgs {
  householdId: number;
  fromDate?: string;
  toDate?: string;
}

export interface BuildResult {
  daysBuilt: number;
  daysSkipped: number;
  partialDays: number;
  errors: string[];
}

async function resolveDateRange(
  householdId: number,
  fromDate: string | undefined,
  toDate: string | undefined,
): Promise<{ from: string; to: string } | null> {
  const to = toDate ?? toIsoDate(new Date(Date.now() - MS_PER_DAY));
  if (fromDate) return { from: fromDate, to };

  const lastSnap = await PortfolioDailySnapshot.findOne({
    where: { householdId },
    order: [['date', 'DESC']],
  });
  if (lastSnap) {
    return { from: addDays(lastSnap.date, 1), to };
  }

  const accounts = await Account.findAll({ where: { householdId, accountType: 'investment' }, attributes: ['id'] });
  if (accounts.length === 0) return null;
  const acctIds = accounts.map((a) => a.id);
  // Start at the first security trade. Cash rows before it would only store $0
  // days, and the benchmark line is scaled from the first snapshot's value.
  const earliest = await InvestmentActivity.findOne({
    where: { accountId: { [Op.in]: acctIds }, securityId: { [Op.ne]: null } },
    order: [['tradeDate', 'ASC']],
  });
  if (!earliest) return null;
  return { from: earliest.tradeDate, to };
}

export async function buildDailySnapshotsForHousehold(args: BuildDailySnapshotsArgs): Promise<BuildResult> {
  const { householdId } = args;
  const range = await resolveDateRange(householdId, args.fromDate, args.toDate);
  if (!range) return { daysBuilt: 0, daysSkipped: 0, partialDays: 0, errors: [] };
  const { from, to } = range;
  if (from > to) return { daysBuilt: 0, daysSkipped: 0, partialDays: 0, errors: [] };

  const accounts = await Account.findAll({ where: { householdId, accountType: 'investment' } });
  if (accounts.length === 0) return { daysBuilt: 0, daysSkipped: 0, partialDays: 0, errors: [] };
  const acctIds = accounts.map((a) => a.id);

  // Only security-linked rows matter: the rest move cash, which snapshots do not
  // measure (see securityFlows.ts).
  const activities = await InvestmentActivity.findAll({
    where: {
      accountId: { [Op.in]: acctIds },
      securityId: { [Op.ne]: null },
      tradeDate: { [Op.lte]: to },
    },
    order: [['tradeDate', 'ASC'], ['id', 'ASC']],
  });
  const activitiesByDate = groupBy(activities, (a) => a.tradeDate);
  const dividendRecorded = reinvestmentsWithDividendRow(activities, dividendDedupDays);

  const touchedSecurityIds = [...new Set(activities.map((a) => a.securityId as number))];
  const securities = touchedSecurityIds.length > 0
    ? await Security.findAll({ where: { id: { [Op.in]: touchedSecurityIds } } })
    : [];
  const secById = new Map(securities.map((s) => [s.id, s]));

  // Per-security ascending prices for exact and carry-forward lookups.
  // Valuation uses the unadjusted close: adjClose is deflated by subsequent
  // dividends (and shifts every refetch), so it understates historical MV and
  // injects fake day-over-day jumps at rebuild boundaries. adjClose belongs
  // in return-only contexts (e.g. the benchmark series).
  const allPrices = touchedSecurityIds.length > 0
    ? await SecurityDailyPrice.findAll({
        where: { securityId: { [Op.in]: touchedSecurityIds }, date: { [Op.lte]: to } },
        order: [['date', 'ASC']],
      })
    : [];
  const pricesBySec = groupBy(allPrices, (p) => String(p.securityId));

  // Broker-reported holding values, used as a last-resort fallback when a held
  // security has no daily price (e.g. mutual funds, cash ETFs). Keyed by
  // `${accountId}:${securityId}`, ascending by statement date.
  const allHoldings = touchedSecurityIds.length > 0
    ? await HoldingSnapshot.findAll({
        where: {
          accountId: { [Op.in]: acctIds },
          securityId: { [Op.in]: touchedSecurityIds },
          statementDate: { [Op.lte]: to },
          marketValue: { [Op.ne]: null },
        },
        order: [['statementDate', 'ASC'], ['id', 'ASC']],
      })
    : [];
  const holdingsByKey = groupBy(
    allHoldings.map((h) => ({
      key: `${h.accountId}:${h.securityId}`,
      date: h.statementDate,
      quantity: Number(h.quantity),
      marketValue: Number(h.marketValue),
      currency: h.currency,
    })),
    (h) => h.key,
  );

  // Every currency a position, statement or trade is denominated in. A USD stock
  // in a CAD account needs the USD rate even though the account does not.
  const foreignCurrencies = [...new Set([
    ...accounts.map((a) => a.defaultCurrency ?? 'CAD'),
    ...securities.map((s) => s.currency),
    ...allHoldings.map((h) => h.currency),
    ...activities.map((a) => a.currency),
  ])].filter((c) => c !== 'CAD');
  const allFx = foreignCurrencies.length > 0
    ? await FxRate.findAll({
        where: { fromCurrency: { [Op.in]: foreignCurrencies }, toCurrency: 'CAD', ratedDate: { [Op.lte]: to } },
        order: [['ratedDate', 'ASC']],
      })
    : [];
  // BoC publishes business days only, so weekend/holiday snapshots must carry
  // the last published rate forward (a missing exact-date row is NOT missing
  // data — the prior business day's rate IS the rate in effect).
  const fxByCurrency = groupBy(
    allFx.map((f) => ({ currency: f.fromCurrency, date: f.ratedDate, rate: Number(f.rate) })),
    (f) => f.currency,
  );
  /** Null when no rate has been published yet. Callers must not fall back to parity. */
  const rateToCad = (currency: string, d: string): { rate: number; date: string } | null =>
    currency === 'CAD' ? { rate: 1, date: d } : floorByDate(fxByCurrency.get(currency), d);

  // Running units per `${accountId}:${securityId}`.
  const qty = new Map<string, number>();
  // Units traded that the position's newest statement does not count. A broker
  // value is as of its statement date, so later trades have to move it too.
  const unitsSinceStatement = new Map<string, number>();
  // Trades with a later settlement date. A broker statement lists settled units,
  // so one still open on the statement day is not in the statement's count.
  const unsettled = new Map<string, Array<{ settles: string; units: number }>>();
  // Positions that have been valued since they were opened. A position enters
  // the measured portfolio the first day it can be valued, at that day's value:
  // counting a purchase whose shares add no value would read as a loss, and
  // their first price as a gain.
  const measured = new Set<string>();
  const keysByAccount = groupBy(
    [...new Set(activities.map((a) => `${a.accountId}:${a.securityId}`))],
    (key) => key.split(':')[0],
  );

  /** Price per unit and the units it applies to, in the quote's own currency. */
  const quotePosition = (key: string, d: string) => {
    const securityId = Number(key.split(':')[1]);
    const sec = secById.get(securityId);
    const symbol = sec?.symbol ?? `sec_${securityId}`;

    // 1. The day's close, or the most recent one within the staleness window.
    const last = floorByDate(pricesBySec.get(String(securityId)), d);
    if (sec && last && daysBetween(last.date, d) <= CARRY_FORWARD_MAX_DAYS) {
      return {
        symbol,
        unitPrice: Number(last.close),
        units: qty.get(key) ?? 0,
        currency: sec.currency,
        caveat: last.date === d ? null : `stale_price:${symbol}@${last.date}`,
      };
    }

    // 2. The broker-reported holding value (mutual funds, cash ETFs and anything
    //    without a daily price feed), adjusted for units traded since. The
    //    broker's own unit count is used, not `qty`: an imported history that
    //    starts mid-way leaves `qty` short of the real position.
    const statement = floorByDate(holdingsByKey.get(key), d);
    if (statement) {
      return {
        symbol,
        unitPrice: statement.quantity > 0 ? statement.marketValue / statement.quantity : 0,
        units: Math.max(0, statement.quantity + (unitsSinceStatement.get(key) ?? 0)),
        currency: statement.currency,
        caveat: `broker_value:${symbol}`,
      };
    }

    // 3. Unpriced: contributes nothing and flags the day partial.
    return { symbol, unitPrice: null, units: 0, currency: 'CAD', caveat: `no_price:${symbol}` };
  };

  let daysBuilt = 0;
  let partialDays = 0;
  const errors: string[] = [];
  const now = new Date();

  // Replay from the first trade even when only the tail is stored: which positions
  // are measured, and the units traded since a statement, depend on the days
  // before `from`. An incremental run then stores what a full rebuild would.
  const firstTradeDate = activities[0]?.tradeDate ?? from;
  for (let d = firstTradeDate < from ? firstTradeDate : from; d <= to; d = addDays(d, 1)) {
    // Apply today's activities BEFORE valuing, noting where each position opened.
    const openingUnits = new Map<string, number>();
    const tradesByKey = new Map<string, Array<{ activity: InvestmentActivity; unitsMoved: number }>>();
    for (const activity of activitiesByDate.get(d) ?? []) {
      const key = `${activity.accountId}:${activity.securityId}`;
      const before = qty.get(key) ?? 0;
      if (!openingUnits.has(key)) openingUnits.set(key, before);
      applyActivityQty(qty, activity);
      const unitsMoved = (qty.get(key) ?? 0) - before;
      tradesByKey.set(key, [...(tradesByKey.get(key) ?? []), { activity, unitsMoved }]);
      // A split renames units rather than trading them.
      if (activity.activityType !== 'split') {
        unitsSinceStatement.set(key, (unitsSinceStatement.get(key) ?? 0) + unitsMoved);
        const settles = activity.settlementDate;
        if (settles && settles > d) {
          unsettled.set(key, [...(unsettled.get(key) ?? []), { settles, units: unitsMoved }]);
        }
      }
    }

    let dayHasPartial = false;
    const dayRows: CreationAttributes<PortfolioDailySnapshot>[] = [];
    for (const acct of accounts) {
      const acctCurrency = acct.defaultCurrency ?? 'CAD';
      const acctFx = rateToCad(acctCurrency, d);
      const reasons = new Set<string>();
      const toCad = (amount: number, currency: string): number | null => {
        const fx = rateToCad(currency, d);
        if (!fx) {
          reasons.add(`no_fx:${currency}`);
          return null;
        }
        // A rate older than the carry-forward window still beats leaving the
        // position out, but the day is flagged so it can be rebuilt.
        if (daysBetween(fx.date, d) > CARRY_FORWARD_MAX_DAYS) reasons.add(`stale_fx:${currency}@${fx.date}`);
        return amount * fx.rate;
      };

      let mvNativeU = 0;
      let mvCadU = 0;
      let cashFlowCadU = 0;
      for (const key of keysByAccount.get(String(acct.id)) ?? []) {
        const statement = floorByDate(holdingsByKey.get(key), d);
        if (statement?.date === d) {
          const open = (unsettled.get(key) ?? []).filter((t) => t.settles > d);
          unsettled.set(key, open);
          unitsSinceStatement.set(key, open.reduce((sum, t) => sum + t.units, 0));
        }

        const units = qty.get(key) ?? 0;
        const held = Math.abs(units) > UNITS_EPSILON;
        const trades = tradesByKey.get(key) ?? [];
        if (!held && trades.length === 0) continue;

        const quote = quotePosition(key, d);
        const value = quote.unitPrice == null ? null : quote.unitPrice * quote.units;
        let valueCad: number | null = 0;
        if (held) {
          valueCad = value == null ? null : toCad(value, quote.currency);
          if (quote.caveat) reasons.add(quote.caveat);
          if (valueCad != null) mvCadU += toUnits(valueCad);
          if (value != null && quote.currency === acctCurrency) mvNativeU += toUnits(value);
          else if (valueCad != null && acctFx) mvNativeU += toUnits(valueCad / acctFx.rate);
          else if (valueCad != null) reasons.add(`no_fx:${acctCurrency}`);
        }

        // Opened (or reopened) today: measured from its opening trades if those
        // account for every unit being valued. Otherwise it is unpriced, or was
        // held before the imported history starts (a reinvestment cannot open a
        // position), and it enters at its value below.
        if (held && Math.abs(openingUnits.get(key) ?? units) <= UNITS_EPSILON) {
          const unitsOpened = trades
            .filter((t) => t.activity.activityType !== 'reinvestment')
            .reduce((sum, t) => sum + t.unitsMoved, 0);
          if (valueCad != null && Math.abs(quote.units - unitsOpened) <= UNITS_EPSILON) measured.add(key);
          else measured.delete(key);
        }

        if (measured.has(key)) {
          for (const { activity, unitsMoved } of trades) {
            cashFlowCadU += toUnits(securityFlowCad(activity, {
              unitsMoved,
              toCad,
              marketValueCad: (moved) =>
                quote.unitPrice == null ? null : toCad(quote.unitPrice * moved, quote.currency),
              dividendRecorded: dividendRecorded.has(activity.id),
            }));
          }
        } else if (held && valueCad != null) {
          measured.add(key);
          cashFlowCadU += toUnits(valueCad);
        }
      }
      if (d < from) continue;

      const isPartial = reasons.size > 0;
      if (isPartial) dayHasPartial = true;
      const cashFlowCad = fromUnits(cashFlowCadU);

      dayRows.push({
        householdId,
        accountId: acct.id,
        date: d,
        marketValueNative: fromUnits(mvNativeU).toFixed(4),
        currency: acctCurrency,
        // 0 = no rate yet. The CAD columns are then what could be converted.
        fxRateToCad: (acctFx?.rate ?? 0).toFixed(6),
        marketValueCad: fromUnits(mvCadU).toFixed(4),
        cashFlowNative: (acctFx ? cashFlowCad / acctFx.rate : 0).toFixed(4),
        cashFlowCad: cashFlowCad.toFixed(4),
        isPartial,
        missingDataReasons: isPartial ? [...reasons] : null,
        computedAt: now,
      });
    }
    if (d < from) continue;
    // One statement for the whole day. The next run starts after the newest day
    // stored, so a day an interrupted run left half written would stay that way.
    try {
      await PortfolioDailySnapshot.bulkCreate(dayRows, {
        updateOnDuplicate: SNAPSHOT_VALUE_COLUMNS,
        conflictAttributes: ['householdId', 'accountId', 'date'],
      });
    } catch (err) {
      errors.push(`snapshots failed for ${d}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (dayHasPartial) partialDays++;
    daysBuilt++;
  }

  return { daysBuilt, daysSkipped: 0, partialDays, errors };
}

export async function buildDailySnapshotsForAllHouseholds(args?: { toDate?: string }): Promise<{
  households: number;
  daysBuilt: number;
  daysSkipped: number;
  partialDays: number;
}> {
  const households = await Household.findAll({ attributes: ['id'] });
  let daysBuilt = 0;
  let daysSkipped = 0;
  let partialDays = 0;
  for (const hh of households) {
    const r = await buildDailySnapshotsForHousehold({ householdId: hh.id, toDate: args?.toDate });
    daysBuilt += r.daysBuilt;
    daysSkipped += r.daysSkipped;
    partialDays += r.partialDays;
  }
  return { households: households.length, daysBuilt, daysSkipped, partialDays };
}

/**
 * Drop the household's cached daily snapshots from `fromDate` forward so the
 * next read rebuilds them. Pass the transaction that changed the ledger: the
 * invalidation then commits or rolls back with it (see dailySnapshotStaleHooks).
 */
export async function markDailySnapshotsStaleForHousehold(
  householdId: number,
  fromDate: string,
  transaction?: Transaction,
): Promise<void> {
  await PortfolioDailySnapshot.destroy({
    where: { householdId, date: { [Op.gte]: fromDate } },
    ...(transaction ? { transaction } : {}),
  });
}
