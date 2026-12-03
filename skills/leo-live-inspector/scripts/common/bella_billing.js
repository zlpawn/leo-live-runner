import { requestHttp } from './http.js';
import { loadCookie, saveCookie } from './credentials.js';
import { createCredentialSession, isCredentialSuccess, isLoginFailure } from './browser_credentials.js';

export const BILLING_HOST = 'bella-openapi.ke.com';
export const LOG_HOST = 'ait.ke.com';
export const DAY_BILL_LIMIT = '日账单只支持本月 1 日至昨天';
export const LOG_KEEP_DAYS = 7;

const round4 = (value) => Math.round((Number(value) || 0) * 10000) / 10000;

function assertDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) throw new Error(`日期格式应为 YYYY-MM-DD：${value || ''}`);
  return value;
}

function dayDate(day) {
  const [year, month, date] = assertDay(day).split('-').map(Number);
  return new Date(year, month - 1, date);
}

function formatDay(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function compact(day) {
  return assertDay(day).replace(/-/g, '');
}

export function flattenAks(nodes, parentName = '') {
  const flat = [];
  for (const node of nodes || []) {
    const name = String(node.name || node.ownerName || '').trim();
    flat.push({
      code: node.code,
      name,
      label: parentName ? `${parentName} / ${name}` : name,
      parent: parentName,
      display: node.akDisplay || '',
      ownerType: node.ownerType || '',
      ownerName: node.ownerName || '',
      direct: Boolean(node.directPermission)
    });
    if (node.children?.length) flat.push(...flattenAks(node.children, name));
  }
  return flat;
}

function normalizeQuery(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, '').replace(/／/g, '/');
}

export function resolveAks(flat, query) {
  const wanted = normalizeQuery(query);
  if (!wanted) return { matches: [], ambiguous: false, reason: 'empty' };
  if (!wanted.includes('/')) {
    const byName = flat.filter((node) => normalizeQuery(node.name) === wanted || normalizeQuery(node.label) === wanted);
    if (byName.length > 1) return { matches: byName, ambiguous: true, reason: 'ambiguous' };
  }
  const scoreOf = (node) => {
    const label = normalizeQuery(node.label);
    const name = normalizeQuery(node.name);
    const parent = normalizeQuery(node.parent);
    if (label === wanted || `${parent}/${name}` === wanted) return 100;
    if (name === wanted) return 80;
    if (label.endsWith(`/${wanted}`)) return 70;
    if (label.includes(wanted)) return 50;
    return 0;
  };
  const ranked = flat
    .map((node) => ({ node, score: scoreOf(node) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.node.label.localeCompare(b.node.label, 'zh'));
  if (!ranked.length) return { matches: [], ambiguous: false, reason: 'none' };
  const top = ranked.filter((item) => item.score === ranked[0].score).map((item) => item.node);
  if (top.length > 1) return { matches: top, ambiguous: true, reason: 'ambiguous' };
  const node = top[0];
  if (node.direct) return { matches: [node], ambiguous: false, expandedFrom: null };
  const children = flat.filter((item) => item.direct && item.parent === node.name);
  return { matches: children, ambiguous: false, expandedFrom: node };
}

export function eachDay(from, to) {
  const days = [];
  const cursor = dayDate(from);
  const end = dayDate(to);
  if (cursor > end) throw new Error('--from 不能晚于 --to');
  while (cursor <= end) {
    days.push(formatDay(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

export function isDayBillAllowed(day, now = new Date()) {
  const value = Number(compact(day));
  const monthStart = now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + 1;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yesterdayValue = yesterday.getFullYear() * 10000 + (yesterday.getMonth() + 1) * 100 + yesterday.getDate();
  return value >= monthStart && value <= yesterdayValue;
}

export function monthPt(month, end = false) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`月份格式应为 YYYY-MM：${month}`);
  const [year, monthNumber] = month.split('-').map(Number);
  if (!end) return `${month.replace('-', '')}01000000`;
  const last = String(new Date(year, monthNumber, 0).getDate()).padStart(2, '0');
  return `${month.replace('-', '')}${last}235959`;
}

export function dayPt(day, end = false) {
  return `${compact(day)}${end ? '235959' : '000000'}`;
}

export function daysInMonth(month) {
  const [year, monthNumber] = month.split('-').map(Number);
  return new Date(year, monthNumber, 0).getDate();
}

export function billPlan(from, to, now = new Date(), { forceMonth = false } = {}) {
  const days = eachDay(from, to);
  const byMonth = new Map();
  for (const day of days) {
    const month = day.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) || 0) + 1);
  }
  const monthQueries = [...byMonth.entries()]
    .filter(([month, count]) => forceMonth || count === daysInMonth(month))
    .map(([month]) => month);
  const dayBills = days.filter((day) => isDayBillAllowed(day, now));
  const coveredMonths = new Set(monthQueries);
  const skippedDayBills = days
    .filter((day) => !dayBills.includes(day) && !coveredMonths.has(day.slice(0, 7)))
    .map((day) => ({ day, reason: isDayBillAllowed(day, now) ? '' : DAY_BILL_LIMIT }));
  return { days, monthQueries, dayBills, skippedDayBills };
}

export function recentLogDays(days, now = new Date(), keep = LOG_KEEP_DAYS) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const start = new Date(today);
  start.setDate(start.getDate() - (keep - 1));
  return days.filter((day) => {
    const value = dayDate(day);
    return value >= start && value <= today;
  });
}

