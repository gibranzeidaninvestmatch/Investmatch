const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, createRes, createReq } = require('../helpers');
const auth = require('../../api/_auth');

test('requireUser rejects missing and invalid tokens with 401', async () => {
  const db = createDb({ users: [{ id: 'u1', email: 'u@x', token: 'good' }] });
  let res = createRes();
  assert.equal(await auth.requireUser(createReq({}), res, db), null);
  assert.equal(res.statusCode, 401);
  res = createRes();
  assert.equal(await auth.requireUser(createReq({ token: 'forged' }), res, db), null);
  assert.equal(res.statusCode, 401);
  res = createRes();
  const user = await auth.requireUser(createReq({ token: 'good' }), res, db);
  assert.deepEqual(user, { id: 'u1', email: 'u@x' });
});

test('CORS only reflects known origins and answers preflight', () => {
  process.env.APP_URL = 'https://app.example.test/';
  let res = createRes();
  assert.equal(auth.applyCors(createReq({ method: 'POST', headers: { origin: 'https://evil.test' } }), res, 'POST'), false);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  res = createRes();
  auth.applyCors(createReq({ method: 'POST', headers: { origin: 'https://app.example.test' } }), res, 'POST');
  assert.equal(res.headers['access-control-allow-origin'], 'https://app.example.test');
  res = createRes();
  assert.equal(auth.applyCors(createReq({ method: 'OPTIONS' }), res, 'POST'), true);
  assert.equal(res.statusCode, 204);
  delete process.env.APP_URL;
});

test('isValidUUID', () => {
  assert.ok(auth.isValidUUID('11111111-1111-4111-8111-111111111111'));
  assert.ok(!auth.isValidUUID("1' OR 1=1"));
  assert.ok(!auth.isValidUUID(undefined));
});
