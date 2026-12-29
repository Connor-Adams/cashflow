import { Router } from 'express';
import { Op } from 'sequelize';
import { Account, Transaction, Label, PlannedEvent, FinanceEvent } from '../models';
import { serializeSubscription } from '../expectations/subscriptionMapper';
import { expandRecurrence } from '../forecast/expandRecurrence';
import { balanceAtDate } from '../networth/balanceAtDate';
import {
  buildNetWorthAt,
  buildSeries,
  monthEndDatesInRange,
  daysInRange,
  looseHistoricalFxLookup,
  PORTFOLIO_DRIVEN_TYPES,
} from '../networth/aggregate';
import { withCadCrossRates } from '../fx/crossCurrencyFxLookup';
import { composeTaxReserve, loadCadReservePercent, loadReserveRollups } from './taxReserve';
import { scopeWhere, dateRangeWhere } from './businessTax';
import { loadRecurringCandidates } from '../subscriptions/recurringCandidates';
import { portfolioMarketValueAt } from '../networth/portfolioMarketValueAt';
import { detectRecurring } from './recurring';
import { num } from '../util/numbers';
import { isNonSpend } from '../summary/classifyTransactionFlow';
import { NOT_MONEY_OWED } from '../summary/moneyOwedWhere';
import { summarizeReportingCashflow } from '../reporting/cashflowTotals';
import {
  coveredMonths,
  perMonth,
  householdTxnSpan,
  DAYS_PER_MONTH,
} from '../reporting/dataCoverage';
import { loadCategoryTree, buildRollupRows, rollupByCategoryId } from '../categories/rollup';
import { loadItemAllocationContext } from '../summary/loadItemAllocations';
import { aggregateSpendByCategoryDecomposed } from './spendByCategoryDecompose';

// Categories considered essential for runway calculation.
const ESSENTIAL_CATEGORIES = new Set([
  'housing', 'rent', 'mortgage', 'utilities', 'groceries', 'insurance',
  'transport', 'transportation', 'healthcare', 'health', 'debt',
  'internet', 'phone', 'hydro', 'electricity', 'water', 'gas',
]);

const router = Router();

const LIQUID_ACCOUNT_TYPES = new Set(['checking', 'savings', 'cash']);

/**
 * Accounts whose holdings (not txn stream) drive value — only their ids may
 * be passed to portfolioMarketValueAt. Mirrors networth/aggregate's
 * buildNetWorthAt: holdings on a mistyped non-investment account must not
 * count on top of that account's txn-stream balance.
 */
function portfolioAccountIds(accounts: Array<{ id: number; accountType: string | null }>): number[] {
  return accounts
    .filter((a) => PORTFOLIO_DRIVEN_TYPES.has(a.accountType ?? ''))
    .map((a) => a.id);
}

// Maps internal accountType values to the contract's four canonical types.
function mapAccountType(raw: string | null): 'cash' | 'credit_card' | 'investment' | 'loan' {
  if (raw === 'credit_card') return 'credit_card';
  if (raw === 'investment') return 'investment';
  if (raw === 'loan') return 'loan';
  return 'cash';
}

