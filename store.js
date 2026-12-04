// Persistence: PostgreSQL when DATABASE_URL is set, otherwise a JSON file.
// State is kept in memory and written through after every change.
const fs = require('fs');
const path = require('path');

const EMPTY = () => ({ users: [], items: [], bookings: [], leads: [], tx: [], seeded: false });
let pool = null;
let file = null;
let timer = null;
let state = EMPTY();

// ---------- relational storage (Postgres) ----------
// users / items / bookings / ledger are real tables. Money is stored as integer piasters (EGP x 100).
// The in-memory state keeps EGP numbers so the API and the frontend do not change. The old JSON row
// (kv.key='state') is never modified or deleted after migration: it stays as a backup.
// Rows keep any extra fields in an "extra" jsonb column so nothing is dropped.
let legacy = false, legacyWhy = '', overlapGuard = 'unknown';
const P = (x) => Math.round(Number(x || 0) * 100);
const E = (p) => Number(p) / 100;
const TBL = {
  users: { t: 'users', unshift: false, core: { id: ['id'], name: ['name'], phone: ['phone'], pass_hash: ['passHash'], wallet_p: ['wallet', 'm'], verification: ['verification'], banned: ['banned'], created_at: ['createdAt'] } },
  items: { t: 'items', unshift: true, core: { id: ['id'], title: ['title'], category: ['category'], price_p: ['price', 'm'], deposit_p: ['deposit', 'm'], location: ['location'], owner_id: ['ownerId'], created_at: ['createdAt'] } },
  bookings: { t: 'bookings', unshift: true, core: { id: ['id'], code: ['code'], item_id: ['itemId'], renter_id: ['renterId'], owner_id: ['ownerId'], start_date: ['start'], end_date: ['end'], status: ['status'], rent_p: ['rent', 'm'], deposit_p: ['deposit', 'm'], total_p: ['total', 'm'], commission_p: ['commission', 'm'], created_at: ['createdAt'] } },
  tx: { t: 'ledger', unshift: false, core: { id: ['id'], user_id: ['userId'], type: ['type'], amount_p: ['amount', 'm'], note: ['note'], ref: ['ref', 'n'], at: ['at'] } },
};
const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS meta (key text PRIMARY KEY, val jsonb NOT NULL)',
  'CREATE TABLE IF NOT EXISTS users (id text PRIMARY KEY, name text, phone text UNIQUE, pass_hash text, wallet_p bigint NOT NULL DEFAULT 0, verification text, banned boolean, created_at text, ord bigint NOT NULL DEFAULT 0, extra jsonb NOT NULL DEFAULT \'{}\')',
  'CREATE TABLE IF NOT EXISTS items (id text PRIMARY KEY, title text, category text, price_p bigint NOT NULL DEFAULT 0, deposit_p bigint NOT NULL DEFAULT 0, location text, owner_id text, created_at text, ord bigint NOT NULL DEFAULT 0, extra jsonb NOT NULL DEFAULT \'{}\')',
  'CREATE TABLE IF NOT EXISTS bookings (id text PRIMARY KEY, code text, item_id text NOT NULL, renter_id text, owner_id text, start_date date NOT NULL, end_date date NOT NULL, status text NOT NULL, rent_p bigint NOT NULL DEFAULT 0, deposit_p bigint NOT NULL DEFAULT 0, total_p bigint NOT NULL DEFAULT 0, commission_p bigint NOT NULL DEFAULT 0, created_at text, ord bigint NOT NULL DEFAULT 0, extra jsonb NOT NULL DEFAULT \'{}\', CHECK (end_date > start_date))',
  'CREATE TABLE IF NOT EXISTS ledger (id text PRIMARY KEY, user_id text, type text, amount_p bigint NOT NULL, note text, ref text, at text, ord bigint NOT NULL DEFAULT 0, extra jsonb NOT NULL DEFAULT \'{}\')',
  'CREATE OR REPLACE FUNCTION ledger_append_only() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION \'ledger is append-only\'; END $$ LANGUAGE plpgsql',
  'DROP TRIGGER IF EXISTS ledger_no_change ON ledger',
  'CREATE TRIGGER ledger_no_change BEFORE UPDATE OR DELETE ON ledger FOR EACH ROW EXECUTE FUNCTION ledger_append_only()',
  'CREATE INDEX IF NOT EXISTS bookings_item_idx ON bookings(item_id)',
  'CREATE INDEX IF NOT EXISTS ledger_user_idx ON ledger(user_id)',
];
const getp = (o, p) => o[p[0]];
function toRow(key, o, ord) {
  const T = TBL[key], cols = [], vals = [], used = new Set();
  for (const [c, p] of Object.entries(T.core)) { cols.push(c); const v = getp(o, p); vals.push(p[1] === 'm' ? P(v) : v === undefined ? null : v); used.add(p[0]); }
  const extra = {}; for (const k of Object.keys(o)) if (!used.has(k)) extra[k] = o[k];
  cols.push('ord', 'extra'); vals.push(ord, JSON.stringify(extra));
  return { cols, vals };
}
function fromRow(key, r) {
  const o = { ...(r.extra || {}) };
  for (const [c, p] of Object.entries(TBL[key].core)) {
    let v = r[c]; if (p[1] === 'm') v = E(v); else if ((v === null || v === undefined) && p[1] !== 'n') continue;
    o[p[0]] = v;
  }
  return o;
}
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((q) => [q, x[q]])) : x));
async function upsertRow(c, key, o, ord) {
  const { cols, vals } = toRow(key, o, ord === null ? 0 : ord), T = TBL[key];
  if (ord === null) { // existing row: update in place, keep its position
    const i = cols.indexOf('ord'); cols.splice(i, 1); vals.splice(i, 1);
    const set = cols.filter((x) => x !== 'id').map((x) => `${x}=$${cols.indexOf(x) + 1}${x === 'extra' ? '::jsonb' : x.endsWith('date') ? '::date' : ''}`);
    return c.query(`UPDATE ${T.t} SET ${set} WHERE id=$1`, vals);
  }
  const ph = cols.map((_, i) => '$' + (i + 1) + (cols[i] === 'extra' ? '::jsonb' : cols[i].endsWith('date') ? '::date' : ''));
  if (key === 'tx') return c.query(`INSERT INTO ledger(${cols}) VALUES(${ph}) ON CONFLICT (id) DO NOTHING`, vals);
  const upd = cols.filter((x) => x !== 'id').map((x) => `${x}=EXCLUDED.${x}`);
  return c.query(`INSERT INTO ${T.t}(${cols}) VALUES(${ph}) ON CONFLICT (id) DO UPDATE SET ${upd}`, vals);
}
async function loadRel(c) {
  const st = { ...EMPTY() };
  const rest = await c.query("SELECT val FROM kv WHERE key='rest'"); if (rest.rows[0]) Object.assign(st, rest.rows[0].val);
  for (const key of Object.keys(TBL)) {
    const T = TBL[key];
    const sel = Object.keys(T.core).map((x) => (x.endsWith('date') ? `to_char(${x},'YYYY-MM-DD') AS ${x}` : x));
    const r = await c.query(`SELECT ${sel},extra FROM ${T.t} ORDER BY ord ASC, id ASC`);
    st[key] = r.rows.map((x) => fromRow(key, x));
  }
  return st;
}
const relCache = { users: new Map(), items: new Map(), bookings: new Map(), tx: new Set(), rest: '' };
function snapCache(st) {
  for (const k of ['users', 'items', 'bookings']) { relCache[k] = new Map(st[k].map((o) => [o.id, JSON.stringify(o)])); }
  relCache.tx = new Set(st.tx.map((t) => t.id)); relCache.rest = JSON.stringify(restOf(st));
}
const restOf = (st) => { const r = { ...st }; for (const k of Object.keys(TBL)) delete r[k]; return r; };
async function relInit() {
  for (const q of SCHEMA) await pool.query(q);
  // DB-level guarantee: two CONFIRMED bookings of one item can never overlap (half-open date ranges).
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS btree_gist');
    const ex = await pool.query("SELECT 1 FROM pg_constraint WHERE conname='bookings_no_overlap'");
    if (!ex.rows[0]) await pool.query("ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap EXCLUDE USING gist (item_id WITH =, daterange(start_date, end_date) WITH &&) WHERE (status = 'CONFIRMED')");
    overlapGuard = 'active';
  } catch (e) { overlapGuard = 'unavailable: ' + e.message; console.error('overlap constraint', e.message); }
  const done = await pool.query("SELECT val FROM meta WHERE key='migration'");
  if (done.rows[0]) { state = await loadRel(pool); snapCache(state); return; }
  const old = await pool.query("SELECT val FROM kv WHERE key='state'");
  if (!old.rows[0]) { state = { ...EMPTY() }; await pool.query("INSERT INTO meta(key,val) VALUES('migration',$1::jsonb)", [JSON.stringify({ at: new Date().toISOString(), note: 'fresh database, nothing to migrate' })]); snapCache(state); return; }
  const src = { ...EMPTY(), ...old.rows[0].val };
  const sum = (a, f) => a.reduce((t, x) => t + P(x[f]), 0);
  const before = { users: src.users.length, items: src.items.length, bookings: src.bookings.length, ledger: src.tx.length, walletSum_p: sum(src.users, 'wallet'), bookingTotalSum_p: sum(src.bookings, 'total'), bookingRentSum_p: sum(src.bookings, 'rent'), bookingDepositSum_p: sum(src.bookings, 'deposit'), commissionSum_p: sum(src.bookings, 'commission'), ledgerSum_p: sum(src.tx, 'amount'), itemPriceSum_p: sum(src.items, 'price'), confirmedBookings: src.bookings.filter((b) => b.status === 'CONFIRMED').length };
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    for (const key of Object.keys(TBL)) for (let i = 0; i < src[key].length; i++) await upsertRow(c, key, src[key][i], i);
    await c.query("INSERT INTO kv(key,val) VALUES('rest',$1::jsonb) ON CONFLICT (key) DO UPDATE SET val=EXCLUDED.val", [JSON.stringify(restOf(src))]);
    const q = async (sql) => Number((await c.query(sql)).rows[0].n);
    const after = { users: await q('SELECT count(*) n FROM users'), items: await q('SELECT count(*) n FROM items'), bookings: await q('SELECT count(*) n FROM bookings'), ledger: await q('SELECT count(*) n FROM ledger'), walletSum_p: await q('SELECT COALESCE(sum(wallet_p),0) n FROM users'), bookingTotalSum_p: await q('SELECT COALESCE(sum(total_p),0) n FROM bookings'), bookingRentSum_p: await q('SELECT COALESCE(sum(rent_p),0) n FROM bookings'), bookingDepositSum_p: await q('SELECT COALESCE(sum(deposit_p),0) n FROM bookings'), commissionSum_p: await q('SELECT COALESCE(sum(commission_p),0) n FROM bookings'), ledgerSum_p: await q('SELECT COALESCE(sum(amount_p),0) n FROM ledger'), itemPriceSum_p: await q('SELECT COALESCE(sum(price_p),0) n FROM items'), confirmedBookings: await q("SELECT count(*) n FROM bookings WHERE status='CONFIRMED'") };
    const back = await loadRel(c);
    const same = {}; for (const key of Object.keys(TBL)) { const a = canon(src[key]), b = canon(back[key]); same[key] = a === b; }
    const restSame = canon(restOf(src)) === canon(restOf(back));
    const bad = Object.keys(before).filter((k) => before[k] !== after[k]).concat(Object.keys(same).filter((k) => !same[k]).map((k) => 'rows:' + k), restSame ? [] : ['rest']);
    if (bad.length) throw new Error('verification failed: ' + bad.join(','));
    await c.query("INSERT INTO meta(key,val) VALUES('migration',$1::jsonb)", [JSON.stringify({ at: new Date().toISOString(), before, after, rowsIdentical: same, restIdentical: restSame, overlapGuard, backup: "kv.key='state' kept untouched" })]);
    await c.query('COMMIT');
    state = back; snapCache(state);
    console.log('migration ok', JSON.stringify(after));
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    legacy = true; legacyWhy = e.message; state = src;
    console.error('MIGRATION ROLLED BACK, serving legacy json:', e.message);
  } finally { c.release(); }
}
let relChain = Promise.resolve();
function relFlush() { const run = relChain.then(doRelFlush); relChain = run.catch(() => {}); return run; }
async function doRelFlush() {
  const c = await pool.connect();
  const now = Date.now();
  try {
    await c.query('BEGIN');
    const next = { users: new Map(), items: new Map(), bookings: new Map() };
    for (const key of ['users', 'items', 'bookings']) {
      const arr = state[key], T = TBL[key];
      for (let i = 0; i < arr.length; i++) {
        const o = arr[i], s = JSON.stringify(o); next[key].set(o.id, s);
        if (relCache[key].get(o.id) !== s) await upsertRow(c, key, o, relCache[key].has(o.id) ? null : T.unshift ? -(now * 1000 + (arr.length - i)) : now * 1000 + i, true);
      }
      for (const id of relCache[key].keys()) if (!next[key].has(id)) await c.query(`DELETE FROM ${T.t} WHERE id=$1`, [id]);
    }
    const ids = new Set(); for (const t of state.tx) { ids.add(t.id); if (!relCache.tx.has(t.id)) await upsertRow(c, 'tx', t, now * 1000 + ids.size); }
    for (const id of relCache.tx) if (!ids.has(id)) throw new Error('ledger entry disappeared from memory: ' + id);
    const rest = JSON.stringify(restOf(state));
    if (rest !== relCache.rest) await c.query("INSERT INTO kv(key,val) VALUES('rest',$1::jsonb) ON CONFLICT (key) DO UPDATE SET val=EXCLUDED.val", [rest]);
    await c.query('COMMIT');
    Object.assign(relCache, next, { tx: ids, rest });
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /railway\.internal|host=\//.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    });
    await pool.query('CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, val jsonb NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS id_docs (user_id text NOT NULL, kind text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now(), PRIMARY KEY (user_id, kind))');
    await pool.query('CREATE TABLE IF NOT EXISTS images (id text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now())');
    await relInit();
    return legacy ? 'postgres (legacy json: ' + legacyWhy + ')' : 'postgres';
  }
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'e3ar.json');
  if (fs.existsSync(file)) state = { ...EMPTY(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  return 'file';
}

async function flush() {
  if (pool && !legacy) return relFlush();
  const body = JSON.stringify(state);
  if (pool) {
    await pool.query(
      "INSERT INTO kv(key,val) VALUES('state',$1::jsonb) ON CONFLICT (key) DO UPDATE SET val=EXCLUDED.val",
      [body]
    );
  } else if (file) {
    fs.writeFileSync(file + '.tmp', body);
    fs.renameSync(file + '.tmp', file);
  }
}

function save() {
  if (timer) return;
  timer = setTimeout(async () => {
    timer = null;
    try { await flush(); } catch (e) { console.error('save failed', e.message); }
  }, 300);
}

// Images: bytea rows in Postgres, or files next to the JSON state.
const EXT = { 'video/mp4': '.mp4', 'video/webm': '.webm' };
async function saveImage(id, mime, buf) {
  if (pool) return pool.query('INSERT INTO images(id,mime,data) VALUES($1,$2,$3)', [id, mime, buf]);
  const dir = path.join(path.dirname(file), 'img'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, id + (EXT[mime] || '.jpg')), buf);
}
async function getImage(id) {
  if (!/^[a-f0-9]{16}$/.test(id)) return null;
  if (pool) { const r = await pool.query('SELECT mime,data FROM images WHERE id=$1', [id]); return r.rows[0] ? { mime: r.rows[0].mime, data: r.rows[0].data } : null; }
  for (const [mime, ext] of [['image/jpeg', '.jpg'], ['video/mp4', '.mp4'], ['video/webm', '.webm']]) {
    const p = path.join(path.dirname(file), 'img', id + ext);
    if (fs.existsSync(p)) return { mime, data: fs.readFileSync(p) };
  }
  return null;
}
async function deleteImage(id) {
  if (pool) return pool.query('DELETE FROM images WHERE id=$1', [id]);
  for (const ext of ['.jpg', '.mp4', '.webm']) { const p = path.join(path.dirname(file), 'img', id + ext); if (fs.existsSync(p)) fs.unlinkSync(p); }
}

