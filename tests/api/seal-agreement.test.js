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

const act = (handler, token, action, proposalId) => call(handler, { token, body: { matchId: IDS.match, action, proposalId } });

test('amount and commission are computed by the server and stored', async () => {
  const { handler, db } = setup();
  const p = await propose(handler, 'tok-e', { amount: '400 000 €', amount_eur: 1, commission_eur: 0, commission_rate: 0 });
  assert.equal(p.body.proposal.amount_eur, 400000, 'values sent by the client are ignored');
  assert.equal(p.body.proposal.commission_eur, 12000);
  assert.equal(db.tables.agreements[0].terms.amount, undefined, 'not declared until the other party accepts');
  await act(handler, 'tok-i', 'accept', p.body.proposal.id);
  const { terms } = db.tables.agreements[0];
  assert.deepEqual([terms.amount, terms.amount_eur, terms.commission_rate, terms.commission_eur], ['400 000 €', 400000, 0.03, 12000]);
  assert.equal(terms.history, undefined);
});

test('ambiguous amounts are refused instead of guessed', async () => {
  const { handler, db } = setup();
  for (const amount of ['10 % pour 200 000 €', '150k – 200k €', '150 000 maximum', '200 000 $']) {
    assert.equal((await propose(handler, 'tok-e', { amount })).statusCode, 400, amount);
  }
  assert.deepEqual(db.tables.agreements[0].terms, {});
});

test('someone outside the match can neither declare, accept nor decline', async () => {
  const { handler, db, resend } = setup();
  assert.equal((await propose(handler, 'tok-x')).statusCode, 403);
  const p = await propose(handler, 'tok-e');
  const before = structuredClone(db.tables.agreements[0]);
  assert.equal((await act(handler, 'tok-x', 'accept', p.body.proposal.id)).statusCode, 403);
  assert.equal((await act(handler, 'tok-x', 'decline', p.body.proposal.id)).statusCode, 403);
  assert.equal((await act(handler, undefined, 'accept', p.body.proposal.id)).statusCode, 401);
  assert.deepEqual(db.tables.agreements[0], before);
  assert.equal(resend.sent.length, 0);
});

test('amending a declared amount keeps the previous one', async () => {
  const { handler, db } = setup();
  for (const amount of ['1,5 M€', '300k', '200k']) {
    const p = await propose(handler, 'tok-e', { amount });
    assert.equal((await act(handler, 'tok-i', 'accept', p.body.proposal.id)).statusCode, 200);
  }
  const { terms, agreement_hash } = db.tables.agreements[0];
  assert.equal(terms.amount_eur, 200000);
  assert.deepEqual(terms.history.map(h => h.amount_eur), [1500000, 300000]);
  assert.ok(terms.history.every(h => /^[0-9a-f]{64}$/.test(h.agreement_hash) && h.agreement_hash !== agreement_hash && !h.history));
});

test('a refused amendment leaves the declared amount untouched', async () => {
  const { handler, db } = setup();
  const p = await propose(handler, 'tok-e', { amount: '300k' });
  await act(handler, 'tok-i', 'accept', p.body.proposal.id);
  const sealed = structuredClone(db.tables.agreements[0]);
  const p2 = await propose(handler, 'tok-e', { amount: '1 €' });
  assert.equal(db.tables.agreements[0].terms.amount_eur, 300000, 'still the declared amount while pending');
  await act(handler, 'tok-i', 'decline', p2.body.proposal.id);
  assert.deepEqual(db.tables.agreements[0], sealed);
});