router.get('/summary', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const asOf = new Date().toISOString();
    const today = asOf.slice(0, 10);

    const requestedCurrency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : null;

    const accounts = await Account.findAll({
      where: { householdId: household.id, closedAt: { [Op.is]: null } },
      attributes: ['id', 'accountType', 'defaultCurrency', 'openingBalance', 'openingBalanceDate', 'closedAt'],
    });

    type BalEntry = { accountType: string; currency: string; amount: number };
    const balEntries: BalEntry[] = [];
    await Promise.all(
      accounts.map(async (acc) => {
        // Investment accounts are portfolio-driven: their txn stream (buys,
        // transfers, dividends) doesn't sum to a meaningful balance. Holdings
        // market value is added below instead — mirrors networth/aggregate's
        // PORTFOLIO_DRIVEN_TYPES skip so this netWorth agrees with /net-worth.
        if (PORTFOLIO_DRIVEN_TYPES.has(acc.accountType ?? '')) return;
        const bals = await balanceAtDate(acc, today);
        for (const { currency, amount } of bals) {
          balEntries.push({ accountType: acc.accountType ?? 'checking', currency, amount });
        }
      }),
    );
    const portfolio = await portfolioMarketValueAt(today, portfolioAccountIds(accounts));
    for (const row of portfolio.rows) {
      balEntries.push({ accountType: 'investment', currency: row.currency, amount: row.marketValue });
    }

    const availableCurrencies = new Set(balEntries.map((e) => e.currency));
    const currency = requestedCurrency ?? 'CAD';
    if (requestedCurrency && !availableCurrencies.has(requestedCurrency)) {
      res.status(400).json({ error: `No data for currency ${requestedCurrency}` });
      return;
    }

    const forCurrency = balEntries.filter((e) => e.currency === currency);
    // Net worth reuses /net-worth's computation (buildNetWorthAt: every
    // currency FX-unified to CAD), then is expressed in the requested
    // currency. It used to sum only the requested currency's balances, so a
    // USD account silently vanished from a CAD net worth.
    const netWorth = await householdNetWorth(household.id, today, currency);
    const liquidCash = round2(
      forCurrency
        .filter((e) => LIQUID_ACCOUNT_TYPES.has(e.accountType))
        .reduce((s, e) => s + e.amount, 0),
    );

    const threeMonthsAgo = new Date();
    threeMonthsAgo.setDate(threeMonthsAgo.getDate() - 90);
    const fromDate = threeMonthsAgo.toISOString().slice(0, 10);

    const rawTxnRows = await Transaction.findAll({
      where: {
        householdId: household.id,
        currency,
        date: { [Op.gte]: fromDate, [Op.lte]: today },
      },
      attributes: ['amount', 'txnType', 'counterpartyRole'],
      include: [{ association: 'account', attributes: ['accountType'] }],
      raw: true,
    });

    const summaryTxns = (rawTxnRows as unknown as Array<Record<string, unknown>>).map((t) => ({
      amount: t.amount,
      txnType: t.txnType as string | null,
      counterpartyRole: t.counterpartyRole as string | null,
      accountType: (t['account.accountType'] ?? null) as string | null,
    }));
    const { totalSpend, totalIncome } = summarizeReportingCashflow(summaryTxns);

    // Averaged over the days the household's data actually covers inside the
    // window (null when none), not a flat ÷ 3 that a stale import understates.
    const months = coveredMonths(fromDate, await householdTxnSpan(household.id, today));
    const monthlyBurn = perMonth(totalSpend, months);
    const monthlyIncome = perMonth(totalIncome, months);
    const monthlySavingsRate =
      monthlyIncome == null || monthlyBurn == null
        ? null
        : monthlyIncome > 0
          ? round4((monthlyIncome - monthlyBurn) / monthlyIncome)
          : 0;
    const runwayMonths =
      monthlyBurn != null && monthlyBurn > 0 ? round2(liquidCash / monthlyBurn) : null;

    // Same reserve the app computes (routes/taxReserve), over the same 90-day
    // window: max(0, net business income) x pct + max(0, net HST/GST). It used
    // to be monthlyIncome x 3 x pct — all income, no expenses, no HST.
    const taxReserveRequired = await appReserveTarget(household.id, currency, fromDate, today);
    // No tax-reserve balance is tracked anywhere in the app, so there is no
    // actual to report: null, not a fabricated 0.
    const taxReserveActual = null;

    res.json({
      asOf,
      currency,
      netWorth,
      liquidCash,
      monthlyBurn,
      monthlyIncome,
      monthlySavingsRate,
      runwayMonths,
      taxReserveRequired,
      taxReserveActual,
    });
  } catch (e) {
    next(e);
  }
});

router.get('/net-worth', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const start = req.query.start ? String(req.query.start) : (() => {
      const d = new Date(); d.setFullYear(d.getFullYear() - 1); return d.toISOString().slice(0, 10);
    })();
    const end = req.query.end ? String(req.query.end) : today;
    const intervalRaw = req.query.interval ? String(req.query.interval) : 'month';
    if (!['day', 'week', 'month'].includes(intervalRaw)) {
      res.status(400).json({ error: 'interval must be day|week|month' });
      return;
    }
    const interval = intervalRaw as 'day' | 'week' | 'month';

    const accounts = await Account.findAll({
      where: { householdId: household.id },
      attributes: ['id'],
    });
    const accountIds = accounts.map((a) => a.id);

    let bucketDates: string[];
    if (interval === 'month') {
      bucketDates = monthEndDatesInRange(start, end);
    } else if (interval === 'day') {
      bucketDates = daysInRange(start, end);
    } else {
      // week: group days by their ISO-8601 week (Monday-start) and pick the
      // last in-range day of each. Keying on the week's Monday date is stable
      // across the year boundary — the old ceil-based week number put early-
      // January days in a bogus week 0 and split weeks at Saturday.
      const allDays = daysInRange(start, end);
      const byWeek = new Map<string, string>();
      for (const d of allDays) {
        byWeek.set(isoWeekStart(d), d);
      }
      bucketDates = Array.from(byWeek.values()).sort();
    }

    const series = await buildSeries(start, end, interval === 'month' ? 'monthly' : 'daily', accountIds);

    // Build a lookup from date → point
    const pointMap = new Map(series.points.map((p) => [p.date, p]));
    const points = bucketDates.map((date) => {
      const p = pointMap.get(date);
      return {
        date,
        assets: p?.assetsTotal ?? 0,
        liabilities: p ? Math.abs(p.liabilitiesTotal) : 0,
        netWorth: p?.total ?? 0,
      };
    });

    res.json({ range: { start, end }, points });
  } catch (e) {
    next(e);
  }
});

router.get('/accounts', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const currencyFilter = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : null;

    const allAccounts = await Account.findAll({
      where: { householdId: household.id, closedAt: { [Op.is]: null } },
    });

    const result = await Promise.all(
      allAccounts.map(async (acc) => {
        const bals = await balanceAtDate(acc, today);
        const currency = acc.defaultCurrency ?? 'CAD';
        const balForCurrency = bals.find((b) => b.currency === currency);
        const balance = round2(balForCurrency?.amount ?? 0);
        return {
          id: acc.id,
          name: acc.name,
          type: mapAccountType(acc.accountType),
          currency,
          balance,
          updatedAt: acc.updatedAt,
        };
      }),
    );

    const filtered = currencyFilter
      ? result.filter((a) => a.currency === currencyFilter)
      : result;

    res.json({ accounts: filtered });
  } catch (e) {
    next(e);
  }
});

