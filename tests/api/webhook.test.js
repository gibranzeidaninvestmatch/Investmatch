const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('stream');
const Stripe = require('stripe');
const { createDb, createRes, loadHandler, IDS, baseFixture } = require('../helpers');

const SECRET = 'whsec_test_secret';
const stripe = Stripe('sk_test_dummy');

function setup(profilePatch = {}) {
  process.env.STRIPE_WEBHOOK_SECRET = SECRET;
  const fx = baseFixture();
  Object.assign(fx.tables.profiles[0], profilePatch);
  const db = createDb(fx);
  return { db, handler: loadHandler('webhook', { db, stripe }) };
}

/** A request whose body arrives as a raw stream, like on Vercel with bodyParser disabled. */
function stripeReq(event, { signature } = {}) {
  const payload = JSON.stringify(event);
  const header = signature ?? stripe.webhooks.generateTestHeaderString({ payload, secret: SECRET });
  const req = Readable.from([Buffer.from(payload)]);
  req.method = 'POST';
  req.headers = { 'stripe-signature': header };
  return req;
}
async function send(handler, event, opts) {
  const res = createRes();
  await handler(stripeReq(event, opts), res);
  return res;
}
const evt = (type, object) => ({ id: 'evt_1', object: 'event', type, data: { object } });

test('bodyParser is disabled (config exported after the handler)', () => {
  const { handler } = setup();
  assert.equal(typeof handler, 'function');
  assert.deepEqual(handler.config, { api: { bodyParser: false } });
});

test('rejects a bad signature', async () => {
  const { handler, db } = setup();
  const res = await send(handler, evt('checkout.session.completed', {}), { signature: 't=1,v1=bad' });
  assert.equal(res.statusCode, 400);
  assert.equal(db.log.length, 0);
});

test('checkout.session.completed activates Premium', async () => {
  const { handler, db } = setup();
  const res = await send(handler, evt('checkout.session.completed', {
    id: 'cs_1', payment_status: 'paid', customer: 'cus_1', subscription: 'sub_1',
    client_reference_id: IDS.e, metadata: { userId: IDS.e, plan: 'entrepreneur' },
  }));
  assert.equal(res.statusCode, 200);
  const p = db.tables.profiles[0];
  assert.equal(p.is_premium, true);
  assert.equal(p.premium_plan, 'entrepreneur');
  assert.equal(p.stripe_subscription_id, 'sub_1');
});

test('unpaid sessions and forged plans are not trusted', async () => {
  const { handler, db } = setup();
  await send(handler, evt('checkout.session.completed', { id: 'cs', payment_status: 'unpaid', metadata: { userId: IDS.e } }));
  assert.notEqual(db.tables.profiles[0].is_premium, true);
  await send(handler, evt('checkout.session.completed', { id: 'cs', payment_status: 'paid', customer: 'c', subscription: 's', metadata: { userId: IDS.e, plan: '<script>' } }));
  assert.equal(db.tables.profiles[0].premium_plan, null);
});

test('a database error returns 500 so Stripe retries', async () => {
  const { handler, db } = setup();
  db.fail('profiles', 'update');
  const res = await send(handler, evt('checkout.session.completed', { id: 'cs', payment_status: 'paid', metadata: { userId: IDS.e } }));
  assert.equal(res.statusCode, 500);
});

test('a failed payment does not revoke Premium; an ended subscription does', async () => {
  const { handler, db } = setup({ is_premium: true, stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1' });
  await send(handler, evt('invoice.payment_failed', { customer: 'cus_1' }));
  assert.equal(db.tables.profiles[0].is_premium, true);
  await send(handler, evt('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'past_due' }));
  assert.equal(db.tables.profiles[0].is_premium, true);
  await send(handler, evt('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'unpaid' }));
  assert.equal(db.tables.profiles[0].is_premium, false);
  await send(handler, evt('customer.subscription.updated', { id: 'sub_1', customer: 'cus_1', status: 'active' }));
  assert.equal(db.tables.profiles[0].is_premium, true);
  await send(handler, evt('customer.subscription.deleted', { id: 'sub_1', customer: 'cus_1', status: 'canceled' }));
  assert.equal(db.tables.profiles[0].is_premium, false);
  assert.equal(db.tables.profiles[0].premium_plan, null);
});

test('subscription events fall back to the customer id for older rows', async () => {
  const { handler, db } = setup({ is_premium: true, stripe_customer_id: 'cus_old' });
  await send(handler, evt('customer.subscription.deleted', { id: 'sub_unknown', customer: 'cus_old' }));
  assert.equal(db.tables.profiles[0].is_premium, false);
});

test('getRawBody accepts already-buffered bodies', async () => {
  const { handler } = setup();
  assert.deepEqual(await handler.getRawBody({ body: Buffer.from('a') }), Buffer.from('a'));
  assert.deepEqual(await handler.getRawBody({ body: 'b' }), Buffer.from('b'));
  assert.deepEqual(await handler.getRawBody({ rawBody: Buffer.from('c') }), Buffer.from('c'));
});
