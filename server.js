require('dotenv').config();
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const path = require('path');
const { getDb } = require('./db');
const { buildReportPdf } = require('./pdf');

const app = express();
const SECRET = process.env.JWT_SECRET || 'dev-secret';
const COOKIE = 'st_session';
const WA_NUMBER = process.env.WA_NUMBER || '6281234567890';
const BRAND = 'Start Up Talk Growth Desk';

if (!process.env.JWT_SECRET) {
  console.warn('⚠ JWT_SECRET belum diset di .env, memakai default. Isi JWT_SECRET dengan string acak sebelum dipakai sungguhan.');
}

app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// Diisi setelah database siap (lihat bagian Boot di bawah)
let db = null;

// ---------- Auth helpers ----------
function sign(payload) {
  return jwt.sign(payload, SECRET, { expiresIn: '7d' });
}
function getSession(req) {
  const t = req.cookies[COOKIE];
  if (!t) return null;
  try { return jwt.verify(t, SECRET); } catch { return null; }
}
function requireAdmin(req, res, next) {
  const s = getSession(req);
  if (!s || s.role !== 'admin') return res.status(401).json({ error: 'Unauthorized' });
  req.session = s; next();
}
function requireClient(req, res, next) {
  const s = getSession(req);
  if (!s || s.role !== 'client') return res.status(401).json({ error: 'Unauthorized' });
  req.session = s; next();
}

// ---------- Auth ----------
app.post('/api/auth/login', (req, res) => {
  const { email, password, remember } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email dan password wajib diisi' });
  const u = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email).trim());
  if (!u) return res.status(401).json({ error: 'Kredensial salah' });
  if (!u.is_active) return res.status(403).json({ error: 'Akun nonaktif' });
  if (!bcrypt.compareSync(String(password), u.password_hash))
    return res.status(401).json({ error: 'Kredensial salah' });

  // remember = true: login bertahan 30 hari. Tanpa remember: cookie sesi (hilang saat browser ditutup) dan token 12 jam.
  const keep = remember === true || remember === 'true';
  const token = jwt.sign({
    userId: u.id, email: u.email, role: u.role, clientId: u.client_id || undefined,
  }, SECRET, { expiresIn: keep ? '30d' : '12h' });
  res.cookie(COOKIE, token, {
    httpOnly: true, sameSite: 'lax', path: '/',
    ...(keep ? { maxAge: 30 * 86400000 } : {}),
  });
  res.json({ role: u.role });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie(COOKIE, { path: '/' });
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(401).json({ error: 'Unauthorized' });
  res.json(s);
});

// ---------- Config publik (nomor WA untuk tombol konfirmasi) ----------
app.get('/api/config', (req, res) => {
  res.json({ wa_number: WA_NUMBER, brand: BRAND });
});

// ---------- Admin ----------
app.get('/api/admin/overview', requireAdmin, (req, res) => {
  const active = db.prepare('SELECT COUNT(*) c FROM clients WHERE is_active=1').get().c;
  const totalBalance = db.prepare('SELECT COALESCE(SUM(ads_balance),0) s FROM clients WHERE is_active=1').get().s;
  const threshold = new Date(Date.now() + 3 * 86400000).toISOString();
  const expiring = db.prepare('SELECT COUNT(*) c FROM clients WHERE is_active=1 AND access_expires_at <= ?').get(threshold).c;
  const pendingRequests = db.prepare("SELECT COUNT(*) c FROM extension_requests WHERE status='pending'").get().c;
  res.json({ active, totalBalance, expiring, pendingRequests });
});

app.get('/api/admin/clients', requireAdmin, (req, res) => {
  const clients = db.prepare(`
    SELECT c.*,
      (SELECT COALESCE(SUM(daily_spend),0) FROM daily_analytics WHERE client_id=c.id) AS total_spend,
      (SELECT COALESCE(SUM(wa_chats),0) FROM daily_analytics WHERE client_id=c.id) AS total_chats
    FROM clients c ORDER BY c.id DESC
  `).all();
  res.json({ clients });
});