router.get('/cashflow/monthly', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const sixMonthsAgo = new Date(); sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    const start = req.query.start ? String(req.query.start) : sixMonthsAgo.toISOString().slice(0, 10);
    const end = req.query.end ? String(req.query.end) : today;
    const currencyFilter = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : 'CAD';

    const txns = await Transaction.findAll({
      where: {
        householdId: household.id,
        currency: currencyFilter,
        date: { [Op.gte]: start, [Op.lte]: end },
      },
      attributes: ['date', 'amount', 'txnType', 'counterpartyRole', 'isRecurring'],
      include: [{ association: 'account', attributes: ['accountType'] }],
      raw: true,
    });

    type MonthBucket = {
      income: number;
      expenses: number;
      recurringExpenses: number;
    };
    const byMonth = new Map<string, MonthBucket>();

    for (const t of txns as unknown as { date: string; amount: unknown; txnType: string | null; counterpartyRole: string | null; isRecurring: boolean; 'account.accountType': string | null }[]) {
      const amount = num(t.amount);
      if (amount == null) continue;
      const month = t.date.slice(0, 7);
      if (!byMonth.has(month)) byMonth.set(month, { income: 0, expenses: 0, recurringExpenses: 0 });
      const bucket = byMonth.get(month)!;
      if (amount < 0) {
        // Exclude money-movement (transfers, investment buys, statement
        // payments, refunds-reversals, anything on an investment account)
        // from expenses — same rule as the dashboard's isNonSpend, so
        // monthly burn reconciles.
        if (isNonSpend(t.txnType, t['account.accountType'] ?? null, t.counterpartyRole)) continue;
        const abs = Math.abs(amount);
        bucket.expenses += abs;
        if (t.isRecurring) bucket.recurringExpenses += abs;
      } else if (t.txnType === 'income' && !isNonSpend(null, null, t.counterpartyRole)) {
        // Income peel: only real income inflates the income line. Refunds,
        // rewards, and untyped deposits are NOT income (previously every
        // positive non-payment/transfer bled in, inflating savings rate).
        bucket.income += amount;
      }
    }

    const months = Array.from(byMonth.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, b]) => {
        const income = round2(b.income);
        const expenses = round2(b.expenses);
        const recurringExpenses = round2(b.recurringExpenses);
        const variableExpenses = round2(expenses - recurringExpenses);
        const netCashflow = round2(income - expenses);
        const savingsRate = income > 0 ? round4((income - expenses) / income) : 0;
        return { month, income, expenses, netCashflow, savingsRate, recurringExpenses, variableExpenses };
      });

    res.json({ months });
  } catch (e) {
    next(e);
  }
});

router.get('/transactions', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;

    const start = req.query.start ? String(req.query.start) : undefined;
    const end = req.query.end ? String(req.query.end) : undefined;
    const category = req.query.category ? String(req.query.category) : undefined;
    const accountIdRaw = req.query.accountId ? Number(req.query.accountId) : undefined;
    const currencyFilter = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : undefined;
    const limitRaw = req.query.limit ? Math.min(Number(req.query.limit) || 50, 200) : 50;
    const limit = isNaN(limitRaw) ? 50 : limitRaw;

    let offset = 0;
    if (req.query.cursor) {
      try {
        const decoded = Buffer.from(String(req.query.cursor), 'base64').toString('utf8');
        const parsed = parseInt(decoded, 10);
        if (!Number.isFinite(parsed) || parsed < 0) throw new Error('bad');
        offset = parsed;
      } catch {
        res.status(400).json({ error: 'Invalid cursor' });
        return;
      }
    }

    const where: Record<string, unknown> = { householdId: household.id };
    if (start || end) {
      const dateCond: Record<string, string> = {};
      if (start) dateCond[Op.gte as unknown as string] = start;
      if (end) dateCond[Op.lte as unknown as string] = end;
      where.date = dateCond;
    }
    if (category) where.finalCategory = category;
    if (accountIdRaw !== undefined) where.accountId = accountIdRaw;
    if (currencyFilter) where.currency = currencyFilter;

    const rows = await Transaction.findAll({
      where,
      include: [{ model: Label, as: 'labels', attributes: ['name'], through: { attributes: [] } }],
      order: [['date', 'DESC'], ['id', 'DESC']],
      limit: limit + 1,
      offset,
    });

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);

    const transactions = page.map((t) => ({
      id: t.id,
      date: t.date,
      merchant: t.merchantClean || t.merchantRaw,
      description: t.merchantRaw,
      amount: Number(t.amount),
      currency: t.currency,
      category: t.finalCategory,
      accountId: t.accountId,
      tags: ((t as unknown as { labels: { name: string }[] }).labels ?? []).map((l) => l.name),
      isRecurring: Boolean(t.isRecurring),
    }));

    const response: Record<string, unknown> = { transactions };
    if (hasMore) {
      response.nextCursor = Buffer.from(String(offset + limit)).toString('base64');
    }
    res.json(response);
  } catch (e) {
    next(e);
  }
});

