#!/usr/bin/env node

/**
 * Bella OpenAPI 账单与调用成本。
 * 月成本、日成本走账单接口；调用次数和单次成本走日志接口。
 * 日账单只覆盖本月 1 日至昨天。日志只保留最近几天，单日条数达到 --limit 时费用不是全天合计。
 */

import {
  DAY_BILL_LIMIT,
  buildReport,
  createBellaClient,
  eachDay,
  recentLogDays,
  resolveAks,
  resolveWindow
} from './common/bella_billing.js';

function parseArgs(argv) {
  const options = {
    command: 'report',
    query: '',
    from: '',
    to: '',
    month: '',
    day: '',
    json: false,
    calls: false,
    noCalls: false,
    limit: 1000,
    help: false
  };
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--from') options.from = argv[++index];
    else if (arg === '--to') options.to = argv[++index];
    else if (arg === '--month') options.month = argv[++index];
    else if (arg === '--day') options.day = argv[++index];
    else if (arg === '--limit') options.limit = Number(argv[++index]) || 1000;
    else if (arg === '--json') options.json = true;
    else if (arg === '--calls') options.calls = true;
    else if (arg === '--no-calls') options.noCalls = true;
    else if (arg === '-h' || arg === '--help') options.help = true;
    else if (!arg.startsWith('-')) positional.push(arg);
  }
  if (positional[0] === 'keys' || positional[0] === 'report') {
    options.command = positional.shift();
  }
  options.query = positional.join(' ').trim();
  return options;
}

function printHelp() {
  console.log(`
Bella OpenAPI 账单与调用成本

用法:
  node scripts/bella_billing_query.js keys [关键词]
  node scripts/bella_billing_query.js report "<主 key/子 key>" [--month YYYY-MM | --day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD]

说明:
  月成本     账单接口的月账单。查完整历史月，或显式传 --month。
  日成本     账单接口的日账单，只覆盖本月 1 日至昨天。
  调用次数   日志条数。日志保留期短于账单，查不到时不会当成 0 次正式调用。
  单次成本   日志里 data_info_msg_cost 的最小、中位、平均、最大。达到 --limit 时只统计返回的那一批。

选项:
  --month <YYYY-MM>     查整月
  --day <YYYY-MM-DD>    查单日
  --from / --to         查日期区间，默认本月 1 日至今天
  --calls               强制查日志，即使日期已经超出最近 ${7} 天
  --no-calls            只查账单
  --limit <n>           每天每个密钥最多取多少条日志，默认 1000
  --json                输出 JSON
  -h, --help            查看帮助

示例:
  node scripts/bella_billing_query.js keys 家装
  node scripts/bella_billing_query.js report "家装智慧工地/整洁度" --month 2026-11
  node scripts/bella_billing_query.js report "整洁度" --from 2026-12-01 --to 2026-12-03
`);
}

function yuan(value) {
  return `¥${Number(value || 0).toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
}

function printReport(report) {
  console.log(`\n密钥: ${report.aks.map((item) => `${item.label} (${item.display || item.code})`).join('、')}`);
  console.log(`区间: ${report.from} 至 ${report.to}`);
  if (report.monthly.length) {
    console.log(`\n月成本  合计 ${yuan(report.monthlyTotal)}`);
    console.table(report.monthly.map((row) => ({
      月份: row.month,
      密钥: row.label,
      模型: row.model || '-',
      费用: yuan(row.amount)
    })));
  }
  if (report.daily.length) {
    console.log(`\n日成本  合计 ${yuan(report.dailyTotal)}`);
    console.table(report.daily.map((row) => ({
      日期: row.day,
      密钥: row.label,
      模型: row.model || '-',
      费用: yuan(row.amount)
    })));
  } else if (!report.monthly.length) {
    console.log('\n日成本: 这个区间没有可出的日账单。');
  }
  if (report.skippedDayBills.length) {
    console.log(`\n${DAY_BILL_LIMIT}。以下日期没有日账单：${report.skippedDayBills.map((item) => item.day).join('、')}`);
  }
  if (report.calls.length) {
    console.log('\n调用次数与单次成本（来自日志，不是正式账单）');
    console.table(report.calls.map((row) => ({
      日期: row.day,
      密钥: row.label,
      条数: row.capped ? `${row.count}+` : row.count,
      日志费用: yuan(row.logCost),
      最小: yuan(row.min),
      中位: yuan(row.p50),
      平均: yuan(row.avg),
      最大: yuan(row.max),
      截断: row.capped ? '是' : ''
    })));
  }
  if (report.calls.some((row) => row.count === 0)) {
    console.log('\n日志条数为 0 的日期，可能是当天没有调用，也可能是日志已经过期。费用以账单为准。');
  }
  if (report.truncated) console.log('\n账单分页超过 20 页，合计不完整。');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || (options.command === 'report' && !options.query)) {
    printHelp();
    return;
  }
  const client = createBellaClient();
  const flat = await client.aks();
  if (options.command === 'keys') {
    const keyword = options.query.toLowerCase();
    const rows = flat.filter((item) => !keyword || `${item.label} ${item.display} ${item.ownerName}`.toLowerCase().includes(keyword));
    if (options.json) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }
    console.table(rows.map((item) => ({
      密钥: item.label,
      显示: item.display,
      类型: item.ownerType,
      可直接计费: item.direct ? '是' : '',
      归属: item.ownerName
    })));
    return;
  }

  const resolved = resolveAks(flat, options.query);
  if (!resolved.matches.length) {
    console.error(`没有找到密钥：${options.query}`);
    process.exitCode = 1;
    return;
  }
  if (resolved.ambiguous) {
    console.error(`“${options.query}”匹配到多个密钥，请带上主 key，例如 家装智慧工地/整洁度：`);
    for (const item of resolved.matches) console.error(`  ${item.label}`);
    process.exitCode = 2;
    return;
  }
  const window = resolveWindow(options);
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const requestedDays = eachDay(window.from, window.to).filter((day) => day <= today);
  const logDays = options.noCalls ? [] : (options.calls || options.day ? requestedDays : recentLogDays(requestedDays, now));
  const report = await buildReport({
    aks: resolved.matches,
    ...window,
    now,
    logDays,
    limit: options.limit,
    client
  });
  if (resolved.expandedFrom) report.expandedFrom = resolved.expandedFrom.label;
  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printReport(report);
}

main().catch((error) => {
  console.error(`❌ ${error.message}`);
  process.exit(1);
});
