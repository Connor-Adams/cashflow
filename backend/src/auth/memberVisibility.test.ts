/**
 * Two members, one household: what Alice receives must never include Bob's
 * private rows, on any surface.
 *
 * `visibleTransactionWhere` / `visibleAccountWhere` used to carry their
 * shared-or-mine rule as a top-level `[Op.or]`. A caller that spread the scope
 * and then set an `[Op.or]` of its own (a free-text match, a keyset cursor, an
 * "is it closed yet" check) silently replaced it, so each of those endpoints
 * returned the whole household. The rule now travels inside `[Op.and]`; these
 * tests drive the real endpoints so a new clobbering caller fails here too.
 *
 * Runs at UNIT level (per-PID SQLite via test/setup.ts, no Postgres).
 */
import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import {
  sequelize,
  Account,
  DebtPayoffScenario,
  ExternalOrder,
  ExternalOrderItem,
  HoldingSnapshot,
  LiabilityAccount,
  PortfolioDailySnapshot,
  Receipt,
  Security,
  SecurityDividend,
  TaxCategory,
  Transaction,
  TransactionOrderLink,
} from '../models';
import { resolveHouseholdToday } from '../time/householdToday';
import {
  memberTransaction,
  seedMemberAccount,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../test/helpers/twoMemberHousehold';

const MONTH = '2026-11';
/** The app's today. In UTC it is already tomorrow from the evening on. */
const TODAY = resolveHouseholdToday(null);

let app: Express;
let hh: TwoMemberHousehold;
let bobCardId: number;
let bobTfsaId: number;
let bobTxnIds: number[];
let bobAmazonTxnId: number;
let bobLinkId: number;
let bobItemId: number;
let heldByBobId: number;
let heldByBothId: number;

/** Fail if any of Bob's private names appear anywhere in a response. */
function assertNothingOfBobs(payload: unknown): void {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const secret of ['SecretClinic', 'Secret AMAZON', 'Bob secret card', 'Bob secret TFSA', 'BOBONLY']) {
    assert.ok(!text.includes(secret), `leaked "${secret}": ${text.slice(0, 600)}`);
  }
}

async function seedHolding(accountId: number, securityId: number, quantity: string, marketValue: string) {
  await HoldingSnapshot.create({
    accountId,
    securityId,
    statementDate: '2026-11-30',
    quantity,
    marketValue,
    costBasis: marketValue,
    currency: 'CAD',
    sourceRowFingerprint: `${accountId}:${securityId}`,
    importBatch: 'member-visibility',
    householdId: hh.householdId,
  } as never);
}

async function seedDailyValue(accountId: number, marketValueCad: string) {
  await PortfolioDailySnapshot.create({
    householdId: hh.householdId,
    accountId,
    date: TODAY,
    marketValueNative: marketValueCad,
    currency: 'CAD',
    fxRateToCad: '1',
    marketValueCad,
    computedAt: new Date(),
  } as never);
}