app.post('/api/admin/clients', requireAdmin, (req, res) => {
  const b = req.body || {};
  for (const f of ['brand_name', 'email', 'password', 'access_expires_at'])
    if (!b[f]) return res.status(400).json({ error: `Field ${f} wajib` });

  if (db.prepare('SELECT id FROM users WHERE email=?').get(b.email))
    return res.status(400).json({ error: 'Email sudah terdaftar' });

  const create = db.transaction(() => {
    const c = db.prepare(`
      INSERT INTO clients (brand_name, campaign_name, package_name, package_price,
        management_fee, management_fee_per_day, ads_balance, ppn_note,
        access_expires_at, campaign_status, is_active, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `).run(
      b.brand_name, b.campaign_name || null,
      b.package_name || 'Starter Test 7 Hari', b.package_price ?? 150000,
      b.management_fee ?? 64400, b.management_fee_per_day ?? 9200,
      b.ads_balance ?? 85600, b.ppn_note || 'PPN 11% dihitung terpisah',
      b.access_expires_at, b.campaign_status || 'Preparing', b.notes || null
    );
    const cid = Number(c.lastInsertRowid);
    db.prepare("INSERT INTO users (email, password_hash, role, client_id) VALUES (?, ?, 'client', ?)")
      .run(b.email, bcrypt.hashSync(String(b.password), 10), cid);
    if ((b.ads_balance ?? 0) > 0)
      db.prepare("INSERT INTO balance_transactions (client_id, type, amount, description) VALUES (?, 'topup', ?, 'Saldo awal')")
        .run(cid, b.ads_balance ?? 0);
    return cid;
  });
  const id = create();
  res.json({ ok: true, clientId: id });
});

app.patch('/api/admin/clients/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const b = req.body || {};
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(id);
  if (!client) return res.status(404).json({ error: 'Not found' });

  const fields = ['brand_name', 'campaign_name', 'package_name', 'package_price',
    'management_fee', 'management_fee_per_day', 'ppn_note',
    'access_expires_at', 'campaign_status', 'notes', 'is_active'];
  const updates = [], values = [];
  for (const f of fields) if (b[f] !== undefined) { updates.push(`${f}=?`); values.push(b[f]); }
  if (updates.length) {
    updates.push('updated_at=CURRENT_TIMESTAMP'); values.push(id);
    db.prepare(`UPDATE clients SET ${updates.join(',')} WHERE id=?`).run(...values);
  }
  if (b.balance_delta) {
    db.prepare('UPDATE clients SET ads_balance=ads_balance+?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(b.balance_delta, id);
    db.prepare('INSERT INTO balance_transactions (client_id, type, amount, description) VALUES (?,?,?,?)')
      .run(id, b.balance_delta > 0 ? 'topup' : 'spend', Math.abs(b.balance_delta),
        b.balance_description || (b.balance_delta > 0 ? 'Top-up' : 'Pemakaian'));
  }
  if (b.new_password)
    db.prepare("UPDATE users SET password_hash=? WHERE client_id=? AND role='client'")
      .run(bcrypt.hashSync(String(b.new_password), 10), id);
  if (b.user_active !== undefined)
    db.prepare("UPDATE users SET is_active=? WHERE client_id=? AND role='client'").run(b.user_active ? 1 : 0, id);

  res.json({ ok: true });
});

app.get('/api/admin/clients/:id/analytics', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT * FROM daily_analytics WHERE client_id=? ORDER BY date DESC LIMIT 60')
    .all(Number(req.params.id));
  res.json({ analytics: rows });
});

app.post('/api/admin/clients/:id/analytics', requireAdmin, (req, res) => {
  const cid = Number(req.params.id);
  const b = req.body || {};
  if (!b.date) return res.status(400).json({ error: 'Tanggal wajib' });
  db.prepare(`
    INSERT INTO daily_analytics (client_id, date, wa_chats, daily_spend, ctr, cpl)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(client_id, date) DO UPDATE SET
      wa_chats=excluded.wa_chats, daily_spend=excluded.daily_spend,
      ctr=excluded.ctr, cpl=excluded.cpl
  `).run(cid, b.date, b.wa_chats || 0, b.daily_spend || 0, b.ctr || 0, b.cpl || 0);
  res.json({ ok: true });
});

