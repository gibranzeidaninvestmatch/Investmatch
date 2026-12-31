const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, loadHandler, call, IDS, baseFixture } = require('../helpers');

function setup({ profilePatch = {}, stripe } = {}) {
  const fx = baseFixture();
  Object.assign(fx.tables.profiles[0], profilePatch);
  fx.tables.messages = [{ id: 'm1', match_id: IDS.match, sender_id: IDS.e, content: 'hi' }];
  fx.tables.swipes = [{ id: 's1', swiper_id: IDS.e, swiped_id: IDS.i, action: 'like' }, { id: 's2', swiper_id: IDS.x, swiped_id: IDS.i, action: 'like' }];
  const db = createDb(fx);
  return { db, handler: loadHandler('delete-account', { db, stripe }) };
}
function fakeStripe({ error } = {}) {
  const canceled = [];
  return { canceled, subscriptions: { async cancel(id) { if (error) throw error; canceled.push(id); return {}; } } };
}

test('requires authentication and DELETE', async () => {
  const { handler } = setup();
  assert.equal((await call(handler, { method: 'DELETE' })).statusCode, 401);
  assert.equal((await call(handler, { method: 'POST', token: 'tok-e' })).statusCode, 405);
});

test('deletes all data of the caller only, and cancels the subscription first', async () => {
  const stripe = fakeStripe();
  const { handler, db } = setup({ profilePatch: { stripe_subscription_id: 'sub_9' }, stripe });
  const res = await call(handler, { method: 'DELETE', token: 'tok-e' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(stripe.canceled, ['sub_9']);
  assert.equal(db.tables.profiles.find(p => p.id === IDS.e), undefined);
  assert.equal(db.tables.messages.length, 0);
  assert.equal(db.tables.agreements.length, 0);
  assert.equal(db.tables.matches.length, 0);
  assert.deepEqual(db.tables.swipes.map(s => s.id), ['s2'], 'other users\' swipes are kept');
  assert.deepEqual(db.deletedUsers, [IDS.e]);
});

test('an already-canceled subscription does not block deletion', async () => {
  const stripe = fakeStripe({ error: Object.assign(new Error('No such subscription'), { code: 'resource_missing' }) });
  const { handler, db } = setup({ profilePatch: { stripe_subscription_id: 'sub_gone' }, stripe });
  assert.equal((await call(handler, { method: 'DELETE', token: 'tok-e' })).statusCode, 200);
  assert.deepEqual(db.deletedUsers, [IDS.e]);
});

test('stops at the first error instead of reporting success', async () => {
  const { handler, db } = setup();
  db.fail('swipes', 'delete', 'permission denied');
  const res = await call(handler, { method: 'DELETE', token: 'tok-e' });
  assert.equal(res.statusCode, 500);
  assert.match(res.body.error, /swipes/);
  assert.deepEqual(db.deletedUsers, [], 'auth account is kept so the user can retry');
});

test('a Stripe failure stops the deletion (no account left being billed)', async () => {
  const stripe = fakeStripe({ error: Object.assign(new Error('Stripe down'), { statusCode: 500 }) });
  const { handler, db } = setup({ profilePatch: { stripe_subscription_id: 'sub_9' }, stripe });
  const res = await call(handler, { method: 'DELETE', token: 'tok-e' });
  assert.equal(res.statusCode, 500);
  assert.ok(db.tables.profiles.find(p => p.id === IDS.e));
});
