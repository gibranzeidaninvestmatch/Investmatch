/**
 * Test doubles for the serverless functions: an in-memory Supabase client
 * (query builder + auth admin), a Resend stub, and fake req/res objects.
 * Only the subset of the Supabase API used by /api is implemented.
 */
const crypto = require('crypto');

// ── Column access, including PostgREST JSON paths ("terms->proposal->>id") ──
function getPath(row, col) {
  if (!col.includes('->')) return row[col];
  const parts = col.split(/(->>|->)/);
  let value = row[parts[0]];
  for (let i = 1; i < parts.length; i += 2) {
    if (value === null || value === undefined) return null;
    value = value[parts[i + 1]];
    if (parts[i] === '->>' && value !== undefined && value !== null) value = String(value);
  }
  return value === undefined ? null : value;
}

function cast(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  return raw;
}

/** and(a.eq.1,b.eq.2) group of a PostgREST "or" expression ("|"-separated here). */
function parseAndGroup(expr) {
  const preds = expr.split('|').map(item => {
    const [col, op, ...rest] = item.split('.');
    const val = cast(rest.join('.'));
    if (op !== 'eq') throw new Error('mock and(): unsupported op ' + op);
    return row => getPath(row, col) === val;
  });
  return row => preds.every(p => p(row));
}

/** Parses a PostgREST "or" expression: "a.eq.1,and(b.eq.2,c.eq.3)". */
function orPredicate(expr) {
  const items = [];
  let depth = 0, cur = '';
  for (const ch of expr) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) { items.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) items.push(cur);
  const preds = items.map(item => {
    const m = /^and\((.*)\)$/.exec(item);
    if (m) return parseAndGroup(m[1].replace(/,/g, '|'));
    const [col, op, ...rest] = item.split('.');
    if (op !== 'eq') throw new Error('mock or(): unsupported op ' + op);
    const val = cast(rest.join('.'));
    return row => getPath(row, col) === val;
  });
  return row => preds.some(p => p(row));
}

class Query {
  constructor(db, table) {
    this.db = db; this.table = table;
    this.op = 'select'; this.filters = []; this.limitN = null;
    this.single = null; this.returning = false; this.payload = null;
  }
  select() { if (this.op !== 'select') this.returning = true; return this; }
  insert(payload) { this.op = 'insert'; this.payload = payload; return this; }
  update(payload) { this.op = 'update'; this.payload = payload; return this; }
  delete() { this.op = 'delete'; return this; }
  eq(col, val) { this.filters.push(r => getPath(r, col) === val); return this; }
  is(col, val) { this.filters.push(r => (val === null ? getPath(r, col) == null : getPath(r, col) === val)); return this; }
  in(col, vals) { this.filters.push(r => vals.includes(getPath(r, col))); return this; }
  or(expr) { this.filters.push(orPredicate(expr)); return this; }
  order() { return this; }
  limit(n) { this.limitN = n; return this; }
  maybeSingle() { this.single = 'maybe'; return this; }
  then(resolve, reject) { return this.exec().then(resolve, reject); }

  async exec() {
    // Yield so that concurrent requests really interleave, like over a network.
    await new Promise(r => setImmediate(r));
    this.db.log.push({ table: this.table, op: this.op });
    const failure = this.db.failures.find(f => f.table === this.table && f.op === this.op);
    if (failure) return { data: null, error: { message: failure.message || `${this.table} ${this.op} failed` } };

    const rows = this.db.tables[this.table] || (this.db.tables[this.table] = []);
    const match = r => this.filters.every(f => f(r));

    if (this.op === 'insert') {
      const list = (Array.isArray(this.payload) ? this.payload : [this.payload]).map(r => ({ id: crypto.randomUUID(), ...r }));
      rows.push(...list);
      return { data: this.returning ? list : null, error: null };
    }
    if (this.op === 'update') {
      const hit = rows.filter(match);
      hit.forEach(r => Object.assign(r, structuredClone(this.payload)));
      return { data: this.returning ? hit.map(r => ({ ...r })) : null, error: null };
    }
    if (this.op === 'delete') {
      const keep = rows.filter(r => !match(r));
      const removed = rows.length - keep.length;
      this.db.tables[this.table] = keep;
      this.db.deleted.push({ table: this.table, count: removed });
      return { data: null, error: null };
    }
    let out = rows.filter(match).map(r => structuredClone(r));
    if (this.limitN !== null) out = out.slice(0, this.limitN);
    if (this.single === 'maybe') {
      if (out.length > 1) return { data: null, error: { message: 'multiple rows' } };
      return { data: out[0] || null, error: null };
    }
    return { data: out, error: null };
  }
}

/**
 * createDb({ tables, users }) → fake service-role Supabase client.
 *   users: [{ id, email, token }]
 */
