/**
 * End-to-end test of app.html in Chromium, with supabase-js replaced by
 * tests/e2e/mock-supabase.js and the /api functions stubbed.
 * Run: npm run test:e2e   (needs the `playwright` package and Chromium)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// Local install first, then a global one (npm root -g)
let chromium = null;
try { ({ chromium } = require('playwright')); } catch (_) {
  try {
    const globalRoot = require('child_process').execSync('npm root -g', { encoding: 'utf8' }).trim();
    ({ chromium } = require(require('path').join(globalRoot, 'playwright')));
  } catch (_) { chromium = null; }
}

const ROOT = path.join(__dirname, '..', '..');
const ORIGIN = 'http://investmatch.test';
const ME = '00000000-0000-4000-8000-0000000000e1';
const I1 = '00000000-0000-4000-8000-0000000000a1'; // has already liked me
const I2 = '00000000-0000-4000-8000-0000000000a2';
const I3 = '00000000-0000-4000-8000-0000000000a3';

function seed({ premium = false } = {}) {
  return {
    session: { access_token: 'test-access-token', user: { id: ME, email: 'me@example.test', user_metadata: { user_type: 'entrepreneur' } } },
    tables: {
      profiles: [
        { id: ME, name: 'Amara &amp; Co', user_type: 'entrepreneur', emoji: '🚀', sector: 'FinTech', amount: '150k – 500k €', stage: 'Seed', location: 'Paris, France', pitch: 'Mon pitch', tags: ['FinTech'], is_premium: premium },
        { id: I1, name: "Olivia O'Neil", user_type: 'investisseur', investor_type: 'Business Angel', ticket_min: '50k €', ticket_max: '500k €', location: 'Paris, France', tags: ['FinTech'], bio: 'Angel' },
        { id: I2, name: 'Bruno', user_type: 'investisseur', investor_type: 'Fonds VC', ticket_min: '250k €', ticket_max: '1M€+', location: 'Lyon, France', tags: ['SaaS'] },
        { id: I3, name: 'Chloé', user_type: 'investisseur', investor_type: 'Family Office', ticket_min: '100k €', ticket_max: '500k €', location: 'Berlin, Germany', tags: [] },
      ],
      swipes: [{ id: 's0', swiper_id: I1, swiped_id: ME, action: 'like', created_at: new Date().toISOString() }],
      matches: [], agreements: [], messages: [],
    },
  };
}

async function openApp(browser, { query = '', seedData = seed(), admin = false, api = {} } = {}) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(s => {
    window.__IM_SEED__ = s;
    localStorage.setItem('im_onboarded_v1', '1');
    window.confirm = () => true;
  }, seedData);
  const page = await context.newPage();
  const errors = [];
  const apiCalls = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'cdn.jsdelivr.net') {
      return route.fulfill({ contentType: 'application/javascript', body: fs.readFileSync(path.join(__dirname, 'mock-supabase.js'), 'utf8') });
    }
    if (url.origin !== ORIGIN) return route.fulfill({ status: 200, contentType: 'text/css', body: '' }); // fonts etc.
    if (url.pathname.startsWith('/api/')) {
      const req = route.request();
      apiCalls.push({ path: url.pathname, query: url.search, method: req.method(), auth: req.headers()['authorization'], body: req.postData() });
      if (api[url.pathname]) return route.fulfill(await api[url.pathname](url, req, page));
      if (url.pathname === '/api/admin-data') return route.fulfill({ json: { admin } });
      if (url.pathname === '/api/download-nda') return route.fulfill({ contentType: 'application/pdf', body: '%PDF-1.4 test' });
      return route.fulfill({ json: { ok: true, finalized: true, proposal: { id: 'p1' } } });
    }
    const file = path.join(ROOT, url.pathname === '/' ? 'app.html' : url.pathname);
    if (!fs.existsSync(file)) return route.fulfill({ status: 404, body: 'not found' });
    const type = file.endsWith('.html') ? 'text/html' : file.endsWith('.js') ? 'application/javascript' : 'application/octet-stream';
    return route.fulfill({ contentType: type, body: fs.readFileSync(file) });
  });

  await page.goto(`${ORIGIN}/app.html${query}`);
  await page.waitForSelector('#app.show', { timeout: 10000 });
  return { page, context, errors, apiCalls };
}

const skip = chromium ? false : 'playwright non installé';

test('InvestMatch app (navigateur)', { skip }, async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());

  await t.test('loads, decodes legacy names, deterministic compatibility', async () => {
    const { page, context, errors } = await openApp(browser);
    assert.equal(await page.textContent('#sb-name'), 'Amara & Co', 'legacy &amp; decoded once, not shown raw');
    await page.waitForSelector('.profile-card.top');
    const first = await page.$$eval('.card-compat span:last-child', els => els.map(e => e.textContent));
    await page.reload();
    await page.waitForSelector('.profile-card.top');
    const second = await page.$$eval('.card-compat span:last-child', els => els.map(e => e.textContent));
    assert.deepEqual(first, second, 'same scores on every load (no random noise)');
    assert.equal(await page.textContent('.profile-card.top .card-name'), "Olivia O'Neil", 'best match first');
    assert.equal(await page.isVisible('#nav-admin'), false, 'no admin tab for regular users');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('like back → match → sign → other party signs → chat → messages', async () => {
    const { page, context, errors, apiCalls } = await openApp(browser);
    await page.waitForSelector('.profile-card.top');
    // Double click on "like": only one swipe may be recorded
    await page.evaluate(() => { swipeAction('like'); swipeAction('like'); });
    await page.waitForSelector('#match-popup.show', { timeout: 5000 });
    assert.equal(await page.textContent('#popup-name'), "Olivia O'Neil");
    const mySwipes = await page.evaluate(me => __IM_DB__.swipes.filter(s => s.swiper_id === me).length, ME);
    assert.equal(mySwipes, 1, 'double click did not swipe twice');
    assert.equal(await page.evaluate(() => __IM_DB__.matches.length), 1, 'match created by the database trigger');

    await page.evaluate(() => goToMessages());
    await page.waitForSelector('#ncnda-checkbox');
    await page.check('#ncnda-checkbox');
    await page.click('#ncnda-sign-btn');
    await page.waitForSelector('text=En attente de signature');
    const agr = await page.evaluate(() => __IM_DB__.agreements[0]);
    assert.equal(agr.entrepreneur_signed, true);
    assert.equal(agr.investor_signed, false);

    // The investor signs from their own device → realtime unlocks the chat
    await page.evaluate(id => __IM_SIMULATE__.update('agreements', id, { investor_signed: true }), agr.id);
    await page.waitForSelector('#chat-input', { timeout: 5000 });
    const finalize = apiCalls.find(c => c.path === '/api/send-nda');
    assert.ok(finalize, 'finalization requested once both signed');
    assert.equal(finalize.auth, 'Bearer test-access-token');
    assert.deepEqual(JSON.parse(finalize.body), { matchId: agr.match_id });

    await page.fill('#chat-input', 'Bonjour Olivia');
    await page.click('#send-btn');
    await page.waitForSelector('.msg-bubble.sent >> text=Bonjour Olivia');
    // The bubble shows before the write completes: wait for the write itself
    await page.waitForFunction(() => __IM_DB__.messages.length === 1);

    // Too long: explained instead of silently ignored, nothing sent
    await page.evaluate(() => { document.getElementById('chat-input').value = 'x'.repeat(2001); });
    await page.waitForTimeout(1600);
    await page.click('#send-btn');
    await page.waitForSelector('.toast >> text=Message trop long');
    assert.equal(await page.evaluate(() => __IM_DB__.messages.length), 1);

    // Incoming message from the other party (realtime)
    await page.evaluate(([m, s]) => __IM_SIMULATE__.insert('messages', { match_id: m, sender_id: s, content: 'Ravie de vous lire' }), [agr.match_id, I1]);
    await page.waitForSelector('.msg-bubble.received >> text=Ravie de vous lire');

    // Download sends the session token
    await page.click('#dl-nda-btn');
    await page.waitForSelector('.toast >> text=PDF téléchargé');
    const dl = apiCalls.find(c => c.path === '/api/download-nda');
    assert.equal(dl.auth, 'Bearer test-access-token');
    assert.equal(await page.textContent('#dl-nda-btn'), '📄 Télécharger le contrat', 'button label restored');

    // Seal: proposal goes to the API with the token
    assert.match(await page.textContent('#seal-open-btn'), /Déclarer le montant investi/);
    await page.click('#seal-open-btn');
    await page.fill('#seal-amount', '300 000 €');
    await page.fill('#seal-conditions', '8 % du capital');
    await page.click('#seal-btn');
    await page.waitForSelector('.toast >> text=Proposition envoyée');
    const seal = apiCalls.find(c => c.path === '/api/seal-agreement');
    assert.equal(seal.auth, 'Bearer test-access-token');
    assert.deepEqual(JSON.parse(seal.body), { matchId: agr.match_id, action: 'propose', amount: '300 000 €', conditions: '8 % du capital' });

    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('I liked first → the other likes back → match appears live, once', async () => {
    const s = seed();
    s.tables.swipes = [{ id: 's1', swiper_id: ME, swiped_id: I2, action: 'like', created_at: new Date().toISOString() }];
    const { page, context, errors } = await openApp(browser, { seedData: s });
    await page.waitForSelector('.profile-card.top');
    assert.equal(await page.textContent('#stat-matches'), '0');
    await page.evaluate(([a, b]) => __IM_SIMULATE__.insert('swipes', { swiper_id: a, swiped_id: b, action: 'like' }), [I2, ME]);
    await page.waitForSelector('#match-popup.show', { timeout: 5000 });
    assert.equal(await page.textContent('#popup-name'), 'Bruno');
    assert.equal(await page.locator('#matches-grid .match-card').count(), 1);
    assert.equal(await page.evaluate(() => __IM_DB__.matches.length), 1);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('received proposal shows accept / decline', async () => {
    const s = seed();
    const matchId = '00000000-0000-4000-8000-0000000000b1';
    s.tables.matches.push({ id: matchId, user1_id: ME, user2_id: I2, created_at: new Date().toISOString() });
    s.tables.agreements.push({ id: 'agr-1', match_id: matchId, entrepreneur_id: ME, investor_id: I2, type: 'nda', entrepreneur_signed: true, investor_signed: true, agreement_hash: 'h', signed_at: new Date().toISOString(),
      terms: { proposal: { id: 'prop-1', amount: '400k', conditions: 'Board seat', proposed_by: I2 } } });
    const { page, context, errors, apiCalls } = await openApp(browser, { seedData: s });
    await page.evaluate(([m, p]) => openMatchChat(m, p), [matchId, I2]);
    await page.waitForSelector('text=déclare un montant investi');
    assert.match(await page.textContent('#seal-banner'), /400\s000,00\s€[\s\S]*12\s000,00\s€ \(3 %\)[\s\S]*Board seat/);
    await page.click('#seal-accept-btn');
    await page.waitForSelector('.toast >> text=Montant enregistré');
    const call = apiCalls.find(c => c.path === '/api/seal-agreement');
    assert.deepEqual(JSON.parse(call.body), { matchId, action: 'accept', proposalId: 'prop-1' });
    assert.deepEqual(errors, []);
    await context.close();
  });

  // The real /api/seal-agreement handler runs against the page's database:
  // what is declared on one side is what the other side finds after a reload.
  await t.test('declare the amount → other party accepts → both find it again', async () => {
    const { createDb, createResend, loadHandler, call } = require('../helpers');
    const resend = createResend();
    const users = [{ id: ME, email: 'me@example.test', token: 'test-access-token' }, { id: I2, email: 'bruno@example.test', token: 'tok-bruno' }];
    const api = { '/api/seal-agreement': async (_url, req, page) => {
      const tables = await page.evaluate(() => JSON.parse(JSON.stringify(__IM_DB__)));
      const db = createDb({ tables, users });
      const res = await call(loadHandler('seal-agreement', { db, resend }), {
        token: (req.headers().authorization || '').replace('Bearer ', ''), body: JSON.parse(req.postData()),
      });
      for (const a of db.tables.agreements) await page.evaluate(x => __IM_SIMULATE__.update('agreements', x.id, x), a);
      return { status: res.statusCode, json: res.body };
    } };
    const s = seed();
    const signed = '00000000-0000-4000-8000-0000000000b1';
    const unsigned = '00000000-0000-4000-8000-0000000000b2';
    s.tables.matches.push({ id: signed, user1_id: ME, user2_id: I2 }, { id: unsigned, user1_id: ME, user2_id: I3 });
    const base = { entrepreneur_id: ME, type: 'nda', terms: {}, agreement_hash: 'h', signed_at: '2026-12-01T10:00:00Z', entrepreneur_signed: true };
    s.tables.agreements.push(
      { ...base, id: 'agr-1', match_id: signed, investor_id: I2, investor_signed: true },
      { ...base, id: 'agr-2', match_id: unsigned, investor_id: I3, investor_signed: false, agreement_hash: null, signed_at: null });
    const as = (tables, id, token) => ({ session: { access_token: token, user: { id, email: 'x@example.test', user_metadata: {} } }, tables });
    const dump = page => page.evaluate(() => JSON.parse(JSON.stringify(__IM_DB__)));

    // 1. The entrepreneur declares from the match card
    const me = await openApp(browser, { seedData: s, api });
    await me.page.evaluate(() => showPage('matches'));
    assert.equal(await me.page.locator('.deal-btn').count(), 1, 'only the match with a signed agreement');
    await me.page.click('.deal-btn >> text=Déclarer le montant investi');
    await me.page.waitForSelector('#seal-modal', { state: 'visible' });
    await me.page.fill('#seal-amount', '10 % pour 400 000 €');
    assert.match(await me.page.textContent('#seal-quote'), /un seul montant/);
    await me.page.click('#seal-btn');
    assert.equal(me.apiCalls.filter(c => c.path === '/api/seal-agreement').length, 0, 'ambiguous amount never sent');
    await me.page.fill('#seal-amount', '400 000 €');
    assert.match(await me.page.textContent('#seal-quote'), /400\s000,00\s€.*12\s000,00\s€ \(3 %\)/);
    if (process.env.IM_SHOTS) await me.page.screenshot({ path: process.env.IM_SHOTS + '/1-saisie.png' });
    await me.page.click('#seal-btn');
    await me.page.waitForSelector('#seal-banner >> text=en attente de l\'accord de Bruno');
    assert.match(await me.page.textContent('.deal-btn'), /400\s000,00\s€ · en attente/);
    assert.equal(resend.sent.length, 0);
    const proposed = await dump(me.page);

    // 2. The investor accepts from their own card
    const bruno = await openApp(browser, { seedData: as(proposed, I2, 'tok-bruno'), api });
    await bruno.page.evaluate(() => showPage('matches'));
    if (process.env.IM_SHOTS) await bruno.page.screenshot({ path: process.env.IM_SHOTS + '/2-carte.png' });
    await bruno.page.click('.deal-btn >> text=à valider');
    await bruno.page.waitForSelector('#seal-accept-btn');
    assert.equal(await bruno.page.locator('#seal-open-btn').count(), 0, 'answer the proposal before declaring another amount');
    await bruno.page.click('#seal-accept-btn');
    await bruno.page.waitForSelector('#deal-summary');
    assert.match(await bruno.page.textContent('#deal-summary'), /400\s000,00\s€[\s\S]*12\s000,00\s€ \(3 %\)/);
    if (process.env.IM_SHOTS) await bruno.page.screenshot({ path: process.env.IM_SHOTS + '/3-montant-declare.png' });
    assert.equal(resend.sent.length, 2, 'contract emailed to both (stubbed)');
    const sealed = await dump(bruno.page);
    assert.equal(sealed.agreements[0].terms.commission_eur, 12000);

    // 3. The entrepreneur comes back later and finds the amount
    const back = await openApp(browser, { seedData: as(sealed, ME, 'test-access-token'), api });
    await back.page.evaluate(() => showPage('matches'));
    await back.page.click('.deal-btn >> text=Montant investi');
    await back.page.waitForSelector('#deal-summary');
    assert.equal(await back.page.isVisible('#seal-modal'), false);
    await back.page.click('#seal-open-btn');
    assert.equal(await back.page.inputValue('#seal-amount'), '400 000 €', 'editing starts from the declared amount');
    for (const x of [me, bruno, back]) { assert.deepEqual(x.errors, []); await x.context.close(); }
  });

  await t.test('proposal received before opening the chat: right notification, card updated', async () => {
    const s = seed();
    const matchId = '00000000-0000-4000-8000-0000000000b1';
    s.tables.matches.push({ id: matchId, user1_id: ME, user2_id: I2 });
    s.tables.agreements.push({ id: 'agr-1', match_id: matchId, entrepreneur_id: ME, investor_id: I2, type: 'nda', terms: {}, entrepreneur_signed: true, investor_signed: true, agreement_hash: 'h' });
    const { page, context, errors } = await openApp(browser, { seedData: s });
    await page.evaluate(() => showPage('matches'));
    await page.waitForSelector('.deal-btn');
    await page.evaluate(i => __IM_SIMULATE__.update('agreements', 'agr-1', { terms: { proposal: { id: 'p1', amount: '<b>400k</b>', proposed_by: i } } }), I2);
    await page.waitForSelector('.toast >> text=déclare un montant investi');
    assert.equal(await page.locator('.toast', { hasText: 'Accord signé' }).count(), 0);
    assert.match(await page.textContent('.deal-btn'), /à valider/);
    assert.equal(await page.locator('.deal-btn b').count(), 0, 'amount is escaped');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('Stripe return: no reload loop, URL cleaned, single welcome', async () => {
    const { page, context, errors } = await openApp(browser, { query: '?payment=success&session_id=cs_test', seedData: seed({ premium: true }) });
    await page.waitForSelector('.toast >> text=Paiement réussi');
    await page.waitForTimeout(1500);
    assert.equal(new URL(page.url()).search, '', 'payment params removed');
    const profileReads = await page.evaluate(() => __IM_CALLS__.filter(c => c === 'profiles:select').length);
    assert.ok(profileReads < 8, `profile loaded ${profileReads} times (loop?)`);
    assert.equal(await page.locator('.toast', { hasText: 'Mode Premium activé' }).count(), 0, 'no premium toast on every launch');
    assert.equal(await page.textContent('#swipes-left'), '∞');
    const channels = await page.evaluate(() => window.__IM_CHANNELS__);
    assert.equal(channels, 5, 'realtime channels created once');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('profile edit: raw text stored, pitch block not duplicated', async () => {
    const { page, context, errors } = await openApp(browser);
    for (const name of ["Amara O'Brien", "Amara O'Brien <SAS>"]) {
      await page.evaluate(() => { showPage('profile'); openProfileEdit(); });
      await page.fill('#ep-name', name);
      await page.click('#edit-save-btn');
      await page.waitForFunction(([me, n]) => __IM_DB__.profiles.find(p => p.id === me).name === n
        && !document.getElementById('edit-profile-modal').classList.contains('show'), [ME, name]);
    }
    assert.equal(await page.evaluate(me => __IM_DB__.profiles.find(p => p.id === me).name, ME), "Amara O'Brien <SAS>");
    assert.equal(await page.textContent('#ph-name'), "Amara O'Brien <SAS>");
    assert.equal(await page.locator('#ph-pitch').count(), 1);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('free daily limit enforced by the database is handled', async () => {
    const { page, context, errors } = await openApp(browser);
    await page.waitForSelector('.profile-card.top');
    await page.evaluate(() => { window.__IM_QUOTA_HIT__ = true; swipeAction('like'); });
    await page.waitForSelector('#premium-modal.show');
    await page.waitForTimeout(500);
    assert.equal(await page.textContent('.profile-card.top .card-name'), "Olivia O'Neil", 'card comes back when the like is refused');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('verified badge: only on an investor validated by the admin', async () => {
    const s = seed();
    s.tables.profiles.find(p => p.id === I1).verification_status = 'verified';
    s.tables.profiles.find(p => p.id === I2).verification_status = 'pending'; // I3 has no status at all
    const matches = { [I1]: '00000000-0000-4000-8000-0000000000c1', [I2]: '00000000-0000-4000-8000-0000000000c2' };
    const { page, context, errors } = await openApp(browser, { seedData: s });
    await page.waitForSelector('.profile-card.top');

    const cards = await page.$$eval('.profile-card', els => Object.fromEntries(els.map(e => [e.dataset.profileId, e.querySelector('.card-type-badge').textContent])));
    assert.deepEqual(cards, { [I1]: 'Investisseur vérifié ✓', [I2]: 'Investisseur', [I3]: 'Investisseur' });

    for (const [id, label] of [[I1, 'Investisseur vérifié ✓'], [I2, 'Investisseur'], [I3, 'Investisseur']]) {
      await page.evaluate(pid => showProfileDetail(allDiscoverProfiles.find(p => p.id === pid)), id);
      assert.equal(await page.textContent('#detail-card-inner .card-type-badge'), label);
      await page.evaluate(() => closeProfileDetail());
    }

    for (const [id, count] of [[I1, 1], [I2, 0]]) {
      await page.evaluate(([m, me, o]) => {
        __IM_DB__.matches.push({ id: m, user1_id: me, user2_id: o, created_at: new Date().toISOString() });
        __IM_DB__.agreements.push({ id: 'agr-' + m, match_id: m, entrepreneur_id: me, investor_id: o, type: 'nda', terms: {}, entrepreneur_signed: true, investor_signed: true, agreement_hash: 'h', signed_at: new Date().toISOString() });
        return openMatchChat(m, o);
      }, [matches[id], ME, id]);
      await page.waitForSelector('#chat-input');
      assert.equal(await page.locator('.chat-verified').count(), count, `chat badge for ${id}`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('investor: own status shown, badge lost when a reviewed field changes; entrepreneurs never badged', async () => {
    const s = seed();
    s.session.user.user_metadata.user_type = 'investisseur';
    Object.assign(s.tables.profiles.find(p => p.id === ME), { user_type: 'investisseur', investor_type: 'Business Angel', ticket_min: '50k €', ticket_max: '500k €', verification_status: 'verified' });
    // Forged status on an entrepreneur: must still show no badge
    Object.assign(s.tables.profiles.find(p => p.id === I2), { user_type: 'entrepreneur', amount: '50k – 150k €', verification_status: 'verified' });
    const { page, context, errors } = await openApp(browser, { seedData: s });
    await page.waitForSelector('.profile-card.top');
    assert.equal(await page.textContent('.profile-card.top .card-type-badge'), 'Entrepreneur');

    await page.evaluate(() => { showPage('profile'); openProfileEdit(); });
    assert.match(await page.textContent('#ph-verification'), /Investisseur vérifié/);
    assert.equal(await page.isVisible('#ep-verif-note'), true);
    await page.selectOption('#ep-ticket-max', '1M€+');
    await page.click('#edit-save-btn');
    await page.waitForSelector('.toast >> text=nouvelle validation');
    assert.match(await page.textContent('#ph-verification'), /Vérification en attente/);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await t.test('admin validates then withdraws an investor from the dashboard', async () => {
    const inv = { id: I2, name: 'Bruno <VC>', email: 'bruno@example.test', user_type: 'investisseur', investor_type: 'Fonds VC', ticket_min: '250k €', ticket_max: '1M€+', verification_status: 'pending', verified_at: null };
    let failNext = false;
    const api = {
      '/api/admin-data': url => ({ json: url.searchParams.get('check') ? { admin: true } : {
        stats: { totalUsers: 1, entrepreneurs: 0, investors: 1, verifiedInvestors: inv.verification_status === 'verified' ? 1 : 0, premium: 0, totalMatches: 0, signedAgreements: 0, pendingAgreements: 0, totalCommission: 0 },
        profiles: [inv], investors: [inv], matches: [], agreements: [], generatedAt: new Date().toISOString() } }),
      '/api/verify-investor': (_url, req) => {
        if (failNext) { failNext = false; return { status: 409, json: { error: 'Le profil a changé' } }; }
        const { verified } = JSON.parse(req.postData());
        Object.assign(inv, { verification_status: verified ? 'verified' : 'pending', verified_at: verified ? new Date().toISOString() : null });
        return { json: inv };
      },
    };
    const { page, context, apiCalls } = await openApp(browser, { api });
    await page.click('#nav-admin');
    const row = page.locator(`[data-investor-id="${I2}"]`);
    await row.locator('text=En attente').waitFor();
    assert.match(await page.textContent('#admin-investors'), /1 en attente[\s\S]*Bruno <VC>/);

    // Cancelling the confirmation sends nothing
    await page.evaluate(() => { window.confirm = q => { window.__Q = q; return false; }; });
    await row.locator('button').click();
    assert.match(await page.evaluate(() => window.__Q), /pièce d'identité[\s\S]*capacité financière/);
    assert.equal(apiCalls.filter(c => c.path === '/api/verify-investor').length, 0);

    await page.evaluate(() => { window.confirm = () => true; });
    failNext = true;
    await row.locator('button').click();
    await page.waitForSelector('.toast >> text=Le profil a changé');
    await row.locator('text=En attente').waitFor();

    await row.locator('button:enabled').click();
    await row.locator('text=Vérifié le').waitFor();
    const sent = apiCalls.filter(c => c.path === '/api/verify-investor').at(-1);
    assert.equal(sent.auth, 'Bearer test-access-token');
    assert.deepEqual(JSON.parse(sent.body), { profileId: I2, verified: true, reviewed: { name: 'Bruno <VC>', investor_type: 'Fonds VC', ticket_min: '250k €', ticket_max: '1M€+' } });

    if (process.env.IM_SCREENSHOT) await page.screenshot({ path: process.env.IM_SCREENSHOT });
    await row.locator('button', { hasText: 'Retirer' }).click();
    await row.locator('text=En attente').waitFor();
    await context.close();
  });

  await t.test('admin tab only when the server says so', async () => {
    const { page, context } = await openApp(browser, { admin: true });
    await page.waitForSelector('#nav-admin', { state: 'visible' });
    await context.close();
  });

  await t.test('landing page signup opens account creation prefilled', async () => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== ORIGIN) return route.fulfill({ body: '' });
      if (url.hostname === 'cdn.jsdelivr.net') return route.fulfill({ body: '' });
      const file = path.join(ROOT, url.pathname);
      return route.fulfill({ contentType: 'text/html', body: fs.existsSync(file) ? fs.readFileSync(file) : '' });
    });
    await page.goto(`${ORIGIN}/index.html`);
    assert.equal(await page.evaluate(() => window.scrollTo.toString().includes('[native code]')), true, 'window.scrollTo no longer overwritten');
    await page.click('text=Je suis investisseur');
    await page.fill('#emailInput', 'new@example.test');
    await page.click('.form-submit');
    await page.waitForURL(/app\.html\?register=1/);
    const stored = await page.evaluate(() => sessionStorage.getItem('im_signup_prefill'));
    assert.deepEqual(JSON.parse(stored), { email: 'new@example.test', type: 'investisseur' });
    await context.close();
  });
});