// Private ID documents: never served by the public image route. Admin-only reads.
const KINDS = ['front', 'back', 'selfie'];
const privDir = () => path.join(path.dirname(file), 'private');
async function saveIdDocs(userId, docs) {
  if (!/^[a-f0-9]{16}$/.test(userId)) throw new Error('bad id');
  await deleteIdDocs(userId);
  for (const k of KINDS) {
    if (pool) await pool.query('INSERT INTO id_docs(user_id,kind,data) VALUES($1,$2,$3)', [userId, k, docs[k]]);
    else { fs.mkdirSync(privDir(), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(privDir(), userId + '-' + k + '.jpg'), docs[k], { mode: 0o600 }); }
  }
}
async function getIdDoc(userId, kind) {
  if (!/^[a-f0-9]{16}$/.test(userId) || !KINDS.includes(kind)) return null;
  if (pool) { const r = await pool.query('SELECT data FROM id_docs WHERE user_id=$1 AND kind=$2', [userId, kind]); return r.rows[0] ? r.rows[0].data : null; }
  const p = path.join(privDir(), userId + '-' + kind + '.jpg'); return fs.existsSync(p) ? fs.readFileSync(p) : null;
}
async function deleteIdDocs(userId) {
  if (!/^[a-f0-9]{16}$/.test(userId)) return;
  if (pool) { await pool.query('DELETE FROM id_docs WHERE user_id=$1', [userId]); return; }
  for (const k of KINDS) { const p = path.join(privDir(), userId + '-' + k + '.jpg'); if (fs.existsSync(p)) fs.unlinkSync(p); }
}

