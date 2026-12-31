/* Browser-side stand-in for supabase-js v2, injected in place of the CDN
 * script by tests/e2e/app.e2e.js. Implements the subset app.html uses and
 * mimics the database triggers of supabase-rls.sql (mutual like → match →
 * blank agreement). State is seeded from window.__IM_SEED__. */
(function () {
  const seed = window.__IM_SEED__;
  const db = JSON.parse(JSON.stringify(seed.tables));
  const listeners = [];
  window.__IM_DB__ = db;
  window.__IM_CALLS__ = [];
  let uidCounter = 1;
  const newId = () => '99999999-0000-4000-8000-' + String(uidCounter++).padStart(12, '0');

  function getPath(row, col) {
    if (!col.includes('->')) return row[col];
    const parts = col.split(/(->>|->)/);
    let v = row[parts[0]];
    for (let i = 1; i < parts.length; i += 2) { if (v == null) return null; v = v[parts[i + 1]]; }
    return v === undefined ? null : v;
  }
  function orPred(expr) {
    const items = []; let depth = 0, cur = '';
    for (const ch of expr) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { items.push(cur); cur = ''; } else cur += ch; }
    if (cur) items.push(cur);
    const preds = items.map(item => {
      const m = /^and\((.*)\)$/.exec(item);
      const conds = (m ? m[1].split(',') : [item]).map(c => { const [col, , ...rest] = c.split('.'); return [col, rest.join('.')]; });
      return row => conds.every(([col, val]) => String(getPath(row, col)) === val);
    });
    return row => preds.some(p => p(row));
  }
  function emit(table, eventType, row, old) {
    listeners.forEach(l => {
      if (l.table !== table || (l.event !== '*' && l.event !== eventType)) return;
      if (l.filter) { const [col, val] = l.filter.split('=eq.'); if (String(row[col]) !== val) return; }
      setTimeout(() => l.cb({ eventType, new: { ...row }, old: old || {} }), 0);
    });
  }
  function afterWrite(table, row, eventType, old) {
    emit(table, eventType, row, old);
    if (table === 'swipes' && ['like', 'super'].includes(row.action)) {
      const back = db.swipes.find(s => s.swiper_id === row.swiped_id && s.swiped_id === row.swiper_id && ['like', 'super'].includes(s.action));
      const a = row.swiper_id < row.swiped_id ? row.swiper_id : row.swiped_id;
      const b = row.swiper_id < row.swiped_id ? row.swiped_id : row.swiper_id;
      if (back && !db.matches.find(m => m.user1_id === a && m.user2_id === b)) {
        const match = { id: newId(), user1_id: a, user2_id: b, created_at: new Date().toISOString() };
        db.matches.push(match);
        const types = Object.fromEntries(db.profiles.map(p => [p.id, p.user_type]));
        const e = types[a] === 'entrepreneur' ? a : b;
        db.agreements.push({ id: newId(), match_id: match.id, entrepreneur_id: e, investor_id: e === a ? b : a, type: 'nda', terms: {}, entrepreneur_signed: false, investor_signed: false, agreement_hash: null, signed_at: null });
        emit('matches', 'INSERT', match);
      }
    }
  }

  class Query {
    constructor(table) { this.table = table; this.op = 'select'; this.filters = []; this.limitN = null; this.mode = null; this.countHead = false; this.orderBy = null; }
    select(_c, opts) { if (this.op === 'select' && opts?.head) this.countHead = true; if (this.op !== 'select') this.returning = true; return this; }
    insert(p) { this.op = 'insert'; this.payload = p; return this; }
    upsert(p, o) { this.op = 'upsert'; this.payload = p; this.onConflict = o?.onConflict; return this; }
    update(p) { this.op = 'update'; this.payload = p; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) { this.filters.push(r => getPath(r, c) === v); return this; }
    is(c, v) { this.filters.push(r => v === null ? getPath(r, c) == null : getPath(r, c) === v); return this; }
    in(c, v) { this.filters.push(r => v.includes(getPath(r, c))); return this; }
    not(c, op, v) { const ids = v.replace(/[()]/g, '').split(','); this.filters.push(r => !ids.includes(r[c])); return this; }
    gte(c, v) { this.filters.push(r => (r[c] || '') >= v); return this; }
    or(expr) { this.filters.push(orPred(expr)); return this; }
    order(col, o) { this.orderBy = [col, o?.ascending !== false]; return this; }
    limit(n) { this.limitN = n; return this; }
    single() { this.mode = 'single'; return this; }
    maybeSingle() { this.mode = 'maybe'; return this; }
    then(res, rej) { return this.exec().then(res, rej); }
    async exec() {
      await new Promise(r => setTimeout(r, 5));
      window.__IM_CALLS__.push(this.table + ':' + this.op);
      const rows = db[this.table] || (db[this.table] = []);
      const fail = (window.__IM_FAIL__ || []).find(f => f.table === this.table && f.op === this.op);
      if (fail) return { data: null, error: { message: fail.message, code: fail.code } };
      const match = r => this.filters.every(f => f(r));
      const me = session?.user?.id;
      if (this.op === 'insert' || this.op === 'upsert') {
        const list = Array.isArray(this.payload) ? this.payload : [this.payload];
        const out = [];
        for (const p of list) {
          if (this.table === 'messages') {
            const agr = db.agreements.find(a => a.match_id === p.match_id);
            if (!agr || !(agr.entrepreneur_signed && agr.investor_signed) || p.content.length > 2000) {
              return { data: null, error: { message: 'new row violates row-level security policy' } };
            }
          }
          if (this.table === 'swipes' && ['like', 'super'].includes(p.action) && window.__IM_QUOTA_HIT__) {
            return { data: null, error: { message: 'SWIPE_LIMIT_REACHED' } };
          }
          let existing = null;
          if (this.op === 'upsert' && this.onConflict) {
            const keys = this.onConflict.split(',');
            existing = rows.find(r => keys.every(k => r[k] === p[k]));
          }
          if (existing) { const old = { ...existing }; Object.assign(existing, p); out.push(existing); afterWrite(this.table, existing, 'UPDATE', old); }
          else { const row = { id: newId(), created_at: new Date().toISOString(), ...p }; rows.push(row); out.push(row); afterWrite(this.table, row, 'INSERT'); }
        }
        const data = this.mode ? out[0] : out;
        return { data: JSON.parse(JSON.stringify(data)), error: null };
      }
      if (this.op === 'update') {
        const hit = rows.filter(match);
        hit.forEach(r => {
          const old = { ...r };
          Object.assign(r, this.payload);
          if (this.table === 'profiles') { // im_profiles_guard
            const same = ['name', 'investor_type', 'ticket_min', 'ticket_max'].every(k => r[k] === old[k]);
            r.verification_status = same ? old.verification_status : 'pending';
          }
          afterWrite(this.table, r, 'UPDATE', old); });
        return { data: this.mode ? hit[0] : hit, error: null };
      }
      let out = rows.filter(match);
      if (this.table === 'swipes') out = out.filter(r => r.swiper_id === me || (r.swiped_id === me && ['like', 'super'].includes(r.action)));
      if (this.countHead) return { count: out.length, data: null, error: null };
      if (this.orderBy) { const [c, asc] = this.orderBy; out = [...out].sort((x, y) => (x[c] > y[c] ? 1 : -1) * (asc ? 1 : -1)); }
      if (this.limitN != null) out = out.slice(0, this.limitN);
      out = JSON.parse(JSON.stringify(out));
      if (this.mode === 'maybe') return { data: out[0] || null, error: null };
      if (this.mode === 'single') return out[0] ? { data: out[0], error: null } : { data: null, error: { message: 'no rows', code: 'PGRST116' } };
      return { data: out, error: null };
    }
  }

  let session = seed.session;
  const authCbs = [];
  const client = {
    from: t => new Query(t),
    auth: {
      async getSession() { return { data: { session } }; },
      onAuthStateChange(cb) { authCbs.push(cb); return { data: { subscription: { unsubscribe() {} } } }; },
      async signOut() { session = null; authCbs.forEach(cb => cb('SIGNED_OUT', null)); return { error: null }; },
      async signInWithPassword() { return { data: { user: seed.session.user, session: seed.session }, error: null }; },
    },
    channel(name) {
      const ch = { name, subs: [],
        on(_t, f, cb) { const l = { table: f.table, event: f.event, filter: f.filter, cb }; listeners.push(l); ch.subs.push(l); return ch; },
        subscribe() { window.__IM_CHANNELS__ = (window.__IM_CHANNELS__ || 0) + 1; return ch; } };
      return ch;
    },
    removeChannel(ch) { ch.subs.forEach(l => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }); window.__IM_CHANNELS__--; },
    removeAllChannels() { listeners.length = 0; window.__IM_CHANNELS__ = 0; },
  };
  window.__IM_SIMULATE__ = {
    // Another user acting on the database (e.g. the other party signing)
    update(table, id, patch) { const r = db[table].find(x => x.id === id); const old = { ...r }; Object.assign(r, patch); afterWrite(table, r, 'UPDATE', old); },
    insert(table, row) { const r = { id: newId(), created_at: new Date().toISOString(), ...row }; db[table].push(r); afterWrite(table, r, 'INSERT'); return r; },
    listenerCount: () => listeners.length,
  };
  window.supabase = { createClient: () => client };
})();
