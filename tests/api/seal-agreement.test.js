const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, createResend, loadHandler, call, IDS, baseFixture } = require('../helpers');

function setup(opts = {}) {
  const db = createDb(baseFixture(opts));
  const resend = createResend();
  return { db, resend, handler: loadHandler('seal-agreement', { db, resend }) };
}
const propose = (handler, token, extra = {}) =>
  call(handler, { token, body: { matchId: IDS.match, action: 'propose', amount: '1,5 M€', conditions: '10 % du capital', ...extra } });

test('requires auth, participation and a signed NDA', async () => {
  let { handler } = setup();
  assert.equal((await call(handler, { body: { matchId: IDS.match, action: 'propose' } })).statusCode, 401);
  assert.equal((await propose(handler, 'tok-x')).statusCode, 403);
  assert.equal((await call(handler, { token: 'tok-e', body: { matchId: IDS.match, action: 'hack' } })).statusCode, 400);
  ({ handler } = setup({ agreement: { investor_signed: false } }));
  assert.equal((await propose(handler, 'tok-e')).statusCode, 409);
});

test('validates the amount and conditions', async () => {
  const { handler } = setup();
  assert.equal((await propose(handler, 'tok-e', { amount: '' })).statusCode, 400);
  assert.equal((await propose(handler, 'tok-e', { amount: 'beaucoup' })).statusCode, 400);
  assert.equal((await propose(handler, 'tok-e', { amount: '1'.repeat(101) })).statusCode, 400);
  assert.equal((await propose(handler, 'tok-e', { conditions: 'x'.repeat(2001) })).statusCode, 400);
});

test('one party proposes, the other accepts: NCNDA hashed and emailed', async () => {
  const { handler, db, resend } = setup();
  const p = await propose(handler, 'tok-e');
  assert.equal(p.statusCode, 200);
  const proposalId = p.body.proposal.id;
  let agr = db.tables.agreements[0];
  assert.equal(agr.type, 'nda', 'nothing is sealed by a single party');
  assert.equal(agr.terms.proposal.amount, '1,5 M€');

  // The proposer cannot accept their own terms
  const self = await call(handler, { token: 'tok-e', body: { matchId: IDS.match, action: 'accept', proposalId } });
  assert.equal(self.statusCode, 403);
  // The other party cannot overwrite a pending proposal with their own
  assert.equal((await propose(handler, 'tok-i', { amount: '1 €' })).statusCode, 409);

  const ok = await call(handler, { token: 'tok-i', body: { matchId: IDS.match, action: 'accept', proposalId } });
  assert.equal(ok.statusCode, 200);
  agr = db.tables.agreements[0];
  assert.equal(agr.type, 'ncnda');
  assert.equal(agr.terms.amount, '1,5 M€');
  assert.equal(agr.terms.accepted_by, IDS.i);
  assert.equal(agr.terms.proposal, undefined);
  assert.match(agr.agreement_hash, /^[0-9a-f]{64}$/);
  assert.equal(resend.sent.length, 2);
  assert.match(resend.sent[0].subject, /Accord de partenariat scellé/);
});

test('stale proposal ids are refused (terms changed meanwhile)', async () => {
  const { handler } = setup();
  const first = await propose(handler, 'tok-e');
  await propose(handler, 'tok-e', { amount: '2 M€' }); // proposer revises
  const res = await call(handler, { token: 'tok-i', body: { matchId: IDS.match, action: 'accept', proposalId: first.body.proposal.id } });
  assert.equal(res.statusCode, 409);
});

test('either party can decline / withdraw', async () => {
  const { handler, db } = setup();
  const p = await propose(handler, 'tok-i');
  const res = await call(handler, { token: 'tok-e', body: { matchId: IDS.match, action: 'decline', proposalId: p.body.proposal.id } });
  assert.equal(res.statusCode, 200);
  assert.equal(db.tables.agreements[0].terms.proposal, undefined);
  assert.equal(db.tables.agreements[0].type, 'nda');
  const none = await call(handler, { token: 'tok-e', body: { matchId: IDS.match, action: 'accept', proposalId: p.body.proposal.id } });
  assert.equal(none.statusCode, 409);
});
