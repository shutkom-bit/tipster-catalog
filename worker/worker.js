// ════════════════════════════════════════════════════════════════
//  TIPSTER — Cloudflare Worker
//  GET  /rates   курс ПриватБанку (відкрито)
//  POST /notify  замовлення й заявки в Telegram (потрібен вхід)
//  POST /chat    AI-чат (потрібна підтверджена роль)
//
//  Settings → Variables and Secrets (тип Secret):
//    ANTHROPIC_API_KEY  ключ Claude API
//    TG_TOKEN           токен Telegram-бота
//    TG_CHAT_ID         куди надсилати замовлення
//  Необов'язково (тип Text):
//    MODEL              модель чату
//    ALLOWED_ORIGINS    дозволені сайти через кому
//
//  Секретів у цьому файлі немає і не має бути: репозиторій публічний.
// ════════════════════════════════════════════════════════════════

const PROJECT_ID = 'tipster-catalog';
const DEFAULT_ORIGINS = 'https://hub.tipster.ua';
const DEFAULT_MODEL = 'claude-opus-4-5-20251101';
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const RATES_URL = 'https://api.privatbank.ua/p24api/pubinfo?json&exchange&coursid=5';

const MAX_BODY = 300000;        // байт у запиті
const MAX_SYSTEM = 80000;       // символів інструкції з каталогом
const MAX_MESSAGES = 12;        // останніх повідомлень чату
const MAX_MESSAGE = 4000;       // символів в одному повідомленні
const MAX_NOTIFY = 20000;       // символів у замовленні
const CHAT_ROLES = ['client', 'partner', 'admin'];

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim());
    const cors = { 'Vary': 'Origin' };
    if (allowed.includes(origin)) {
      cors['Access-Control-Allow-Origin'] = origin;
      cors['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
      cors['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
      cors['Access-Control-Max-Age'] = '86400';
    }
    const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
      status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...extra },
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const { pathname } = new URL(request.url);
      if (request.method === 'GET' && pathname === '/rates') {
        return json(await getRates(), 200, { 'Cache-Control': 'public, max-age=300' });
      }
      if (request.method === 'POST' && (pathname === '/notify' || pathname === '/chat')) {
        if (!allowed.includes(origin)) throw new HttpError(403, 'origin_not_allowed');
        const { user, token } = await authenticate(request);
        const body = await readJson(request);
        return json(pathname === '/chat' ? await chat(body, user, token, env) : await notify(body, user, token, env));
      }
      throw new HttpError(404, 'not_found');
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error('unexpected:', e && e.stack || e);
      return json({ error: 'internal' }, 500);
    }
  },
};

// ── Курс валют ──────────────────────────────────────────────────
async function getRates() {
  const res = await fetch(RATES_URL, { cf: { cacheTtl: 600, cacheEverything: true } });
  if (!res.ok) throw new HttpError(502, 'rates_unavailable');
  const data = await res.json();
  if (!Array.isArray(data)) throw new HttpError(502, 'rates_unavailable');
  return data.filter(r => r.ccy === 'USD' || r.ccy === 'EUR');
}

