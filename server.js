'use strict';
const express = require('express');
const multer = require('multer');
const crypto = require('crypto');
const path = require('path');
const fb = require('./lib/fb');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const PORT = process.env.PORT || 3000;
const FB_TTL_MS = (parseFloat(process.env.FB_SESSION_TTL_HOURS) || 12) * 3600 * 1000;
const AUTH_TTL_MS = 12 * 3600 * 1000;

let PASSWORD = process.env.APP_PASSWORD;
if (!PASSWORD) {
  PASSWORD = crypto.randomBytes(9).toString('base64url');
  console.warn(`[!] APP_PASSWORD غير مضبوط — كلمة مرور مؤقتة لهذه التشغيلة: ${PASSWORD}`);
}
const digest = s => crypto.createHash('sha256').update(String(s)).digest();

// ─── State (in memory only — nothing is written to disk) ───────────────────
const authTokens = new Map(); // token -> expiresAt
let fbClient = null;          // single-user: one Meta session at a time
let busy = false;
const loginAttempts = new Map(); // ip -> { n, resetAt }

function getCookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return null;
}
function isAuthed(req) {
  const t = getCookie(req, 'jb_auth');
  const exp = t && authTokens.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { authTokens.delete(t); return false; }
  return true;
}
function requireAuth(req, res, next) {
  if (!isAuthed(req)) return res.status(401).json({ ok: false, error: 'سجّل الدخول أولاً' });
  next();
}
function fbSession() {
  if (fbClient && Date.now() - fbClient.connectedAt > FB_TTL_MS) fbClient = null;
  return fbClient;
}

// ─── Security middleware ────────────────────────────────────────────────────
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob:; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try { host = new URL(origin).host; } catch (_) { /* invalid */ }
      if (host !== req.headers.host) return res.status(403).json({ ok: false, error: 'Origin غير مسموح' });
    }
  }
  next();
});

app.use(express.json({ limit: '64kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ─── Auth ───────────────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  const ip = req.ip;
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (rec && rec.resetAt > now && rec.n >= 8) {
    return res.status(429).json({ ok: false, error: 'محاولات كتير — جرب بعد 10 دقائق' });
  }
  const given = String(req.body?.password || '');
  const ok = crypto.timingSafeEqual(digest(given), digest(PASSWORD));
  if (!ok) {
    const r = rec && rec.resetAt > now ? rec : { n: 0, resetAt: now + 10 * 60 * 1000 };
    r.n++;
    loginAttempts.set(ip, r);
    return res.status(401).json({ ok: false, error: 'كلمة المرور غير صحيحة' });
  }
  loginAttempts.delete(ip);
  const token = crypto.randomBytes(24).toString('base64url');
  authTokens.set(token, now + AUTH_TTL_MS);
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `jb_auth=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${AUTH_TTL_MS / 1000}${secure}`);
  res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  const t = getCookie(req, 'jb_auth');
  if (t) authTokens.delete(t);
  res.setHeader('Set-Cookie', 'jb_auth=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});

app.get('/api/status', (req, res) => {
  const authed = isAuthed(req);
  const s = authed ? fbSession() : null;
  res.json({ ok: true, authed, connected: !!s, uid: s ? s.uid : null, busy });
});

// ─── Meta session ───────────────────────────────────────────────────────────
app.post('/api/connect', requireAuth, async (req, res) => {
  if (busy) return res.status(409).json({ ok: false, error: 'في عملية شغالة حالياً' });
  try {
    const client = new fb.FbClient({
      cookieInput: req.body?.cookies,
      userAgent: req.body?.userAgent,
    });
    const act = String(req.body?.act || '').replace(/^act_/, '').trim();
    if (/^\d{6,}$/.test(act)) client.actHint = act;
    const info = await client.bootstrap(/^\d{6,}$/.test(act) ? act : undefined);
    fbClient = client;
    res.json({ ok: true, uid: info.uid, hasLsd: info.hasLsd });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/assets', requireAuth, async (req, res) => {
  const client = fbSession();
  if (!client) return res.status(409).json({ ok: false, error: 'مش متصل بميتا — اتصل أولاً' });
  try {
    if (req.query.refresh) await client.getAccessToken(true);
    res.json({ ok: true, ...(await client.listAssets()) });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/disconnect', requireAuth, (req, res) => {
  fbClient = null;
  res.json({ ok: true });
});

// ─── Boost (streams NDJSON progress) ────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 10, fileSize: 8 * 1024 * 1024, fields: 5, fieldSize: 64 * 1024 },
});

app.post('/api/boost', requireAuth, (req, res) => {
  upload.array('images', 10)(req, res, async err => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? 'حجم الصورة الواحدة أكبر من 8MB'
        : err.code === 'LIMIT_FILE_COUNT' ? 'الحد الأقصى 10 صور' : err.message;
      return res.status(400).json({ ok: false, error: msg });
    }
    const client = fbSession();
    if (!client) return res.status(409).json({ ok: false, error: 'مش متصل بميتا — اتصل أولاً' });
    if (busy) return res.status(409).json({ ok: false, error: 'في عملية شغالة حالياً — استنى تخلص' });

    let opts;
    try { opts = fb.normalizeOptions(JSON.parse(req.body?.params || '{}')); }
    catch (e) { return res.status(400).json({ ok: false, error: e.message || 'بيانات غير صحيحة' }); }

    const images = [];
    for (const f of req.files || []) {
      const dim = fb.imageSize(f.buffer);
      if (!dim) return res.status(400).json({ ok: false, error: `الملف "${f.originalname}" مش صورة JPG/PNG صالحة` });
      if (dim.w < 100 || dim.h < 100) return res.status(400).json({ ok: false, error: `الصورة "${f.originalname}" صغيرة جداً` });
      const ext = dim.mime === 'image/png' ? 'png' : 'jpg';
      images.push({ buffer: f.buffer, filename: `image_${images.length + 1}.${ext}`, mime: dim.mime, w: dim.w, h: dim.h });
    }
    if (!images.length) return res.status(400).json({ ok: false, error: 'اختر صورة واحدة على الأقل' });

    busy = true;
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const send = o => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + '\n'); };
    const log = (type, msg) => send({ t: 'log', type, msg });

    try {
      const result = await fb.runBoost(client, opts, images, log);
      send({ t: 'done', ...result });
    } catch (e) {
      send({ t: 'done', ok: false, error: e.message, hint: e.hint || null });
    } finally {
      busy = false;
      res.end();
    }
  });
});

app.use((req, res) => res.status(404).json({ ok: false, error: 'غير موجود' }));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Meta Boost Web — http://localhost:${PORT}`));
}
module.exports = app;
