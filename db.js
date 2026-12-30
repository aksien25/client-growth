const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

let _db = null;
let SQL = null;
const DB_PATH = path.join(__dirname, 'data.sqlite');

// Wrapper supaya API mirip better-sqlite3
function makeWrapper(sqlDb) {
  const persist = () => {
    const data = sqlDb.export();
    fs.writeFileSync(DB_PATH, Buffer.from(data));
  };

  let txDepth = 0;
  const maybePersist = () => { if (txDepth === 0) persist(); };

  function normParams(args) {
    // Support .run(a, b, c) atau .run([a, b, c]); undefined dikonversi ke null
    const arr = (args.length === 1 && Array.isArray(args[0])) ? args[0] : args;
    return arr.map(v => (v === undefined ? null : v));
  }

  function prepare(sql) {
    return {
      get(...args) {
        const stmt = sqlDb.prepare(sql);
        stmt.bind(normParams(args));
        let row = null;
        if (stmt.step()) row = stmt.getAsObject();
        stmt.free();
        return row;
      },
      all(...args) {
        const stmt = sqlDb.prepare(sql);
        stmt.bind(normParams(args));
        const rows = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        stmt.free();
        return rows;
      },
      run(...args) {
        const stmt = sqlDb.prepare(sql);
        stmt.bind(normParams(args));
        stmt.step();
        stmt.free();
        const idRow = sqlDb.exec('SELECT last_insert_rowid() AS id');
        const id = idRow[0]?.values[0]?.[0] ?? null;
        const changes = sqlDb.getRowsModified();
        maybePersist();
        return { lastInsertRowid: id, changes };
      },
    };
  }

  function exec(sql) {
    sqlDb.exec(sql);
    maybePersist();
  }

  // export() di sql.js menutup & membuka ulang DB, jadi tidak boleh dipanggil di tengah transaksi
  function transaction(fn) {
    return (...args) => {
      if (txDepth > 0) return fn(...args); // transaksi bersarang ikut transaksi luar
      txDepth++;
      sqlDb.exec('BEGIN');
      try {
        const res = fn(...args);
        sqlDb.exec('COMMIT');
        txDepth--;
        persist();
        return res;
      } catch (e) {
        try { sqlDb.exec('ROLLBACK'); } catch {}
        txDepth--;
        throw e;
      }
    };
  }

  return { prepare, exec, transaction, _raw: sqlDb };
}

async function getDb() {
  if (_db) return _db;
  SQL = await initSqlJs();
  let sqlDb;
  if (fs.existsSync(DB_PATH)) {
    sqlDb = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    sqlDb = new SQL.Database();
  }
  _db = makeWrapper(sqlDb);
  init(_db);
  seed(_db);
  fs.writeFileSync(DB_PATH, Buffer.from(sqlDb.export()));
  return _db;
}

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','client')),
      client_id INTEGER,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      brand_name TEXT NOT NULL,
      campaign_name TEXT,
      package_name TEXT NOT NULL DEFAULT 'Starter Test 7 Hari',
      package_price INTEGER NOT NULL DEFAULT 150000,
      management_fee INTEGER NOT NULL DEFAULT 64400,
      management_fee_per_day INTEGER NOT NULL DEFAULT 9200,
      ads_balance INTEGER NOT NULL DEFAULT 85600,
      ppn_note TEXT NOT NULL DEFAULT 'PPN 11% dihitung terpisah',
      access_expires_at TEXT NOT NULL,
      campaign_status TEXT NOT NULL DEFAULT 'Preparing'
        CHECK(campaign_status IN ('Preparing','Active','Paused','Expired')),
      is_active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS daily_analytics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      wa_chats INTEGER NOT NULL DEFAULT 0,
      daily_spend INTEGER NOT NULL DEFAULT 0,
      ctr REAL NOT NULL DEFAULT 0,
      cpl INTEGER NOT NULL DEFAULT 0,
      UNIQUE(client_id, date)
    );
    CREATE TABLE IF NOT EXISTS balance_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      type TEXT NOT NULL CHECK(type IN ('topup','spend','adjustment')),
      amount INTEGER NOT NULL,
      description TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS extension_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      package_type TEXT NOT NULL,
      package_price INTEGER NOT NULL,
      topup_amount INTEGER NOT NULL DEFAULT 0,
      total_amount INTEGER NOT NULL,
      transfer_proof TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','rejected')),
      admin_notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      reviewed_at TEXT
    );
  `);
}

function seed(db) {
  const count = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin'").get().c;
  if (count > 0) return;

  db.prepare("INSERT INTO users (email, password_hash, role) VALUES (?, ?, 'admin')")
    .run('admin@startuptalk.id', bcrypt.hashSync('admin123', 10));

  const expires = new Date(Date.now() + 7 * 86400000).toISOString();
  const cr = db.prepare(`
    INSERT INTO clients (brand_name, campaign_name, package_name, package_price,
      management_fee, management_fee_per_day, ads_balance, access_expires_at,
      campaign_status, is_active, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).run(
    'Kopi Kenangan Senja', 'Promo Kopi Susu 7 Hari',
    'Starter Test 7 Hari', 150000, 64400, 9200, 85600, expires, 'Active',
    'Klien demo.'
  );
  const cid = Number(cr.lastInsertRowid);

  db.prepare("INSERT INTO users (email, password_hash, role, client_id) VALUES (?, ?, 'client', ?)")
    .run('client@kopisenja.id', bcrypt.hashSync('client123', 10), cid);

  db.prepare("INSERT INTO balance_transactions (client_id, type, amount, description) VALUES (?, 'topup', ?, 'Saldo awal')")
    .run(cid, 85600);

  const ins = db.prepare(`INSERT OR IGNORE INTO daily_analytics
    (client_id, date, wa_chats, daily_spend, ctr, cpl) VALUES (?, ?, ?, ?, ?, ?)`);
  // Data demo 30 hari: pola deterministik (bukan random) supaya grafik terlihat wajar.
  // Spend naik-turun pelan, akhir pekan sedikit lebih rendah, CPL berkisar Rp1.500-2.400.
  const ymdLocal = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  for (let i = 30; i >= 1; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const weekend = (d.getDay() === 0 || d.getDay() === 6) ? 0.88 : 1;
    const wave = 1 + 0.12 * Math.sin(i / 2.3);
    const spend = Math.round((15500 * weekend * wave) / 100) * 100;
    const cpl = Math.round(1500 + 450 * (1 + Math.sin(i * 1.7)) + 60 * ((i * 37) % 7));
    const chats = Math.max(1, Math.round(spend / cpl));
    const ctr = +(1.6 + ((i * 13) % 24) / 10).toFixed(2);
    ins.run(cid, ymdLocal(d), chats, spend, ctr, Math.round(spend / chats));
  }
}

module.exports = { getDb };