before(async () => {
  await sequelize.sync({ force: true });
  // Migration-only index: the forward-income rebuild upserts against it.
  await sequelize.getQueryInterface().addIndex('portfolio_forward_projections', ['household_id', 'security_id'], {
    unique: true,
  });
  app = (await import('../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, alice, bob } = hh;

  const joint = await seedMemberAccount(householdId, alice.userId, { name: 'Joint card', visibility: 'shared' });
  const aliceCard = await seedMemberAccount(householdId, alice.userId, { name: 'Alice card', visibility: 'private' });
  const bobCard = await seedMemberAccount(householdId, bob.userId, { name: 'Bob secret card', visibility: 'private' });
  bobCardId = bobCard.id;
  await LiabilityAccount.bulkCreate(
    [
      [joint.id, '100'],
      [aliceCard.id, '20'],
      [bobCard.id, '9000'],
    ].map(([accountId, statementBalance]) => ({
      accountId,
      statementBalance,
      statementDate: TODAY,
      interestRate: '19.99',
      minimumPayment: '10',
      householdId,
    })) as never,
  );

  const mine = { householdId, accountId: aliceCard.id, createdByUserId: alice.userId, visibility: 'private' };
  const shared = { householdId, accountId: joint.id, createdByUserId: bob.userId, visibility: 'shared' };
  const secret = { householdId, accountId: bobCard.id, createdByUserId: bob.userId, visibility: 'private' };
  await Transaction.bulkCreate([
    memberTransaction({ ...mine, merchantClean: 'Alice Clinic', autoCategory: 'Medical', finalCategory: 'Medical', amount: '-50.0000' }),
    memberTransaction({ ...shared, merchantClean: 'Joint Clinic', autoCategory: 'Medical', finalCategory: 'Medical', amount: '-7.0000' }),
  ] as never);
  const secretTxn = await Transaction.create(
    memberTransaction({
      ...secret,
      merchantClean: 'SecretClinic',
      autoCategory: 'Medical', finalCategory: 'Medical',
      amount: '-1000.0000',
      notes: 'Clinic visit',
      reviewFlag: true,
    }) as never,
  );
  const secretAmazon = await Transaction.create(
    memberTransaction({ ...secret, merchantClean: 'Secret AMAZON gift', amount: '-88.0000' }) as never,
  );
  bobAmazonTxnId = secretAmazon.id;
  bobTxnIds = [secretTxn.id, secretAmazon.id];
  await Transaction.create(memberTransaction({ ...mine, merchantClean: 'Alice AMAZON order' }) as never);

  // An order Bob linked to his private charge.
  const order = await ExternalOrder.create({
    householdId,
    vendor: 'amazon',
    dedupeKey: 'member-visibility-order',
    total: '88.00',
    currency: 'CAD',
    orderDate: '2026-11-10',
    source: 'test',
  } as never);
  const item = await ExternalOrderItem.create({ externalOrderId: order.id, title: 'Gift', totalPrice: '88' } as never);
  bobItemId = item.id;
  const link = await TransactionOrderLink.create({
    transactionId: secretAmazon.id,
    externalOrderId: order.id,
    confidence: '90',
    matchReason: 'test',
    status: 'suggested',
  } as never);
  bobLinkId = link.id;
  await Receipt.create({
    transactionId: secretAmazon.id,
    externalOrderId: order.id,
    storedFilename: 'member-visibility.jpg',
    originalName: 'gift.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 1,
  } as never);

  // Without a deductible category the tax-relevant filter never builds its OR.
  await TaxCategory.create({ code: 'medical', label: 'Medical', isDeductible: true } as never);

  const investment = { accountType: 'investment', taxStatus: 'tfsa' };
  const aliceTfsa = await seedMemberAccount(householdId, alice.userId, { name: 'Alice TFSA', visibility: 'private', ...investment });
  const bobTfsa = await seedMemberAccount(householdId, bob.userId, { name: 'Bob secret TFSA', visibility: 'private', ...investment });
  bobTfsaId = bobTfsa.id;
  const both = await Security.create({ symbol: 'BOTH', name: 'Held by both', currency: 'CAD', householdId } as never);
  const bobOnly = await Security.create({ symbol: 'BOBONLY', name: 'BOBONLY fund', currency: 'CAD', householdId } as never);
  heldByBothId = both.id;
  heldByBobId = bobOnly.id;
  await seedHolding(aliceTfsa.id, both.id, '10', '1000');
  await seedHolding(bobTfsa.id, both.id, '90', '9000');
  await seedHolding(bobTfsa.id, bobOnly.id, '400', '40000');
  await seedDailyValue(aliceTfsa.id, '1000');
  await seedDailyValue(bobTfsa.id, '49000');
  // Four $1 quarterly dividends each, so both positions project forward income.
  await SecurityDividend.bulkCreate(
    [both.id, bobOnly.id].flatMap((securityId) =>
      [30, 121, 212, 303].map((daysAgo) => ({
        securityId,
        exDividendDate: new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10),
        amount: '1',
        currency: 'CAD',
        source: 'test',
        fetchedAt: new Date(),
      })),
    ) as never,
  );
});

describe('search', () => {
  test('a plain word does not reach the other member\'s private row', async () => {
    const res = await hh.alice.agent.get('/api/search').query({ q: 'clinic' });
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.deepEqual(
      res.body.results.map((r: { merchantClean: string }) => r.merchantClean).sort(),
      ['Alice Clinic', 'Joint Clinic'],
    );
    assert.equal(res.body.total, 2);
  });

  test('the owner and a superadmin still find it', async () => {
    for (const who of [hh.bob, hh.root]) {
      const res = await who.agent.get('/api/search').query({ q: 'SecretClinic' });
      assert.equal(res.body.total, 1);
    }
  });
});

describe('transactions', () => {
  test('CSV export past the first 500 rows stays inside the visibility rule', async () => {
    const { householdId, alice } = hh;
    // Newer than Bob's rows, so they sit behind the keyset cursor of page two.
    const bulk = Array.from({ length: 501 }, () =>
      memberTransaction({
        householdId,
        accountId: null,
        createdByUserId: alice.userId,
        visibility: 'private',
        merchantClean: 'Bulk row',
        date: '2026-12-01',
      }),
    );
    const accountId = (await seedMemberAccount(householdId, alice.userId, { name: 'Bulk card', visibility: 'private' })).id;
    await Transaction.bulkCreate(bulk.map((row) => ({ ...row, accountId })) as never);
    try {
      const res = await alice.agent.get('/api/transactions/export');
      assert.equal(res.status, 200);
      assertNothingOfBobs(res.text);
      assert.ok(res.text.includes('Alice Clinic'), 'the second page still arrives');
      const asBob = await hh.bob.agent.get('/api/transactions/export');
      assert.ok(asBob.text.includes('SecretClinic'), 'the owner still exports it');
    } finally {
      await Transaction.destroy({ where: { accountId } });
    }
  });

  // `ids` + `reimbursable` / `labels` compose their id predicates under Op.and,
  // the key the scope now lives in.
  for (const query of [{ reimbursable: 'false' }, { reimbursable: 'false', labels: '1' }, { labels: '1' }]) {
    test(`?ids with ${JSON.stringify(query)} cannot name the other member's rows`, async () => {
      const res = await hh.alice.agent.get('/api/transactions').query({ ids: bobTxnIds.join(','), ...query });
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data, []);
    });
  }

  // These filters add conditions of their own under Op.and. The list, the
  // export and the bulk edit share one filter, so a clause that replaced the
  // scope would let one member rewrite the other's private rows.
  for (const filter of [{ category: 'Medical' }, { merchant: 'SecretClinic' }, { reimbursable: 'false' }, { labels: '1' }]) {
    test(`filter ${JSON.stringify(filter)} neither lists, exports nor edits the other member's rows`, async () => {
      const { agent } = hh.alice;
      const list = await agent.get('/api/transactions').query(filter);
      assert.equal(list.status, 200);
      assertNothingOfBobs(list.body);
      const csv = await agent.get('/api/transactions/export').query(filter);
      assert.equal(csv.status, 200);
      assertNothingOfBobs(csv.text);

      // The count the server itself would match, so the count check cannot be
      // what protects the rows.
      const before = await Transaction.findAll({ where: { id: bobTxnIds }, order: [['id', 'ASC']], raw: true });
      const edit = await agent
        .post('/api/transactions/bulk-patch-filter')
        .send({ filter, patch: { notes: 'edited by Alice' }, expectedCount: list.body.total });
      assert.equal(edit.status, 200, JSON.stringify(edit.body));
      const after = await Transaction.findAll({ where: { id: bobTxnIds }, order: [['id', 'ASC']], raw: true });
      assert.deepEqual(after.map((r) => r.notes), before.map((r) => r.notes));
    });
  }
});

