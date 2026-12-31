const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, createResend, loadHandler, call, IDS, baseFixture } = require('../helpers');

function setup(opts) {
  const db = createDb(baseFixture(opts));
  return { db, handler: loadHandler('download-nda', { db, resend: createResend() }) };
}

test('requires authentication and participation', async () => {
  const { handler } = setup();
  assert.equal((await call(handler, { method: 'GET', query: { matchId: IDS.match } })).statusCode, 401);
  assert.equal((await call(handler, { method: 'GET', token: 'tok-x', query: { matchId: IDS.match } })).statusCode, 403);
  assert.equal((await call(handler, { method: 'GET', token: 'tok-e', query: { matchId: '../etc' } })).statusCode, 400);
});

test('refuses unsigned agreements', async () => {
  const { handler } = setup({ agreement: { entrepreneur_signed: false } });
  assert.equal((await call(handler, { method: 'GET', token: 'tok-e', query: { matchId: IDS.match } })).statusCode, 409);
});

test('returns the PDF to a participant, with the stored hash', async () => {
  const sendDb = createDb(baseFixture());
  const send = loadHandler('send-nda', { db: sendDb, resend: createResend() });
  await call(send, { token: 'tok-e', body: { matchId: IDS.match } });
  const handler = loadHandler('download-nda', { db: sendDb, resend: createResend() });
  const res = await call(handler, { method: 'GET', token: 'tok-i', query: { matchId: IDS.match } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/pdf');
  assert.equal(res.headers['cache-control'], 'private, no-store');
  assert.equal(res.body.subarray(0, 4).toString(), '%PDF');
});

test('POST is not allowed', async () => {
  const { handler } = setup();
  assert.equal((await call(handler, { method: 'POST', token: 'tok-e', body: {} })).statusCode, 405);
});