export function resolveWindow({ month = '', day = '', from = '', to = '', now = new Date() } = {}) {
  if (month && day) throw new Error('不要同时传 --month 和 --day');
  if (month) {
    if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`月份格式应为 YYYY-MM：${month}`);
    const last = String(daysInMonth(month)).padStart(2, '0');
    return { from: `${month}-01`, to: `${month}-${last}`, forceMonth: true };
  }
  if (day) return { from: assertDay(day), to: day, forceMonth: false };
  if (from || to) return { from: assertDay(from), to: assertDay(to || from), forceMonth: false };
  const start = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
  return { from: start, to: formatDay(now), forceMonth: false };
}

export function ptMonth(pt) {
  const value = String(pt || '');
  return `${value.slice(0, 4)}-${value.slice(4, 6)}`;
}

export function ptDay(pt) {
  const value = String(pt || '');
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
}

export function sumAmounts(rows, keyFn) {
  const grouped = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    const id = JSON.stringify(key);
    const current = grouped.get(id) || { ...key, amount: 0 };
    current.amount += Number(row.amount) || 0;
    grouped.set(id, current);
  }
  return [...grouped.values()]
    .map((item) => ({ ...item, amount: round4(item.amount) }))
    .sort((a, b) => String(a.month || a.day).localeCompare(String(b.month || b.day))
      || String(a.label || '').localeCompare(String(b.label || ''), 'zh')
      || String(a.model || '').localeCompare(String(b.model || '')));
}

export function summarizeCalls(rows, limit) {
  const costs = rows.map((row) => Number(row.data_info_msg_cost) || 0).sort((a, b) => a - b);
  const logCost = costs.reduce((sum, cost) => sum + cost, 0);
  const at = (ratio) => (costs.length ? costs[Math.min(costs.length - 1, Math.floor(ratio * (costs.length - 1)))] : 0);
  return {
    count: rows.length,
    capped: rows.length >= limit,
    logCost: round4(logCost),
    avg: costs.length ? round4(logCost / costs.length) : 0,
    min: round4(at(0)),
    p50: round4(at(0.5)),
    max: round4(costs.at(-1) || 0)
  };
}

export function contiguousRuns(days) {
  const runs = [];
  for (const day of [...days].sort()) {
    const current = runs.at(-1);
    if (!current) {
      runs.push([day]);
      continue;
    }
    const next = dayDate(current.at(-1));
    next.setDate(next.getDate() + 1);
    if (formatDay(next) === day) current.push(day);
    else runs.push([day]);
  }
  return runs;
}

export function akLogQuery(code) {
  return `data_info_msg_akCode:"${code}" AND (NOT data_info_msg_batch:true)`;
}

export function dayEpochRange(day) {
  const start = dayDate(day);
  const end = dayDate(day);
  end.setHours(23, 59, 59, 999);
  return { startTime: start.getTime(), endTime: end.getTime() };
}

function labelOf(aks, code) {
  return aks.find((item) => item.code === code)?.label || code;
}

