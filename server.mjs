import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const { Pool } = pg;
const PORT = process.env.PORT || 3000;
const ROOT = process.cwd();
const OAUTH_URL = 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth';
const BASES = ['https://api.giga.chat/v1', 'https://gigachat.devices.sberbank.ru/api/v1'];

let tokenCache = { token: '', exp: 0 };
let db = null;

/* ================= DB ================= */
async function initDb() {
  const url = (process.env.DATABASE_URL || '').trim();
  if (!url) {
    console.error('❌ DATABASE_URL не задан');
    return null;
  }
  try {
    const pool = new Pool({
      connectionString: url,
      ssl: { rejectUnauthorized: false },
      max: 5
    });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fin_state (
        user_id TEXT PRIMARY KEY,
        state JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    console.log('✅ Neon подключена (таблица fin_state готова)');
    return pool;
  } catch (e) {
    console.error('❌ Ошибка Neon:', e.message);
    return null;
  }
}
const dbReady = initDb();

/* ================= HELPERS ================= */
async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  if (!body) return {};
  return JSON.parse(body);
}
function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function setCookie(res, name, value, maxAge = 2592000) {
  res.setHeader('Set-Cookie', `${name}=${encodeURIComponent(value)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}`);
}
function clearCookie(res, name) {
  res.setHeader('Set-Cookie', `${name}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0`);
}
function defaultPin() {
  return process.env.FIN_PIN || '1234';
}
function verifyPin(pin) {
  const expected = defaultPin();
  const a = Buffer.from(String(pin || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* ================= GIGACHAT ================= */
async function getToken(authKey) {
  if (tokenCache.token && Date.now() < tokenCache.exp - 60000) return tokenCache.token;
  const res = await fetch(OAUTH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Accept': 'application/json',
      'RqUID': crypto.randomUUID(),
      'Authorization': 'Basic ' + authKey.trim()
    },
    body: 'scope=GIGACHAT_API_PERS'
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`OAuth ${res.status}: ${text.slice(0, 300)}`);
  const data = JSON.parse(text);
  tokenCache = {
    token: data.access_token,
    exp: data.expires_at || (Date.now() + 25 * 60000)
  };
  return tokenCache.token;
}

async function apiFetch(pathname, token, options = {}) {
  let lastErr;
  for (const base of BASES) {
    try {
      const res = await fetch(base + pathname, {
        ...options,
        headers: { ...(options.headers || {}), Authorization: 'Bearer ' + token }
      });
      if (res.status === 404) { lastErr = new Error('404 on ' + base); continue; }
      return res;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
}

async function askGigaChat({ authKey, model, profile, envelopes, monthly, query, knownPrices, mode }) {
  const token = await getToken(authKey);
  const envList = (envelopes || []);
  const totalSaved = envList.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const envText = envList.map(e =>
    `- ${e.name}: ${e.amount} ₽${e.goal ? ` (цель: ${e.goal} ₽)` : ''}${e.note ? ` — ${e.note}` : ''}`
  ).join('\n') || '- пока пусто';

  const income = Number(monthly?.income) || 0;
  const living = Number(monthly?.livingBudget) || Number(profile?.livingBudget) || 0;
  const surplusCalc = income - living;
  const allocated = Number(monthly?.allocated) || 0;
  const remainingSurplus = surplusCalc > 0 ? Math.max(0, surplusCalc - allocated) : 0;

  const pricesText = (knownPrices || []).slice(0, 20).map(p =>
    `- ${p.name}: ${p.price} ₽ (${p.source || 'вручную'})`
  ).join('\n') || '- нет сохранённых ориентиров';

  const prompt = `Ты — персональный финансовый и технический помощник. Отвечай по-русски, трезво, без выдуманных цен, с практическими сценариями.

Профиль пользователя:
- Город: ${profile?.city || 'Курган'}
- Знания в инвестициях: ${profile?.investLevel || 'новичок'} (для новичка — только простые и понятные инструменты, без риска и без обещаний доходности)
- Знания в компьютерах/железе: ${profile?.pcLevel || 'продвинутый'}

Текущий месяц:
- Месяц: ${monthly?.month || ''}
- Пришло (доход): ${income} ₽
- На жизнь (базовые расходы): ${living} ₽
- Расчётный остаток (пришло − на жизнь): ${surplusCalc} ₽
- Уже отложено из остатка: ${allocated} ₽
- Свободный остаток к распределению: ${remainingSurplus} ₽

Всего отложено в копилках: ${totalSaved} ₽
Копилки:
${envText}

Сохранённые ориентиры по ценам:
${pricesText}

Режим запроса: ${mode || 'auto'}
Запрос пользователя:
«${query}»

Задачи:
1. Если вопрос про распределение денег/месяца (например: «пришло 48к, на жизнь 40к, сколько отложить» или mode="allocate"):
   - посчитай income, livingBudget, surplus (income - livingBudget).
   - если в самом запросе указаны новые суммы «пришло/на жизнь» — используй их в расчёте и укажи в allocation.
   - предложи разумное распределение остатка (для новичка в инвестициях: приоритет подушке безопасности, целям, только потом простые инструменты вроде накопительного счёта/вклада/ОФЗ/фонда денежного рынка; без гарантий доходности).
   - сумма recommended должна примерно равняться surplus (если surplus <= 0 — объясни, что откладывать нечего, и дай рекомендации по сокращению расходов).
2. Если вопрос про покупку (например, оперативка, SSD, техника):
   - дай buyNow с разбором Авито (в городе пользователя) vs новое, что проверить б/у.
   - дай saveUp (сколько копить при текущих накоплениях).
   - дай invest с безопасными вариантами для новичка.
3. Если данных мало — задай 1–2 коротких вопроса в followUp.
4. Никаких персональных инвестиционных рекомендаций как факта и обещаний доходности.

Верни СТРОГО JSON без markdown:
{
  "summary": "краткий вывод 1-2 предложения",
  "allocation": {
    "title": "Распределение дохода",
    "income": number,
    "livingBudget": number,
    "surplus": number,
    "text": "краткое объяснение",
    "recommended": [
      {"name": "Подушка безопасности", "amount": number, "percent": number, "reason": "почему"}
    ],
    "tips": ["совет 1", "совет 2"]
  } | null,
  "buyNow": {
    "title": "Купить сейчас",
    "text": "разбор",
    "avito": "что смотреть на Авито в Кургане",
    "new": "что смотреть из нового",
    "checklist": ["пункт 1"]
  } | null,
  "saveUp": {
    "title": "Отложить / накопить",
    "text": "сколько и за какой срок",
    "months": "примерно N месяцев"
  } | null,
  "invest": {
    "title": "Куда безопасно разместить (новичку)",
    "options": [{"name": "Накопительный счёт", "pros": "...", "cons": "..."}],
    "warning": "риски и ликвидность"
  } | null,
  "followUp": "уточняющий вопрос или пустая строка",
  "disclaimer": "Это информационная помощь, не индивидуальная инвестиционная рекомендация."
}`;

  const models = [...new Set([model, 'GigaChat-2-Max', 'GigaChat-2', 'GigaChat-2-Pro', 'GigaChat-Max', 'GigaChat'].filter(Boolean))];
  let lastErr = '';

  for (const m of models) {
    const chatRes = await apiFetch('/chat/completions', token, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: m,
        temperature: 0.25,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    const chatText = await chatRes.text();
    if (!chatRes.ok) {
      lastErr = `${m}: ${chatRes.status} ${chatText.slice(0, 180)}`;
      continue;
    }
    let chat;
    try { chat = JSON.parse(chatText); } catch { lastErr = 'bad json'; continue; }
    const answer = chat.choices?.[0]?.message?.content || '';
    if (!answer) { lastErr = `${m}: empty answer`; continue; }

    const cleaned = String(answer).replace(/```json/gi, '').replace(/```/g, '').trim();
    try { return JSON.parse(cleaned); }
    catch {
      const mm = cleaned.match(/\{[\s\S]*\}/);
      if (mm) {
        try { return JSON.parse(mm[0]); } catch {}
      }
      return { summary: cleaned, disclaimer: 'Это информационная помощь, не индивидуальная инвестиционная рекомендация.' };
    }
  }
  throw new Error('GigaChat не смог ответить: ' + lastErr);
}

/* ================= SERVER ================= */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg'
};

const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  const urlPath = req.url.split('?')[0];

  /* CONFIG */
  if (req.method === 'GET' && urlPath === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      hasDb: !!process.env.DATABASE_URL,
      hasEnvKey: !!process.env.GIGACHAT_AUTH_KEY
    }));
    return;
  }

  /* AUTH PIN */
  if (req.method === 'POST' && urlPath === '/api/auth/login') {
    try {
      const { pin } = await readJson(req);
      if (!verifyPin(pin)) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Неверный PIN' }));
        return;
      }
      const sid = crypto.randomBytes(24).toString('hex');
      setCookie(res, 'fin_sid', sid);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, sid }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/auth/logout') {
    clearCookie(res, 'fin_sid');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  /* STATE */
  if (req.method === 'GET' && urlPath === '/api/state') {
    try {
      const pool = await dbReady;
      if (!pool) throw new Error('БД недоступна');
      const { rows } = await pool.query('SELECT state FROM fin_state WHERE user_id=$1', ['owner']);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ state: rows[0]?.state || null }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (req.method === 'PUT' && urlPath === '/api/state') {
    try {
      const pool = await dbReady;
      if (!pool) throw new Error('БД недоступна');
      const { state } = await readJson(req);
      await pool.query(
        `INSERT INTO fin_state (user_id, state, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (user_id) DO UPDATE SET state=$2, updated_at=NOW()`,
        ['owner', JSON.stringify(state || {})]
      );
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  /* ADVICE */
  if (req.method === 'POST' && urlPath === '/api/advice') {
    try {
      const data = await readJson(req);
      const authKey = process.env.GIGACHAT_AUTH_KEY || data.authKey;
      if (!authKey) throw new Error('Не задан GIGACHAT_AUTH_KEY в Layero');
      const model = process.env.GIGACHAT_MODEL || 'GigaChat-2-Max';
      const advice = await askGigaChat({
        authKey,
        model,
        profile: data.profile || {},
        envelopes: data.envelopes || [],
        monthly: data.monthly || {},
        query: data.query || '',
        knownPrices: data.knownPrices || [],
        mode: data.mode || 'auto'
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ advice }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  /* STATIC */
  let filePath = path.join(ROOT, decodeURIComponent(urlPath));
  if (filePath.endsWith(path.sep) || urlPath === '/') filePath = path.join(ROOT, 'index.html');
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ FinPulse запущен на порту ${PORT}`);
});