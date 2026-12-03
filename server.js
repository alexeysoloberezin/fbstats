// FB DevStats — локальный дашборд BM + рекламные аккаунты + спенд.
// Без зависимостей, нужен Node 18+. Запуск: node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
// Секреты (токен Meta, ключ Binom) в файлах не хранятся: браузер присылает их в заголовках каждого запроса.
const ctx = new AsyncLocalStorage();
const hsh = s => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 10);

// ---------- .env (необязательно) ----------
try {
  for (const l of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
} catch {}

const VER = process.env.FB_API_VERSION || 'v23.0';
const PORT = +process.env.PORT || 3000;
const HOST = process.env.HOST || '127.0.0.1'; // на VPS в Docker: 0.0.0.0, снаружи доступ только через Caddy
const DATA_DIR = process.env.DATA_DIR || __dirname; // где лежат .batches.json и .binom-map.json
const G = (process.env.FB_GRAPH_BASE || 'https://graph.facebook.com') + '/' + VER;
const TOKEN_FILE = path.join(__dirname, '.token.json');

// Защита от частых запросов
const CACHE_TTL = 5 * 60 * 1000;       // свежие данные не перезапрашиваем 5 минут
const FORCE_MIN = 60 * 1000;           // ручное «Обновить» не чаще раза в минуту на период
const BM_CONC = +process.env.BM_CONC || 4; // сколько BM грузим одновременно
const RATE_PAUSE_DEFAULT = 10 * 60 * 1000; // пауза после лимита Meta, если Meta не назвала срок

// ---------- хранение токена ----------
function loadToken() {
  const c = ctx.getStore(); const t = c && c.fbToken;
  return t ? { token: t, source: 'browser' } : null;
}
// Остатки старой версии (токен в файлах): отдаём один раз браузеру, после его подтверждения удаляем
function legacyRead() {
  const out = {};
  try { const t = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8')).token; if (t) out.token = t; } catch {}
  if (!out.token && process.env.FB_TOKEN && !/^вставьте/i.test(process.env.FB_TOKEN) && process.env.FB_TOKEN.length > 20) out.token = process.env.FB_TOKEN;
  try { const b = JSON.parse(fs.readFileSync(BINOM_FILE, 'utf8')); if (b && b.url && b.key) out.binom = { url: b.url, key: b.key, currency: b.currency || 'USD', tokenIdx: b.tokenIdx || 15 }; } catch {}
  return out;
}
function legacyClear(what) {
  if (what.token) {
    try { fs.unlinkSync(TOKEN_FILE); } catch {}
    try {
      const f = path.join(__dirname, '.env'), txt = fs.readFileSync(f, 'utf8');
      const nt = txt.split(/\r?\n/).filter(l => !/^\s*FB_TOKEN\s*=/.test(l)).join('\n');
      if (nt !== txt) fs.writeFileSync(f, nt);
    } catch {}
    delete process.env.FB_TOKEN;
  }
  if (what.binom) { try { fs.unlinkSync(BINOM_FILE); } catch {} }
}
const mask = t => t ? t.slice(0, 4) + '…' + t.slice(-4) : '';

// ---------- ошибки Meta ----------
const RATE = new Set([4, 17, 32, 613, 80000, 80001, 80004]);
class GraphError extends Error {
  constructor(m, code, extra = {}) { super(m); this.code = code; Object.assign(this, extra); }
}
function waitFromHeaders(h) {
  try {
    const raw = h.get('x-business-use-case-usage');
    if (!raw) return 0;
    let max = 0;
    for (const arr of Object.values(JSON.parse(raw)))
      for (const u of arr) max = Math.max(max, +u.estimated_time_to_regain_access || 0);
    return max; // минуты
  } catch { return 0; }
}
// Превращает ошибку в понятное описание для интерфейса
function describe(e) {
  const c = e.code, s = e.sub;
  let title = 'Ошибка Meta API', hint = 'Попробуйте повторить позже. Если повторяется, откройте «Подробнее» и найдите код ошибки в документации Meta.';
  if (c === 'network') { title = 'Нет связи с Meta'; hint = 'Проверьте интернет и повторите.'; }
  else if (c === 'blocked') { title = 'Пауза из-за лимита Meta'; hint = 'Запросы временно не отправляются, чтобы не продлевать ожидание.'; }
  else if (c === 190) { title = 'Токен недействителен'; hint = 'Токен истёк или отозван. Получите новый (ads_read + business_management) и вставьте его через плашку «Токен».'; }
  else if (RATE.has(c)) {
    title = 'Meta ограничила частоту запросов';
    hint = 'Подождите' + (e.wait ? ` около ${e.wait} мин` : ' 10–15 минут') + ' и не обновляйте чаще. Повторные запросы продлевают ожидание.';
  }
  else if ([10, 200, 283, 294].includes(c)) { title = 'Не хватает прав'; hint = 'Токен без нужных прав или нет доступа к этому BM/аккаунту. Получите токен заново с ads_read и business_management и проверьте роль в Business Settings.'; }
  else if (c === 100) { title = 'Meta не приняла запрос'; hint = 'Возможно, поле не поддерживается этой версией API. Попробуйте изменить FB_API_VERSION в файле .env.'; }
  else if ([1, 2].includes(c) || e.transient) { title = 'Временная ошибка Meta'; hint = 'Сбой на стороне Meta. Повторите через минуту.'; }
  else if (c === 368) { title = 'Действие временно заблокировано'; hint = 'Meta ограничила аккаунт за нарушение правил. Смотрите Account Quality в Business Settings.'; }
  else if (c === 3979) { title = 'Превышено число аккаунтов в BM'; hint = 'Business Manager достиг допустимого числа рекламных аккаунтов.'; }
  return { code: c, sub: s || null, trace: e.trace || null, title, hint, text: e.message };
}
function mapErr(e) { return e instanceof GraphError ? e : new GraphError(e.message || 'Ошибка', 'network'); }

// ---------- Graph API ----------
let blockedUntil = 0; // пауза после лимита Meta
async function graph(url) {
  if (Date.now() < blockedUntil) throw new GraphError('Пауза до ' + new Date(blockedUntil).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' }), 'blocked');
  let r;
  try { r = await fetch(url); } catch { throw new GraphError('Не удалось подключиться к Meta (graph.facebook.com).', 'network'); }
  const j = await r.json().catch(() => ({}));
  if (j.error) {
    const e = j.error;
    const err = new GraphError(e.message || 'Ошибка', e.code, { sub: e.error_subcode, trace: e.fbtrace_id, transient: !!e.is_transient, wait: waitFromHeaders(r.headers) });
    if (RATE.has(err.code)) blockedUntil = Date.now() + (err.wait ? err.wait * 60000 : RATE_PAUSE_DEFAULT);
    throw err;
  }
  return j;
}
async function all(url) {
  const out = [];
  while (url) { const j = await graph(url); out.push(...(j.data || [])); url = j.paging && j.paging.next; }
  return out;
}
const qs = (token, o) => new URLSearchParams({ access_token: token, ...o }).toString();

async function tokenStatus(cur = loadToken()) {
  if (!cur) return { has: false };
  const s = { has: true, source: cur.source, masked: mask(cur.token) };
  try {
    const d = (await graph(`${G}/debug_token?` + qs(cur.token, { input_token: cur.token }))).data || {};
    s.valid = !!d.is_valid;
    s.expiresAt = d.expires_at || 0;              // 0 = бессрочный
    s.dataAccessExpiresAt = d.data_access_expires_at || 0;
    s.scopes = d.scopes || [];
    s.type = d.type;
    if (s.valid) { try { s.name = (await graph(`${G}/me?` + qs(cur.token, { fields: 'name' }))).name; } catch {} }
    else s.error = (d.error && d.error.message) || 'Токен недействителен';
  } catch (e) { s.valid = false; const d = describe(mapErr(e)); s.error = d.title + '. ' + d.hint; }
  return s;
}

// ---------- периоды ----------
const pad = n => String(n).padStart(2, '0');
const fmt = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const PERIODS = ['today', 'yesterday', '7d', '14d', '30d', 'month', 'lastmonth'];
const CUSTOM_RE = /^(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})$/;
// произвольный период «YYYY-MM-DD_YYYY-MM-DD»: проверяем даты, не дальше сегодня, не длиннее 366 дней
function parseCustom(p) {
  const m = CUSTOM_RE.exec(String(p || '')); if (!m) return null;
  const s = new Date(m[1] + 'T12:00:00'), e = new Date(m[2] + 'T12:00:00');
  if (isNaN(s) || isNaN(e) || fmt(s) !== m[1] || fmt(e) !== m[2] || s > e) return null;
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const ee = e > t ? t : e;
  if (s > ee || Math.round((ee - s) / 864e5) + 1 > 366) return null;
  return [s, ee];
}
const normPeriod = p => (PERIODS.includes(p) || parseCustom(p)) ? p : '7d';
function periodRanges(p) {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  let s, e;
  const cu = parseCustom(p);
  if (cu) [s, e] = cu;
  else if (p === 'today') s = e = t;
  else if (p === 'yesterday') s = e = addDays(t, -1);
  else if (/^\d+d$/.test(p)) { e = t; s = addDays(t, -(parseInt(p) - 1)); }
  else if (p === 'month') { e = t; s = new Date(t.getFullYear(), t.getMonth(), 1, 12); }
  else { s = new Date(t.getFullYear(), t.getMonth() - 1, 1, 12); e = new Date(t.getFullYear(), t.getMonth(), 0, 12); }
  const len = Math.round((e - s) / 864e5) + 1;
  const pe = addDays(s, -1), ps = addDays(s, -len);
  return { cur: { since: fmt(s), until: fmt(e) }, prev: { since: fmt(ps), until: fmt(pe) }, days: len };
}

// ---------- разбор инсайтов ----------
const pick = (arr, types) => {
  if (!Array.isArray(arr)) return 0;
  for (const t of types) { const a = arr.find(x => x.action_type === t); if (a) return +a.value || 0; }
  return 0;
};
const LEAD = ['lead', 'onsite_conversion.lead_grouped', 'offsite_conversion.fb_pixel_lead'];
const PURCH = ['purchase', 'omni_purchase', 'offsite_conversion.fb_pixel_purchase'];
const ZERO_DEC = new Set(['JPY', 'KRW', 'VND', 'CLP', 'ISK', 'PYG', 'UGX', 'XAF', 'XOF']);
const money = (v, cur) => (+v || 0) / (ZERO_DEC.has(cur) ? 1 : 100);

function accFields(range) {
  const tr = JSON.stringify(range);
  return 'account_id,name,account_status,disable_reason,currency,timezone_name,amount_spent,balance,spend_cap,' +
    `insights.time_range(${tr}).time_increment(1).limit(100){spend,impressions,clicks,inline_link_clicks,actions,action_values,date_start}`;
}
function shape(a, bm, rel) {
  const cur = a.currency;
  const days = ((a.insights && a.insights.data) || []).map(r => ({
    d: r.date_start, spend: +r.spend || 0, imp: +r.impressions || 0, clicks: +r.clicks || 0, lclicks: +r.inline_link_clicks || 0,
    leads: pick(r.actions, LEAD), purch: pick(r.actions, PURCH), rev: pick(r.action_values, PURCH),
  }));
  return {
    id: a.account_id, name: a.name, status: a.account_status, reason: a.disable_reason || 0,
    cur, tz: a.timezone_name, spent: money(a.amount_spent, cur), balance: money(a.balance, cur),
    cap: money(a.spend_cap, cur), bmId: bm ? bm.id : null, bmName: bm ? bm.name : 'Личные аккаунты', rel, days,
  };
}

// ---------- сбор данных ----------
const cache = new Map();   // period -> {t, data}
const lastFetch = new Map(); // period -> время последнего реального запроса к Meta
const clock = ms => new Date(ms).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit' });

async function getData(token, period, force) {
  const ck = hsh(token) + '|' + period;
  const hit = cache.get(ck);
  const age = hit ? Date.now() - hit.t : Infinity;
  if (hit && !force && age < CACHE_TTL) return { ...hit.data, fromCache: true };
  // слишком частое ручное обновление: отдаём то, что есть
  const since = Date.now() - (lastFetch.get(ck) || 0);
  if (hit && force && since < FORCE_MIN) return { ...hit.data, fromCache: true, throttled: true, retryIn: Math.ceil((FORCE_MIN - since) / 1000) };
  // пауза после лимита Meta
  if (Date.now() < blockedUntil) {
    if (hit) return { ...hit.data, fromCache: true, blocked: { until: blockedUntil, text: 'Meta ограничила запросы. Показаны сохранённые данные.' } };
    throw new GraphError('Пауза до ' + clock(blockedUntil), 'blocked');
  }

  lastFetch.set(ck, Date.now());
  const ranges = periodRanges(period);
  const f = accFields({ since: ranges.prev.since, until: ranges.cur.until });
  const bms = await all(`${G}/me/businesses?` + qs(token, { fields: 'id,name,verification_status', limit: 100 }));
  const seen = new Set(), accounts = [], businesses = [], errors = [];
  let stop = false;
  const t0 = Date.now();
  // BM обрабатываем параллельно (пул из BM_CONC), owned/client внутри BM тоже параллельно.
  // Результаты складываем по индексу, чтобы порядок BM остался прежним.
  const results = new Array(bms.length);
  let next = 0;
  const bmWorker = async () => {
    while (!stop && next < bms.length) {
      const i = next++, bm = bms[i];
      const parts = await Promise.all(['owned', 'client'].map(async rel => {
        try {
          return { rel, list: await all(`${G}/${bm.id}/${rel}_ad_accounts?` + qs(token, { fields: f, limit: 25 })) };
        } catch (e) {
          const err = mapErr(e);
          errors.push({ bm: bm.name, ...describe(err) });
          if (RATE.has(err.code) || err.code === 'blocked' || err.code === 190 || err.code === 'network') stop = true;
          return { rel, list: [] };
        }
      }));
      results[i] = { bm, parts };
    }
  };
  await Promise.all(Array.from({ length: BM_CONC }, bmWorker));
  for (const r of results) {
    if (!r) continue;
    const rows = [];
    for (const { rel, list } of r.parts)
      for (const a of list) if (!seen.has(a.account_id)) { seen.add(a.account_id); rows.push(shape(a, r.bm, rel)); }
    accounts.push(...rows);
    businesses.push({ id: r.bm.id, name: r.bm.name, verification: r.bm.verification_status || '', count: rows.length });
  }
  console.log(`[getData] ${period}: ${bms.length} BM, ${accounts.length} акк., ${Date.now() - t0} мс`);
  if (!stop) {
    try {
      const list = await all(`${G}/me/adaccounts?` + qs(token, { fields: f, limit: 25 }));
      const rows = list.filter(a => !seen.has(a.account_id)).map(a => shape(a, null, 'personal'));
      accounts.push(...rows);
      if (rows.length) businesses.push({ id: 'personal', name: 'Личные аккаунты', verification: '', count: rows.length });
    } catch (e) { errors.push({ bm: 'Личные аккаунты', ...describe(mapErr(e)) }); }
  }
  const data = { period, ranges, updated: new Date().toISOString(), businesses, accounts, errors };
  if (stop && hit) { // неполный ответ не затираем сохранённым
    return { ...hit.data, fromCache: true, errors, blocked: Date.now() < blockedUntil ? { until: blockedUntil, text: 'Meta ограничила запросы. Показаны сохранённые данные.' } : undefined };
  }
  if (!stop) cache.set(ck, { t: Date.now(), data });
  return data;
}

// ---------- Только выбранные аккаунты (пачка) ----------
// Без обхода всех BM: один запрос на аккаунт напрямую, с пулом из ACC_CONC параллельных запросов.
const ACC_CONC = +process.env.ACC_CONC || 5;
const accCache = new Map(); // token|period|id -> {t, a}
async function getAccounts(token, period, ids, force) {
  const ranges = periodRanges(period);
  const f = accFields({ since: ranges.prev.since, until: ranges.cur.until }) + ',business{id,name}';
  const ck = id => hsh(token) + '|' + period + '|' + id;
  const ageOf = id => { const h = accCache.get(ck(id)); return h ? Date.now() - h.t : Infinity; };
  if (force && ids.length && ids.every(id => ageOf(id) < FORCE_MIN)) {
    const left = Math.ceil((FORCE_MIN - Math.min(...ids.map(ageOf))) / 1000);
    return pack(ids.map(id => accCache.get(ck(id)).a), [], { fromCache: true, throttled: true, retryIn: left });
  }
  function pack(accounts, errors, extra) {
    const bm = new Map();
    for (const a of accounts) { const k = a.bmId || 'personal'; const e = bm.get(k) || { id: k, name: a.bmName, verification: '', count: 0 }; e.count++; bm.set(k, e); }
    return { period, ranges, updated: new Date().toISOString(), businesses: [...bm.values()], accounts, errors, ...extra };
  }
  const out = {}, errors = [];
  let stop = false, i = 0, fetched = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (!stop && i < ids.length) {
      const id = ids[i++], hit = accCache.get(ck(id));
      if (hit && !force && Date.now() - hit.t < CACHE_TTL) { out[id] = hit.a; continue; }
      try {
        const a = await graph(`${G}/act_${id}?` + qs(token, { fields: f }));
        const bm = a.business ? { id: a.business.id, name: a.business.name } : null;
        const row = shape(a, bm, bm ? 'batch' : 'personal');
        accCache.set(ck(id), { t: Date.now(), a: row }); out[id] = row; fetched++;
      } catch (e) {
        const err = mapErr(e);
        errors.push({ bm: 'act_' + id, ...describe(err) });
        if (hit) out[id] = hit.a;
        if (RATE.has(err.code) || err.code === 'blocked' || err.code === 190 || err.code === 'network') stop = true;
      }
    }
  };
  await Promise.all(Array.from({ length: ACC_CONC }, worker));
  for (const id of ids) if (!out[id] && accCache.get(ck(id))) out[id] = accCache.get(ck(id)).a;
  console.log(`[getAccounts] ${period}: ${ids.length} акк., запросов ${fetched}, ${Date.now() - t0} мс`);
  const blocked = Date.now() < blockedUntil ? { until: blockedUntil, text: 'Meta ограничила запросы. Показаны сохранённые данные.' } : undefined;
  return pack(ids.map(id => out[id]).filter(Boolean), errors, { fromCache: fetched === 0, blocked });
}

async function getCampaigns(token, acc, period) {
  const r = periodRanges(period);
  const rows = await all(`${G}/act_${acc}/insights?` + qs(token, {
    level: 'campaign', limit: 100, sort: 'spend_descending',
    fields: 'campaign_id,campaign_name,spend,impressions,clicks,actions,action_values',
    time_range: JSON.stringify(r.cur),
  }));
  return rows.map(c => ({
    id: c.campaign_id, name: c.campaign_name, spend: +c.spend || 0, imp: +c.impressions || 0, clicks: +c.clicks || 0,
    leads: pick(c.actions, LEAD), purch: pick(c.actions, PURCH), rev: pick(c.action_values, PURCH),
  }));
}

// ---------- Экспорт спендов: аккаунты × (устройство / плейсмент / день) ----------
const EXP_BD = { none: '', device: 'impression_device', placement: 'publisher_platform,platform_position', device_placement: 'publisher_platform,platform_position,impression_device' };
const EXP_FIELDS = 'spend,impressions,clicks,inline_link_clicks,actions,action_values,date_start';
function expMinSince() { const t = new Date(); t.setHours(12, 0, 0, 0); t.setMonth(t.getMonth() - 37); t.setDate(t.getDate() + 2); return fmt(t); }
async function exportAccount(token, id, since, until, group, daily) {
  const p = { level: 'account', limit: 500, fields: EXP_FIELDS, time_range: JSON.stringify({ since, until }) };
  if (EXP_BD[group]) p.breakdowns = EXP_BD[group];
  if (daily) p.time_increment = '1';
  const rows = await all(`${G}/act_${id}/insights?` + qs(token, p));
  return rows.map(r => ({
    date: daily ? r.date_start : null, device: r.impression_device || null, pub: r.publisher_platform || null, pos: r.platform_position || null,
    spend: +r.spend || 0, imp: +r.impressions || 0, clicks: +r.clicks || 0, lclicks: +r.inline_link_clicks || 0,
    leads: pick(r.actions, LEAD), purch: pick(r.actions, PURCH), rev: pick(r.action_values, PURCH),
  }));
}
function demoExport(list, group, daily, since, until) {
  const devs = ['iphone', 'android_smartphone', 'ipad', 'desktop'], pls = [['facebook', 'feed'], ['instagram', 'story'], ['instagram', 'reels'], ['facebook', 'facebook_reels'], ['audience_network', 'an_classic']];
  const days = []; if (daily) for (let d = new Date(since + 'T12:00'); fmt(d) <= until && days.length < 60; d = addDays(d, 1)) days.push(fmt(d)); else days.push(null);
  const out = [];
  for (const a of list) for (const date of days) {
    const combos = group === 'device' ? devs.map(d => ({ device: d })) : group === 'placement' ? pls.map(([pub, pos]) => ({ pub, pos })) : group === 'device_placement' ? devs.flatMap(d => pls.map(([pub, pos]) => ({ device: d, pub, pos }))) : [{}];
    for (const c of combos) {
      const imp = Math.round(2000 + Math.random() * 20000), clicks = Math.round(imp * (0.01 + Math.random() * .03)), spend = +(clicks * (0.3 + Math.random() * .8)).toFixed(2);
      out.push({ id: a.id, name: a.name, cur: a.cur, bm: a.bm, date, device: c.device || null, pub: c.pub || null, pos: c.pos || null, spend, imp, clicks, lclicks: Math.round(clicks * .8), leads: Math.round(clicks * .05), purch: 0, rev: 0 });
    }
  }
  return out;
}
async function runExport(token, j) {
  const t = new Date(); t.setHours(12, 0, 0, 0);
  const ok = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '') && fmt(new Date(x + 'T12:00')) === x;
  if (!ok(j.since) || !ok(j.until)) throw new GraphError('Некорректные даты', 'bad');
  let since = j.since, until = j.until > fmt(t) ? fmt(t) : j.until;
  const min = expMinSince(); if (since < min) since = min;
  if (since > until) throw new GraphError('Дата «С» позже даты «По»', 'bad');
  const group = EXP_BD[j.group] !== undefined ? j.group : 'none', daily = !!j.daily;
  const span = Math.round((new Date(until + 'T12:00') - new Date(since + 'T12:00')) / 864e5) + 1;
  if (daily && span > 366) throw new GraphError('Разбивка по дням: максимум 366 дней. Уберите «по дням» или сократите период.', 'bad');
  const list = (Array.isArray(j.accounts) ? j.accounts : []).filter(a => a && /^\d+$/.test(String(a.id))).slice(0, 400)
    .map(a => ({ id: String(a.id), name: String(a.name || '').slice(0, 120), cur: String(a.cur || '').slice(0, 3), bm: String(a.bm || '').slice(0, 120) }));
  if (!list.length) throw new GraphError('Нет аккаунтов для выгрузки', 'bad');
  const range = { since, until, clamped: since !== j.since || until !== j.until };
  if (j.demo) return { demo: true, range, rows: demoExport(list, group, daily, since, until), errors: [] };
  const rows = [], errors = []; let i = 0, stop = false;
  const worker = async () => {
    while (!stop && i < list.length) {
      const a = list[i++];
      try { for (const r of await exportAccount(token, a.id, since, until, group, daily)) rows.push({ id: a.id, name: a.name, cur: a.cur, bm: a.bm, ...r }); }
      catch (e) {
        const err = mapErr(e); errors.push({ id: a.id, name: a.name, ...describe(err) });
        if (RATE.has(err.code) || err.code === 'blocked' || err.code === 190 || err.code === 'network') stop = true;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { range, rows, errors, partial: stop, total: list.length, done: Math.min(i, list.length) };
}

// ---------- Кампании / группы / объявления: включено ли и как идёт доставка ----------
const LIVE_ST = JSON.stringify(['ACTIVE', 'PAUSED', 'CAMPAIGN_PAUSED', 'ADSET_PAUSED', 'DISAPPROVED', 'WITH_ISSUES', 'PENDING_REVIEW', 'IN_PROCESS', 'PENDING_BILLING_INFO']);
const liveCache = new Map(); // acc -> {t, data}
const LIVE_TTL = 3 * 60 * 1000, LIVE_FORCE_MIN = 30 * 1000;
async function liveAccount(token, acc, cur) {
  const base = { limit: 200, effective_status: LIVE_ST };
  const cs = await all(`${G}/act_${acc}/campaigns?` + qs(token, { ...base, fields: 'id,name,status,effective_status,objective,daily_budget,lifetime_budget,start_time,stop_time' }));
  const as = cs.length ? await all(`${G}/act_${acc}/adsets?` + qs(token, { ...base, fields: 'id,name,campaign_id,status,effective_status,daily_budget,lifetime_budget,end_time' })) : [];
  const ad = as.length ? await all(`${G}/act_${acc}/ads?` + qs(token, { ...base, fields: 'id,name,adset_id,status,effective_status' })) : [];
  const bud = x => ({ daily: +x.daily_budget > 0 ? money(x.daily_budget, cur) : null, lifetime: +x.lifetime_budget > 0 ? money(x.lifetime_budget, cur) : null });
  const adsBy = {}; ad.forEach(a => (adsBy[a.adset_id] = adsBy[a.adset_id] || []).push({ id: a.id, name: a.name, status: a.status, eff: a.effective_status }));
  const asBy = {}; as.forEach(s => (asBy[s.campaign_id] = asBy[s.campaign_id] || []).push({ id: s.id, name: s.name, status: s.status, eff: s.effective_status, ...bud(s), ads: adsBy[s.id] || [] }));
  return cs.map(c => ({ id: c.id, name: c.name, status: c.status, eff: c.effective_status, objective: c.objective || '', ...bud(c), adsets: asBy[c.id] || [] }));
}
async function getLive(token, items, force) {
  const tk = hsh(token) + '|';
  const out = {}, todo = [];
  let throttled = false;
  for (const it of items) {
    const hit = liveCache.get(tk + it.id);
    const age = hit ? Date.now() - hit.t : Infinity;
    if (hit && (force ? age < LIVE_FORCE_MIN : age < LIVE_TTL)) { out[it.id] = hit.data; if (force) throttled = true; }
    else todo.push(it);
  }
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const it = todo[i++];
      if (Date.now() < blockedUntil) { const h = liveCache.get(tk + it.id); out[it.id] = h ? { ...h.data, stale: true } : { error: 'Пауза после лимита Meta до ' + clock(blockedUntil) }; continue; }
      try { const campaigns = await liveAccount(token, it.id, it.cur); const data = { campaigns, t: Date.now() }; liveCache.set(tk + it.id, { t: Date.now(), data }); out[it.id] = data; }
      catch (e) { const info = describe(mapErr(e)); const h = liveCache.get(tk + it.id); out[it.id] = h ? { ...h.data, stale: true, error: info.title } : { error: info.title + (info.hint ? '. ' + info.hint : '') }; }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  return { updated: new Date().toISOString(), accounts: out, throttled, blocked: Date.now() < blockedUntil ? blockedUntil : undefined };
}
function demoLive(items) {
  const eff = ['ACTIVE', 'PAUSED', 'WITH_ISSUES', 'ADSET_PAUSED', 'DISAPPROVED'];
  const accounts = {};
  items.forEach((it, n) => {
    const campaigns = [];
    for (let c = 0; c < 3 + (n % 3); c++) {
      const on = (c + n) % 3 !== 2, adsets = [];
      for (let s = 0; s < 2; s++) {
        const son = on && (s + c) % 2 === 0;
        adsets.push({ id: `s${n}${c}${s}`, name: `Adset ${s + 1}`, status: son ? 'ACTIVE' : 'PAUSED', eff: son ? 'ACTIVE' : (on ? 'PAUSED' : 'CAMPAIGN_PAUSED'), daily: 15 + s * 5, lifetime: null,
          ads: [0, 1].map(a => ({ id: `a${n}${c}${s}${a}`, name: `Ad ${a + 1}`, status: a === 1 && s === 0 ? 'PAUSED' : 'ACTIVE', eff: !son ? (on ? 'ADSET_PAUSED' : 'CAMPAIGN_PAUSED') : (a === 1 && s === 0 ? 'PAUSED' : eff[(n + c) % 5 === 3 ? 4 : 0]) })) });
      }
      campaigns.push({ id: `c${n}${c}`, name: `Campaign ${['Broad', 'Retarget', 'Lookalike', 'Brand', 'Test'][c % 5]}`, status: on ? 'ACTIVE' : 'PAUSED', eff: on ? 'ACTIVE' : 'PAUSED', objective: 'OUTCOME_LEADS', daily: 40, lifetime: null, adsets });
    }
    accounts[it.id] = { campaigns, t: Date.now() };
  });
  return { demo: true, updated: new Date().toISOString(), accounts };
}

// ---------- демо-данные ----------
function demo(period) {
  const ranges = periodRanges(period);
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const mk = (id, name, bm, cur, status, reason, base, cap, rel) => {
    const days = [];
    for (let d = new Date(ranges.prev.since + 'T12:00'); fmt(d) <= ranges.cur.until; d = addDays(d, 1)) {
      const sp = status === 1 ? base * (0.6 + rnd() * 0.9) : (fmt(d) < ranges.cur.since && rnd() > .5 ? base * rnd() : 0);
      const imp = sp * (60 + rnd() * 40), clicks = imp * (0.008 + rnd() * 0.012);
      days.push({ d: fmt(d), spend: +sp.toFixed(2), imp: Math.round(imp), clicks: Math.round(clicks), lclicks: Math.round(clicks * .8),
        leads: Math.round(clicks * (0.05 + rnd() * 0.1)), purch: Math.round(clicks * rnd() * 0.02), rev: 0 });
    }
    days.forEach(x => x.rev = +(x.purch * (40 + rnd() * 30)).toFixed(2));
    return { id, name, status, reason, cur, tz: 'Asia/Jakarta', spent: base * 90, balance: base * rnd() * 3, cap, bmId: bm, bmName: bm, rel, days };
  };
  const accounts = [
    mk('1001', 'JP Lead — Search 01', 'Nippon Growth', 'USD', 1, 0, 180, 20000, 'owned'),
    mk('1002', 'JP Lead — Search 02', 'Nippon Growth', 'USD', 1, 0, 120, 0, 'owned'),
    mk('1003', 'JP Lead — Reserve', 'Nippon Growth', 'USD', 2, 1, 0, 0, 'owned'),
    mk('1004', 'ID E-com Main', 'Archipelago Media', 'IDR', 1, 0, 900000, 0, 'owned'),
    mk('1005', 'ID E-com Test', 'Archipelago Media', 'USD', 3, 0, 40, 0, 'client'),
    mk('1006', 'SG Webinars', 'Archipelago Media', 'SGD', 1, 0, 75, 9000, 'client'),
    mk('1007', 'EU Affiliate A', 'Quantum Ads', 'EUR', 1, 0, 260, 25000, 'owned'),
    mk('1008', 'EU Affiliate B', 'Quantum Ads', 'EUR', 9, 0, 90, 0, 'owned'),
    mk('1009', 'Personal main', null, 'USD', 1, 0, 35, 0, 'personal'),
  ];
  accounts.forEach(a => { if (!a.bmId) { a.bmId = null; a.bmName = 'Личные аккаунты'; } else a.bmId = a.bmName; });
  const names = [...new Set(accounts.filter(a => a.bmId).map(a => a.bmId))];
  const businesses = names.map(n => ({ id: n, name: n, verification: 'verified', count: accounts.filter(a => a.bmId === n).length }));
  businesses.push({ id: 'personal', name: 'Личные аккаунты', verification: '', count: 1 });
  return { demo: true, period, ranges, updated: new Date().toISOString(), businesses, accounts, errors: [] };
}
function demoCampaigns() {
  return ['Prospecting — Broad', 'Retargeting 14d', 'Lookalike 1%', 'Brand'].map((n, i) =>
    ({ id: 'c' + i, name: n, spend: 120 - i * 25, imp: 40000 - i * 8000, clicks: 600 - i * 120, leads: 22 - i * 5, purch: i % 2 ? 0 : 3, rev: i % 2 ? 0 : 310 }));
}

// ---------- Binom (API v2: заголовок Api-Key) ----------
const BATCH_FILE = path.join(DATA_DIR, '.batches.json');
const BINOM_FILE = path.join(__dirname, '.binom.json'), MAP_FILE = path.join(DATA_DIR, '.binom-map.json');
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const loadBinom = () => { const c = ctx.getStore(); const b = c && c.binom; return b && b.url && b.key ? b : null; };
const BINOM_PRESET = { today: 'today', yesterday: 'yesterday', '7d': 'last_7_days', '14d': 'last_14_days', '30d': 'last_30_days', month: 'this_month', lastmonth: 'last_month' };
function binomDate(period) {
  const cu = parseCustom(period);
  if (cu) return { datePreset: 'custom_time', dateFrom: fmt(cu[0]) + ' 00:00:00', dateTo: fmt(cu[1]) + ' 23:59:59' };
  return { datePreset: BINOM_PRESET[period] || 'last_7_days' };
}
const TZ = process.env.BINOM_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const normUrl = u => { u = String(u || '').trim().replace(/\/+$/, '').replace(/\/(api|public).*$/i, ''); if (!/^https?:\/\//i.test(u)) u = 'https://' + u; return u; };
const binomMasked = k => k ? k.slice(0, 3) + '…' + k.slice(-3) : '';

async function binomGet(b, pq) {
  let r;
  try { r = await fetch(b.url + '/public/api/v1/' + pq, { headers: { 'Api-Key': b.key, Accept: 'application/json' } }); }
  catch { throw new Error('Не удалось подключиться к Binom (' + b.url + '). Проверьте адрес и интернет.'); }
  const txt = await r.text(); let j;
  try { j = JSON.parse(txt); } catch { throw new Error('Binom вернул не JSON (HTTP ' + r.status + '). Проверьте адрес: он должен вести на ваш трекер.'); }
  if (r.status === 401 || r.status === 403) throw new Error('Binom отклонил API-ключ (HTTP ' + r.status + '). Проверьте ключ и его права.');
  if (!r.ok) throw new Error('Binom: HTTP ' + r.status + ' ' + (j.message || j.error || ''));
  return j;
}
// Достаём массив строк из ответа Binom, какой бы формы он ни был
function rowsOf(j) {
  if (Array.isArray(j)) return j;
  if (!j || typeof j !== 'object') return [];
  for (const k of ['stats', 'report', 'data', 'items', 'rows', 'list', 'campaigns', 'result'])
    if (Array.isArray(j[k])) return j[k];
  for (const k of ['data', 'result']) if (j[k] && typeof j[k] === 'object') { const r = rowsOf(j[k]); if (r.length) return r; }
  for (const v of Object.values(j)) if (Array.isArray(v) && v.length && typeof v[0] === 'object') return v;
  return [];
}
const scrollOf = c => { const k = Object.keys(c).find(x => /^scroll/i.test(x)); return k ? +c[k] || 0 : null; };
const realRows = j => rowsOf(j).filter(r => r && typeof r === 'object' && String(r.id) !== 'totals');
let usedTz = null;
// пробуем часовой пояс сервера, затем UTC; если ответ пустой — тоже пробуем следующий
async function binomTry(b, path, params, multi) {
  const tzs = [...new Set([b.tz || TZ, 'UTC'])];
  let last = null, lastErr = null;
  for (const tz of tzs) {
    const p = new URLSearchParams({ timezone: tz, ...params });
    (multi || []).forEach(([k, v]) => p.append(k, v));
    try {
      const j = await binomGet(b, path + '?' + p);
      last = j;
      if (realRows(j).length) { usedTz = tz; return j; }
    } catch (e) { lastErr = e; if (!/HTTP 400|HTTP 422/.test(e.message)) throw e; }
  }
  if (last) return last;
  throw lastErr;
}
const binomStatsQ = (b, extra) => binomTry(b, 'stats/campaign', { sortColumn: 'clicks', sortType: 'desc', ...extra });
const binomReportPage = (b, ids, tokenIdx, dp, off) =>
  binomTry(b, 'report/campaign', { ...dp, sortColumn: 'clicks', sortType: 'desc', limit: 500, offset: off },
    [...ids.map(i => ['ids[]', i]), ['groupings[]', 'token_' + tokenIdx]]);
async function binomByAccount(b, campaignIds, dp) {
  const tokenIdx = Math.min(30, Math.max(1, +b.tokenIdx || 15));
  const acc = {}, unmatched = new Set(), noId = { clicks: 0, leads: 0, revenue: 0 };
  for (let i = 0; i < campaignIds.length; i += 40) {
    const ids = campaignIds.slice(i, i + 40);
    for (let off = 0; off < 5000; off += 500) {
      const j = await binomReportPage(b, ids, tokenIdx, dp, off);
      const list = realRows(j);
      for (const r of list) {
        const raw = String(r.name ?? r.id ?? '').trim();
        const id = raw.replace(/^act_/i, '');
        if (!/^\d{8,}$/.test(id)) {
          const n = (+r.clicks || 0), lv = (+r.leads || 0), rv = (+r.revenue || 0);
          if (n || lv || rv) { noId.clicks += n; noId.leads += lv; noId.revenue += rv; }
          if (raw) unmatched.add(raw); continue;
        }
        const a = acc[id] || (acc[id] = { clicks: 0, leads: 0, revenue: 0, costs: 0, profit: 0, bots: 0, sw: 0, sc: 0 });
        { const sv = scrollOf(r), ck = +r.clicks || 0; if (sv != null && ck > 0) { a.sw += sv * ck; a.sc += ck; } }
        a.clicks += +r.clicks || 0; a.leads += +r.leads || 0; a.revenue += +r.revenue || 0;
        a.costs += +(r.costs ?? r.cost) || 0; a.profit += +r.profit || 0; a.bots += +r.bots || 0;
      }
      if (list.length < 500) break;
    }
  }
  return { tokenIdx, accounts: acc, unmatched: [...unmatched].slice(0, 5), noId };
}
const binomCache = new Map();
async function binomStats(b, period, force, camp) {
  const ck = hsh(b.url + b.key) + '|' + period + '|' + (camp || '');
  const hit = binomCache.get(ck);
  if (hit && Date.now() - hit.t < (force ? 30000 : 120000)) return hit.data;
  let rows = [];
  for (let off = 0; off < 5000; off += 500) {
    const j = await binomStatsQ(b, { ...binomDate(period), status: 'all', limit: 500, offset: off });
    const list = realRows(j);
    rows.push(...list);
    if (list.length < 500) break;
  }
  const data = {
    period, updated: new Date().toISOString(), tz: usedTz,
    campaigns: rows.map(c => ({
      id: String(c.id), name: c.name, group: c.group_name || c.group || '', source: c.traffic_source || '', scroll: scrollOf(c), ctr: +c.lander_ctr || 0, cr: +c.cr || 0, epc: +c.epc || 0, cpc: +c.cpc || 0,
      clicks: +c.clicks || 0, leads: +c.leads || 0, revenue: +c.revenue || 0, costs: +(c.costs ?? c.cost) || 0,
      profit: +c.profit || 0, bots: +c.bots || 0, deleted: !!c.is_deleted,
    })),
  };
  // список кампаний мог не прийти из stats — пробуем info/campaign, чтобы можно было выбрать кампанию
  if (!data.campaigns.length) {
    try {
      const l = realRows(await binomGet(b, 'info/campaign'));
      data.campaigns = l.map(c => ({ id: String(c.id), name: c.name || ('#' + c.id), group: '', source: '', clicks: 0, leads: 0, revenue: 0, costs: 0, profit: 0, bots: 0, deleted: false }));
    } catch {}
  }
  data.selected = camp || '';
  // автосопоставление по токену с ID аккаунта внутри выбранной кампании (или всех активных)
  const active = camp ? [String(camp)] : data.campaigns.filter(c => c.clicks > 0).map(c => c.id);
  data.auto = { token: Math.min(30, Math.max(1, +b.tokenIdx || 15)), ok: true, byAccount: {}, unmatched: [] };
  if (active.length) {
    try {
      const r = await binomByAccount(b, active, binomDate(period));
      data.auto.byAccount = r.accounts; data.auto.unmatched = r.unmatched; data.auto.noId = r.noId;
    } catch (e) { data.auto.ok = false; data.auto.error = e.message; }
  }
  binomCache.set(ck, { t: Date.now(), data });
  return data;
}
function demoBinom() {
  const c = (id, name, clicks, leads, revenue) => ({ id, name, group: 'demo', source: 'facebook', clicks, leads, revenue, costs: 0, profit: 0, bots: Math.round(clicks * .03), deleted: false, ctr: 0, cr: clicks ? leads / clicks * 100 : 0, epc: clicks ? revenue / clicks : 0, cpc: 0, scroll: null });
  return {
    demo: true, updated: new Date().toISOString(),
    campaigns: [c('b1', 'JP Lead A', 2100, 70, 1260), c('b2', 'JP Lead B', 1300, 40, 700), c('b3', 'ID Shop', 5200, 120, 3400), c('b4', 'EU Aff A', 3300, 150, 2900), c('b5', 'Unmapped test', 90, 2, 20)],
    map: {},
    auto: { token: 15, ok: true, unmatched: [], byAccount: {
      1001: { clicks: 2100, leads: 70, revenue: 1260, costs: 0, profit: 0, bots: 60 },
      1002: { clicks: 1300, leads: 40, revenue: 700, costs: 0, profit: 0, bots: 35 },
      1004: { clicks: 5200, leads: 120, revenue: 3400, costs: 0, profit: 0, bots: 150 },
      1007: { clicks: 3300, leads: 150, revenue: 2900, costs: 0, profit: 0, bots: 90 },
    } },
  };
}

// ---------- HTTP ----------
const send =(res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const body = req => new Promise(r => { let b = ''; req.on('data', c => { b += c; if (b.length > 2e6) req.destroy(); }); req.on('end', () => r(b)); });
function fail(res, e) {
  const err = mapErr(e), info = describe(err);
  const status = RATE.has(err.code) || err.code === 'blocked' ? 429 : 502;
  send(res, status, { error: info.title, info, retryAt: err.code === 'blocked' || RATE.has(err.code) ? blockedUntil : undefined });
}

const handle = async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/api/token') {
      if (req.method === 'GET') return send(res, 200, await tokenStatus());
      if (req.method === 'DELETE') return send(res, 200, { has: false }); // токен хранится в браузере, на сервере удалять нечего
      if (req.method === 'POST') {
        const t = String(JSON.parse(await body(req) || '{}').token || '').trim();
        if (t.length < 20 || /\s/.test(t)) return send(res, 400, { error: 'Это не похоже на токен. Скопируйте его целиком.' });
        let d;
        try { d = (await graph(`${G}/debug_token?` + qs(t, { input_token: t }))).data || {}; }
        catch (e) { const i = describe(mapErr(e)); return send(res, 400, { error: i.title + '. ' + i.hint }); }
        if (!d.is_valid) return send(res, 400, { error: (d.error && d.error.message) || 'Токен недействителен или истёк.' });
        blockedUntil = 0; // токен не сохраняется на сервере: его запоминает браузер
        return send(res, 200, await tokenStatus({ token: t, source: 'browser' }));
      }
    }
    if (u.pathname === '/api/legacy') {
      if (req.method === 'GET') return send(res, 200, legacyRead());
      if (req.method === 'POST') { const j = JSON.parse(await body(req) || '{}'); legacyClear({ token: !!j.token, binom: !!j.binom }); return send(res, 200, { ok: true }); }
    }
    if (u.pathname === '/api/binom') {
      const cur = loadBinom();
      if (req.method === 'GET') return send(res, 200, cur ? { has: true, url: cur.url, masked: binomMasked(cur.key), currency: cur.currency || 'USD', tokenIdx: cur.tokenIdx || 15 } : { has: false });
      if (req.method === 'DELETE') { binomCache.clear(); return send(res, 200, { has: false }); }
      if (req.method === 'POST') {
        const j = JSON.parse(await body(req) || '{}');
        const b = { url: normUrl(j.url), key: String(j.key || '').trim() || (cur && cur.key) || '', currency: String(j.currency || 'USD').toUpperCase().slice(0, 3), tokenIdx: Math.min(30, Math.max(1, parseInt(j.tokenIdx) || 15)) };
        if (!j.url || !b.key) return send(res, 400, { error: 'Укажите адрес Binom и API-ключ.' });
        try { await binomStatsQ(b, { datePreset: 'today', limit: 1 }); }
        catch (e) { return send(res, 400, { error: e.message }); }
        binomCache.clear(); // ключ запоминает браузер, на диск он не пишется
        return send(res, 200, { has: true, url: b.url, masked: binomMasked(b.key), currency: b.currency, tokenIdx: b.tokenIdx });
      }
    }
    if (u.pathname === '/api/batches') {
      if (req.method === 'GET') return send(res, 200, readJson(BATCH_FILE, []));
      if (req.method === 'POST') {
        const j = JSON.parse(await body(req) || '[]');
        if (!Array.isArray(j)) return send(res, 400, { error: 'bad request' });
        const clean = j.slice(0, 200).map(b => ({
          id: String(b.id || '').replace(/[^\w-]/g, '').slice(0, 40),
          name: String(b.name || 'Пачка').slice(0, 80),
          tag: String(b.tag || '').trim().slice(0, 30),
          ids: [...new Set((Array.isArray(b.ids) ? b.ids : []).map(x => String(x).replace(/^act_/i, '')).filter(x => /^\d{5,}$/.test(x)))],
        })).filter(b => b.id);
        fs.writeFileSync(BATCH_FILE, JSON.stringify(clean));
        return send(res, 200, clean);
      }
    }
    if (u.pathname === '/api/binom/debug') {
      const b = loadBinom(); if (!b) return send(res, 400, { error: 'Binom не подключён' });
      const shape = j => ({ keys: j && typeof j === 'object' && !Array.isArray(j) ? Object.keys(j).slice(0, 12) : 'array', rows: rowsOf(j).length, first: JSON.stringify(rowsOf(j)[0] || null).slice(0, 400) });
      const out = { tz: TZ, probes: [] };
      const cid = String(u.searchParams.get('campaign') || '').replace(/[^\w-]/g, ''), pr = binomDate(normPeriod(u.searchParams.get('period') || '7d'));
      if (cid) {
        try { const j = await binomReportPage(b, [cid], Math.min(30, Math.max(1, +b.tokenIdx || 15)), pr, 0); out.report = { keys: Array.isArray(j) ? 'array' : Object.keys(j), rows: realRows(j).slice(0, 8).map(r => JSON.stringify(r).slice(0, 700)), totalsRow: JSON.stringify(rowsOf(j).find(r => String(r.id) === 'totals') || null).slice(0, 500) }; }
        catch (e) { out.report = { error: e.message }; }
      }
      for (const [name, pq] of [
        ['stats tz=' + TZ, 'stats/campaign?' + new URLSearchParams({ datePreset: 'last_30_days', timezone: TZ, limit: 5 })],
        ['stats UTC', 'stats/campaign?' + new URLSearchParams({ datePreset: 'last_30_days', timezone: 'UTC', limit: 5 })],
        ['stats UTC status=all', 'stats/campaign?' + new URLSearchParams({ datePreset: 'last_30_days', timezone: 'UTC', limit: 5, status: 'all' })],
        ['stats no preset', 'stats/campaign?' + new URLSearchParams({ timezone: 'UTC', limit: 5 })],
        ['info/campaign', 'info/campaign'],
      ]) {
        try { out.probes.push({ name, ...shape(await binomGet(b, pq)) }); }
        catch (e) { out.probes.push({ name, error: e.message }); }
      }
      return send(res, 200, out);
    }
    if (u.pathname === '/api/binom/stats') {
      if (u.searchParams.get('demo')) return send(res, 200, demoBinom());
      const b = loadBinom();
      if (!b) return send(res, 401, { error: 'no_binom' });
      const p = normPeriod(u.searchParams.get('period'));
      try { return send(res, 200, await binomStats(b, p, !!u.searchParams.get('force'), (u.searchParams.get('campaign') || '').replace(/[^\w-]/g, ''))); }
      catch (e) { return send(res, 502, { error: e.message }); }
    }
    if (u.pathname === '/api/binom/map') {
      if (req.method === 'GET') return send(res, 200, readJson(MAP_FILE, {}));
      if (req.method === 'POST') {
        const j = JSON.parse(await body(req) || '{}');
        if (!/^\d+$/.test(String(j.account || '')) || !Array.isArray(j.campaigns)) return send(res, 400, { error: 'bad request' });
        const m = readJson(MAP_FILE, {});
        const ids = j.campaigns.map(String).filter(x => /^\d+$/.test(x));
        if (ids.length) m[j.account] = ids; else delete m[j.account];
        fs.writeFileSync(MAP_FILE, JSON.stringify(m));
        return send(res, 200, m);
      }
    }
    if (u.pathname === '/api/data') {
      const p = normPeriod(u.searchParams.get('period'));
      if (u.searchParams.get('demo')) return send(res, 200, demo(p));
      const t = loadToken();
      if (!t) return send(res, 401, { error: 'no_token' });
      return send(res, 200, await getData(t.token, p, !!u.searchParams.get('force')));
    }
    if (u.pathname === '/api/accounts' && req.method === 'POST') {
      let j; try { j = JSON.parse(await body(req) || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
      const ids = [...new Set((Array.isArray(j.ids) ? j.ids : []).map(x => String(x).replace(/^act_/i, '')).filter(x => /^\d{5,}$/.test(x)))].slice(0, 300);
      if (!ids.length) return send(res, 400, { error: 'Нет ID аккаунтов' });
      const p = normPeriod(j.period);
      if (j.demo) { const d = demo(p), set = new Set(ids); return send(res, 200, { ...d, accounts: d.accounts.filter(a => set.has(String(a.id))) }); }
      const t = loadToken();
      if (!t) return send(res, 401, { error: 'no_token' });
      return send(res, 200, await getAccounts(t.token, p, ids, !!j.force));
    }
    if (u.pathname === '/api/live') {
      const items = String(u.searchParams.get('accounts') || '').split(',').map(x => x.split(':')).filter(x => /^\d+$/.test(x[0])).slice(0, 40).map(x => ({ id: x[0], cur: (x[1] || 'USD').toUpperCase().slice(0, 3) }));
      if (u.searchParams.get('demo')) return send(res, 200, demoLive(items));
      const t = loadToken();
      if (!t) return send(res, 401, { error: 'no_token' });
      return send(res, 200, await getLive(t.token, items, !!u.searchParams.get('force')));
    }
    if (u.pathname === '/api/campaigns') {
      const acc = u.searchParams.get('account') || '';
      const p = normPeriod(u.searchParams.get('period'));
      if (u.searchParams.get('demo')) return send(res, 200, { campaigns: demoCampaigns() });
      if (!/^\d+$/.test(acc)) return send(res, 400, { error: 'bad account' });
      const t = loadToken();
      if (!t) return send(res, 401, { error: 'no_token' });
      return send(res, 200, { campaigns: await getCampaigns(t.token, acc, p) });
    }
    if (u.pathname === '/api/export' && req.method === 'POST') {
      let j; try { j = JSON.parse(await body(req) || '{}'); } catch { return send(res, 400, { error: 'bad json' }); }
      const t = j.demo ? null : loadToken();
      if (!j.demo && !t) return send(res, 401, { error: 'no_token' });
      try { return send(res, 200, await runExport(t && t.token, j)); }
      catch (e) { if (e instanceof GraphError && e.code === 'bad') return send(res, 400, { error: e.message }); throw e; }
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
  } catch (e) {
    fail(res, e);
  }
};
// ---------- Доступ и CORS (фронт живёт на другом хосте) ----------
// ACCESS_KEY — общий ключ: фронт шлёт его в X-Access-Key. Без ключа сервер отвечает 401 (если ключ задан).
// ALLOW_ORIGIN — адрес фронта (https://my-app.vercel.app), можно несколько через запятую.
const ACCESS_KEY = process.env.ACCESS_KEY || '';
const ORIGINS = (process.env.ALLOW_ORIGIN || '').split(',').map(x => x.trim().replace(/\/$/, '')).filter(Boolean);
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const authOk = req => !ACCESS_KEY || crypto.timingSafeEqual(sha(req.headers['x-access-key'] || ''), sha(ACCESS_KEY));
function cors(req, res) {
  const o = req.headers.origin;
  if (o && ORIGINS.includes(o)) {
    res.setHeader('Access-Control-Allow-Origin', o);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-FB-Token, X-Binom, X-Access-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
}
http.createServer((req, res) => {
  req.url = req.url.replace(/^\/api\/fbstat(?=[\/?]|$)/, '/api'); // nginx отдаёт путь как есть: /api/fbstat/... -> /api/...
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (req.url === '/api/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (!authOk(req)) return send(res, 401, { error: 'unauthorized' });
  const fbToken = String(req.headers['x-fb-token'] || '').trim();
  let binom = null;
  try {
    const j = JSON.parse(decodeURIComponent(String(req.headers['x-binom'] || '')) || 'null');
    if (j && j.url && j.key) binom = { url: normUrl(j.url), key: String(j.key).trim(), currency: String(j.currency || 'USD').toUpperCase().slice(0, 3), tokenIdx: Math.min(30, Math.max(1, parseInt(j.tokenIdx) || 15)) };
  } catch {}
  ctx.run({ fbToken, binom }, () => handle(req, res));
}).listen(PORT, HOST, () => console.log('FB DevStats: http://' + HOST + ':' + PORT + (ACCESS_KEY ? ' (access key on)' : ' (access key OFF)')));