router.get('/projections', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const currency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : 'CAD';

    // Trailing 90-day averages for assumptions.
    const threeMonthsAgo = new Date();
    threeMonthsAgo.setDate(threeMonthsAgo.getDate() - 90);
    const fromDate = threeMonthsAgo.toISOString().slice(0, 10);

    const rawProjRows = await Transaction.findAll({
      where: {
        householdId: household.id,
        currency,
        date: { [Op.gte]: fromDate, [Op.lte]: today },
      },
      attributes: ['amount', 'txnType', 'counterpartyRole'],
      include: [{ association: 'account', attributes: ['accountType'] }],
      raw: true,
    });

    const projTxns = (rawProjRows as unknown as Array<Record<string, unknown>>).map((t) => ({
      amount: t.amount,
      txnType: t.txnType as string | null,
      counterpartyRole: t.counterpartyRole as string | null,
      accountType: (t['account.accountType'] ?? null) as string | null,
    }));
    const { totalSpend, totalIncome } = summarizeReportingCashflow(projTxns);
    const months = coveredMonths(fromDate, await householdTxnSpan(household.id, today));
    const monthlyIncome = perMonth(totalIncome, months);
    const monthlyExpenses = perMonth(totalSpend, months);

    // The household's reserve percent: one CAD setting, whatever the currency
    // (the reserve is computed in CAD — routes/taxReserve).
    const taxRate = round4(await loadCadReservePercent(household.id));

    // Current balances.
    const accounts = await Account.findAll({
      where: { householdId: household.id, closedAt: { [Op.is]: null } },
    });

    let liquidCash = 0;
    let investmentValue = 0;
    let liabilities = 0;
    await Promise.all(
      accounts.map(async (acc) => {
        const type = acc.accountType ?? 'checking';
        // Investment accounts contribute holdings market value (below) —
        // their txn-stream balance is a meaningless buy/transfer residual.
        if (PORTFOLIO_DRIVEN_TYPES.has(type)) return;
        const bals = await balanceAtDate(acc, today);
        for (const { currency: c, amount } of bals) {
          if (c !== currency) continue;
          if (LIQUID_ACCOUNT_TYPES.has(type)) liquidCash += amount;
          else if (amount < 0) liabilities += Math.abs(amount);
        }
      }),
    );
    const projPortfolio = await portfolioMarketValueAt(today, portfolioAccountIds(accounts));
    for (const row of projPortfolio.rows) {
      if (row.currency === currency) investmentValue += row.marketValue;
    }

    // No data in the window → no rate to extrapolate: project flat.
    const netMonthlyCashflow = (monthlyIncome ?? 0) - (monthlyExpenses ?? 0);
    const projectedInvestments = round2(investmentValue);

    // Project 90 days forward, daily.
    const projections: { date: string; projectedNetWorth: number; projectedCash: number; projectedInvestments: number }[] = [];
    const dailyCashflow = netMonthlyCashflow / DAYS_PER_MONTH;
    let currentCash = liquidCash;
    const cursor = new Date(`${today}T00:00:00Z`);
    const endDate = new Date(cursor);
    endDate.setDate(endDate.getDate() + 90);

    while (cursor <= endDate) {
      const date = cursor.toISOString().slice(0, 10);
      const projectedCash = round2(currentCash);
      const projectedNetWorth = round2(projectedCash + projectedInvestments - liabilities);
      projections.push({ date, projectedNetWorth, projectedCash, projectedInvestments });
      currentCash += dailyCashflow;
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    res.json({
      assumptions: {
        monthlyIncome,
        monthlyExpenses,
        investmentGrowthRate: 0,
        taxRate,
      },
      projections,
    });
  } catch (e) {
    next(e);
  }
});

// ── GET /api/v1/runway ────────────────────────────────────────────────────────
router.get('/runway', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const currency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : 'CAD';

    const threeMonthsAgo = new Date();
    threeMonthsAgo.setDate(threeMonthsAgo.getDate() - 90);
    const fromDate = threeMonthsAgo.toISOString().slice(0, 10);

    const rawRunwayRows = await Transaction.findAll({
      where: {
        householdId: household.id,
        currency,
        date: { [Op.gte]: fromDate, [Op.lte]: today },
      },
      attributes: ['amount', 'txnType', 'counterpartyRole', 'finalCategory', 'finalCategoryId'], // B2: finalCategoryId selected for future rollup
      include: [{ association: 'account', attributes: ['accountType'] }],
      raw: true,
    });

    const runwayTxns = (rawRunwayRows as unknown as Array<Record<string, unknown>>).map((t) => ({
      amount: t.amount,
      txnType: t.txnType as string | null,
      counterpartyRole: t.counterpartyRole as string | null,
      finalCategory: (t.finalCategory ?? null) as string | null,
      accountType: (t['account.accountType'] ?? null) as string | null,
    }));
    const { totalSpend, essentialSpend } = summarizeReportingCashflow(
      runwayTxns,
      ESSENTIAL_CATEGORIES,
    );

    const months = coveredMonths(fromDate, await householdTxnSpan(household.id, today));
    const averageMonthlyBurn = perMonth(totalSpend, months);
    const essentialMonthlyBurn = perMonth(essentialSpend, months);
    const lifestyleMonthlyBurn =
      averageMonthlyBurn == null || essentialMonthlyBurn == null
        ? null
        : round2(averageMonthlyBurn - essentialMonthlyBurn);

    const accounts = await Account.findAll({
      where: { householdId: household.id, closedAt: { [Op.is]: null } },
    });
    let liquidCash = 0;
    await Promise.all(
      accounts.map(async (acc) => {
        if (!LIQUID_ACCOUNT_TYPES.has(acc.accountType ?? '')) return;
        const bals = await balanceAtDate(acc, today);
        for (const { currency: c, amount } of bals) {
          if (c === currency) liquidCash += amount;
        }
      }),
    );
    liquidCash = round2(liquidCash);

    const runwayMonths =
      averageMonthlyBurn != null && averageMonthlyBurn > 0
        ? round2(liquidCash / averageMonthlyBurn)
        : null;
    const conservativeRunwayMonths =
      essentialMonthlyBurn != null && essentialMonthlyBurn > 0
        ? round2(liquidCash / essentialMonthlyBurn)
        : null;

    res.json({
      liquidCash,
      averageMonthlyBurn,
      essentialMonthlyBurn,
      lifestyleMonthlyBurn,
      runwayMonths,
      conservativeRunwayMonths,
    });
  } catch (e) {
    next(e);
  }
});