describe('merchants', () => {
  test('search, detail, transactions and cleanup clusters hide the private merchant', async () => {
    for (const path of [
      '/api/merchants?search=clinic',
      '/api/merchants/SecretClinic',
      '/api/merchants/SecretClinic/transactions',
      '/api/merchants/clusters',
    ]) {
      const res = await hh.alice.agent.get(path);
      assert.equal(res.status, 200, path);
      const { merchant: _echoed, ...body } = res.body;
      assertNothingOfBobs(body);
    }
    const detail = await hh.alice.agent.get('/api/merchants/SecretClinic');
    assert.deepEqual(detail.body.availableCurrencies, []);
    const rows = await hh.alice.agent.get('/api/merchants/SecretClinic/transactions');
    assert.equal(rows.body.total, 0);
  });

  test('a superadmin sees every cluster', async () => {
    const res = await hh.root.agent.get('/api/merchants/clusters');
    assert.ok(JSON.stringify(res.body).includes('SecretClinic'));
  });
});

describe('Amazon', () => {
  test('the review list holds only visible charges', async () => {
    const res = await hh.alice.agent.get('/api/amazon/review-transactions');
    assert.equal(res.status, 200);
    assert.deepEqual(
      res.body.map((r: { merchantClean: string }) => r.merchantClean),
      ['Alice AMAZON order'],
    );
  });

  test('a link on a private charge can be neither read nor changed', async () => {
    const { agent } = hh.alice;
    for (const res of [
      await agent.post(`/api/amazon/links/${bobLinkId}/accept`),
      await agent.post(`/api/amazon/links/${bobLinkId}/reject`),
      await agent.delete(`/api/amazon/links/${bobLinkId}`),
    ]) {
      assert.equal(res.status, 404);
      assertNothingOfBobs(res.body);
    }
    const link = await TransactionOrderLink.findByPk(bobLinkId);
    assert.equal(link?.status, 'suggested');
  });

  test('item allocation does not expose the private charge behind the order', async () => {
    const asAlice = await hh.alice.agent.get(`/api/items/${bobItemId}/allocation`);
    assert.equal(asAlice.body.txnId, null);
    assert.equal(asAlice.body.txnAmount, null);
    assert.deepEqual(asAlice.body.linkedTxnIds, []);
    const asBob = await hh.bob.agent.get(`/api/items/${bobItemId}/allocation`);
    assert.equal(asBob.body.txnId, bobAmazonTxnId);
    assert.equal(asBob.body.txnAmount, 88);
  });
});

