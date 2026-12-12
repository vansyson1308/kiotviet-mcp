# kiotviet-mcp

A voice-first [Model Context Protocol](https://modelcontextprotocol.io) server for shops that run on **KiotViet**, the POS used by a very large number of Vietnamese grocery and convenience stores.

It lets any MCP client (Alexa+, Claude, IDE agents, your own Bedrock agent) answer a shop owner's questions in one spoken sentence:

- "What's running low?"
- "How many cartons of milk do we have?"
- "How were sales yesterday?"
- "What sold best this week?"
- "How much milk will we sell this week?"
- "What should I reorder?" → "Draft it." → "Yes, send it."

Every tool returns two things:
- `content[0].text`: a sentence written to be spoken, at most 35 words, with rounded numbers and units, and never more than 3 list items read aloud.
- `structuredContent`: data that matches the tool's declared `outputSchema`.

Tools carry MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`).

It was extracted from **ShopVoice**, the Alexa+ MCP project in [vansyson1308/groceryclaw](https://github.com/vansyson1308/groceryclaw), built for the *Build, Ship, Shape* Amazon Developer Hackathon. This package has no GroceryClaw dependencies: it talks to the KiotViet Public API directly.

## Tools

| Tool | Type | What it does |
|---|---|---|
| `get_low_stock` | read | Products at or below KiotViet `minQuantity`, most urgent first by days of cover (see [Demand model](#demand-model)) |
| `get_stock_level` | read | On hand plus days of cover for a product name, product code or barcode; asks which one when several match |
| `get_sales_summary` | read | Today, yesterday, the last 7 days or the last 28 days, against the previous equal period (same weekday last week for single days) |
| `get_top_movers` | read | Top or bottom sellers by units |
| `suggest_reorder` | read | Items at their minimum **or** likely to sell out before a reorder could arrive; orders up to the service-level quantile of demand over lead time + cover days, with each item's stock-out risk |
| `forecast_demand` | read | Expected units for the next 1–14 days with a likely range (10th–90th percentile), busiest weekday, days of cover and the chance of selling out |
| `create_purchase_order_draft` | write, not destructive | Drafts a purchase order and returns a `confirmation_token` valid for 5 minutes. **Nothing is sent yet.** |
| `confirm_purchase_order` | write, destructive, idempotent | Sends the draft to KiotViet (`POST /purchaseorders`), only with the token |

It also exposes a resource, `shop://profile`. Start with `--read-only` to hide the two purchase-order tools entirely.

## Quick start

```bash
npm install
npm run build

# Try it without KiotViet credentials (built-in demo shop), over stdio:
node dist/cli.js --demo

# Real shop:
export KIOTVIET_CLIENT_ID=... KIOTVIET_CLIENT_SECRET=... KIOTVIET_RETAILER=your-retailer
export KIOTVIET_BRANCH_ID=12345   # optional, used for purchase orders
node dist/cli.js                  # stdio
KIOTVIET_MCP_TOKEN=$(openssl rand -hex 24) node dist/cli.js --http 8787   # Streamable HTTP on 127.0.0.1:8787/mcp
```

### Claude Desktop / any stdio client

```json
{
  "mcpServers": {
    "kiotviet": {
      "command": "node",
      "args": ["/path/to/kiotviet-mcp/dist/cli.js", "--read-only"],
      "env": { "KIOTVIET_CLIENT_ID": "...", "KIOTVIET_CLIENT_SECRET": "...", "KIOTVIET_RETAILER": "..." }
    }
  }
}
```

### Inspect it

```bash
npx @modelcontextprotocol/inspector@2.8.0 --cli node dist/cli.js -e KIOTVIET_MCP_DEMO=1 --method tools/list
```

## Demand model

Every number about the future (days of cover, reorder quantities, `forecast_demand`) comes from one small model in [`src/forecast.ts`](src/forecast.ts). It has no dependencies and runs on the 28 days of invoices the server already reads.

- **Sold-out days are not read as zero demand.** KiotViet records what was sold, not what customers wanted. A run of zero-sales days that would be very unlikely for that product (under 1% under its own demand distribution) is treated as a stock-out and left out of the fit. A plain average reads those days as "nobody wanted it" and orders less, which causes the next stock-out.
- **Weekday profile.** Each weekday gets a multiplier, shrunk toward 1 when there is little data, so a Saturday-heavy item is covered for the coming Saturday.
- **Recent days count more** (half-life 10 days).
- **Slow, lumpy items** (sold on fewer than about 3 days in 4 and under 2 units a day on average) use the Teunter–Syntetos–Babai method instead of a daily average. Their ordinary quiet days are not mistaken for stock-outs, because a few zero days in a row are likely for them.
- **Uncertainty.** Demand over a horizon is negative binomial, with over-dispersion estimated from the item's own residuals plus the error in the estimated level. That gives quantiles, the stock-out probability and an order-up-to level for a chosen service level.

Options: `--service-level 0.95` (or `KIOTVIET_SERVICE_LEVEL`) is the chance of not selling out before the next delivery that reorder quantities aim for; `--lead-time 2` (or `KIOTVIET_LEAD_TIME_DAYS`) is the supplier lead time in days.

### Backtest

`node bench/backtest.mjs` (after `npm run build`) simulates 45 products for 150 days, 30 daily sellers with a weekend peak and 15 slow movers, with a 2-day lead time. Sales history is censored exactly as in a real shop: sold = min(demand, stock). It compares the previous rule (reorder at the KiotViet minimum, (lead + cover) × 14-day average) with the model. Seed 7:

| Policy | Fill rate | Product-days sold out | Average stock (days of demand) | Orders |
|---|---|---|---|---|
| previous rule, 7 days cover | 91.0% | 11.5% | 3.8 | 849 |
| previous rule, 10 days cover | 93.0% | 8.8% | 5.6 | 589 |
| previous rule, 14 days cover | 94.9% | 6.0% | 8.1 | 433 |
| model, 7 days cover, service 0.90 | 96.7% | 4.5% | 7.6 | 654 |
| model, 7 days cover, service 0.95 | 97.4% | 3.6% | 8.9 | 627 |
| model, 7 days cover, service 0.98 | 98.3% | 2.5% | 10.7 | 603 |

With less stock than the previous rule at 14 days of cover, the model at service 0.90 sells out on 4.5% of product-days instead of 6.0%. It places more, smaller orders. These are simulated numbers, not measurements from a real shop; a test runs a shorter version on two seeds and fails if the model stops beating the previous rule.

## How it uses the KiotViet Public API

- **Auth:** `POST https://id.kiotviet.vn/connect/token` (client credentials, scope `PublicApi.Access`). The token is cached until shortly before it expires, and every call sends `Authorization: Bearer …` plus the `Retailer` header.
- **Products:** `GET /products?includeInventory=true` (paged by 100). On hand is summed across branches (`onHand − reserved`), and the minimum stock comes from `minQuantity`.
- **Sales:** `GET /invoices?fromPurchaseDate=…&toPurchaseDate=…` for the last 28 days, aggregated from `invoiceDetails` by product code. Cancelled invoices are skipped.
- **Purchase orders:** `POST /purchaseorders`, and only from `confirm_purchase_order`.

Responses are read defensively, so missing fields fall back to safe defaults. A snapshot is cached for 60 seconds to stay within API rate limits.

## Safety

- Two-step writes. The draft token is random (96 bits), stored only as a SHA-256 hash, expires after 5 minutes, and confirming twice sends nothing new.
- The HTTP mode binds to `127.0.0.1`, requires a bearer token (compared in constant time), and rejects non-loopback browser `Origin`s, which protects against DNS rebinding.
- KiotViet credentials are read from the environment only and never logged.

## Development

```bash
npm test   # builds, then runs node:test against a fake KiotViet API, the demo shop and the backtest
node bench/backtest.mjs --seed 7 --days 150   # full backtest table
```

Pinned: `@modelcontextprotocol/sdk` 1.30.1 (MCP protocol 2025-11-25), `zod` 4.6.5, Node ≥ 20.

## License

MIT, see [LICENSE](LICENSE).
