# Bella OpenAPI 账单与调用成本

按密钥和日期查询 Bella OpenAPI 的月成本、日成本、调用次数和单次成本。控制台在 `https://ait.ke.com/billing` 与 `https://ait.ke.com/logs`。

脚本只读。登录态从 Chrome 扩展读取，分别缓存到 `~/.shrimp/skills/live-inspector/bella_openapi_cookie.json` 和 `ait_openapi_cookie.json`。

## 口径

| 问题 | 数据来源 | 能查的日期 |
| :--- | :--- | :--- |
| 月成本 | `POST https://bella-openapi.ke.com/console/billing/records`，`granularity=month` | 2026-06 起的整月。当月通常还没有月账单 |
| 日成本 | 同一接口，`granularity=day` | 只支持本月 1 日至昨天。更早的日期接口会拒绝 |
| 调用次数、单次成本 | `POST https://ait.ke.com/api/logs` | 只保留最近几天。单日默认最多 1000 条，达到上限时费用不是全天合计 |

日成本和月成本以账单金额为准。日志里的 `data_info_msg_cost` 只用来看单次分布，不能代替正式账单。日志条数为 0 时，可能是没有调用，也可能是日志已过期。

主 key 本身常常不能直接计费。传入「家装智慧工地」时，脚本展开为其下可直接计费的子 key。人名会命中多个密钥，需要写成 `租赁迭代/张林` 这种路径。

## 命令

```bash
node scripts/bella_billing_query.js keys 家装
node scripts/bella_billing_query.js report "家装智慧工地/整洁度" --month 2026-11
node scripts/bella_billing_query.js report "整洁度" --from 2026-12-01 --to 2026-12-03
node scripts/bella_billing_query.js report "整洁度" --day 2026-12-02
node scripts/bella_billing_query.js report "家装智慧工地" --month 2026-11 --json
```

不传日期时，查本月 1 日至今天：已出日账单，加上最近 7 天里落在这个区间的日志。`--calls` 强制查全部指定日期的日志。`--no-calls` 只查账单。

交付时分开写三日成本、月成本和日志单次成本。日账单查不到的历史日期，明确说限制，并改用 `--month` 给整月成本。不要把截断后的日志费用说成全天成本。