app.get('/api/admin/extension-requests', requireAdmin, (req, res) => {
  const requests = db.prepare(`
    SELECT r.*, c.brand_name FROM extension_requests r
    JOIN clients c ON c.id=r.client_id
    ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC
  `).all();
  res.json({ requests });
});

app.patch('/api/admin/extension-requests/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { action, admin_notes } = req.body || {};
  const r = db.prepare('SELECT * FROM extension_requests WHERE id=?').get(id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  if (r.status !== 'pending') return res.status(400).json({ error: 'Sudah diproses' });

  const review = db.transaction(() => {
    if (action === 'approve') {
      const client = db.prepare('SELECT * FROM clients WHERE id=?').get(r.client_id);
      if (r.package_type.startsWith('extend_')) {
        const days = Number(r.package_type.split('_')[1]) || 7;
        const base = new Date(client.access_expires_at) > new Date()
          ? new Date(client.access_expires_at) : new Date();
        base.setDate(base.getDate() + days);
        db.prepare('UPDATE clients SET access_expires_at=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
          .run(base.toISOString(), client.id);
      }
      if (r.topup_amount > 0) {
        db.prepare('UPDATE clients SET ads_balance=ads_balance+?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
          .run(r.topup_amount, client.id);
        db.prepare('INSERT INTO balance_transactions (client_id, type, amount, description) VALUES (?,?,?,?)')
          .run(client.id, 'topup', r.topup_amount, 'Top-up dari request #' + id);
      }
      db.prepare("UPDATE extension_requests SET status='approved', admin_notes=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(admin_notes || null, id);
    } else {
      db.prepare("UPDATE extension_requests SET status='rejected', admin_notes=?, reviewed_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(admin_notes || null, id);
    }
  });
  review();
  res.json({ ok: true });
});

// Top-up saldo langsung oleh admin
app.post('/api/admin/clients/:id/topup', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const amount = Number(req.body?.amount || 0);
  if (!Number.isInteger(clientId) || clientId <= 0)
    return res.status(400).json({ error: 'ID klien tidak valid' });
  if (!Number.isFinite(amount) || amount <= 0)
    return res.status(400).json({ error: 'Nominal top-up harus lebih dari 0' });
  if (!db.prepare('SELECT id FROM clients WHERE id=?').get(clientId))
    return res.status(404).json({ error: 'Klien tidak ditemukan' });

  db.transaction(() => {
    db.prepare('UPDATE clients SET ads_balance = COALESCE(ads_balance,0) + ?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
      .run(amount, clientId);
    db.prepare("INSERT INTO balance_transactions (client_id, type, amount, description) VALUES (?, 'topup', ?, 'Top-up dari admin')")
      .run(clientId, amount);
  })();
  res.json({ ok: true, added: amount });
});

// Perpanjang masa aktif oleh admin (7 / 14 / 30 hari)
app.post('/api/admin/clients/:id/extend', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const days = Number(req.body?.days || 0);
  if (!Number.isInteger(clientId) || clientId <= 0 || ![7, 14, 30].includes(days))
    return res.status(400).json({ error: 'Parameter durasi tidak valid' });

  const c = db.prepare('SELECT access_expires_at FROM clients WHERE id=?').get(clientId);
  if (!c) return res.status(404).json({ error: 'Klien tidak ditemukan' });

  const now = new Date();
  const cur = new Date(c.access_expires_at);
  const base = cur > now ? cur : now;
  base.setDate(base.getDate() + days);
  db.prepare("UPDATE clients SET access_expires_at=?, campaign_status='Active', updated_at=CURRENT_TIMESTAMP WHERE id=?")
    .run(base.toISOString(), clientId);
  res.json({ ok: true, extended_days: days, access_expires_at: base.toISOString() });
});

// Reset password klien oleh admin
app.post('/api/admin/clients/:id/reset-password', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const password = String(req.body?.password || '');
  if (!Number.isInteger(clientId) || clientId <= 0)
    return res.status(400).json({ error: 'ID klien tidak valid' });
  if (password.length < 6)
    return res.status(400).json({ error: 'Password minimal 6 karakter' });

  const r = db.prepare("UPDATE users SET password_hash=? WHERE client_id=? AND role='client'")
    .run(bcrypt.hashSync(password, 10), clientId);
  if (r.changes === 0) return res.status(404).json({ error: 'Akun klien tidak ditemukan' });
  res.json({ ok: true });
});

// Ubah status campaign
app.patch('/api/admin/clients/:id/status', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const status = String(req.body?.campaign_status || '');
  const allowed = ['Preparing', 'Active', 'Paused', 'Expired'];
  if (!Number.isInteger(clientId) || clientId <= 0 || !allowed.includes(status))
    return res.status(400).json({ error: 'Status tidak valid' });

  const r = db.prepare('UPDATE clients SET campaign_status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?')
    .run(status, clientId);
  if (r.changes === 0) return res.status(404).json({ error: 'Klien tidak ditemukan' });
  res.json({ ok: true, campaign_status: status });
});

// ---------- Client ----------
app.get('/api/client/dashboard', requireClient, (req, res) => {
  const cid = req.session.clientId;
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(cid);
  if (!client) return res.status(404).json({ error: 'Not found' });

  const analytics = db.prepare('SELECT * FROM daily_analytics WHERE client_id=? ORDER BY date ASC LIMIT 60').all(cid);
  const totalSpend = analytics.reduce((s, r) => s + (r.daily_spend || 0), 0);
  const totalChats = analytics.reduce((s, r) => s + (r.wa_chats || 0), 0);
  const costPerChat = totalChats > 0 ? Math.round(totalSpend / totalChats) : 0;
  const requests = db.prepare('SELECT * FROM extension_requests WHERE client_id=? ORDER BY created_at DESC LIMIT 10').all(cid);
  const daysLeft = Math.ceil((new Date(client.access_expires_at) - Date.now()) / 86400000);

  res.json({ client, analytics, totals: { totalSpend, totalChats, costPerChat, daysLeft }, requests });
});

app.post('/api/client/extension-request', requireClient, (req, res) => {
  const b = req.body || {};
  const cid = req.session.clientId;
  const packagePrice = Number(b.package_price) || 0;
  const topupAmount = Number(b.topup_amount) || 0;
  const totalAmount = packagePrice + topupAmount;
  if (!b.package_type || totalAmount <= 0)
    return res.status(400).json({ error: 'Data tidak valid' });

  db.prepare(`INSERT INTO extension_requests
    (client_id, package_type, package_price, topup_amount, total_amount, transfer_proof, status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')`)
    .run(cid, b.package_type, packagePrice, topupAmount, totalAmount, b.transfer_proof || null);
  res.json({ ok: true });
});

// Profil klien
app.get('/api/client/profile', requireClient, (req, res) => {
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(req.session.clientId);
  const user = db.prepare('SELECT email, created_at FROM users WHERE id=?').get(req.session.userId);
  if (!client || !user) return res.status(404).json({ error: 'Profil tidak ditemukan' });
  res.json({
    client,
    email: user.email,
    member_since: user.created_at,
    wa_number: WA_NUMBER,
    brand: BRAND,
  });
});

app.post('/api/client/change-password', requireClient, (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!current_password || !new_password)
    return res.status(400).json({ error: 'Semua field wajib diisi' });
  if (String(new_password).length < 6)
    return res.status(400).json({ error: 'Password baru minimal 6 karakter' });

  const user = db.prepare('SELECT * FROM users WHERE id=?').get(req.session.userId);
  if (!user || !bcrypt.compareSync(String(current_password), user.password_hash))
    return res.status(400).json({ error: 'Password saat ini salah' });

  db.prepare('UPDATE users SET password_hash=? WHERE id=?')
    .run(bcrypt.hashSync(String(new_password), 10), user.id);
  res.json({ ok: true });
});

