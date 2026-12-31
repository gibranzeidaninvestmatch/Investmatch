const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, loadHandler, call, IDS, baseFixture } = require('../helpers');

function fakeStripe() {
  const created = [];
  return { created, checkout: { sessions: { async create(params) { created.push(params); return { url: 'https://checkout.stripe.test/s/1' }; } } } };
}
function setup(profilePatch = {}) {
  process.env.APP_URL = 'https://app.example.test';
  process.env.PRICE_ENTREPRENEUR = 'price_e';
  process.env.PRICE_INVESTISSEUR = 'price_i';
  const fx = baseFixture();
  Object.assign(fx.tables.profiles[0], profilePatch);
  const db = createDb(fx);
  const stripe = fakeStripe();
  return { db, stripe, handler: loadHandler('create-checkout', { db, stripe }) };
}

test('requires authentication', async () => {
  const { handler, stripe } = setup();
  const res = await call(handler, { body: { plan: 'entrepreneur', userId: IDS.i, userEmail: 'victim@x' } });
  assert.equal(res.statusCode, 401);
  assert.equal(stripe.created.length, 0);
});

test('uses the verified identity, never the body', async () => {
  const { handler, stripe } = setup();
  const res = await call(handler, { token: 'tok-e', body: { plan: 'entrepreneur', userId: IDS.i, userEmail: 'victim@x' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.url, 'https://checkout.stripe.test/s/1');
  const params = stripe.created[0];
  assert.equal(params.metadata.userId, IDS.e);
  assert.equal(params.client_reference_id, IDS.e);
  assert.equal(params.customer_email, 'entrepreneur@example.test');
  assert.equal(params.line_items[0].price, 'price_e');
  assert.equal(params.success_url, 'https://app.example.test/app.html?payment=success&session_id={CHECKOUT_SESSION_ID}');
});

test('rejects unknown plans and already-premium accounts', async () => {
  let { handler } = setup();
  assert.equal((await call(handler, { token: 'tok-e', body: { plan: 'gold' } })).statusCode, 400);
  ({ handler } = setup({ is_premium: true }));
  assert.equal((await call(handler, { token: 'tok-e', body: { plan: 'entrepreneur' } })).statusCode, 409);
});

test('reuses the existing Stripe customer', async () => {
  const { handler, stripe } = setup({ stripe_customer_id: 'cus_123' });
  await call(handler, { token: 'tok-e', body: { plan: 'entrepreneur' } });
  assert.equal(stripe.created[0].customer, 'cus_123');
  assert.equal(stripe.created[0].customer_email, undefined);
});
