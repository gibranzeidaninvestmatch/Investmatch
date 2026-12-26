const test = require('node:test');
const assert = require('node:assert/strict');
const nda = require('../../api/_nda');

test('parseAmountEUR reads the formats people actually type', () => {
  const cases = {
    '250000': 250000, '250 000 €': 250000, '250k': 250000, '250K€': 250000,
    '1,5M€': 1500000, '1.5 million': 1500000, '2 Md€': 2e9,
    '1.500.000': 1500000, '1,500,000.50': 1500000.5, '1 000 000,75 €': 1000000.75,
    '150 000 €': 150000, '12,5': 12.5,
  };
  for (const [input, expected] of Object.entries(cases)) {
    assert.equal(nda.parseAmountEUR(input), expected, input);
  }
  assert.equal(nda.parseAmountEUR(300000), 300000);
  for (const bad of ['', 'abc', '0', null, undefined, {}, -5, NaN]) {
    assert.equal(nda.parseAmountEUR(bad), null, String(bad));
  }
});

test('commission scale: 3% ≤ 500k, 2% ≤ 2M, 1% above', () => {
  assert.equal(nda.computeCommission('500 000 €'), 15000);
  assert.equal(nda.computeCommission('500 001'), 10000.02);
  assert.equal(nda.computeCommission('2M'), 40000);
  assert.equal(nda.computeCommission('3M'), 30000);
  // Before the fix "500k" was read as 500 € and "1,5M" broke the parser.
  assert.equal(nda.computeCommission('500k'), 15000);
  assert.equal(nda.computeCommission('1,5M€'), 30000);
  assert.equal(nda.computeCommission('n/a'), null);
  assert.match(nda.formatCommission('500k'), /15\s000,00\s€ \(3%\)/);
  assert.equal(nda.formatCommission(undefined), 'À calculer selon le montant final');
});

test('email HTML escapes user-controlled names', () => {
  const html = nda.buildEmailHTML({
    recipient: { name: '<img src=x onerror=alert(1)>' },
    other: { name: 'Eve" onmouseover="x' },
    agreementId: 'id', hash: 'h', dateStr: 'd', type: 'nda',
  });
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!html.includes('Eve" onmouseover'));
});

test('legacy HTML-escaped names are decoded for contracts', () => {
  assert.equal(nda.decodeEntities('O&#x27;Brien &amp; Co &lt;3'), "O'Brien & Co <3");
  const party = nda.contractParty({ name: 'O&#x27;Brien' }, 'a@b.c');
  assert.equal(party.name, "O'Brien");
  assert.equal(party.email, 'a@b.c');
});

test('contract text is deterministic, so its hash can be verified later', () => {
  const args = {
    entrepreneur: { name: 'E', email: 'e@x', sector: 'FinTech', amount: '100k', stage: 'Seed' },
    investor: { name: 'I', email: 'i@x', ticket_min: '50k', ticket_max: '1M' },
    dateStr: '01 janvier 2027', agreementId: 'abc', type: 'ncnda', terms: { amount: '200k', conditions: '10%' },
  };
  const a = nda.buildNDAText(args);
  assert.equal(nda.sha256(a), nda.sha256(nda.buildNDAText(args)));
  assert.match(a, /Montant convenu dans le présent accord : 200k/);
  assert.match(a, /Conditions particulières : 10%/);
  assert.equal(nda.formatContractDate(new Date('2026-12-31T23:30:00Z')), '01 janvier 2027'); // Paris time
});

test('generatePDF returns a real PDF with the integrity note', async () => {
  const buf = await nda.generatePDF({ ndaText: 'ARTICLE 1\nTexte', agreementId: 'id', hash: 'abc', dateStr: 'd', type: 'nda', integrityNote: 'note' });
  assert.equal(buf.subarray(0, 4).toString(), '%PDF');
  assert.ok(buf.length > 500);
});