function createDb({ tables = {}, users = [] } = {}) {
  const db = {
    tables: structuredClone(tables),
    users: users.map(u => ({ ...u })),
    failures: [], log: [], deleted: [], deletedUsers: [],
    from(table) { return new Query(db, table); },
    fail(table, op, message) { db.failures.push({ table, op, message }); },
    auth: {
      async getUser(token) {
        const user = db.users.find(u => u.token && u.token === token);
        return user ? { data: { user: { id: user.id, email: user.email } }, error: null }
          : { data: { user: null }, error: { message: 'invalid JWT' } };
      },
      admin: {
        async getUserById(id) {
          const user = db.users.find(u => u.id === id);
          return { data: { user: user ? { id: user.id, email: user.email } : null }, error: null };
        },
        async listUsers({ page = 1, perPage = 50 } = {}) {
          const start = (page - 1) * perPage;
          return { data: { users: db.users.slice(start, start + perPage).map(u => ({ id: u.id, email: u.email })) }, error: null };
        },
        async deleteUser(id) {
          if (db.failures.find(f => f.table === 'auth' && f.op === 'deleteUser')) return { error: { message: 'auth delete failed' } };
          db.deletedUsers.push(id);
          db.users = db.users.filter(u => u.id !== id);
          return { error: null };
        },
      },
    },
  };
  return db;
}

function createResend({ failFor = [] } = {}) {
  const sent = [];
  return {
    sent,
    emails: {
      async send(msg) {
        await new Promise(r => setImmediate(r));
        if (failFor.includes(msg.to)) return { data: null, error: { message: 'mailbox unavailable' } };
        sent.push(msg);
        return { data: { id: crypto.randomUUID() }, error: null };
      },
    },
  };
}

function createReq({ method = 'POST', body, query = {}, token, headers = {} } = {}) {
  return {
    method, body, query,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    socket: { remoteAddress: '127.0.0.1' },
  };
}

function createRes() {
  const res = {
    statusCode: 200, headers: {}, body: undefined, ended: false,
    status(code) { res.statusCode = code; return res; },
    json(obj) { res.body = obj; res.ended = true; return res; },
    send(buf) { res.body = buf; res.ended = true; return res; },
    end() { res.ended = true; return res; },
    setHeader(k, v) { res.headers[k.toLowerCase()] = v; },
  };
  return res;
}

/** Loads a handler with fresh modules and the given fake clients. */
function loadHandler(name, { db, resend, stripe } = {}) {
  for (const key of Object.keys(require.cache)) {
    if (key.includes('/api/')) delete require.cache[key];
  }
  const auth = require('../api/_auth');
  auth.__setFactories({
    supabase: () => db,
    resend: () => resend,
    stripe: () => stripe === undefined ? null : stripe,
  });
  return require(`../api/${name}`);
}

async function call(handler, reqOpts) {
  const req = createReq(reqOpts);
  const res = createRes();
  await handler(req, res);
  return res;
}

/** Captures console output so tests can assert nothing sensitive is logged. */
function captureConsole() {
  const lines = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map(String).join(' '));
  return { lines, restore() { Object.assign(console, orig); } };
}

// ── Common fixtures ──
const IDS = {
  e: '11111111-1111-4111-8111-111111111111',
  i: '22222222-2222-4222-8222-222222222222',
  x: '33333333-3333-4333-8333-333333333333',
  match: '44444444-4444-4444-8444-444444444444',
  agreement: '55555555-5555-4555-8555-555555555555',
};

function baseFixture({ agreement = {} } = {}) {
  return {
    users: [
      { id: IDS.e, email: 'entrepreneur@example.test', token: 'tok-e' },
      { id: IDS.i, email: 'investor@example.test', token: 'tok-i' },
      { id: IDS.x, email: 'outsider@example.test', token: 'tok-x' },
    ],
    tables: {
      profiles: [
        { id: IDS.e, name: 'O&#x27;Brien Startup', user_type: 'entrepreneur', sector: 'FinTech', amount: '150k – 500k €', stage: 'Seed' },
        { id: IDS.i, name: 'Alice <Capital>', user_type: 'investisseur', ticket_min: '50k €', ticket_max: '500k €' },
        { id: IDS.x, name: 'Mallory', user_type: 'investisseur' },
      ],
      matches: [{ id: IDS.match, user1_id: IDS.e, user2_id: IDS.i }],
      agreements: [{
        id: IDS.agreement, match_id: IDS.match, entrepreneur_id: IDS.e, investor_id: IDS.i,
        type: 'nda', terms: {}, entrepreneur_signed: true, investor_signed: true,
        agreement_hash: null, signed_at: null, ...agreement,
      }],
    },
  };
}

module.exports = {
  createDb, createResend, createReq, createRes, loadHandler, call, captureConsole, getPath, IDS, baseFixture,
};