// ── GET /api/v1/spending/by-category ─────────────────────────────────────────
router.get('/spending/by-category', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const currency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : 'CAD';

    const today = new Date().toISOString().slice(0, 10);
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const defaultStart = thirtyDaysAgo.toISOString().slice(0, 10);

    const start = req.query.start ? String(req.query.start).slice(0, 10) : defaultStart;
    const end = req.query.end ? String(req.query.end).slice(0, 10) : today;

    // Compute equal-length previous period for trend.
    const startMs = new Date(start).getTime();
    const endMs = new Date(end).getTime();
    const periodMs = endMs - startMs;
    const prevEnd = new Date(startMs - 1).toISOString().slice(0, 10);
    const prevStart = new Date(startMs - periodMs - 1).toISOString().slice(0, 10);

    const [currTxns, prevTxns] = await Promise.all([
      Transaction.findAll({
        where: {
          householdId: household.id,
          currency,
          date: { [Op.gte]: start, [Op.lte]: end },
          amount: { [Op.lt]: 0 },
        },
        attributes: ['id', 'amount', 'finalCategory', 'finalCategoryId', 'txnType', 'counterpartyRole'],
        include: [{ association: 'account', attributes: ['accountType'] }],
        raw: true,
      }),
      Transaction.findAll({
        where: {
          householdId: household.id,
          currency,
          date: { [Op.gte]: prevStart, [Op.lte]: prevEnd },
          amount: { [Op.lt]: 0 },
        },
        attributes: ['id', 'amount', 'finalCategory', 'finalCategoryId', 'txnType', 'counterpartyRole'],
        include: [{ association: 'account', attributes: ['accountType'] }],
        raw: true,
      }),
    ]);

    const tree = await loadCategoryTree(household.id);

    const currIds = (currTxns as Array<{ id: number }>).map((r) => r.id);
    const prevIds = (prevTxns as Array<{ id: number }>).map((r) => r.id);
    const allocCtx = await loadItemAllocationContext([...currIds, ...prevIds]);

    const toDecomposeRows = (rows: unknown[]) =>
      (rows as Array<Record<string, unknown>>).map((r) => ({
        id: Number(r.id),
        amount: r.amount,
        finalCategory: (r.finalCategory as string | null) ?? null,
        finalCategoryId: (r.finalCategoryId as number | null) ?? null,
        txnType: (r.txnType as string | null) ?? null,
        accountType: (r['account.accountType'] as string | null) ?? null,
        counterpartyRole: (r.counterpartyRole as string | null) ?? null,
      }));

    // Direct spend + transaction counts keyed by category id. Rows with no
    // category id (or a stale id no longer in the tree) collapse into a single
    // Uncategorized bucket, which has no hierarchy. Accepted-linked itemized
    // transactions are decomposed into per-item categories via splitTxnByItems.
    const curr = aggregateSpendByCategoryDecomposed(toDecomposeRows(currTxns), tree, allocCtx, currency);
    const prev = aggregateSpendByCategoryDecomposed(toDecomposeRows(prevTxns), tree, allocCtx, currency);
    const directAmountById = curr.amountById;
    const directCountById = curr.countById;
    const uncatAmount = curr.uncat;
    const uncatCount = curr.uncatCount;
    const prevAmountById = prev.amountById;
    const prevUncat = prev.uncat;

    // Roll each category up its subtree (direct + descendants); previous period
    // rolled the same way so the trend compares like for like.
    const rolledRows = buildRollupRows(directAmountById, tree);
    const prevRolled = rollupByCategoryId(prevAmountById, tree);

    const totalAmount =
      Array.from(directAmountById.values()).reduce((s, v) => s + v, 0) + uncatAmount;

    const categories = rolledRows.map((r) => {
      const prevAmount = prevRolled.get(r.categoryId) ?? 0;
      return {
        categoryId: r.categoryId,
        name: r.name,
        path: r.path,
        parentId: r.parentId,
        depth: r.depth,
        amount: round2(r.directTotal),
        rolledAmount: round2(r.rolledTotal),
        percentage: totalAmount > 0 ? round4(r.directTotal / totalAmount) : 0,
        transactionCount: directCountById.get(r.categoryId) ?? 0,
        trendVsPreviousPeriod:
          prevAmount > 0 ? round4((r.rolledTotal - prevAmount) / prevAmount) : null,
      };
    });
    if (uncatAmount > 0) {
      categories.push({
        categoryId: null as unknown as number,
        name: 'Uncategorized',
        path: 'Uncategorized',
        parentId: null,
        depth: 0,
        amount: round2(uncatAmount),
        rolledAmount: round2(uncatAmount),
        percentage: totalAmount > 0 ? round4(uncatAmount / totalAmount) : 0,
        transactionCount: uncatCount,
        trendVsPreviousPeriod:
          prevUncat > 0 ? round4((uncatAmount - prevUncat) / prevUncat) : null,
      });
    }
    // Sort by rolled spend so parents (which subsume their children) lead.
    categories.sort((a, b) => b.rolledAmount - a.rolledAmount);

    res.json({ start, end, categories });
  } catch (e) {
    next(e);
  }
});

