const express = require('express');
const cors = require('cors');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ──────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname)));   // serve index.html

// ── Database Setup ──────────────────────────────────────────────────────────
const DB_PATH = path.join(__dirname, 'speedmaze.db');
const db = new sqlite3.Database(DB_PATH, (err) => {
  if (err) { console.error('DB error:', err); process.exit(1); }
  console.log('✅ SQLite conectado em', DB_PATH);
});

db.serialize(() => {
  // Users table
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    username  TEXT    UNIQUE NOT NULL,
    password  TEXT    NOT NULL,
    created   INTEGER DEFAULT (strftime('%s','now') * 1000),
    logins    INTEGER DEFAULT 0,
    last_login INTEGER
  )`);

  // Scores table — one row per run, per level
  db.run(`CREATE TABLE IF NOT EXISTS scores (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    username  TEXT    NOT NULL,
    level     INTEGER NOT NULL,
    time_ms   INTEGER NOT NULL,
    played_at INTEGER DEFAULT (strftime('%s','now') * 1000)
  )`);

  // Index for fast ranking queries
  db.run(`CREATE INDEX IF NOT EXISTS idx_scores_level ON scores(level, time_ms)`);
});

// ── Helpers ─────────────────────────────────────────────────────────────────
function hashPassword(pw) {
  return crypto.createHash('sha256').update(pw + 'speedmaze_salt_v1').digest('hex');
}

function dbGet(sql, params) {
  return new Promise((res, rej) =>
    db.get(sql, params, (err, row) => err ? rej(err) : res(row)));
}

function dbRun(sql, params) {
  return new Promise((res, rej) =>
    db.run(sql, params, function(err) { err ? rej(err) : res(this); }));
}

function dbAll(sql, params) {
  return new Promise((res, rej) =>
    db.all(sql, params, (err, rows) => err ? rej(err) : res(rows)));
}

// ── Routes ───────────────────────────────────────────────────────────────────

// POST /register
app.post('/register', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'Campos obrigatorios.' });
    if (username.trim().length < 3)
      return res.status(400).json({ error: 'Nick: minimo 3 caracteres.' });
    if (password.length < 4)
      return res.status(400).json({ error: 'Senha: minimo 4 caracteres.' });
    if (!/^[a-zA-Z0-9_\-\.]+$/.test(username.trim()))
      return res.status(400).json({ error: 'Nick: apenas letras, numeros e _ - .' });

    const hashed = hashPassword(password);
    await dbRun(
      'INSERT INTO users (username, password) VALUES (?, ?)',
      [username.trim(), hashed]
    );
    res.json({ ok: true, username: username.trim() });
  } catch (err) {
    if (err.message && err.message.includes('UNIQUE'))
      return res.status(409).json({ error: 'Nick ja em uso.' });
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  }
});

// POST /login
app.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password)
      return res.status(400).json({ error: 'Campos obrigatorios.' });

    const user = await dbGet('SELECT * FROM users WHERE username = ?', [username.trim()]);
    if (!user)
      return res.status(401).json({ error: 'Usuario nao encontrado.' });

    const hashed = hashPassword(password);
    if (user.password !== hashed)
      return res.status(401).json({ error: 'Senha incorreta.' });

    // Update login stats
    await dbRun(
      'UPDATE users SET logins = logins + 1, last_login = ? WHERE id = ?',
      [Date.now(), user.id]
    );

    res.json({ ok: true, username: user.username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  }
});

// POST /score  — save a run result
app.post('/score', async (req, res) => {
  try {
    const { username, level, time_ms } = req.body;
    if (!username || level === undefined || !time_ms)
      return res.status(400).json({ error: 'Dados invalidos.' });
    if (typeof time_ms !== 'number' || time_ms <= 0 || time_ms > 3600000)
      return res.status(400).json({ error: 'Tempo invalido.' });
    if (typeof level !== 'number' || level < 0 || level > 20)
      return res.status(400).json({ error: 'Fase invalida.' });

    // Verify user exists
    const user = await dbGet('SELECT id FROM users WHERE username = ?', [username]);
    if (!user) return res.status(401).json({ error: 'Usuario invalido.' });

    await dbRun(
      'INSERT INTO scores (username, level, time_ms, played_at) VALUES (?, ?, ?, ?)',
      [username, level, Math.round(time_ms), Date.now()]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  }
});

// GET /ranking?level=0  — top scores per player (best time) for a level
app.get('/ranking', async (req, res) => {
  try {
    const level = parseInt(req.query.level ?? 0);
    if (isNaN(level) || level < 0)
      return res.status(400).json({ error: 'Fase invalida.' });

    // Best time per player for this level, top 50
    const rows = await dbAll(`
      SELECT username AS n, MIN(time_ms) AS t, MAX(played_at) AS ts
      FROM scores
      WHERE level = ?
      GROUP BY username
      ORDER BY t ASC
      LIMIT 50
    `, [level]);

    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  }
});

// GET /ranking/all  — ranking for all levels at once (used on load)
app.get('/ranking/all', async (req, res) => {
  try {
    const rows = await dbAll(`
      SELECT level, username AS n, MIN(time_ms) AS t, MAX(played_at) AS ts
      FROM scores
      GROUP BY level, username
      ORDER BY level ASC, t ASC
    `, []);

    // Group by level
    const result = {};
    for (const row of rows) {
      if (!result[row.level]) result[row.level] = [];
      if (result[row.level].length < 50) result[row.level].push({ n: row.n, t: row.t, ts: row.ts });
    }
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno.' });
  }
});

// ── Admin routes (simple auth via header) ───────────────────────────────────
const ADMIN_PW = process.env.ADMIN_PW || 'gui09890';

function adminAuth(req, res, next) {
  const pw = req.headers['x-admin-pw'];
  if (pw !== ADMIN_PW) return res.status(403).json({ error: 'Acesso negado.' });
  next();
}

// GET /admin/users
app.get('/admin/users', adminAuth, async (req, res) => {
  try {
    const rows = await dbAll(
      'SELECT id, username, logins, last_login, created FROM users ORDER BY created DESC', []);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// DELETE /admin/user/:username
app.delete('/admin/user/:username', adminAuth, async (req, res) => {
  try {
    await dbRun('DELETE FROM users WHERE username = ?', [req.params.username]);
    await dbRun('DELETE FROM scores WHERE username = ?', [req.params.username]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// DELETE /admin/score/:id
app.delete('/admin/score/:id', adminAuth, async (req, res) => {
  try {
    await dbRun('DELETE FROM scores WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// DELETE /admin/ranking/:level
app.delete('/admin/ranking/:level', adminAuth, async (req, res) => {
  try {
    await dbRun('DELETE FROM scores WHERE level = ?', [req.params.level]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// DELETE /admin/score-user — remove all scores from a user in a level
app.delete('/admin/score-user', adminAuth, async (req, res) => {
  try {
    const { username, level } = req.body;
    if (!username || level === undefined)
      return res.status(400).json({ error: 'Dados invalidos.' });
    await dbRun('DELETE FROM scores WHERE username = ? AND level = ?', [username, level]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// PATCH /admin/score-time — update best time of a user in a level
app.patch('/admin/score-time', adminAuth, async (req, res) => {
  try {
    const { username, level, time_ms } = req.body;
    if (!username || level === undefined || !time_ms)
      return res.status(400).json({ error: 'Dados invalidos.' });
    if (typeof time_ms !== 'number' || time_ms <= 0 || time_ms > 3600000)
      return res.status(400).json({ error: 'Tempo invalido.' });

    // Delete existing scores for this user/level and insert new best
    await dbRun('DELETE FROM scores WHERE username = ? AND level = ?', [username, level]);
    await dbRun(
      'INSERT INTO scores (username, level, time_ms, played_at) VALUES (?, ?, ?, ?)',
      [username, level, Math.round(time_ms), Date.now()]
    );
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Erro interno.' }); }
});

// ── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`🚀 SpeedMaze server rodando em http://localhost:${PORT}`);
});
