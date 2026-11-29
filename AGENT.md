# AGENT.md

## What the agent is

A shopping concierge for one person. The person sets preferences and a budget once; the agent searches, compares, adds to a cart, verifies the cart and stops at the checkout handoff. Identity, money and the final decision stay with the person.

## Architecture

```
web console (127.0.0.1, SSE) ──► service: one run at a time, keeps running with the page closed
                                   │
                                   ▼
            Planner ──proposes──► Gate ──allow──► Adapter ──► shop
       (DeepSeek or fixed flow)    │                (mock.shop GraphQL | Shop MCP for TALA/AYBL)
                                   │deny → reason back to planner, pick another candidate
                                   │stop → stop report, hand back to the person
                                   ▼
                    audit.jsonl + state.json checkpoint + stop-report.md (runs/<id>/)
```

- **Planner** (`src/planner.ts`, `src/deepseek.ts`, `src/real-planner.ts`): only chooses the next action. It cannot reach a shop by itself.
- **Gate** (`src/gate.ts`): a pure function `check(action, state, policy) → allow | deny | stop`. The safety rules live here and in the adapters, not in the prompt, so they hold whichever model is plugged in.
- **Adapters** (`src/adapters/`): the only code that talks to shops. Product data the adapter returns is what the Gate trusts.
- **Runner** (`src/runner.ts`): the loop, checkpoints after every step, resume after a stop, cost tracking.

The concierge shops anonymously: it never logs in and never reads the user's browser cookies or session. The handoff link carries that anonymous cart's id, and signing in happens on the store's own page. Whether that anonymous cart later merges into an account cart after login is store-dependent and has not been verified.

## Tools (the only things the model can call)

| Tool | Does | Writes to the shop |
|---|---|---|
| `search` | search one allowlisted site | no |
| `inspect` | product details, variants, stock, price | no |
| `read_reviews` | review evidence (fixed data on mock.shop, rating summary on real stores) | no |
| `compare` | compare inspected candidates locally | no |
| `add_cart` | add one verified variant | yes |
| `verify_cart` | read the cart back and compare variant, quantity, price, currency | no (mock.shop may repair once) |
| `prepare_checkout` | get the checkout handoff link; never opens it | no |
| `stop` | the model stops on its own | no |

There is no "click", "run JavaScript", "fill form", "log in" or "pay" tool. Tool schemas are generated from `src/actions.ts` (`npm run tools:export` → `tools.openai.json`). `pageState` and `domain` are not in the model's schema: page state comes from the adapter, and the domain is filled in by the runner from the site the model picked.

## Model

- **Protocol, not vendor**: any OpenAI Chat Completions or Anthropic Messages endpoint (Base URL + model + key), set in the console's Model card or by environment variables. Tool calls use `tool_choice: required` (OpenAI) / `any` (Anthropic).
- **No key = $0**: `npm test`, `npm run demo`, *Use Alex's example* and a keyless *Ask* use a fixed flow with no model on the Demo shop. It is also the fallback when a model misbehaves (2 invalid tool calls, or 3 Gate denials in a row).
- **Tested models and prices** (`policy/pricing.json`, read from DeepSeek's pricing page on 2026-11-28): `deepseek-flash` and `deepseek-v4-pro`, both run live over both protocols. A typical real-shop run with `deepseek-flash` costs about $0.004. `deepseek-flash` also reads product photos (men's/women's check); `deepseek-v4-pro` is never sent one.
- **Caps**: a priced model is capped at $0.20 per task, reserved at the peak rate. A model with no entry in `policy/pricing.json` has a **token** cap (`taskTokenLimit`), not a dollar cap, and its cost shows as "cost unknown".
- Cost per step comes from the API's `usage` field and is shown live in the console.

## Track

Life Admin: a household shopping chore, done end to end and stopped before anything is paid. The agent uses the stores' official channels (Storefront GraphQL, Shop MCP) rather than browser automation, on purpose: it is more reliable and stays inside what the merchants allow.

## Example user

`fixtures/demo-user.json` is a fictional user (Alex, London, GBP for real stores, CAD budget for mock.shop). It holds no address, email, phone or payment data. Importing it never starts shopping by itself.