// ── GET /api/v1/recurring ─────────────────────────────────────────────────────
router.get('/recurring', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const currency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : null;

    // 1. Explicit Subscriptions (folded into PlannedEvent kind='subscription';
    //    legacy 'active' = {status:'planned', statusUncertain:false}). Serialize
    //    back to the legacy Subscription DTO so the consumers below read
    //    merchantName / cadence / nextExpectedDate / category unchanged.
    const subWhere: Record<string, unknown> = {
      householdId: household.id,
      kind: 'subscription',
      status: 'planned',
      statusUncertain: false,
    };
    if (currency) subWhere.currency = currency;
    const subscriptionRows = await PlannedEvent.findAll({ where: subWhere });
    const subscriptions = subscriptionRows.map((row) => serializeSubscription(row));

    // 2. Recurring PlannedEvents (have a recurrenceRule and are not skipped/ignored).
    const peWhere: Record<string, unknown> = {
      householdId: household.id,
      recurrenceRule: { [Op.ne]: null },
      status: { [Op.notIn]: ['skipped', 'ignored'] },
    };
    if (currency) peWhere.currency = currency;
    const plannedEvents = await PlannedEvent.findAll({
      where: peWhere,
      attributes: ['id', 'name', 'amount', 'currency', 'type', 'expectedDate', 'recurrenceRule'],
    });

    // 3. Inferred via detectRecurring on recent transactions.
    const sixMonthsAgo = new Date();
    sixMonthsAgo.setDate(sixMonthsAgo.getDate() - 180);
    const fromDate = sixMonthsAgo.toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);

    // The same candidate loader /api/recurring, subscriptions, money leaks and
    // the forecast use — so this external view never disagrees with the app.
    const txnWhere: Record<string, unknown> = {
      householdId: household.id,
      date: { [Op.gte]: fromDate, [Op.lte]: today },
    };
    if (currency) txnWhere.currency = currency;
    const candidates = await loadRecurringCandidates(txnWhere);

    const inferred = detectRecurring(candidates);

    // Dedupe: skip inferred items whose merchant matches an explicit subscription.
    const explicitMerchants = new Set(
      subscriptions.map((s) => s.merchantName.toLowerCase()),
    );

    const items: Array<{
      id: string;
      name: string;
      type: 'income' | 'expense' | 'transfer';
      amount: number;
      cadence: 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual';
      nextExpectedDate: string | null;
      confidence: number;
      category: string | null;
    }> = [];

    for (const s of subscriptions) {
      items.push({
        id: `sub-${s.id}`,
        name: s.merchantName,
        type: 'expense',
        amount: round2(Math.abs(num(s.amount) ?? 0)),
        cadence: mapCadence(s.cadence),
        nextExpectedDate: s.nextExpectedDate ?? null,
        confidence: 1.0,
        category: s.category,
      });
    }

    for (const pe of plannedEvents) {
      // Marking a later date splits off the earlier ones as a finished series.
      const series = {
        id: pe.id,
        expectedDate: pe.expectedDate,
        recurrenceRule: pe.recurrenceRule,
        status: 'planned' as const,
      };
      if (expandRecurrence(series, today, '9999-12-31').length === 0) continue;
      items.push({
        id: `pe-${pe.id}`,
        name: pe.name,
        type: pe.type === 'income' ? 'income' : 'expense',
        amount: round2(Math.abs(num(pe.amount) ?? 0)),
        cadence: parseRecurrenceCadence(pe.recurrenceRule),
        nextExpectedDate: pe.expectedDate,
        confidence: 1.0,
        category: null,
      });
    }

    for (const inf of inferred) {
      if (explicitMerchants.has(inf.merchant.toLowerCase())) continue;
      items.push({
        id: `inf-${inf.merchant}-${inf.currency}`,
        name: inf.merchant,
        type: 'expense',
        amount: round2(Math.abs(inf.avgAmount)),
        cadence: inf.cadence === 'weekly' ? 'weekly' : 'monthly',
        nextExpectedDate: inf.nextExpected,
        confidence: round4(inf.amountStability),
        category: inf.category,
      });
    }

    res.json({ recurringItems: items });
  } catch (e) {
    next(e);
  }
});