// ---------- Laporan mingguan & bulanan ----------
const PERIODS = {
  weekly: { days: 7, label: 'Mingguan' },
  monthly: { days: 30, label: 'Bulanan' },
};

function shiftDate(d, n) {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() + n);
  return x;
}
const ymd = d => d.toISOString().slice(0, 10);

function buildReport(clientId, period) {
  const cfg = PERIODS[period];
  const client = db.prepare('SELECT * FROM clients WHERE id=?').get(clientId);
  const latest = db.prepare('SELECT MAX(date) m FROM daily_analytics WHERE client_id=?').get(clientId).m;
  const end = latest ? new Date(latest + 'T00:00:00Z') : new Date(ymd(new Date()) + 'T00:00:00Z');
  const start = shiftDate(end, -(cfg.days - 1));
  const prevEnd = shiftDate(start, -1);
  const prevStart = shiftDate(prevEnd, -(cfg.days - 1));

  const fetchRange = (a, b) => db.prepare(
    'SELECT date, wa_chats, daily_spend, cpl FROM daily_analytics WHERE client_id=? AND date>=? AND date<=? ORDER BY date ASC'
  ).all(clientId, ymd(a), ymd(b));

  const rows = fetchRange(start, end);
  const prevRows = fetchRange(prevStart, prevEnd);
  const sum = (arr, k) => arr.reduce((s, r) => s + (r[k] || 0), 0);

  const totalSpend = sum(rows, 'daily_spend');
  const totalChats = sum(rows, 'wa_chats');
  const prevSpend = sum(prevRows, 'daily_spend');
  const prevChats = sum(prevRows, 'wa_chats');
  const cpc = totalChats ? Math.round(totalSpend / totalChats) : 0;
  const prevCpc = prevChats ? Math.round(prevSpend / prevChats) : 0;
  const pct = (cur, prev) => (prev ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);

  return {
    period,
    label: cfg.label,
    brand_name: client?.brand_name || '-',
    campaign_name: client?.campaign_name || '',
    package_name: client?.package_name || '',
    range: { start: ymd(start), end: ymd(end) },
    totals: { totalSpend, totalChats, costPerChat: cpc, activeDays: rows.length },
    change: {
      spend: pct(totalSpend, prevSpend),
      chats: pct(totalChats, prevChats),
      costPerChat: pct(cpc, prevCpc),
    },
    rows,
    generated_at: new Date().toISOString(),
  };
}

