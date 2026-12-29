/**
 * One household, two plain members, and rows only one of them may see.
 *
 * Alice is the VIEWER in every privacy test: a plain, non-superadmin member.
 * Bob is the other member, and owns the private rows. `root` is a superadmin in
 * the same household, for the "superadmin sees everything" control.
 *
 * Seeding goes through the models directly (no register/invite round trip), so
 * this works under the per-PID SQLite unit DB as well as Postgres.
 */
import crypto from 'node:crypto';
import request from 'supertest';
import type { Express } from 'express';

type Member = { userId: number };

export type MemberSession = Member & {
  agent: ReturnType<typeof request.agent>;
};

export type TwoMemberHousehold<M extends Member = MemberSession> = {
  householdId: number;
  alice: M;
  bob: M;
  root: M;
};

async function addMember(
  householdId: number,
  name: string,
  globalRole: 'user' | 'superadmin',
): Promise<Member> {
  const models = await import('../../src/models');
  // signIn mints the session, so the password is never used.
  const user = await models.User.create({
    email: `${name}-${crypto.randomUUID()}@example.com`,
    displayName: name,
    globalRole,
    passwordHash: 'unused',
    passwordSalt: 'unused',
    passwordParams: '{}',
  } as never);
  await models.HouseholdMember.create({ householdId, userId: user.id, role: 'member' } as never);
  return { userId: user.id };
}

async function signIn(app: Express, { userId }: Member): Promise<MemberSession> {
  const { Session } = await import('../../src/models');
  const { hashToken } = await import('../../src/auth/password');
  const token = crypto.randomBytes(32).toString('hex');
  await Session.create({
    userId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  } as never);
  const agent = request.agent(app);
  agent.jar.setCookie(`cashflow_session=${token}; Path=/`);
  return { userId, agent };
}

/** The household alone, for code that runs without a request (jobs, detectors). */
export async function seedTwoMembers(): Promise<TwoMemberHousehold<Member>> {
  const { Household } = await import('../../src/models');
  const household = await Household.create({ name: 'Two members' } as never);
  return {
    householdId: household.id,
    alice: await addMember(household.id, 'alice', 'user'),
    bob: await addMember(household.id, 'bob', 'user'),
    root: await addMember(household.id, 'root', 'superadmin'),
  };
}

/** The household with everyone signed in to `app`. */
export async function seedTwoMemberHousehold(app: Express): Promise<TwoMemberHousehold> {
  const { householdId, alice, bob, root } = await seedTwoMembers();
  return {
    householdId,
    alice: await signIn(app, alice),
    bob: await signIn(app, bob),
    root: await signIn(app, root),
  };
}

/** Create an account owned by `ownerUserId`. */
export async function seedMemberAccount(
  householdId: number,
  ownerUserId: number,
  fields: { name: string; visibility: 'shared' | 'private'; accountType?: string; taxStatus?: string },
) {
  const { Account } = await import('../../src/models');
  return Account.create({
    householdId,
    ownerUserId,
    owner: 'me',
    accountType: 'credit_card',
    defaultCurrency: 'CAD',
    shortCode: fields.name.replace(/\W+/g, '-').toLowerCase(),
    ...fields,
  } as never);
}

/** The Transaction columns every seeded row needs; override per case. */
export function memberTransaction(fields: Record<string, unknown>): Record<string, unknown> {
  const fingerprint = crypto.randomUUID();
  const merchant = String(fields.merchantClean ?? 'Merchant');
  return {
    importBatch: 'member-visibility',
    date: '2026-11-10',
    amount: '-10.0000',
    currency: 'CAD',
    merchantRaw: merchant,
    merchantClean: merchant,
    sourceRowFingerprint: fingerprint,
    sourceIdentityFingerprint: fingerprint,
    txnType: 'purchase',
    finalSplitType: 'me',
    finalBusiness: false,
    reviewFlag: false,
    ...fields,
  };
}

/** Store one such row. `amount` is signed: negative = spend. Returns its id. */
export async function seedMemberTxn(args: {
  householdId: number;
  accountId: number;
  createdByUserId: number | null;
  visibility: 'shared' | 'private';
  date: string;
  amount: number;
  merchant?: string;
  category?: string | null;
  overrides?: Record<string, unknown>;
}): Promise<number> {
  const { Transaction } = await import('../../src/models');
  const { amount, merchant = 'Somewhere', category = 'Shopping', overrides, ...columns } = args;
  const row = await Transaction.create(
    memberTransaction({
      ...columns,
      merchantClean: merchant,
      amount: amount.toFixed(4),
      finalCategory: category,
      ...overrides,
    }) as never,
  );
  return row.id;
}
