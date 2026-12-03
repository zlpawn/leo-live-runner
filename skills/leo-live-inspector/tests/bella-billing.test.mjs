import test from 'node:test';
import assert from 'node:assert/strict';

import {
  billPlan,
  buildReport,
  flattenAks,
  resolveAks,
  resolveWindow,
  sumAmounts,
  summarizeCalls
} from '../scripts/common/bella_billing.js';

const tree = [
  {
    code: 'ak-parent',
    name: '家装智慧工地',
    akDisplay: '8a****9277',
    ownerType: 'project',
    ownerName: '智慧工地',
    directPermission: false,
    children: [
      { code: 'ak-clean', name: '整洁度', akDisplay: '0a****91d7', ownerType: 'project', ownerName: '王磊', directPermission: true, children: [] },
      { code: 'ak-sweep', name: '打扫识别', akDisplay: 'fd****e0fd', ownerType: 'project', ownerName: '王磊', directPermission: true, children: [] }
    ]
  },
  { code: 'ak-person', name: '张林', akDisplay: 'f8****d89c', ownerType: 'person', ownerName: '张林', directPermission: true, children: [] },
  {
    code: 'ak-rent',
    name: '租赁迭代',
    ownerType: 'project',
    ownerName: 'IoT',
    directPermission: false,
    children: [
      { code: 'ak-rent-zhang', name: '张林', akDisplay: '5e****face', ownerType: 'project', ownerName: 'IoT', directPermission: true, children: [] }
    ]
  }
];

const now = new Date(2026, 11, 3, 16, 30);

test('resolves a child key and expands a parent to billable children', () => {
  const flat = flattenAks(tree);
  assert.deepEqual(resolveAks(flat, '整洁度').matches.map((item) => item.code), ['ak-clean']);
  assert.deepEqual(resolveAks(flat, '家装智慧工地/整洁度').matches.map((item) => item.code), ['ak-clean']);
  const parent = resolveAks(flat, '家装智慧工地');
  assert.equal(parent.expandedFrom.label, '家装智慧工地');
  assert.deepEqual(parent.matches.map((item) => item.name), ['整洁度', '打扫识别']);
  assert.equal(resolveAks(flat, '张林').ambiguous, true);
  assert.equal(resolveAks(flat, '张林').matches.length, 2);
});

test('plans month bills for a full past month and day bills only through yesterday', () => {
  const november = billPlan('2026-11-01', '2026-11-30', now, { forceMonth: true });
  assert.deepEqual(november.monthQueries, ['2026-11']);
  assert.deepEqual(november.dayBills, []);
  assert.deepEqual(november.skippedDayBills, []);

  const earlyDecember = billPlan('2026-12-01', '2026-12-03', now);
  assert.deepEqual(earlyDecember.monthQueries, []);
  assert.deepEqual(earlyDecember.dayBills, ['2026-12-01', '2026-12-02']);
  assert.deepEqual(earlyDecember.skippedDayBills.map((item) => item.day), ['2026-12-03']);
});

test('default window is the current month through today', () => {
  assert.deepEqual(resolveWindow({ now }), {
    from: '2026-12-01',
    to: '2026-12-03',
    forceMonth: false
  });
});

test('sums split bill rows and marks a capped log page', async () => {
  const rows = [
    { pt: '20261201000000', akCode: 'ak-clean', model: 'qwen3.8-flash', amount: 111.5401 },
    { pt: '20261201000000', akCode: 'ak-clean', model: 'qwen3.8-flash', amount: 0.0183 }
  ];
  assert.equal(sumAmounts(rows, (row) => ({ day: '2026-12-01', model: row.model })).at(0).amount, 111.5584);
  assert.equal(summarizeCalls([
    { data_info_msg_cost: 0.2 },
    { data_info_msg_cost: 0.8 }
  ], 2).capped, true);

  const report = await buildReport({
    aks: [{ code: 'ak-clean', label: '家装智慧工地 / 整洁度', display: '0a****91d7' }],
    from: '2026-12-01',
    to: '2026-12-02',
    now,
    logDays: ['2026-12-02'],
    limit: 1000,
    client: {
      async records() {
        return { rows, truncated: false };
      },
      async logs() {
        return [{ data_info_msg_cost: 0.5 }, { data_info_msg_cost: 1.5 }];
      }
    }
  });
  assert.equal(report.dailyTotal, 111.5584);
  assert.equal(report.calls[0].count, 2);
  assert.equal(report.calls[0].avg, 1);
  assert.equal(report.calls[0].capped, false);
});