app.get('/api/client/reports/:period', requireClient, (req, res) => {
  if (!PERIODS[req.params.period]) return res.status(404).json({ error: 'Periode tidak dikenal' });
  res.json(buildReport(req.session.clientId, req.params.period));
});

app.get('/api/client/reports/:period/pdf', requireClient, (req, res) => {
  if (!PERIODS[req.params.period]) return res.status(404).json({ error: 'Periode tidak dikenal' });
  const report = buildReport(req.session.clientId, req.params.period);
  const pdf = buildReportPdf(report);
  const slug = String(report.brand_name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'klien';
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="laporan-${req.params.period}-${slug}-${report.range.end}.pdf"`);
  res.send(pdf);
});

// ---------- Root redirect ----------
app.get('/', (req, res) => {
  const s = getSession(req);
  if (!s) return res.redirect('/login.html');
  res.redirect(s.role === 'admin' ? '/admin.html' : '/dashboard.html');
});

// Endpoint API yang tidak ada: balas JSON, bukan halaman HTML
app.use('/api', (req, res) => res.status(404).json({ error: 'Endpoint tidak ditemukan' }));

// Error handler: selalu balas JSON
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Format data tidak valid' });
  console.error(err);
  res.status(500).json({ error: 'Terjadi kesalahan di server' });
});

// ---------- Boot ----------
const PORT = process.env.PORT || 3000;
getDb().then((database) => {
  db = database;
  app.listen(PORT, () => {
    console.log(`\n✓ Start Up Talk Growth Desk\n  → http://localhost:${PORT}\n`);
  });
}).catch((e) => {
  console.error('DB init failed:', e);
  process.exit(1);
});