// ── Telegram ────────────────────────────────────────────────────
async function notify(body, user, token, env) {
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text) throw new HttpError(400, 'empty_text');
  if (text.length > MAX_NOTIFY) throw new HttpError(413, 'text_too_long');
  if (!env.TG_TOKEN || !env.TG_CHAT_ID) throw new HttpError(500, 'telegram_not_configured');
  rateLimit('notify:' + user.uid, 15, 10 * 60);

  // Замовлення важливіше за перевірку: якщо роль не прочиталась, усе одно надсилаємо
  let role = 'не визначено';
  try { role = await getRole(user.uid, token); } catch (e) { console.warn('role:', e.message); }
  if (role === 'blocked') throw new HttpError(403, 'blocked');

  // Ці дані беруться з токена входу, підробити їх на сайті не можна
  const full = `${text}\n\n🔐 Вхід підтверджено: ${user.email || user.uid} (${role})`;
  for (const part of splitText(full, 3900)) {
    const res = await fetch(`https://api.telegram.org/bot${env.TG_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: env.TG_CHAT_ID, text: part }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      console.error('telegram:', res.status, data.description);
      throw new HttpError(502, 'telegram_failed');
    }
  }
  return { ok: true };
}

function splitText(text, limit) {
  const parts = [];
  let part = '';
  for (let line of text.split('\n')) {
    while (line.length > limit) {
      if (part) { parts.push(part); part = ''; }
      parts.push(line.slice(0, limit));
      line = line.slice(limit);
    }
    if (part.length + line.length + 1 > limit) { parts.push(part); part = ''; }
    part += (part ? '\n' : '') + line;
  }
  if (part.trim()) parts.push(part);
  return parts;
}

// ── AI-чат ──────────────────────────────────────────────────────
async function chat(body, user, token, env) {
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(500, 'chat_not_configured');
  const role = await getRole(user.uid, token);
  if (!CHAT_ROLES.includes(role)) throw new HttpError(403, 'role_not_confirmed');
  rateLimit('chat:' + user.uid, 30, 60 * 60);

  const system = typeof body.system === 'string' ? body.system : '';
  if (!system || system.length > MAX_SYSTEM) throw new HttpError(400, 'bad_system');
  let messages = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map(m => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE) }))
    .slice(-MAX_MESSAGES);
  while (messages.length && messages[0].role !== 'user') messages.shift();
  if (!messages.length || messages[messages.length - 1].role !== 'user') throw new HttpError(400, 'bad_messages');

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: env.MODEL || DEFAULT_MODEL,
      max_tokens: 2000,
      system: [
        { type: 'text', text: 'Ти відповідаєш лише на запитання про GPS-обладнання, тарифи, монтаж, Navixy та послуги TIPSTER. На інші теми ввічливо відмовляй одним реченням.' },
        // Каталог однаковий у всіх повідомленнях розмови, з кешем він коштує значно дешевше
        { type: 'text', text: system, cache_control: { type: 'ephemeral' } },
      ],
      messages,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    console.error('anthropic:', res.status, data.error && data.error.message);
    throw new HttpError(res.status === 429 || res.status === 529 ? 503 : 502, 'ai_unavailable');
  }
  console.log('usage:', JSON.stringify(data.usage));
  const reply = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('\n').trim();
  if (!reply) throw new HttpError(502, 'ai_empty');
  return { reply };
}

// ── Вхід і ролі ─────────────────────────────────────────────────
let jwksCache = { keys: [], expires: 0 };

async function getKey(kid) {
  if (Date.now() > jwksCache.expires || !jwksCache.keys.some(k => k.kid === kid)) {
    const res = await fetch(JWKS_URL);
    if (!res.ok) throw new HttpError(503, 'auth_unavailable');
    jwksCache = { keys: (await res.json()).keys || [], expires: Date.now() + 60 * 60 * 1000 };
  }
  const jwk = jwksCache.keys.find(k => k.kid === kid);
  if (!jwk) throw new HttpError(401, 'invalid_token');
  return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
}

function b64url(s) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(bin, c => c.charCodeAt(0));
}

async function authenticate(request) {
  const match = (request.headers.get('Authorization') || '').match(/^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/);
  if (!match) throw new HttpError(401, 'login_required');
  const [, h, p, s] = match;
  let header, claims, signature;
  try {
    header = JSON.parse(new TextDecoder().decode(b64url(h)));
    claims = JSON.parse(new TextDecoder().decode(b64url(p)));
    signature = b64url(s);
  } catch (e) { throw new HttpError(401, 'invalid_token'); }

  const now = Math.floor(Date.now() / 1000);
  if (header.alg !== 'RS256' || !header.kid
    || claims.aud !== PROJECT_ID
    || claims.iss !== 'https://securetoken.google.com/' + PROJECT_ID
    || typeof claims.sub !== 'string' || !claims.sub
    || !(claims.exp > now) || !(claims.iat <= now + 300)) throw new HttpError(401, 'invalid_token');
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', await getKey(header.kid), signature, new TextEncoder().encode(h + '.' + p));
  if (!ok) throw new HttpError(401, 'invalid_token');
  return { user: { uid: claims.sub, email: claims.email || '' }, token: `${h}.${p}.${s}` };
}

// Роль читаємо з Firestore від імені самого користувача
async function getRole(uid, token) {
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/users/${encodeURIComponent(uid)}`,
    { headers: { Authorization: 'Bearer ' + token } });
  if (res.status === 404) return 'pending';
  if (!res.ok) throw new HttpError(503, 'role_unavailable');
  const doc = await res.json();
  const role = doc.fields && doc.fields.role && doc.fields.role.stringValue;
  return (role || '').trim() || 'pending';
}

// ── Ліміти ──────────────────────────────────────────────────────
// Лічильник живе в пам'яті одного екземпляра Worker, тож це захист від
// випадкового зациклення, а не точна квота. Витрати на AI обмежує
// місячний ліміт у Claude Console.
const hits = new Map();
function rateLimit(key, max, seconds) {
  const now = Date.now();
  if (hits.size > 5000) hits.clear();
  const list = (hits.get(key) || []).filter(t => now - t < seconds * 1000);
  if (list.length >= max) throw new HttpError(429, 'too_many_requests');
  list.push(now);
  hits.set(key, list);
}

async function readJson(request) {
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw new HttpError(413, 'too_large');
  try {
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') return data;
  } catch (e) { /* нижче */ }
  throw new HttpError(400, 'bad_json');
}