// ── GET /api/v1/tax ───────────────────────────────────────────────────────────
router.get('/tax', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const currentYear = new Date().getFullYear();
    const year = req.query.year ? Number(req.query.year) : currentYear;
    const currency = req.query.currency
      ? String(req.query.currency).toUpperCase().slice(0, 3)
      : 'CAD';

    const yearStart = `${year}-01-01`;
    const yearEnd = `${year}-12-31`;

    const txns = await Transaction.findAll({
      where: {
        householdId: household.id,
        currency,
        date: { [Op.gte]: yearStart, [Op.lte]: yearEnd },
      },
      attributes: ['amount', 'txnType', 'counterpartyRole'],
      raw: true,
    });

    // Same income peel as /summary: only txnType='income' rows are income.
    // Refunds, rewards, brokerage sells, and untyped deposits are not — they
    // would inflate estimatedTaxOwed with pure noise.
    const taxTxns = (txns as unknown as Array<Record<string, unknown>>).map((t) => ({
      amount: t.amount,
      txnType: t.txnType as string | null,
      counterpartyRole: t.counterpartyRole as string | null,
    }));
    const grossIncome = round2(summarizeReportingCashflow(taxTxns).totalIncome);

    // The app's reserve for the year (routes/taxReserve), not grossIncome x pct.
    const taxReserveTarget = await appReserveTarget(household.id, currency, yearStart, yearEnd);
    const estimatedTaxOwed = taxReserveTarget;
    // No reserve balance is tracked, so actual (and therefore the delta) is
    // unknown — null rather than a 0 that made reserveDelta always == target.
    const taxReserveActual: number | null = null;
    const reserveDelta: number | null = null;

    res.json({
      year,
      grossIncome,
      estimatedTaxOwed,
      taxReserveTarget,
      taxReserveActual,
      reserveDelta,
    });
  } catch (e) {
    next(e);
  }
});

// ── GET /api/v1/events ────────────────────────────────────────────────────────
router.get('/events', async (req, res, next) => {
  try {
    const { household } = req.reportingAuth!;
    const today = new Date().toISOString().slice(0, 10);
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const defaultStart = thirtyDaysAgo.toISOString().slice(0, 10);

    const start = req.query.start ? String(req.query.start).slice(0, 10) : defaultStart;
    const end = req.query.end ? String(req.query.end).slice(0, 10) : today;
    const rawLimit = Number(req.query.limit ?? 50);
    const limit = Math.min(isNaN(rawLimit) ? 50 : rawLimit, 200);

    const LARGE_PURCHASE_THRESHOLD = 500;

    // Fetch sources in parallel.
    const [largePurchases, incomeEvents, subEvents] = await Promise.all([
      // large_purchase: expense transactions over threshold.
      Transaction.findAll({
        where: {
          householdId: household.id,
          date: { [Op.gte]: start, [Op.lte]: end },
          amount: { [Op.lt]: -LARGE_PURCHASE_THRESHOLD },
          txnType: { [Op.notIn]: ['payment', 'transfer', 'refund'] },
          [Op.and]: [NOT_MONEY_OWED],
        },
        attributes: ['id', 'date', 'merchantClean', 'merchantRaw', 'amount', 'currency'],
        order: [['date', 'DESC']],
        raw: true,
      }),
      // income_received: positive non-payment/transfer transactions.
      Transaction.findAll({
        where: {
          householdId: household.id,
          date: { [Op.gte]: start, [Op.lte]: end },
          amount: { [Op.gt]: 0 },
          txnType: { [Op.notIn]: ['payment', 'transfer', 'refund'] },
          [Op.and]: [NOT_MONEY_OWED],
        },
        attributes: ['id', 'date', 'merchantClean', 'merchantRaw', 'amount', 'currency'],
        order: [['date', 'DESC']],
        raw: true,
      }),
      // subscription lifecycle events from FinanceEvent log.
      FinanceEvent.findAll({
        where: {
          householdId: household.id,
          occurredAt: { [Op.gte]: new Date(start), [Op.lte]: new Date(end + 'T23:59:59Z') },
          type: { [Op.in]: ['subscription.created', 'subscription.cancelled'] },
        },
        order: [['occurredAt', 'DESC']],
        raw: true,
      }),
    ]);

    type TxnRow = { id: number; date: string; merchantClean: string | null; merchantRaw: string | null; amount: unknown; currency: string };
    type SubEventRow = { id: number; type: string; payload: unknown; occurredAt: Date };

    const events: Array<{
      id: string;
      date: string;
      type: string;
      title: string;
      amount?: number;
      metadata?: Record<string, unknown>;
    }> = [];

    for (const t of largePurchases as unknown as TxnRow[]) {
      const amount = Math.abs(num(t.amount) ?? 0);
      events.push({
        id: `large_purchase-${t.id}`,
        date: t.date,
        type: 'large_purchase',
        title: t.merchantClean || t.merchantRaw || 'Purchase',
        amount,
        metadata: { currency: t.currency },
      });
    }

    for (const t of incomeEvents as unknown as TxnRow[]) {
      const amount = num(t.amount) ?? 0;
      events.push({
        id: `income_received-${t.id}`,
        date: t.date,
        type: 'income_received',
        title: t.merchantClean || t.merchantRaw || 'Income',
        amount,
        metadata: { currency: t.currency },
      });
    }

    for (const e of subEvents as unknown as SubEventRow[]) {
      const type = e.type === 'subscription.created' ? 'subscription_started' : 'subscription_cancelled';
      const payload = (e.payload && typeof e.payload === 'object' ? e.payload : {}) as Record<string, unknown>;
      events.push({
        id: `${type}-${e.id}`,
        date: new Date(e.occurredAt).toISOString().slice(0, 10),
        type,
        title: String(payload.merchantName ?? payload.name ?? 'Subscription'),
        metadata: payload,
      });
    }

    events.sort((a, b) => b.date.localeCompare(a.date));
    res.json({ events: events.slice(0, limit) });
  } catch (e) {
    next(e);
  }
});

