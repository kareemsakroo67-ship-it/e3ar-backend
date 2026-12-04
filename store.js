// Persistence: PostgreSQL when DATABASE_URL is set, otherwise a JSON file.
// State is kept in memory and written through after every change.
const fs = require('fs');
const path = require('path');

const EMPTY = () => ({ users: [], items: [], bookings: [], leads: [], tx: [], seeded: false });
let pool = null;
let file = null;
let timer = null;
let state = EMPTY();

async function init() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: /railway\.internal/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
    });
    await pool.query('CREATE TABLE IF NOT EXISTS kv (key text PRIMARY KEY, val jsonb NOT NULL)');
    await pool.query('CREATE TABLE IF NOT EXISTS id_docs (user_id text NOT NULL, kind text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now(), PRIMARY KEY (user_id, kind))');
    await pool.query('CREATE TABLE IF NOT EXISTS images (id text PRIMARY KEY, mime text NOT NULL, data bytea NOT NULL, created_at timestamptz DEFAULT now())');
    const r = await pool.query("SELECT val FROM kv WHERE key='state'");
    if (r.rows[0]) state = { ...EMPTY(), ...r.rows[0].val };
    return 'postgres';
  }
  const dir = process.env.DATA_DIR || path.join(__dirname, 'data');
  fs.mkdirSync(dir, { recursive: true });
  file = path.join(dir, 'e3ar.json');
  if (fs.existsSync(file)) state = { ...EMPTY(), ...JSON.parse(fs.readFileSync(file, 'utf8')) };
  return 'file';
}

async function flush() {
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

module.exports = { saveIdDocs, getIdDoc, deleteIdDocs, saveImage, getImage, deleteImage, init, save, flush, get: () => state };