async function status() {
  if (!pool) return { mode: 'file' };
  const m = await pool.query("SELECT val FROM meta WHERE key='migration'");
  return { mode: legacy ? 'legacy-json' : 'relational', legacyWhy, overlapGuard, migration: m.rows[0] ? m.rows[0].val : null };
}
// Proves the DB itself rejects overlapping CONFIRMED bookings. Runs inside a transaction that is always rolled back.
async function dbCheck() {
  if (!pool || legacy) return { ok: false, why: 'not relational' };
  const c = await pool.connect(); const out = {};
  try {
    await c.query('BEGIN');
    const ins = (id, st, a, b) => c.query("INSERT INTO bookings(id,item_id,start_date,end_date,status) VALUES($1,'zz-check-item',$2::date,$3::date,$4)", [id, a, b, st]);
    await ins('chk1', 'CONFIRMED', '2030-01-10', '2030-01-12');
    await c.query('SAVEPOINT a'); try { await ins('chk2', 'CONFIRMED', '2030-01-11', '2030-01-13'); out.overlapRejected = false; } catch (e) { out.overlapRejected = e.code === '23P01'; out.overlapCode = e.code; await c.query('ROLLBACK TO a'); }
    await c.query('SAVEPOINT b'); try { await ins('chk3', 'CONFIRMED', '2030-01-12', '2030-01-14'); out.backToBackAllowed = true; } catch (e) { out.backToBackAllowed = false; await c.query('ROLLBACK TO b'); }
    await c.query('SAVEPOINT c'); try { await ins('chk4', 'CANCELLED', '2030-01-10', '2030-01-12'); out.cancelledIgnored = true; } catch (e) { out.cancelledIgnored = false; await c.query('ROLLBACK TO c'); }
    await c.query('SAVEPOINT d'); try { await c.query("INSERT INTO ledger(id,amount_p) VALUES('chk-l',1)"); await c.query("UPDATE ledger SET amount_p=2 WHERE id='chk-l'"); out.ledgerUpdateBlocked = false; } catch (e) { out.ledgerUpdateBlocked = /append-only/.test(e.message); await c.query('ROLLBACK TO d'); }
  } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
  const left = await pool.query("SELECT (SELECT count(*) FROM bookings WHERE item_id='zz-check-item') b, (SELECT count(*) FROM ledger WHERE id='chk-l') l");
  out.leftoverRows = Number(left.rows[0].b) + Number(left.rows[0].l);
  out.ok = out.overlapRejected && out.backToBackAllowed && out.cancelledIgnored && out.ledgerUpdateBlocked && out.leftoverRows === 0;
  return out;
}
module.exports = { status, dbCheck, commit: () => flush(), isRelational: () => !!pool && !legacy, saveIdDocs, getIdDoc, deleteIdDocs, saveImage, getImage, deleteImage, init, save, flush, get: () => state };