describe('reports in Personal scope', () => {
  test('lifestyle inflation counts only the viewer\'s private spend', async () => {
    const query = { month: MONTH, months: 2, currency: 'CAD', scope: 'personal' };
    const res = await hh.alice.agent.get('/api/reports/lifestyle-inflation').query(query);
    assert.equal(res.status, 200);
    const month = res.body.byCurrency[0].series.find((p: { month: string }) => p.month === MONTH);
    assert.equal(month.spend, 60, 'Alice Clinic 50 + Alice AMAZON order 10');
  });

  test('savings rate counts only the viewer\'s private spend', async () => {
    const query = { month: MONTH, months: 2, currency: 'CAD', scope: 'personal' };
    const res = await hh.alice.agent.get('/api/reports/savings-rate').query(query);
    assert.equal(res.status, 200);
    const month = res.body.byCurrency[0].series.find((p: { month: string }) => p.month === MONTH);
    assert.equal(month.spending, 60);
  });
});

describe('receipts', () => {
  test('the tax-relevant missing list and coverage hold only visible rows', async () => {
    const missing = await hh.alice.agent.get('/api/receipts/missing').query({ filter: 'tax-relevant' });
    assert.equal(missing.status, 200);
    assertNothingOfBobs(missing.body);
    assert.deepEqual(
      missing.body.items.map((r: { merchant: string }) => r.merchant),
      ['Alice Clinic', 'Joint Clinic'],
    );
    const coverage = await hh.alice.agent.get('/api/receipts/completeness').query({ filter: 'tax-relevant' });
    assert.equal(coverage.body.totalAmount, 57);
  });
});

describe('portfolio', () => {
  test('the main view lists only visible accounts and holdings', async () => {
    const res = await hh.alice.agent.get('/api/portfolio');
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.ok(JSON.stringify(res.body).includes('Alice TFSA'));
    const asRoot = await hh.root.agent.get('/api/portfolio');
    assert.ok(JSON.stringify(asRoot.body).includes('Bob secret TFSA'));
  });

  test('performance values only visible accounts', async () => {
    const res = await hh.alice.agent.get('/api/portfolio/performance').query({ range: '1M' });
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.equal(res.body.stats.endValueCad, 1000);
    assert.equal(res.body.series.at(-1).portfolioValueCad, 1000);
    assert.deepEqual(res.body.byAccount.map((a: { accountName: string }) => a.accountName), ['Alice TFSA']);

    const asBob = await hh.bob.agent.get('/api/portfolio/performance').query({ range: '1M' });
    assert.deepEqual(asBob.body.byAccount.map((a: { accountId: number }) => a.accountId), [bobTfsaId]);
    const asRoot = await hh.root.agent.get('/api/portfolio/performance').query({ range: '1M' });
    assert.equal(asRoot.body.stats.endValueCad, 50000);
  });

  test('forward income is projected from visible holdings only', async () => {
    const res = await hh.alice.agent.get('/api/portfolio/forward-income');
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.deepEqual(res.body.rows.map((r: { securityId: number }) => r.securityId), [heldByBothId]);
    const perShare = res.body.rows[0].annualDividendPerShare;
    assert.ok(perShare > 0);
    assert.equal(res.body.rows[0].qty, 10);
    assert.equal(res.body.totals.projectedAnnualIncomeCad, perShare * 10, 'not the household\'s 100 shares');

    const asRoot = await hh.root.agent.get('/api/portfolio/forward-income');
    assert.deepEqual(
      asRoot.body.rows.map((r: { securityId: number }) => r.securityId).sort(),
      [heldByBothId, heldByBobId].sort(),
    );
    assert.equal(asRoot.body.totals.projectedAnnualIncomeCad, perShare * 500);
  });
});

describe('credit cards', () => {
  test('the list holds only visible cards, and a private one cannot be edited', async () => {
    const res = await hh.alice.agent.get('/api/credit-cards');
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.ok(JSON.stringify(res.body).includes('Joint card'));
    const edit = await hh.alice.agent.put(`/api/credit-cards/${bobCardId}`).send({ minimumPayment: 1, dueDay: 1 });
    assert.equal(edit.status, 404);
    const asBob = await hh.bob.agent.get('/api/credit-cards');
    assert.ok(JSON.stringify(asBob.body).includes('Bob secret card'));
  });
});

