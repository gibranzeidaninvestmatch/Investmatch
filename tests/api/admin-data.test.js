const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, loadHandler, call, IDS, baseFixture } = require('../helpers');

function setup({ extraUsers = 0 } = {}) {
  process.env.ADMIN_EMAIL = '  Investor@Example.TEST ';
  const fx = baseFixture({ agreement: { type: 'ncnda', terms: { amount: '500k' }, signed_at: '2027-01-01T00:00:00Z' } });
  // Extra accounts first, so the real ones are only on the 2nd page of listUsers
  for (let n = 0; n < extraUsers; n++) fx.users.unshift({ id: `u-${n}`, email: `u${n}@example.test` });
  const db = createDb(fx);
  return { db, handler: loadHandler('admin-data', { db }) };
}

test('check=1 tells the app whether to show the admin tab (case-insensitive)', async () => {
  const { handler } = setup();
  const yes = await call(handler, { method: 'GET', token: 'tok-i', query: { check: '1' } });
  assert.deepEqual(yes.body, { admin: true });
  const no = await call(handler, { method: 'GET', token: 'tok-e', query: { check: '1' } });
  assert.deepEqual(no.body, { admin: false });
  assert.equal((await call(handler, { method: 'GET', query: { check: '1' } })).statusCode, 401);
});

test('investors to verify: all of them, with email and status, beyond the 50-row users table', async () => {
  const { db, handler } = setup();
  for (let n = 0; n < 60; n++) db.tables.profiles.push({ id: `p-${n}`, name: `Inv ${n}`, user_type: 'investisseur', verification_status: 'pending' });
  db.tables.profiles.find(p => p.id === IDS.i).verification_status = 'verified';
  const { body } = await call(handler, { method: 'GET', token: 'tok-i' });
  assert.equal(body.profiles.length, 50);
  assert.equal(body.investors.length, 62);
  assert.ok(body.investors.every(p => p.user_type === 'investisseur'));
  assert.equal(body.investors.find(p => p.id === IDS.i).email, 'investor@example.test');
  assert.equal(body.stats.verifiedInvestors, 1);
});

test('dashboard is refused to non-admins', async () => {
  const { handler } = setup();
  assert.equal((await call(handler, { method: 'GET', token: 'tok-e' })).statusCode, 403);
});

test('dashboard data: stats, emails beyond the first page, commission', async () => {
  const { handler } = setup({ extraUsers: 1200 });
  const res = await call(handler, { method: 'GET', token: 'tok-i' });
  assert.equal(res.statusCode, 200);
  const { stats, profiles, agreements, matches } = res.body;
  assert.equal(stats.totalUsers, 3);
  assert.equal(stats.signedAgreements, 1);
  assert.equal(stats.totalCommission, 15000); // 3 % of 500k (was 15 € before the fix)
  assert.match(agreements[0].commissionStr, /15\s000,00\s€/);
  assert.equal(matches[0].agreementStatus, 'signed');
  assert.ok(profiles.every(p => p.email !== '—'));
});

test('commission counts the accepted amount, never a pending proposal', async () => {
  const { db, handler } = setup();
  const get = async terms => {
    db.tables.agreements[0].terms = terms;
    return (await call(handler, { method: 'GET', token: 'tok-i' })).body;
  };
  const proposal = { id: 'p', amount: '10 M€', amount_eur: 1e7, commission_rate: 0.01, commission_eur: 100000 };
  let body = await get({ proposal });
  assert.equal(body.stats.totalCommission, 0);
  assert.equal(body.agreements[0].commissionStr, null);
  body = await get({ amount: '400 000 €', amount_eur: 400000, commission_rate: 0.03, commission_eur: 12000, proposal });
  assert.equal(body.stats.totalCommission, 12000);
  assert.match(body.agreements[0].commissionStr, /12\s000,00\s€/);
});