function mapCadence(
  c: string,
): 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual' {
  if (c === 'weekly') return 'weekly';
  if (c === 'biweekly') return 'biweekly';
  if (c === 'quarterly') return 'quarterly';
  if (c === 'annual' || c === 'yearly') return 'annual';
  return 'monthly';
}

function parseRecurrenceCadence(
  rule: string | null,
): 'weekly' | 'biweekly' | 'monthly' | 'quarterly' | 'annual' {
  if (!rule) return 'monthly';
  const r = rule.toUpperCase();
  if (r.includes('FREQ=WEEKLY')) {
    const intervalMatch = r.match(/INTERVAL=(\d+)/);
    const interval = intervalMatch ? Number(intervalMatch[1]) : 1;
    return interval >= 2 ? 'biweekly' : 'weekly';
  }
  if (r.includes('FREQ=MONTHLY')) {
    const intervalMatch = r.match(/INTERVAL=(\d+)/);
    const interval = intervalMatch ? Number(intervalMatch[1]) : 1;
    return interval >= 3 ? 'quarterly' : 'monthly';
  }
  if (r.includes('FREQ=YEARLY') || r.includes('FREQ=ANNUAL')) return 'annual';
  return 'monthly';
}

/**
 * ISO-8601 week start (the Monday of the week containing `date`) as a
 * YYYY-MM-DD key. ISO weeks run Monday–Sunday, so two dates share a week iff
 * they map to the same Monday. Stable across the year boundary, unlike a
 * per-year week-number that resets to a bogus 0 in early January.
 */
function isoWeekStart(date: string): string {
  const dt = new Date(`${date}T00:00:00Z`);
  const dow = dt.getUTCDay(); // 0=Sun .. 6=Sat
  const isoDow = dow === 0 ? 7 : dow; // 1=Mon .. 7=Sun
  const monday = new Date(dt.getTime() - (isoDow - 1) * 86400000);
  return monday.toISOString().slice(0, 10);
}

const crossFx = withCadCrossRates(looseHistoricalFxLookup);

/**
 * The app's tax-reserve target over [from, to], via the same loader + formula
 * as /api/tax/reserve/summary, expressed in `currency`. The reserve is one CAD
 * figure over every business row (each converted at its own date), so a
 * non-CAD request converts that figure at the window's end (capped at today)
 * the way netWorth is — null when no rate resolves. Components are summed
 * across period buckets first and the formula applied once, so the window is
 * treated as a single period (a 90-day window may straddle a year boundary).
 */
async function appReserveTarget(
  householdId: number,
  currency: string,
  from: string,
  to: string,
): Promise<number | null> {
  const { rollups, reservePercent } = await loadReserveRollups(
    householdId,
    { householdId, ...scopeWhere('business'), ...dateRangeWhere(from, to) },
    'annual',
  );
  const sum = (k: keyof (typeof rollups)[number]['components']) =>
    rollups.reduce((acc, r) => acc + r.components[k], 0);
  const cad = composeTaxReserve({
    businessIncome: sum('businessIncome'),
    deductibleExpenses: sum('deductibleExpenses'),
    hstGstCollected: sum('hstGstCollected'),
    hstGstPaid: sum('hstGstPaid'),
    reservePercent,
  }).reserveTarget;
  if (currency === 'CAD' || cad === 0) return cad;
  const today = new Date().toISOString().slice(0, 10);
  const fx = await crossFx('CAD', currency, to < today ? to : today);
  return fx ? round2(cad * fx.rate) : null;
}

/**
 * Household net worth exactly as /net-worth computes it (buildNetWorthAt over
 * every household account, FX-unified to CAD), expressed in `currency`.
 * Null when no CAD→currency rate resolves.
 */
async function householdNetWorth(
  householdId: number,
  asOf: string,
  currency: string,
): Promise<number | null> {
  const accounts = await Account.findAll({ where: { householdId }, attributes: ['id'] });
  const { total } = await buildNetWorthAt(asOf, accounts.map((a) => a.id));
  if (currency === 'CAD') return round2(total);
  const fx = await crossFx('CAD', currency, asOf);
  return fx ? round2(total * fx.rate) : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export default router;