describe('income', () => {
  const pay = (accountId: number | null) => ({
    occurredOn: `${MONTH}-15`, grossAmountCents: 250_000, currency: 'CAD', source: 'paycheck', accountId,
  });

  test('cannot be recorded into the other member\'s private account', async () => {
    const before = await Transaction.count();
    const res = await hh.alice.agent.post('/api/income').send(pay(bobCardId));
    assert.equal(res.status, 400);
    assert.equal(await Transaction.count(), before);
  });

  test('income into a shared account is a transaction both members see', async () => {
    const joint = await Account.findOne({ where: { name: 'Joint card' } });
    const res = await hh.bob.agent.post('/api/income').send(pay(joint!.id));
    assert.equal(res.status, 201);
    const seen = await hh.alice.agent.get(`/api/transactions?ids=${res.body.linkedTransactionId}`);
    assert.equal(seen.body.data.length, 1);
    assert.equal((await hh.alice.agent.delete(`/api/income/${res.body.id}`)).status, 204);
  });

  test('an entry on a private account is its owner\'s to see and change', async () => {
    const mine = await hh.bob.agent.post('/api/income').send(pay(bobCardId));
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    const household = await hh.bob.agent.post('/api/income').send(pay(null));
    assert.equal(household.status, 201);
    const listed = async (member: typeof hh.alice) =>
      ((await member.agent.get('/api/income')).body.items as Array<{ id: number }>).map((i) => i.id);

    assert.deepEqual(await listed(hh.alice), [household.body.id]);
    assert.deepEqual((await listed(hh.bob)).sort(), [mine.body.id, household.body.id].sort());
    const url = `/api/income/${mine.body.id}`;
    assert.equal((await hh.alice.agent.patch(url).send({ grossAmountCents: 1 })).status, 404);
    assert.equal((await hh.alice.agent.delete(url)).status, 404);
    assert.equal((await hh.bob.agent.patch(url).send({ grossAmountCents: 260_000 })).status, 200);
    assert.equal((await hh.bob.agent.delete(url)).status, 204);
    assert.equal((await hh.alice.agent.delete(`/api/income/${household.body.id}`)).status, 204);
  });
});

describe('debt', () => {
  test('the overview holds only visible liabilities', async () => {
    const res = await hh.alice.agent.get('/api/debt');
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    assert.equal(res.body.totalOwed, 120);
    const asRoot = await hh.root.agent.get('/api/debt');
    assert.equal(asRoot.body.totalOwed, 9120);
  });

  test('a saved scenario is recomputed from the viewer\'s own visible debts', async () => {
    const created = await hh.bob.agent
      .post('/api/debt/scenarios')
      .send({ name: 'Bob plan', strategy: 'avalanche', extraMonthlyPayment: 50, startDate: TODAY });
    assert.equal(created.status, 201);
    const { id } = created.body.scenario;
    const res = await hh.alice.agent.get(`/api/debt/scenarios/${id}`);
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
    const list = await hh.alice.agent.get('/api/debt/scenarios');
    assertNothingOfBobs(list.body);
    // The snapshot still names the debts Alice may see, and all of them to Bob.
    const listed = list.body.data.find((s: { id: number }) => s.id === id);
    assert.deepEqual(
      JSON.parse(listed.payloadJson).liabilities.map((l: { name: string }) => l.name),
      ['Joint card'],
    );
    const asBob = await hh.bob.agent.get('/api/debt/scenarios');
    assert.ok(JSON.stringify(asBob.body).includes('Bob secret card'));
  });

  test('a scenario saved while debts were household-wide no longer shows the private one', async () => {
    const row = await DebtPayoffScenario.create({
      householdId: hh.householdId,
      userId: hh.alice.userId,
      name: 'Alice old plan',
      strategy: 'custom',
      extraMonthlyPayment: '0',
      payloadJson: JSON.stringify({
        order: [bobCardId],
        liabilities: [{ accountId: bobCardId, name: 'Bob secret card', balance: 9000, apr: 19.99, minimumPayment: 10 }],
      }),
    } as never);
    const res = await hh.alice.agent.get(`/api/debt/scenarios/${row.id}`);
    assert.equal(res.status, 200);
    assertNothingOfBobs(res.body);
  });

  test('the other member\'s private liability profile cannot be edited', async () => {
    const res = await hh.alice.agent.put(`/api/debt/accounts/${bobCardId}`).send({ interestRate: 1 });
    assert.equal(res.status, 404);
  });
});
