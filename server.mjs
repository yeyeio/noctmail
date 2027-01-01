import PostalMime from "postal-mime";
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Load .env
const envPath = path.join(path.dirname(new URL(import.meta.url).pathname), '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (!(k in process.env)) process.env[k] = v;
  }
}

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 8080);
const DOMAINS = (process.env.DOMAINS || 'example.com')
  .split(',')
  .map((d) => d.trim().toLowerCase())
  .filter(Boolean);
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const DELETE_PIN = process.env.DELETE_PIN || '';
const RETENTION_HOURS = Number(process.env.RETENTION_HOURS || 24);
const DB_PATH = process.env.DB_PATH || path.join(path.dirname(new URL(import.meta.url).pathname), 'data/tempmail.db');
const PUBLIC_DIR = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');
const START_TIME = Date.now();

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA wal_autocheckpoint = 100;
  PRAGMA journal_size_limit = 524288;
  CREATE TABLE IF NOT EXISTS emails (
    id TEXT PRIMARY KEY,
    recipient TEXT NOT NULL,
    domain TEXT NOT NULL,
    sender TEXT NOT NULL,
    sender_name TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '(No Subject)',
    text_body TEXT NOT NULL DEFAULT '',
    html_body TEXT NOT NULL DEFAULT '',
    otp TEXT NOT NULL DEFAULT '',
    links_json TEXT NOT NULL DEFAULT '[]',
    received_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_emails_recipient_time ON emails(recipient, received_at DESC);
  CREATE INDEX IF NOT EXISTS idx_emails_received_at ON emails(received_at);
  CREATE TABLE IF NOT EXISTS addresses (
    email TEXT PRIMARY KEY,
    domain TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_addresses_last_used ON addresses(last_used_at DESC);
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT OR IGNORE INTO addresses (email, domain, created_at, last_used_at)
  SELECT recipient, domain, MIN(received_at), MAX(received_at) FROM emails GROUP BY recipient;
`);

try { db.exec("ALTER TABLE addresses ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;"); } catch {}

const stmtInsert = db.prepare(`
  INSERT INTO emails (id, recipient, domain, sender, sender_name, subject, text_body, html_body, otp, links_json, received_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const stmtListByRecipient = db.prepare(`
  SELECT id, recipient, domain, sender, sender_name, subject, otp, received_at,
         substr(text_body, 1, 200) AS text_preview,
         html_body AS html_preview
  FROM emails
  WHERE recipient = ?
  ORDER BY received_at DESC
  LIMIT 50
`);
const stmtGetById = db.prepare(`SELECT * FROM emails WHERE id = ?`);
const stmtDeleteById = db.prepare(`DELETE FROM emails WHERE id = ?`);
const stmtDeleteByRecipient = db.prepare(`DELETE FROM emails WHERE recipient = ?`);
const stmtCount = db.prepare(`SELECT COUNT(*) AS cnt FROM emails`);
const stmtAddrCount = db.prepare(`SELECT COUNT(*) AS cnt FROM addresses`);
const stmtDomainStats = db.prepare(`SELECT domain, COUNT(*) AS emails FROM emails GROUP BY domain`);
const stmtEmails24h = db.prepare(`SELECT COUNT(*) AS cnt FROM emails WHERE received_at >= ?`);
const stmtRecentTimestamps = db.prepare(`SELECT received_at FROM emails WHERE received_at >= ?`);

function buildHourly24h() {
  const now = Date.now();
  const hourMs = 3600 * 1000;
  const currentBucket = Math.floor(now / hourMs);
  const startBucket = currentBucket - 23;
  const rows = stmtRecentTimestamps.all(startBucket * hourMs);
  const counts = new Map();
  for (const r of rows) {
    const b = Math.floor(r.received_at / hourMs);
    counts.set(b, (counts.get(b) || 0) + 1);
  }
  const out = [];
  for (let b = startBucket; b <= currentBucket; b++) {
    const dt = new Date(b * hourMs);
    const hh = String(dt.getHours()).padStart(2, "0");
    out.push({ label: hh + ":00", count: counts.get(b) || 0 });
  }
  return out;
}
const stmtTopSenders = db.prepare(`SELECT sender, COUNT(*) AS count FROM emails GROUP BY sender ORDER BY count DESC LIMIT 6`);
const stmtEmptyAddrCount = db.prepare(`SELECT COUNT(*) AS cnt FROM addresses a WHERE a.pinned = 0 AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.recipient = a.email)`);
const stmtDeleteEmptyAddrs = db.prepare(`DELETE FROM addresses WHERE pinned = 0 AND NOT EXISTS (SELECT 1 FROM emails e WHERE e.recipient = addresses.email)`);
const stmtIsAddressPinned = db.prepare(`SELECT pinned FROM addresses WHERE email = ?`);
const stmtSetAddressPinned = db.prepare(`UPDATE addresses SET pinned = ? WHERE email = ?`);
const stmtAdminListAddresses = db.prepare(`
  SELECT a.email, a.domain, a.last_used_at, a.pinned, COUNT(e.id) AS count
  FROM addresses a
  LEFT JOIN emails e ON e.recipient = a.email
  GROUP BY a.email
  ORDER BY a.pinned DESC, a.last_used_at DESC
`);
const stmtGetSetting = db.prepare(`SELECT value FROM settings WHERE key = ?`);
const stmtSetSetting = db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);

function getRuntimeSettings() {
  const getVal = (k, def) => {
    const row = stmtGetSetting.get(k);
    return row ? row.value : def;
  };
  const rh = Number(getVal("retention_hours", String(RETENTION_HOURS)));
  return {
    retention_hours: Number.isFinite(rh) && rh >= 0 ? rh : RETENTION_HOURS,
    blocked_prefixes: getVal("blocked_prefixes", "admin,postmaster,root,abuse,security"),
    blocked_senders: getVal("blocked_senders", ""),
  };
}

function parseCsvList(s) {
  return String(s || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}

function getActiveSseCount() {
  let total = 0;
  for (const set of sseClients.values()) total += set.size;
  return total;
}

function getDbSizeBytes() {
  try {
    let sz = fs.statSync(DB_PATH).size;
    if (fs.existsSync(DB_PATH + "-wal")) sz += fs.statSync(DB_PATH + "-wal").size;
    return sz;
  } catch { return 0; }
}
const stmtAdminEmails = db.prepare(`
  SELECT id, recipient, domain, sender, sender_name, subject, otp, received_at
  FROM emails
  ORDER BY received_at DESC
  LIMIT 200
`);

// Admin sessions & login brute-force guard
const adminSessions = new Map();
const loginFails = new Map();
const SESSION_TTL_MS = 12 * 3600 * 1000;

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function getClientIp(req) {
  const xff = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || "";
  if (xff) return String(xff).split(",")[0].trim();
  return req.socket?.remoteAddress || "unknown";
}

function isAdminAuthed(req) {
  const token = parseCookies(req).noct_admin;
  if (!token) return false;
  const exp = adminSessions.get(token);
  if (!exp || exp < Date.now()) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function checkLoginLimit(ip) {
  const now = Date.now();
  const arr = (loginFails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  loginFails.set(ip, arr);
  return arr.length < 5;
}

function recordLoginFail(ip) {
  const now = Date.now();
  const arr = (loginFails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  arr.push(now);
  loginFails.set(ip, arr);
}
const stmtUpsertAddress = db.prepare(`
  INSERT INTO addresses (email, domain, created_at, last_used_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(email) DO UPDATE SET last_used_at = excluded.last_used_at
`);
const stmtDeleteAddress = db.prepare(`DELETE FROM addresses WHERE email = ?`);
const stmtListAddresses = db.prepare(`
  SELECT a.email, a.domain, a.last_used_at, COUNT(e.id) AS count
  FROM addresses a
  LEFT JOIN emails e ON e.recipient = a.email
  GROUP BY a.email
  ORDER BY a.last_used_at DESC
`);

// In-memory RAM cache for address lists (0 SQLite queries on reads)
let publicAddressesCache = null;
let adminAddressesCache = null;
function invalidateAddressesCache() {
  publicAddressesCache = null;
  adminAddressesCache = null;
}
function getCachedPublicAddresses() {
  if (!publicAddressesCache) publicAddressesCache = stmtListAddresses.all();
  return publicAddressesCache;
}
function getCachedAdminAddresses() {
  if (!adminAddressesCache) adminAddressesCache = stmtAdminListAddresses.all();
  return adminAddressesCache;
}
const stmtPrune = db.prepare(`DELETE FROM emails WHERE received_at < ?`);
const stmtLatestAfter = db.prepare(`
  SELECT * FROM emails
  WHERE recipient = ? AND received_at > ?
  ORDER BY received_at DESC
  LIMIT 1
`);

function compactDb() {
  try {
    db.exec("VACUUM; PRAGMA wal_checkpoint(TRUNCATE);");
  } catch (err) {
    console.error("compactDb error:", err.message);
  }
}

function pruneOldEmails() {
  const { retention_hours } = getRuntimeSettings();
  if (!retention_hours || retention_hours <= 0) return 0;
  const cutoff = Date.now() - retention_hours * 3600 * 1000;
  try {
    const info = stmtPrune.run(cutoff);
    if (info?.changes > 0) {
      invalidateAddressesCache();
      compactDb();
    }
    return info?.changes || 0;
  } catch (err) {
    console.error("prune error:", err.message);
    return 0;
  }
}
setInterval(pruneOldEmails, 10 * 60 * 1000).unref();

// SSE clients: Map<email, Set<res>>
const sseClients = new Map();
// Long-poll waiters: Map<email, Set<(mail) => void>>
const waiters = new Map();

function addSseClient(email, res) {
  if (!sseClients.has(email)) sseClients.set(email, new Set());
  sseClients.get(email).add(res);
}
function removeSseClient(email, res) {
  const set = sseClients.get(email);
  if (!set) return;
  set.delete(res);
  if (set.size === 0) sseClients.delete(email);
}
function notifyMail(email, summary) {
  const clients = sseClients.get(email);
  if (clients) {
    const payload = `event: mail\ndata: ${JSON.stringify(summary)}\n\n`;
    for (const res of clients) {
      try { res.write(payload); } catch {}
    }
  }
  const wset = waiters.get(email);
  if (wset) {
    for (const fn of [...wset]) {
      try { fn(summary); } catch {}
    }
  }
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<style[\s\S]*$/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractOtp(subject, textBody, htmlBody) {
  const combined = `${subject || ''}\n${textBody || stripHtml(htmlBody)}`;
  // 1. Contextual match (near otp/code/verify/kode/pin)
  const ctxMatch = combined.match(/(?:otp|code|kode|verify|verification|verifikasi|pin|passcode|token)[^\n\r0-9]{0,30}\b([0-9]{4,8})\b/i);
  if (ctxMatch) return ctxMatch[1];
  // 2. Reverse contextual match ("123456 is your verification code")
  const revMatch = combined.match(/\b([0-9]{4,8})\b[^\n\r]{0,30}(?:is your|adalah kode|verification|verifikasi|otp|code|kode)/i);
  if (revMatch) return revMatch[1];
  // 3. Standalone 6-digit code
  const sixMatch = combined.match(/(?:^|\s)([0-9]{6})(?:\s|$|\.)/);
  if (sixMatch) return sixMatch[1];
  return '';
}

function extractLinks(textBody, htmlBody) {
  const urls = [];
  const hrefRegex = new RegExp("href=[\"'](https?://[^\"']+)[\"']", "gi");
  let m;
  while ((m = hrefRegex.exec(htmlBody || "")) !== null) urls.push(m[1]);
  const plainMatches = String(textBody || "").match(/https?:\/\/[^\s"'<>)]]+/gi) || [];
  urls.push(...plainMatches);
  const seen = new Set();
  const out = [];
  for (let url of urls) {
    url = url.replace(/[.,;!?]+$/, "").replace(/&amp;/g, "&");
    if (seen.has(url)) continue;
    if (/w3\.org|fonts\.googleapis\.com|fonts\.gstatic\.com|schema\.org|\/wf\/open\b/i.test(url)) continue;
    if (/\.(png|jpg|jpeg|gif|svg|css|js|ico|woff2?)(\?|$)/i.test(url)) continue;
    seen.add(url);
    out.push(url);
    if (out.length >= 10) break;
  }
  return out;
}

function normalizeEmail(raw) {
  if (!raw) return '';
  const m = String(raw).match(/<([^>]+)>/);
  return (m ? m[1] : String(raw)).trim().toLowerCase();
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function timingSafeEqualStr(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && pathname === '/healthz') {
      const { cnt } = stmtCount.get();
      return sendJson(res, 200, {
        ok: true,
        status: 'ok',
        domains: DOMAINS,
        emails_stored: cnt,
        retention_hours: RETENTION_HOURS,
        uptime_s: Math.floor((Date.now() - START_TIME) / 1000),
      });
    }

    if (req.method === 'GET' && pathname === '/api/addresses') {
      const all = getCachedPublicAddresses();
      const limitParam = Number(url.searchParams.get('limit') || 0);
      const rows = limitParam > 0 ? all.slice(0, limitParam) : all;
      return sendJson(res, 200, { ok: true, addresses: rows, total: all.length });
    }

    if (req.method === 'POST' && pathname === '/api/addresses') {
      const payload = await readJsonBody(req);
      const email = normalizeEmail(payload.email);
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Invalid email' });
      }
      const domain = email.split('@')[1];
      const now = Date.now();
      stmtUpsertAddress.run(email, domain, now, now);
      invalidateAddressesCache();
      return sendJson(res, 200, { ok: true, email });
    }

    if (req.method === 'DELETE' && pathname === '/api/addresses') {
      if (!isAdminAuthed(req)) {
        return sendJson(res, 403, { ok: false, error: 'Hanya admin yang dapat menghapus' });
      }
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Missing email parameter' });
      }
      stmtDeleteAddress.run(email);
      invalidateAddressesCache();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/domains') {
      return sendJson(res, 200, { domains: DOMAINS });
    }

    if (req.method === 'POST' && pathname === '/api/inbound') {
      const secret = req.headers['x-webhook-secret'] || '';
      if (!WEBHOOK_SECRET || !timingSafeEqualStr(secret, WEBHOOK_SECRET)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }
      const payload = await readJsonBody(req);
      let parsed = null;
      if (payload.raw) {
        parsed = await PostalMime.parse(payload.raw);
      }
      const recipient = normalizeEmail(payload.to);
      if (!recipient || !recipient.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Invalid recipient' });
      }
      const domain = recipient.split('@')[1];
      const sender = normalizeEmail(parsed?.from?.address || payload.from) || 'unknown@unknown';
      const senderDom = sender.split('@')[1] || '';
      const blockedSenders = parseCsvList(getRuntimeSettings().blocked_senders);
      if (blockedSenders.some((b) => sender === b || senderDom === b || senderDom.endsWith('.' + b))) {
        return sendJson(res, 200, { ok: true, blocked: true, reason: 'sender_blocked' });
      }
      const senderName = String(parsed?.from?.name || payload.fromName || '').slice(0, 200);
      const subject = String(parsed?.subject || payload.subject || '(No Subject)').slice(0, 500);
      const textBody = String(parsed?.text ?? payload.text ?? '');
      const htmlBody = String(parsed?.html ?? payload.html ?? '');
      const otp = extractOtp(subject, textBody, htmlBody);
      const links = extractLinks(textBody, htmlBody);
      const id = crypto.randomUUID();
      const receivedAt = Date.now();

      stmtUpsertAddress.run(recipient, domain, receivedAt, receivedAt);
      invalidateAddressesCache();
      stmtInsert.run(
        id,
        recipient,
        domain,
        sender,
        senderName,
        subject,
        textBody,
        htmlBody,
        otp,
        JSON.stringify(links),
        receivedAt
      );

      const summary = {
        id,
        recipient,
        domain,
        sender,
        sender_name: senderName,
        subject,
        otp,
        links,
        preview: (textBody || stripHtml(htmlBody)).slice(0, 180),
        received_at: receivedAt,
      };
      notifyMail(recipient, summary);
      console.log(`[INBOUND] ${sender} -> ${recipient} | "${subject}" ${otp ? `(OTP: ${otp})` : ''}`);
      return sendJson(res, 201, { ok: true, id, otp });
    }

    if (req.method === 'GET' && pathname === '/api/messages') {
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Missing email parameter' });
      }
      const rows = stmtListByRecipient.all(email).map((r) => ({
        id: r.id,
        recipient: r.recipient,
        domain: r.domain,
        sender: r.sender,
        sender_name: r.sender_name,
        subject: r.subject,
        otp: r.otp,
        received_at: r.received_at,
        preview: (r.text_preview && r.text_preview.trim()) ? r.text_preview.trim().slice(0, 180) : stripHtml(r.html_preview).slice(0, 180),
      }));
      return sendJson(res, 200, { ok: true, email, messages: rows });
    }

    if (req.method === 'DELETE' && pathname === '/api/messages') {
      if (!isAdminAuthed(req)) {
        return sendJson(res, 403, { ok: false, error: 'Hanya admin yang dapat menghapus' });
      }
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Missing email parameter' });
      }
      stmtDeleteByRecipient.run(email);
      invalidateAddressesCache();
      return sendJson(res, 200, { ok: true });
    }

    const msgMatch = pathname.match(/^\/api\/messages\/([a-f0-9-]+)$/i);
    if (msgMatch) {
      const id = msgMatch[1];
      if (req.method === 'GET') {
        const row = stmtGetById.get(id);
        if (!row) return sendJson(res, 404, { ok: false, error: 'Not found' });
        let links = [];
        try { links = JSON.parse(row.links_json || '[]'); } catch {}
        return sendJson(res, 200, {
          ok: true,
          message: { ...row, links },
        });
      }
      if (req.method === 'DELETE') {
        if (!isAdminAuthed(req)) {
          return sendJson(res, 403, { ok: false, error: 'Hanya admin yang dapat menghapus' });
        }
        stmtDeleteById.run(id);
        invalidateAddressesCache();
        return sendJson(res, 200, { ok: true });
      }
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Missing email parameter' });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      res.write(`: ${' '.repeat(2048)}\n\nevent: hello\ndata: ${JSON.stringify({ email })}\n\n`);
      addSseClient(email, res);
      const hb = setInterval(() => {
        try { res.write(': ping\n\n'); } catch {}
      }, 20000);
      req.on('close', () => {
        clearInterval(hb);
        removeSseClient(email, res);
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/wait') {
      const email = normalizeEmail(url.searchParams.get('email'));
      if (!email || !email.includes('@')) {
        return sendJson(res, 400, { ok: false, error: 'Missing email parameter' });
      }
      const after = Number(url.searchParams.get('after') || 0);
      const timeoutSec = Math.min(Math.max(Number(url.searchParams.get('timeout') || 20), 1), 25);
      const q = (url.searchParams.get('q') || '').trim().toLowerCase();

      const existing = stmtLatestAfter.get(email, after);
      if (existing) {
        const hay = `${existing.subject} ${existing.sender} ${existing.text_body}`.toLowerCase();
        if (!q || hay.includes(q)) {
          let links = [];
          try { links = JSON.parse(existing.links_json || '[]'); } catch {}
          return sendJson(res, 200, { found: true, otp: existing.otp, links, message: { ...existing, links } });
        }
      }

      if (!waiters.has(email)) waiters.set(email, new Set());
      const wset = waiters.get(email);
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        wset.delete(onMail);
        if (wset.size === 0) waiters.delete(email);
      };
      const onMail = (summary) => {
        if (summary.received_at <= after) return;
        if (q) {
          const hay = `${summary.subject} ${summary.sender} ${summary.preview}`.toLowerCase();
          if (!hay.includes(q)) return;
        }
        cleanup();
        const full = stmtGetById.get(summary.id);
        let links = summary.links || [];
        sendJson(res, 200, { found: true, otp: summary.otp, links, message: full ? { ...full, links } : summary });
      };
      const timer = setTimeout(() => {
        cleanup();
        sendJson(res, 200, { found: false });
      }, timeoutSec * 1000);
      wset.add(onMail);
      req.on('close', cleanup);
      return;
    }

    if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'admin.html'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
      });
      return res.end(html);
    }

    if (req.method === 'POST' && pathname === '/api/admin/login') {
      const ip = getClientIp(req);
      if (!checkLoginLimit(ip)) {
        return sendJson(res, 429, { ok: false, error: 'Terlalu banyak percobaan gagal. Coba lagi 15 menit lagi.' });
      }
      const payload = await readJsonBody(req);
      const pin = String(payload.pin || '');
      if (!DELETE_PIN || !timingSafeEqualStr(pin, DELETE_PIN)) {
        recordLoginFail(ip);
        return sendJson(res, 401, { ok: false, error: 'PIN Admin salah.' });
      }
      loginFails.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      adminSessions.set(token, Date.now() + SESSION_TTL_MS);
      const isHttps = req.headers['x-forwarded-proto'] === 'https';
      const cookie = `noct_admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': cookie,
        'Cache-Control': 'no-store',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (req.method === 'POST' && pathname === '/api/admin/logout') {
      const token = parseCookies(req).noct_admin;
      if (token) adminSessions.delete(token);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': 'noct_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0',
      });
      return res.end(JSON.stringify({ ok: true }));
    }

    if (pathname.startsWith('/api/admin/')) {
      if (!isAdminAuthed(req)) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }
      if (req.method === 'GET' && pathname === '/api/admin/stats') {
        const { cnt: total_emails } = stmtCount.get();
        const { cnt: total_addresses } = stmtAddrCount.get();
        const { cnt: emails_24h } = stmtEmails24h.get(Date.now() - 24 * 3600 * 1000);
        const { cnt: empty_addresses } = stmtEmptyAddrCount.get();
        const by_domain = stmtDomainStats.all();
        const top_senders = stmtTopSenders.all();
        const cfg = getRuntimeSettings();
        return sendJson(res, 200, {
          ok: true,
          total_emails,
          emails_24h,
          total_addresses,
          empty_addresses,
          active_sse: getActiveSseCount(),
          db_size_bytes: getDbSizeBytes(),
          domains: DOMAINS,
          by_domain,
          top_senders,
          hourly_24h: buildHourly24h(),
          retention_hours: cfg.retention_hours,
          uptime_s: Math.floor((Date.now() - START_TIME) / 1000),
        });
      }
      if (req.method === 'GET' && pathname === '/api/admin/settings') {
        return sendJson(res, 200, { ok: true, settings: getRuntimeSettings() });
      }
      if (req.method === 'PUT' && pathname === '/api/admin/settings') {
        const payload = await readJsonBody(req);
        const rh = Math.max(0, Math.min(8760, Math.floor(Number(payload.retention_hours || 0))));
        const bp = parseCsvList(payload.blocked_prefixes).join(',');
        const bs = parseCsvList(payload.blocked_senders).join(',');
        stmtSetSetting.run('retention_hours', String(rh));
        stmtSetSetting.run('blocked_prefixes', bp);
        stmtSetSetting.run('blocked_senders', bs);
        return sendJson(res, 200, { ok: true, settings: getRuntimeSettings() });
      }
      if (req.method === 'POST' && pathname === '/api/admin/prune') {
        const deleted = pruneOldEmails();
        compactDb();
        return sendJson(res, 200, { ok: true, deleted });
      }
      if (req.method === 'POST' && pathname === '/api/admin/cleanup-empty-addresses') {
        const info = stmtDeleteEmptyAddrs.run();
        invalidateAddressesCache();
        compactDb();
        return sendJson(res, 200, { ok: true, deleted: info?.changes || 0 });
      }
      if (req.method === 'GET' && pathname === '/api/admin/emails') {
        return sendJson(res, 200, { ok: true, emails: stmtAdminEmails.all() });
      }
      const adminDelEmail = pathname.match(new RegExp("^/api/admin/emails/([a-f0-9-]+)$", "i"));
      if (req.method === 'DELETE' && adminDelEmail) {
        stmtDeleteById.run(adminDelEmail[1]);
        invalidateAddressesCache();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'GET' && pathname === '/api/admin/addresses') {
        return sendJson(res, 200, { ok: true, addresses: getCachedAdminAddresses() });
      }
      if (req.method === 'POST' && pathname === '/api/admin/addresses/pin') {
        const payload = await readJsonBody(req);
        const email = normalizeEmail(payload.email);
        if (!email || !email.includes('@')) return sendJson(res, 400, { ok: false, error: 'Invalid email' });
        const pinned = payload.pinned ? 1 : 0;
        stmtSetAddressPinned.run(pinned, email);
        invalidateAddressesCache();
        return sendJson(res, 200, { ok: true, email, pinned: Boolean(pinned) });
      }
      if (req.method === 'DELETE' && pathname === '/api/admin/addresses') {
        const email = normalizeEmail(url.searchParams.get('email'));
        if (!email || !email.includes('@')) return sendJson(res, 400, { ok: false, error: 'Missing email' });
        const row = stmtIsAddressPinned.get(email);
        if (row && row.pinned) return sendJson(res, 400, { ok: false, error: 'Alamat sedang di-pin. Lepas pin terlebih dahulu.' });
        stmtDeleteAddress.run(email);
        invalidateAddressesCache();
        return sendJson(res, 200, { ok: true });
      }
      return sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    if (req.method === 'GET' && (pathname === '/favicon.png' || pathname === '/favicon.ico')) {
      const iconPath = path.join(PUBLIC_DIR, 'favicon.png');
      if (!fs.existsSync(iconPath)) return sendJson(res, 404, { ok: false, error: 'Not found' });
      const buf = fs.readFileSync(iconPath);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(buf);
    }

    if (req.method === 'GET' && pathname === '/bg.webp') {
      const imgPath = path.join(PUBLIC_DIR, 'bg.webp');
      if (!fs.existsSync(imgPath)) return sendJson(res, 404, { ok: false, error: 'Not found' });
      const buf = fs.readFileSync(imgPath);
      res.writeHead(200, {
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(buf);
    }

    if (req.method === 'GET' && pathname === '/bg.jpg') {
      const imgPath = path.join(PUBLIC_DIR, 'bg.jpg');
      if (!fs.existsSync(imgPath)) return sendJson(res, 404, { ok: false, error: 'Not found' });
      const buf = fs.readFileSync(imgPath);
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(buf);
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'X-Frame-Options': 'DENY',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
      });
      return res.end(html);
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('Request error:', err);
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message || 'Internal error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`TempMail listening on http://${HOST}:${PORT} | domains: ${DOMAINS.join(', ')}`);
});