export async function buildReport({ aks, from, to, now = new Date(), forceMonth = false, logDays = [], limit = 1000, client }) {
  const plan = billPlan(from, to, now, { forceMonth });
  const monthlyRows = [];
  const dailyRows = [];
  let truncated = false;
  for (const month of plan.monthQueries) {
    const page = await client.records({
      granularity: 'month',
      akCodes: aks.map((item) => item.code),
      startPt: monthPt(month, false),
      endPt: monthPt(month, true)
    });
    monthlyRows.push(...page.rows);
    truncated = truncated || page.truncated;
  }
  for (const run of contiguousRuns(plan.dayBills)) {
    const page = await client.records({
      granularity: 'day',
      akCodes: aks.map((item) => item.code),
      startPt: dayPt(run[0], false),
      endPt: dayPt(run.at(-1), true)
    });
    dailyRows.push(...page.rows);
    truncated = truncated || page.truncated;
  }
  const calls = [];
  for (const day of logDays) {
    for (const ak of aks) {
      const rows = await client.logs({ code: ak.code, day, limit });
      calls.push({ day, label: ak.label, display: ak.display, ...summarizeCalls(rows, limit) });
    }
  }
  return {
    from,
    to,
    aks: aks.map((item) => ({ label: item.label, display: item.display, code: item.code, ownerType: item.ownerType })),
    monthly: sumAmounts(monthlyRows, (row) => ({ month: ptMonth(row.pt), label: labelOf(aks, row.akCode), model: row.model || '' })),
    monthlyTotal: round4(monthlyRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)),
    daily: sumAmounts(dailyRows, (row) => ({ day: ptDay(row.pt), label: labelOf(aks, row.akCode), model: row.model || '' })),
    dailyTotal: round4(dailyRows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0)),
    skippedDayBills: plan.skippedDayBills,
    calls,
    truncated
  };
}

function apiError(response, fallback) {
  const body = response?.json || {};
  const error = new Error(body.message || response?.error || fallback);
  error.statusCode = response?.statusCode || body.status || 0;
  return error;
}

function sessionFor(host, fileName, envVar) {
  return createCredentialSession({
    load: () => loadCookie({ envVar, jsonFileName: fileName, targetUrl: `https://${host}/` }),
    save: (cookieStr) => saveCookie({ jsonFileName: fileName, cookieStr }),
    explicit: Boolean(process.env[envVar]),
    isAuthFailure: isLoginFailure,
    isSuccess: isCredentialSuccess
  });
}

async function send(session, host, path, method, body) {
  return session.run(`https://${host}${path}`, (cookie) => requestHttp({
    protocol: 'https:',
    hostname: host,
    port: 443,
    path,
    method,
    headers: {
      Cookie: cookie,
      Accept: 'application/json',
      'Content-Type': 'application/json;charset=UTF-8'
    },
    timeout: 30000
  }, body), { readOnly: true });
}

export function createBellaClient() {
  const billing = sessionFor(BILLING_HOST, 'bella_openapi_cookie.json', 'BELLA_BILLING_COOKIE');
  const logs = sessionFor(LOG_HOST, 'ait_openapi_cookie.json', 'AIT_BILLING_COOKIE');
  return {
    async aks() {
      const response = await send(billing, BILLING_HOST, '/console/billing/ak-options', 'GET');
      const body = response.json || {};
      if (body.code !== 200 || !Array.isArray(body.data)) throw apiError(response, '读取密钥列表失败，请先在 Chrome 登录 https://ait.ke.com/billing');
      return flattenAks(body.data);
    },
    async records({ granularity, akCodes, startPt, endPt, size = 100 }) {
      const rows = [];
      for (let page = 1; page <= 20; page += 1) {
        const response = await send(billing, BILLING_HOST, '/console/billing/records', 'POST', {
          granularity, akCodes, startPt, endPt, page, size
        });
        const body = response.json || {};
        if (body.code !== 200) throw apiError(response, '读取账单失败');
        const batch = body.data?.data || [];
        rows.push(...batch);
        if (!body.data?.has_more || !batch.length) return { rows, truncated: false };
      }
      return { rows, truncated: true };
    },
    async logs({ code, day, limit }) {
      const response = await send(logs, LOG_HOST, '/api/logs', 'POST', {
        ...dayEpochRange(day),
        limit,
        query: akLogQuery(code)
      });
      const body = response.json || {};
      if (Number(body.status) >= 400 || !Array.isArray(body.data)) throw apiError(response, '读取调用日志失败，请先在 Chrome 登录 https://ait.ke.com/logs');
      return body.data;
    }
  };
}
