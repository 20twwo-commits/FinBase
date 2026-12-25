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
    console.log('✅ Neon подключена (fin_state)');
    return pool;
  } catch (e) {
    console.error('❌ Ошибка Neon:', e.message);
    return null;
  }
}
const dbReady = initDb();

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
function defaultPin() { return process.env.FIN_PIN || '1234'; }
function verifyPin(pin) {
  const expected = defaultPin();
  const a = Buffer.from(String(pin || ''));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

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

async function askGigaChat({ authKey, model, profile, accounts, monthly, query, knownPrices, mode }) {
  const token = await getToken(authKey);
  const accList = (accounts || []);
  const totalSaved = accList.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const accText = accList.map((e, idx) => {
    const rateStr = e.rate ? `, ставка ${e.rate}% годовых` : '';
    const termStr = e.termMonths ? `, срок ${e.termMonths} мес.` : '';
    const endStr = e.endDate ? `, до ${e.endDate}` : '';
    return `${idx+1}. ${e.name}: ${e.amount} ₽${rateStr}${termStr}${endStr}${e.note ? ` (${e.note})` : ''}`;
  }).join('\n') || '- пока пусто';

  const income = Number(monthly?.income) || 0;
  const living = Number(monthly?.livingBudget) || Number(profile?.livingBudget) || 0;
  const expenses = Array.isArray(monthly?.expenses) ? monthly.expenses : [];
  const expensesTotal = expenses.reduce((s, x) => s + (Number(x.amount) || 0), 0);
  const investedTotal = Number(monthly?.investedTotal) || 0;
  const baseRemainder = income - living;
  const freeRemainder = baseRemainder - expensesTotal - investedTotal;

  const pricesText = (knownPrices || []).slice(0, 20).map(p =>
    `- ${p.name}: ${p.price} ₽ (${p.source || 'вручную'})`
  ).join('\n') || '- нет сохранённых ориентиров';

  const prompt = `Ты — персональный финансовый и технический помощник. Отвечай по-русски, трезво, без выдуманных цен там, где их не просят, с практическими сценариями.

Профиль:
- Город: ${profile?.city || 'Курган'}
- Инвестиции: ${profile?.investLevel || 'новичок'} (для новичка — только простые инструменты, без риска и обещаний доходности)
- ПК/железо: ${profile?.pcLevel || 'продвинутый'}

Месяц ${monthly?.month || ''} (модель «вводные данные → остаток»):
- Пришло (вводное, доход): ${income} ₽
- На жизнь (вводное, базовый бюджет): ${living} ₽
- Базовый остаток (Пришло − На жизнь): ${baseRemainder} ₽
- Траты за месяц: ${expensesTotal} ₽ (${expenses.map(e=>e.name+':'+e.amount).join(', ') || 'нет'})
- Вложено/отложено за месяц: ${investedTotal} ₽
- Свободный остаток (Пришло − На жизнь − Траты − Вложено): ${freeRemainder} ₽

Всего отложено в счетах: ${totalSaved} ₽
Счета и копилки:
${accText}

Ориентиры цен:
${pricesText}

Режим: ${mode || 'auto'}
Запрос пользователя: «${query}»

Задачи:
1. Если пользователь задаёт/меняет вводные «Пришло» или «На жизнь» (например: «живу на 40000», «поставь на жизнь 40к», «пришло на жизнь 40000», «измени пришло на 48000», «доход за месяц 48к»):
   - верни monthlyAction: { "income": number|null, "livingBudget": number|null }.
   - «на жизнь / живу на / бюджет на жизнь» — это livingBudget.
   - «пришло / доход / приход» (без «на жизнь») — это income.
2. Если пользователь сообщает о НОВОМ ПОСТУПЛЕНИИ (например: «сегодня получил 200 рублей с ремонта», «заработал 5000», «пришло 3000»):
   - верни incomeAction: { amount: число, source: "ремонт/подработка/...", note: "..." }.
3. Если пользователь сообщает о ТРАТЕ/ПОКУПКЕ (например: «купил энергетик», «потратил 150 на кофе», «заплатил за такси 300»):
   - верни expenseAction: { name: "энергетик", amount: число, estimated: boolean }.
   - Если сумма НЕ указана явно — оцени типичную цену в рублях для его города/ситуации и поставь estimated: true.
4. Если пользователь просит СОЗДАТЬ/ПОЛОЖИТЬ/ВЛОЖИТЬ/УБРАТЬ/ИЗМЕНИТЬ счёт или вклад:
   - верни accountAction: { action: "create"|"deposit"|"update"|"delete"|"withdraw", targetName, name, amount, rate, termMonths, note }.
5. Если вопрос про распределение дохода или покупку (оперативка и т.п.) — дай allocation / buyNow / saveUp / invest.
6. Если данных мало — followUp.
7. Никаких обещаний доходности и индивидуальных инвестиционных рекомендаций как факта.

Верни СТРОГО JSON без markdown:
{
  "summary": "краткий вывод",
  "monthlyAction": { "income": number|null, "livingBudget": number|null } | null,
  "incomeAction": { "amount": number, "source": string, "note": string } | null,
  "expenseAction": { "name": string, "amount": number, "estimated": boolean } | null,
  "accountAction": {
    "action": "create"|"deposit"|"update"|"delete"|"withdraw",
    "targetName": string,
    "name": string,
    "amount": number,
    "rate": number,
    "termMonths": number|null,
    "note": string
  } | null,
  "allocation": { "title": string, "income": number, "livingBudget": number, "surplus": number, "text": string, "recommended": [{"name":string,"amount":number,"percent":number,"reason":string}], "tips": [string] } | null,
  "buyNow": { "title": string, "text": string, "avito": string, "new": string, "checklist": [string] } | null,
  "saveUp": { "title": string, "text": string, "months": string } | null,
  "invest": { "title": string, "options": [{"name":string,"pros":string,"cons":string}], "warning": string } | null,
  "followUp": string,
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
        temperature: 0.15,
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

  if (urlPath.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }

  if (req.method === 'GET' && urlPath === '/api/config') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      hasDb: !!process.env.DATABASE_URL,
      hasEnvKey: !!process.env.GIGACHAT_AUTH_KEY
    }));
    return;
  }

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

  if (req.method === 'GET' && urlPath === '/api/state') {
    try {
      if (!parseCookies(req).fin_sid) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Не авторизован' }));
        return;
      }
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
      if (!parseCookies(req).fin_sid) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Не авторизован' }));
        return;
      }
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

  if (req.method === 'POST' && urlPath === '/api/advice') {
    try {
      if (!parseCookies(req).fin_sid) {
        res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Не авторизован' }));
        return;
      }
      const data = await readJson(req);
      const authKey = process.env.GIGACHAT_AUTH_KEY || data.authKey;
      if (!authKey) throw new Error('Не задан GIGACHAT_AUTH_KEY в Layero');
      const model = process.env.GIGACHAT_MODEL || 'GigaChat-2-Max';
      const advice = await askGigaChat({
        authKey,
        model,
        profile: data.profile || {},
        accounts: data.accounts || [],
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
