import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainMonth } from './explainMonth';
import { buildExplainMonthAiSummary } from './explainMonthAiSummary';

function baseResult() {
  return explainMonth({
    month: '2026-05',
    currentTxns: [],
    previousTxns: [],
    subscriptions: [],
    currency: null,
  });
}

const CFG = { apiKey: 'test-key', model: 'gpt-test', baseUrl: 'http://localhost' };

test('buildExplainMonthAiSummary reports not_configured when no key is set', async () => {
  let called = false;
  const out = await buildExplainMonthAiSummary(baseResult(), {
    getConfig: () => null,
    callJson: async () => {
      called = true;
      return { summary: 'never' };
    },
  });
  assert.deepEqual(out, { aiSummary: null, aiSummaryStatus: 'not_configured' });
  assert.equal(called, false);
});

test('buildExplainMonthAiSummary reports ok with the trimmed summary', async () => {
  const out = await buildExplainMonthAiSummary(baseResult(), {
    getConfig: () => CFG,
    callJson: async () => ({ summary: '  Spend was flat.  ' }),
  });
  assert.deepEqual(out, { aiSummary: 'Spend was flat.', aiSummaryStatus: 'ok' });
});

test('buildExplainMonthAiSummary reports failed when the key is set but the call throws', async () => {
  const out = await buildExplainMonthAiSummary(baseResult(), {
    getConfig: () => CFG,
    callJson: async () => {
      throw new Error('timeout');
    },
  });
  assert.deepEqual(out, { aiSummary: null, aiSummaryStatus: 'failed' });
});

test('buildExplainMonthAiSummary reports failed when the model returns no usable summary', async () => {
  const out = await buildExplainMonthAiSummary(baseResult(), {
    getConfig: () => CFG,
    callJson: async () => ({ summary: '   ' }),
  });
  assert.deepEqual(out, { aiSummary: null, aiSummaryStatus: 'failed' });
});

test('the AI payload gives category movers and impacts the same sign as the finding text', async () => {
  const row = (amount: string, date: string) => ({
    id: 1,
    date,
    currency: 'CAD',
    amount,
    finalCategory: 'Groceries',
    finalBusiness: false,
    merchantClean: 'Loblaws',
    merchantRaw: 'LOBLAWS',
    reviewFlag: false,
    receiptCount: 1,
    txnType: 'purchase',
  });
  const result = explainMonth({
    month: '2026-05',
    currentTxns: [row('-300', '2026-05-15')],
    previousTxns: [row('-100', '2026-04-15')],
    subscriptions: [],
    currency: null,
  });
  let payload: {
    monthOverMonth: Array<{ spendDelta: number; topCategoryMovers: unknown[] }>;
    findings: Array<{ title: string; monthlyImpact: number }>;
  } | null = null;
  await buildExplainMonthAiSummary(result, {
    getConfig: () => CFG,
    callJson: async (messages) => {
      const user = messages.find((m) => m.role === 'user');
      payload = JSON.parse(String(user?.content));
      return { summary: 'ok' };
    },
  });
  assert.ok(payload);
  const { monthOverMonth, findings } = payload as NonNullable<typeof payload>;
  assert.equal(monthOverMonth[0].spendDelta, 200);
  assert.deepEqual(monthOverMonth[0].topCategoryMovers, [
    { category: 'Groceries', previous: 100, current: 300, delta: 200 },
  ]);
  assert.deepEqual(
    findings.map((f) => [f.title, f.monthlyImpact]),
    [['Groceries up 200.00 CAD', 200]],
  );
});

test('explainMonth defaults aiSummaryStatus to not_requested', () => {
  assert.equal(baseResult().aiSummaryStatus, 'not_requested');
});
