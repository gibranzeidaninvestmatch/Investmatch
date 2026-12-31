const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, loadHandler, call, IDS, baseFixture } = require('../helpers');

const REVIEWED = { name: 'Alice <Capital>', investor_type: null, ticket_min: '50k €', ticket_max: '500k €' };

function setup({ adminEmail = ' Outsider@Example.TEST ' } = {}) {
  process.env.ADMIN_EMAIL = adminEmail;
  const db = createDb(baseFixture());
  return { db, handler: loadHandler('verify-investor', { db }), profile: id => db.tables.profiles.find(p => p.id === id) };
}
const body = (over = {}) => ({ profileId: IDS.i, verified: true, reviewed: REVIEWED, ...over });

test('admin verifies an investor, then withdraws the badge', async () => {
  const { handler, profile } = setup();
  const ok = await call(handler, { token: 'tok-x', body: body() });
  assert.equal(ok.statusCode, 200);
  assert.equal(profile(IDS.i).verification_status, 'verified');
  assert.ok(!Number.isNaN(Date.parse(profile(IDS.i).verified_at)));
  assert.equal(profile(IDS.x).verification_status, undefined, 'other investors untouched');

  const off = await call(handler, { token: 'tok-x', body: { profileId: IDS.i, verified: false } });
  assert.equal(off.statusCode, 200);
  assert.equal(profile(IDS.i).verification_status, 'pending');
  assert.equal(profile(IDS.i).verified_at, null);
});

test('refused to everyone but the admin, including the investor themselves', async () => {
  const { db, handler, profile } = setup();
  assert.equal((await call(handler, { body: body() })).statusCode, 401);
  assert.equal((await call(handler, { token: 'bad', body: body() })).statusCode, 401);
  assert.equal((await call(handler, { token: 'tok-i', body: body() })).statusCode, 403);
  assert.equal((await call(handler, { token: 'tok-e', body: body() })).statusCode, 403);
  assert.equal(profile(IDS.i).verification_status, undefined);
  assert.ok(!db.log.some(l => l.op === 'update'));
});

test('without ADMIN_EMAIL nobody is admin', async () => {
  const { handler } = setup({ adminEmail: '' });
  assert.equal((await call(handler, { token: 'tok-x', body: body() })).statusCode, 503);
});

test('an entrepreneur, an unknown profile or a malformed request is refused', async () => {
  const { handler, profile } = setup();
  const status = async b => (await call(handler, { token: 'tok-x', body: b })).statusCode;
  assert.equal(await status(body({ profileId: IDS.e })), 400);
  assert.equal(await status(body({ profileId: IDS.match })), 404);
  assert.equal(await status(body({ profileId: 'abc' })), 400);
  assert.equal(await status(body({ verified: 'true' })), 400);
  assert.equal(await status(body({ reviewed: undefined })), 400);
  assert.equal(await status(undefined), 400);
  assert.equal((await call(handler, { method: 'GET', token: 'tok-x' })).statusCode, 405);
  assert.equal(profile(IDS.e).verification_status, undefined);
});

test('refused when the investor changed what the admin reviewed', async () => {
  const { handler, profile } = setup();
  profile(IDS.i).ticket_max = '1M€+';
  const res = await call(handler, { token: 'tok-x', body: body() });
  assert.equal(res.statusCode, 409);
  assert.equal(profile(IDS.i).verification_status, undefined);
});

test('a database error is reported', async () => {
  const { db, handler } = setup();
  db.fail('profiles', 'update', 'boom');
  assert.equal((await call(handler, { token: 'tok-x', body: body() })).statusCode, 500);
});
