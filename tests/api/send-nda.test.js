const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, createResend, loadHandler, call, captureConsole, IDS, baseFixture } = require('../helpers');

function setup(opts = {}) {
  const db = createDb(baseFixture(opts));
  const resend = createResend(opts.resend);
  const handler = loadHandler('send-nda', { db, resend });
  return { db, resend, handler };
}

test('requires authentication', async () => {
  const { handler } = setup();
  const res = await call(handler, { body: { matchId: IDS.match } });
  assert.equal(res.statusCode, 401);
});

test('rejects invalid matchId and outsiders', async () => {
  const { handler, resend } = setup();
  assert.equal((await call(handler, { token: 'tok-e', body: { matchId: 'nope' } })).statusCode, 400);
  const res = await call(handler, { token: 'tok-x', body: { matchId: IDS.match } });
  assert.equal(res.statusCode, 403);
  assert.equal(resend.sent.length, 0);
});

test('refuses to finalize until both parties signed in the database', async () => {
  const { handler, db, resend } = setup({ agreement: { investor_signed: false } });
  // Old clients sent "both signed" in the body: the body is ignored now.
  const res = await call(handler, { token: 'tok-e', body: { matchId: IDS.match, entrepreneurId: IDS.e, investorId: IDS.i, type: 'ncnda', terms: { amount: '1' } } });
  assert.equal(res.statusCode, 409);
  assert.equal(db.tables.agreements[0].investor_signed, false);
  assert.equal(db.tables.agreements[0].type, 'nda');
  assert.equal(resend.sent.length, 0);
});

test('finalizes once: hash + date stored, PDF emailed to both, no PII in logs', async () => {
  const { handler, db, resend } = setup();
  const logs = captureConsole();
  let res;
  try { res = await call(handler, { token: 'tok-i', body: { matchId: IDS.match } }); } finally { logs.restore(); }
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.finalized, true);
  const agr = db.tables.agreements[0];
  assert.match(agr.agreement_hash, /^[0-9a-f]{64}$/);
  assert.ok(agr.signed_at);
  assert.deepEqual(resend.sent.map(m => m.to).sort(), ['entrepreneur@example.test', 'investor@example.test']);
  assert.equal(resend.sent[0].attachments[0].filename, 'NCNDA_InvestMatch_55555555.pdf');
  // Names are escaped in the email and the legacy entity is decoded
  const toInvestor = resend.sent.find(m => m.to === 'investor@example.test');
  assert.match(toInvestor.html, /O&#x27;Brien Startup/);
  const toEntrepreneur = resend.sent.find(m => m.to === 'entrepreneur@example.test');
  assert.match(toEntrepreneur.html, /Alice &lt;Capital&gt;/);
  assert.ok(!logs.lines.some(l => l.includes('@example.test')), 'emails must not be logged');

  const again = await call(handler, { token: 'tok-e', body: { matchId: IDS.match } });
  assert.equal(again.statusCode, 200);
  assert.equal(again.body.alreadyFinalized, true);
  assert.equal(resend.sent.length, 2, 'no second round of emails');
});

test('two simultaneous calls (both parties signing at once) send the emails once', async () => {
  const { handler, resend } = setup();
  const [a, b] = await Promise.all([
    call(handler, { token: 'tok-e', body: { matchId: IDS.match } }),
    call(handler, { token: 'tok-i', body: { matchId: IDS.match } }),
  ]);
  assert.equal(a.statusCode, 200);
  assert.equal(b.statusCode, 200);
  assert.equal(resend.sent.length, 2);
  assert.equal([a.body, b.body].filter(x => x.alreadyFinalized).length, 1);
});

test('email failure is reported but the agreement stays finalized', async () => {
  const { handler, db } = setup({ resend: { failFor: ['investor@example.test'] } });
  const logs = captureConsole();
  let res;
  try { res = await call(handler, { token: 'tok-e', body: { matchId: IDS.match } }); } finally { logs.restore(); }
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.finalized, true);
  assert.match(res.body.error, /investisseur/);
  assert.ok(db.tables.agreements[0].agreement_hash);
});

test('agreement naming someone outside the match is refused', async () => {
  const { handler, resend } = setup({ agreement: { investor_id: IDS.x } });
  const res = await call(handler, { token: 'tok-e', body: { matchId: IDS.match } });
  assert.equal(res.statusCode, 409);
  assert.equal(resend.sent.length, 0);
});
