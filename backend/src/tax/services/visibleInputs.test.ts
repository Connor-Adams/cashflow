/**
 * A return is the household's; the drill-down under each line names the
 * transactions it was computed from.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import type { Express } from 'express';
import { sequelize, Entity } from '../../models';
import { buildPersonalFacts } from '../builders/buildPersonalFacts';
import { buildCompletenessReport } from '../completeness/buildCompletenessReport';
import { ratesFor } from '../engine/brackets';
import {
  seedMemberAccount,
  seedMemberTxn,
  seedTwoMemberHousehold,
  type TwoMemberHousehold,
} from '../../../test/helpers/twoMemberHousehold';

let hh: TwoMemberHousehold;
let corpEntityId: number;
let personalEntityId: number;

type Line = { code: string; amount: string; inputs: { source: string; amount: string }[] };
type Who = 'alice' | 'bob' | 'root';

const names = (lines: Line[]) =>
  [...new Set(lines.flatMap((l) => l.inputs.map((i) => i.source.replace(/^Txn #\d+ /, ''))))].sort();

async function returned(who: Who, url: string): Promise<Line[]> {
  return (await hh[who].agent.get(url).expect(200)).body.lines;
}

before(async () => {
  await sequelize.sync({ force: true });
  const app = (await import('../../app')).default as Express;
  hh = await seedTwoMemberHousehold(app);
  const { householdId, bob } = hh;

  const entity = async (kind: 'corp' | 'personal') =>
    (await Entity.create({
      householdId, kind, legalName: `The ${kind}`, jurisdiction: 'CA-ON', fiscalYearEnd: kind === 'corp' ? '12-31' : null,
    } as never)).id;
  corpEntityId = await entity('corp');
  personalEntityId = await entity('personal');

  const seed = async (entityId: number, rows: [string, 'private' | 'shared', number, object][]) => {
    const account = await seedMemberAccount(householdId, bob.userId, {
      name: `Account ${entityId}`, visibility: 'private', accountType: 'checking', taxStatus: 'non_registered',
    });
    await account.update({ entityId } as never);
    for (const [merchant, visibility, amount, overrides] of rows) {
      await seedMemberTxn({
        householdId, accountId: account.id, createdByUserId: bob.userId, visibility,
        date: '2025-05-01', amount, merchant, category: null, overrides: { entityId, ...overrides },
      });
    }
  };
  await seed(corpEntityId, [
    ['Secret Client', 'private', 5000, { txnType: 'income', finalBusiness: true }],
    ['Hidden Client', 'private', 1000, { txnType: 'income', finalBusiness: true }],
    ['Joint Client', 'shared', 300, { txnType: 'income', finalBusiness: true }],
  ]);
  await seed(personalEntityId, [
    ['Secret Savings', 'private', 70, { txnType: 'interest' }],
    ['Joint Savings', 'shared', 30, { txnType: 'interest' }],
  ]);
});

const RETURNS = [
  { url: '/api/tax/corp/2025/return', hidden: ['Hidden Client', 'Secret Client'], shared: 'Joint Client' },
  { url: '/api/tax/personal/2025/return', hidden: ['Secret Savings'], shared: 'Joint Savings' },
];

for (const { url, hidden, shared } of RETURNS) {
  test(`${url} names only transactions the viewer can see`, async () => {
    const bobs = await returned('bob', url);
    for (const who of ['bob', 'root'] as const) {
      const seen = names(await returned(who, url));
      for (const name of [...hidden, shared]) assert.ok(seen.includes(name), `${who} reads ${name}: ${seen}`);
    }

    const alices = await returned('alice', url);
    const seen = names(alices);
    assert.ok(seen.includes(shared));
    for (const name of hidden) assert.ok(!seen.includes(name), `alice reads ${name}`);

    // Same return, and the same drill-down total under every line.
    const totals = (lines: Line[]) =>
      lines.map((l) => [l.code, l.amount, l.inputs.reduce((sum, i) => sum + Number(i.amount), 0).toFixed(2)]);
    assert.deepEqual(totals(alices), totals(bobs));
  });
}

test("the completeness report does not name the other member's private account", async () => {
  const facts = await buildPersonalFacts(personalEntityId, 2025);
  const titles = async (viewerUserId?: number) => {
    const { gaps } = await buildCompletenessReport({
      entityId: personalEntityId, year: 2025, facts, rates: ratesFor(2025), now: new Date('2025-10-01T12:00:00Z'), viewerUserId,
    });
    return gaps.filter((i) => i.kind === 'truncated_import').map((i) => i.title);
  };
  const named = [`Account ${personalEntityId} last posted 2025-05-01`];
  assert.deepEqual(await titles(), named);
  assert.deepEqual(await titles(hh.bob.userId), named);
  assert.deepEqual(await titles(hh.alice.userId), ["Another member's account last posted 2025-05-01"]);
});

test('scenario and plan endpoints name only transactions the viewer can see', async () => {
  const created = await hh.bob.agent
    .post('/api/tax/scenarios/corp')
    .send({ entityId: corpEntityId, year: 2025, name: 'What if' })
    .expect(201);
  const id = created.body.scenario.id as number;
  const plan = await hh.bob.agent.post('/api/tax/household-plans').send({ name: 'Plan' }).expect(201);
  const planUrl = `/api/tax/household-plans/${plan.body.plan.id}`;
  await hh.bob.agent.patch(planUrl).send({ addScenarioIds: [id] }).expect(200);
  const requests = {
    detail: () => hh.alice.agent.get(`/api/tax/scenarios/corp/${id}`),
    chain: () => hh.alice.agent.get(`/api/tax/scenarios/corp/${id}/chain`),
    compare: () => hh.alice.agent.get(`/api/tax/scenarios/corp/compare?ids=${id}`),
    compute: () => hh.alice.agent.post(`/api/tax/scenarios/corp/${id}/compute`),
    plan: () => hh.alice.agent.get(`${planUrl}/compute`),
  };
  for (const [name, send] of Object.entries(requests)) {
    const text = JSON.stringify((await send().expect(200)).body);
    assert.ok(text.includes('Joint Client'), `${name} carries the drill-down`);
    assert.ok(!/Secret|Hidden/.test(text), `${name} names a private transaction`);
  }
});
