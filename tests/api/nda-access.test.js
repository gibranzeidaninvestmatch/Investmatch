/**
 * Security contract of the confidentiality agreement endpoints:
 *   1. a third party (or an anonymous caller) is refused, learns nothing and changes nothing;
 *   2. nobody can sign for the other party, whatever the request says.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDb, createResend, loadHandler, call, IDS, baseFixture } = require('../helpers');

const ENDPOINTS = [
  { name: 'send-nda', req: { method: 'POST', body: { matchId: IDS.match } } },
  { name: 'download-nda', req: { method: 'GET', query: { matchId: IDS.match } } },
  ...['propose', 'accept', 'decline'].map(action => ({
    name: 'seal-agreement', label: `seal-agreement (${action})`,
    req: { method: 'POST', body: { matchId: IDS.match, action, amount: '1 €', proposalId: 'p1' } },
  })),
];
const CALLERS = [
  { who: 'no session', token: undefined, status: 401 },
  { who: 'forged token', token: 'forged', status: 401 },
  { who: 'signed-in outsider', token: 'tok-x', status: 403 },
];

function setup(name, agreement) {
  const db = createDb(baseFixture({ agreement }));
  const resend = createResend();
  return { db, resend, handler: loadHandler(name, { db, resend }) };
}

for (const { name, label = name, req } of ENDPOINTS) {
  for (const { who, token, status } of CALLERS) {
    test(`${label}: ${who} is refused (${status}), nothing leaks or changes`, async () => {
      const proposal = { id: 'p1', amount: '1 M€', conditions: '', proposed_by: IDS.e };
      const { db, resend, handler } = setup(name, { terms: { proposal } });
      const before = structuredClone(db.tables);
      const res = await call(handler, { ...req, token });

      assert.equal(res.statusCode, status);
      assert.deepEqual(Object.keys(res.body), ['error'], 'only an error message is returned');
      assert.doesNotMatch(JSON.stringify(res.body), /@example\.test|O'Brien|Alice|1 M€/);
      assert.ok(!db.log.some(q => q.table === 'agreements' || q.table === 'profiles'), 'contract data is not even read');
      assert.deepEqual(db.tables, before);
      assert.equal(resend.sent.length, 0);
    });
  }
}

// The request the old endpoint accepted: "mark both parties as signed".
const FORGED_BODY = {
  matchId: IDS.match, entrepreneurId: IDS.e, investorId: IDS.i,
  entrepreneur_signed: true, investor_signed: true, type: 'ncnda', terms: { amount: '1' },
};
const ONE_SIDED = [
  { title: 'entrepreneur signed, investor did not', token: 'tok-e', signed: { entrepreneur_signed: true, investor_signed: false } },
  { title: 'investor signed, entrepreneur did not', token: 'tok-i', signed: { entrepreneur_signed: false, investor_signed: true } },
  { title: 'nobody signed', token: 'tok-e', signed: { entrepreneur_signed: false, investor_signed: false } },
  { title: 'other signature missing (NULL)', token: 'tok-e', signed: { entrepreneur_signed: true, investor_signed: null } },
];

for (const { title, token, signed } of ONE_SIDED) {
  test(`a party cannot complete the other's signature: ${title}`, async () => {
    for (const { name, req } of ENDPOINTS) {
      const { db, resend, handler } = setup(name, signed);
      const before = structuredClone(db.tables);
      const res = await call(handler, { ...req, token, ...(req.body && { body: { ...FORGED_BODY, ...req.body } }) });
      assert.equal(res.statusCode, 409, name);
      assert.deepEqual(db.tables, before, `${name} must not write anything`);
      assert.equal(resend.sent.length, 0);
    }
  });
}
