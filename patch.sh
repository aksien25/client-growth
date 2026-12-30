#!/data/data/com.termux/files/usr/bin/bash
set -e

cp server.js server.js.bak

node - << 'NODE'
const fs = require('fs');
const file = 'server.js';
let src = fs.readFileSync(file, 'utf8');

const marker = "app.get('/api/client/dashboard'";
const routes = `
// ---------- Config (WA Number untuk dashboard.html) ----------
app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    wa_number: process.env.WA_NUMBER || '6281234567890',
    brand: 'Start Up Talk Growth Desk',
  });
});

// ---------- Admin: Top-up Saldo Ads ----------
app.post('/api/admin/clients/:id/topup', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const amount = Number(req.body?.amount || 0);
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: 'ID klien tidak valid' });
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Nominal top-up harus lebih dari 0' });
  }
  db.serialize(() => {
    db.run('BEGIN TRANSACTION');
    db.run(
      'UPDATE clients SET ads_balance = COALESCE(ads_balance, 0) + ? WHERE id = ?',
      [amount, clientId],
      function (err) {
        if (err) {
          db.run('ROLLBACK');
          return res.status(500).json({ error: 'Gagal update saldo' });
        }
        if (this.changes === 0) {
          db.run('ROLLBACK');
          return res.status(404).json({ error: 'Klien tidak ditemukan' });
        }
        db.run('COMMIT', (cErr) => {
          if (cErr) return res.status(500).json({ error: 'Gagal commit transaksi' });
          res.json({ ok: true, added: amount });
        });
      }
    );
  });
});

// ---------- Admin: Perpanjang Masa Aktif ----------
app.post('/api/admin/clients/:id/extend', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const days = Number(req.body?.days || 0);
  if (!Number.isInteger(clientId) || clientId <= 0 || ![7, 14, 30].includes(days)) {
    return res.status(400).json({ error: 'Parameter durasi tidak valid' });
  }
  db.run(
    \`UPDATE clients
     SET expires_at = datetime(
       CASE
         WHEN expires_at IS NULL OR datetime(expires_at) < datetime('now')
         THEN datetime('now')
         ELSE datetime(expires_at)
       END,
       '+' || ? || ' days'
     ),
     campaign_status = 'Active'
     WHERE id = ?\`,
    [days, clientId],
    function (err) {
      if (err) return res.status(500).json({ error: 'Gagal memperpanjang akses' });
      if (this.changes === 0) return res.status(404).json({ error: 'Klien tidak ditemukan' });
      res.json({ ok: true, extended_days: days });
    }
  );
});

// ---------- Admin: Reset Password Klien ----------
app.post('/api/admin/clients/:id/reset-password', requireAdmin, async (req, res) => {
  const clientId = Number(req.params.id);
  const password = String(req.body?.password || '');
  if (!Number.isInteger(clientId) || clientId <= 0) {
    return res.status(400).json({ error: 'ID klien tidak valid' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password minimal 6 karakter' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    db.run(
      'UPDATE users SET password_hash = ? WHERE client_id = ? AND role = ?',
      [hash, clientId, 'client'],
      function (err) {
        if (err) return res.status(500).json({ error: 'Gagal reset password' });
        if (this.changes === 0) return res.status(404).json({ error: 'Akun klien tidak ditemukan' });
        res.json({ ok: true });
      }
    );
  } catch {
    res.status(500).json({ error: 'Gagal memproses password' });
  }
});

// ---------- Admin: Toggle Status Campaign ----------
app.patch('/api/admin/clients/:id/status', requireAdmin, (req, res) => {
  const clientId = Number(req.params.id);
  const status = String(req.body?.campaign_status || '');
  const allowed = ['Preparing', 'Active', 'Paused', 'Expired'];
  if (!Number.isInteger(clientId) || clientId <= 0 || !allowed.includes(status)) {
    return res.status(400).json({ error: 'Status tidak valid' });
  }
  db.run(
    'UPDATE clients SET campaign_status = ? WHERE id = ?',
    [status, clientId],
    function (err) {
      if (err) return res.status(500).json({ error: 'Gagal mengubah status' });
      if (this.changes === 0) return res.status(404).json({ error: 'Klien tidak ditemukan' });
      res.json({ ok: true, campaign_status: status });
    }
  );
});

`;

if (src.includes('/api/admin/clients/:id/topup')) {
  console.log('Route sudah ada, skip.');
  process.exit(0);
}
if (!src.includes(marker)) {
  console.error('Marker /api/client/dashboard tidak ditemukan.');
  process.exit(1);
}
src = src.replace(marker, routes + marker);
fs.writeFileSync(file, src);
console.log('Berhasil patch server.js');
NODE

node --check server.js
pkill -f "node server.js" || true
WA_NUMBER=6281234567890 nohup node server.js > server.log 2>&1 &
sleep 1
grep -nE "api/config|api/admin/clients|api/client/dashboard" server.js
