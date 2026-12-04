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

module.exports = { init, save, flush, get: () => state };
