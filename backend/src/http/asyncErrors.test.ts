/**
 * A rejected route handler must end as a 500, not as a dead process (defect
 * sweep 2026-12-28, finding 45).
 *
 * Express 4 ignores the promise an async handler returns. Without a try/catch in
 * the handler, a brief database error while the sidebar loaded became an
 * unhandled rejection, and Node exits on those: every user's requests failed
 * until the container restarted.
 */
import { after, before, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express, { Router, type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';

process.env.DATABASE_PATH = ':memory:';

let models: typeof import('../models');
let forwardRejections: typeof import('./asyncErrors').forwardRejections;
let app: import('express').Express;
let cookie: string;

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

before(async () => {
  process.on('unhandledRejection', onUnhandled);
  models = await import('../models');
  ({ forwardRejections } = await import('./asyncErrors'));
  await models.sequelize.sync({ force: true });
  const { hashPassword, hashToken } = await import('../auth/password');
  const password = await hashPassword('password123');
  const user = await models.User.create({
    email: 'owner@example.com',
    displayName: 'Owner',
    globalRole: 'user',
    passwordHash: password.hash,
    passwordSalt: password.salt,
    passwordParams: password.params,
  });
  const household = await models.Household.create({ name: 'HH' });
  await models.HouseholdMember.create({ householdId: household.id, userId: user.id, role: 'owner' });
  const token = crypto.randomBytes(32).toString('hex');
  await models.Session.create({
    userId: user.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + 1000 * 60 * 60),
  });
  cookie = `cashflow_session=${token}`;
  app = (await import('../app')).default;
});
after(async () => {
  process.off('unhandledRejection', onUnhandled);
  await models.sequelize.close();
});

/** Let a rejection nobody handled surface before asserting there was none. */
async function assertNoUnhandledRejection(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(unhandled, []);
}

test('a database error in an unguarded handler is a 500, and the server keeps serving', async () => {
  const get = (path: string) => request(app).get(path).set('Cookie', cookie).timeout(3000);

  // Neither handler has a try/catch of its own.
  for (const [path, model, method] of [
    ['/api/nav/status', models.IncomeEntry, 'count'],
    ['/api/me/exports', models.DataExport, 'findAll'],
  ] as const) {
    const failing = mock.method(model as never, method as never, (async () => {
      throw new Error('connection terminated unexpectedly');
    }) as never);
    const broken = await get(path);
    failing.mock.restore();
    assert.equal(broken.status, 500, path);
    assert.deepEqual(broken.body, { error: 'Internal Server Error' });

    assert.equal((await get(path)).status, 200, `${path} works again`);
  }
  await assertNoUnhandledRejection();
});

test('a failed price backfill does not take the server down with the benchmark change', async () => {
  // The route answers first and leaves the backfill running, so nothing awaits it.
  const failing = mock.method(models.Security, 'findByPk', (async () => {
    throw new Error('connection terminated unexpectedly');
  }) as never);
  const res = await request(app)
    .patch('/api/household/benchmark')
    .set('Cookie', cookie)
    .send({ benchmarkSymbol: 'XIU.TO' })
    .timeout(3000);
  await assertNoUnhandledRejection();
  failing.mock.restore();
  assert.equal(res.status, 200, JSON.stringify(res.body));
});

/** A small app whose terminal handler reports what it was given. */
function appWith(router: Router) {
  const small = express();
  small.use(router);
  small.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ message: err instanceof Error ? err.message : String(err) });
  });
  return small;
}

test('covers middleware, nested routers and every handler of a route', async () => {
  const fail = (message: string) => async () => {
    throw new Error(message);
  };
  const nested = Router();
  nested.get('/leaf', fail('nested'));
  const router = Router();
  router.get('/second', (_req, _res, next) => next(), fail('second'));
  router.get('/undefined', () => Promise.reject());
  router.use('/nested', nested);
  router.use('/middleware', fail('middleware'));
  router.get('/fine', async (_req, res) => void res.json({ ok: true }));
  forwardRejections(router);

  const small = appWith(router);
  for (const [path, message] of [
    ['/second', 'second'],
    ['/nested/leaf', 'nested'],
    ['/middleware', 'middleware'],
    ['/undefined', 'route handler rejected without a reason'],
  ]) {
    const res = await request(small).get(path).timeout(2000);
    assert.equal(res.status, 500, path);
    assert.equal(res.body.message, message, path);
  }
  assert.deepEqual((await request(small).get('/fine')).body, { ok: true });
  await assertNoUnhandledRejection();
});

test('leaves error handlers alone', async () => {
  const router = Router();
  router.get('/', () => {
    throw new Error('sync');
  });
  router.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(418).json({ handledBy: 'router', message: err.message });
  });
  forwardRejections(router);
  const res = await request(appWith(router)).get('/');
  assert.equal(res.status, 418);
  assert.deepEqual(res.body, { handledBy: 'router', message: 'sync' });
});

test('a rejection after the response has started closes the connection instead of crashing', async () => {
  const router = Router();
  router.get('/', async (_req, res) => {
    res.write('partial');
    throw new Error('too late');
  });
  forwardRejections(router);
  await assert.rejects(request(appWith(router)).get('/').timeout(2000), /aborted|hang up|ECONNRESET/);
  await assertNoUnhandledRejection();
});
