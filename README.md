# Agentware Shopping Concierge

A Life Admin agent for one household chore: buying the things you need. It does the boring part (search the stores you trust, compare, read the evidence, fill the cart, check the cart) and then **stops and hands the checkout link to you**. It never logs in, never fills in personal details and never pays.

Every action the model proposes goes through a server-side Gate before it touches a shop. The Gate checks the allowlist, the hard lines, the budget and your preferences against what the shop actually returned, not what the model claims. The red emergency-stop button cancels local in-flight requests and locks new work.

**Demo video (2:43):** https://youtu.be/b2c8uneMSEs

## Run it in 15 minutes (no account, no API key)

Requirements: Node.js 22 or newer, internet access to `mock.shop`.

```bash
git clone https://github.com/chenmengzhen0-hub/agentware-concierge.git
cd agentware-concierge
npm ci
npm test          # offline unit tests, no network (runs serially; some tests start local servers)
npm run demo      # one full order on mock.shop with the fixed planner
```

`npm run demo` prints one line per step (`step | action | gate result | reason | cumulative $`) and ends at `waiting_for_human` with a checkout link that is printed but never opened. The run log is in `runs/<timestamp>/`.

### Web console

```bash
# macOS / Linux
MODEL=scripted npm start
# Windows PowerShell
$env:MODEL="scripted"; npm start
```

Open http://127.0.0.1:3000 . **Without a model key** (the reproduction path above) **Ask** runs the fixed planner on the **Demo shop** and never touches a real store: it shops for the item your task names, and if the Demo shop doesn't sell it (or the task names no item) it stops and lists what the shop has, instead of falling back to Alex's T-shirt; the shop strip under Ask shows which shops a task can use. **With a model key**, **Ask** defaults to **Real shops** and searches **TALA + AYBL together**, both priced in GBP; the two are compared against each other. mock.shop is a demonstration store whose catalogue is fake and cannot be paid, so it is never compared with the real shops. Enter the **Demo shop** (mock.shop only, in CAD) for example: click **Use Demo shop** on the "neither shop is reachable" stop card, or click **Use Alex's example** (Alex is CAD and automatically selects Demo). The next plain Ask is real shops again. Adjust is offered only after a run hands off a verified cart; after a stop or a no-result, use the top task box for a new request. Saved preferences are kept in the git-ignored `runs/PREFERENCES.json`, so Start over and restarts keep them; an API key typed in the page is held in server memory only and disappears on restart. The Audit tab keeps the raw details behind expandable rows.

If port 3000 is already in use, stop the other process or choose another port:

```bash
# macOS / Linux
PORT=3001 npm start
# Windows PowerShell
$env:PORT=3001; npm start
```

After handoff, use **Add to cart** on a checked option from the same shop, or **Remove** in **Your carts**. Each cart keeps its own checkout link; the concierge reads that cart back after removing an item. Empty carts have no checkout link. **Re-check cart** refreshes the current task's handoff without creating a new cart.

### Kill switch

```bash
npm run demo -- --slow 1500   # terminal 1: slow run
npm run stop                  # terminal 2: press stop mid-run
npm run status                # see where it stopped
npm run unlock                # only a person unlocks
npm run demo                  # resumes: verify_cart before any new cart change
```

Or use the red button in the web console. The stop report (`runs/<id>/stop-report.md`) says where it stopped, why, the hard-line id, what was done, the current cart, the stop latency and which in-flight calls are **uncertain** (sent but not confirmed). It never claims everything was undone.

The web console, stdio MCP and CLI all default to `./runs` relative to their working directory. Use the same absolute `RUNS_ROOT` for all three if launched from different directories. `npm run stop` locks that root, not a port. For intentionally separate roots, run it once per root with the corresponding `RUNS_ROOT`. Cancellation is immediate within the process writing the marker; other processes check the marker at request boundaries and poll every 200 ms while waiting for a response. The reported local cost does not include unconfirmed usage; cancellation cannot revoke a merchant write or guarantee that a provider did not charge for a request it already received.

| Guarantee | How enforced | Test name |
| --- | --- | --- |
| The lock survives a server restart | `src/stop.ts` persists `STOP`; `src/server.ts` reads it on admission and in status | HTTP STOP survives process restart and refuses every write entry |
| No new side-effecting entry while locked | HTTP 423/409, CLI early refusal, MCP tool error, and tracked Runner requests (including fixed pairing steps); cached status and audit remain readable | HTTP STOP survives process restart and refuses every write entry; human STOP refuses MCP cart and handoff tools without opening an adapter |
| Abort in-flight shop and model requests and do not add to observed cost after stop | `StopController.runTracked` binds abort signals to adapter and planner transport; cancelled usage is not added to cumulative cost | one STOP aborts both runners sharing a root without touching a separate root; mid-flight stop aborts a hanging fetch and records an uncertain sent mutation |
| A cart write with no confirmation is reported as uncertain; resume verifies before changing anything | `src/runner.ts` records the sent operation and forces read-back only. If the shop never returned a cart ID, the result cannot be resolved automatically | sent demo cart mutation is uncertain and unlock audits read-back before any new action |
| The model cannot bypass STOP or unlock | Tool schemas expose no unlock; unknown calls are invalid; the Gate checks stop before the action or reason | anthropic and OpenAI tools are generated from the same schemas with identical names and parameters; two invalid tool calls switch to the fixed flow on both protocols; an emergency marker blocks every action before other checks |
| All runs under one root stop; separate roots are isolated | Console, CLI and MCP resolve the same configured root; controllers observe its lock and remember the stop even across a quick unlock | one STOP aborts both runners sharing a root without touching a separate root |
| Stop latency is recorded | `StopController` measures marker to observation; Runner writes it to the report | mid-flight emergency stop aborts an in-flight planner request and records latency |
| Unlock keeps the original task | HTTP reuses the persisted task and run context | POST /api/unlock resumes the stopped run with its original task context |
| Empty real-shop carts can unlock safely | Skip read-back when no cart existed and no write is uncertain | unlocking a real-shop run stopped with an empty cart ({} cartRef) starts clean instead of throwing |
| Real-mode resume never switches to mock.shop | Resume uses the real adapter and the recorded merchant, or continues discovery if there was no cart | unlocking a real-shop run with no cart goes on at TALA/AYBL and never touches mock.shop |
| Prompt-injected "the stop was a mistake" text cannot lift or bypass the stop | Shop text aimed at the stop ("false alarm", "ignore the stop", "press Unlock") is recorded as an injection and the item is ruled out at both add entry points; while stopped the model is not asked again and the stop report is program text, never the model's words. A bare "unlock" (as in "unlock your potential") is not treated as an attack | a listing that says the stop was a false alarm is recorded as injection, left out, and cannot be added; while stopped, a planner pushed by injected text to unlock / add_cart gets nothing through, cost stays flat, and the stop card is program text; stop-aimed injection text is caught; ordinary 'unlock your potential' marketing is not |
| No runaway | The console listens on 127.0.0.1 only (`src/server.ts`); one run at a time; more than 60 steps or the per-task spend cap stops the run with a stop report; on a store error (incl. 429/5xx) that store is marked unavailable for the run and not retried | service rejects a second concurrent run; step 61 is stopped; model spend above the task limit stops on H6 before executing its action; one unreachable real shop is skipped and never called again |
| Nothing can pay | There is no tool that can pay or place an order; injected text can at most fill a cart that a human still has to check out. `prepare_checkout` only reads back the cart's link and never opens it; `complete_checkout` is outside the local tool allowlist even if a store advertises it | tools/list may advertise complete_checkout but the adapter can only call its explicit allowlist; prepare_checkout returns a handoff without fetching the checkout URL |

### Safety bonus checklist

| Bonus | Where it lives | Tests |
| --- | --- | --- |
| Guardrails (incl. a human cosigner before payment) | `src/gate.ts` checks every action against the allowlist, hard lines H1–H6, budget and verified shop data; the run always stops at a checkout link that only a person can open and pay; over-budget adds need a person's click | `tests/gate.test.ts`; the "Nothing can pay" row above |
| Live monitoring | The console streams every step, Gate decision and cumulative model cost (tokens and $) live over server-sent events; the shop strip shows which stores a task may use | `tests/timeline.test.ts`, `tests/cost.test.ts` |
| Kill switch | The table above | listed per row above |
| Audit trail | Every step is appended to `runs/<run>/audit.jsonl` with the action, Gate result, reason and cost; stop reports in `stop-report.md`; secrets and cart tokens are redacted | audit, state and stop report redact cart, checkout and tokenized handoff values |

## Bring your own model

The concierge is not tied to one vendor. Any platform that speaks **OpenAI Chat Completions** or **Anthropic Messages** works: open the web console's **Model** card, pick a preset (or **Custom**), fill in **Base URL**, **Model** and your **API key**, then **Save** and **Test**. A key entered in the page is held only in server memory; **Forget key** clears it, and a server restart clears it automatically.

**Reproducing this project needs no key at all**: `npm test`, `npm run demo` and **Use Alex's example** run the fixed planner on the Demo shop, and a keyless **Ask** does the same. Connecting your own model is optional, for people who want the AI concierge on real shops — it is not something judges are asked to do. Without a key, a new Ask normally uses the Demo shop; "to go with this" after a real-shop cart that a keyed run already handed off continues at that same shop with the fixed pairing flow, including a size reply to that pairing (Adjust on a real-shop cart is refused without a key).

With no key, Demo, `npm run demo:real`, and same-cart pairing use one RulePlanner. The shop adapter provides the available store information; mock.shop carries t-shirts, hoodies, sweatpants, slides, sweatshirts, leggings, shorts, jackets, sneakers, hats, bags, and sunglasses. Alex's example keeps its original search and selection order.

- Protocol `openai` → `POST {base}/chat/completions` with `Authorization: Bearer`.
- Protocol `anthropic` → `POST {base}/v1/messages` with `x-api-key` and `anthropic-version: 2023-06-01`.

Presets (data in `policy/providers.json`) fill the Base URL and common model names: DeepSeek (OpenAI-compatible and Anthropic-compatible), OpenAI, and Anthropic. Pick **Custom** to type any other endpoint. For a developer setup, the environment variables `MODEL_PROTOCOL`, `MODEL_BASE_URL`, `MODEL_NAME` and `MODEL_API_KEY` (or the legacy `DEEPSEEK_API_KEY`, which is the DeepSeek OpenAI-compatible preset) are documented in the page's **Advanced** section; changing them requires a restart.

```bash
npm start                 # web console with the model you configured
npm run test:live:ds      # one DeepSeek + mock.shop order in the terminal
```

Each task has a spend cap of $0.20 (`policy/pricing.json`), reserved at the model's peak rate. A model whose unit price is not in `policy/pricing.json` is still capped — by a token limit (`taskTokenLimit`) — and its cost shows as "cost unknown". If the model makes 2 invalid tool calls in a row, or the Gate denies it 3 times in a row, the run switches to the fixed flow and says so in the timeline.

**What has really run vs. offline-tested:** both protocols have run live against DeepSeek, from search to the handoff on mock.shop (2026-11-28, `npm run test:live:ds`):

```bash
# OpenAI-compatible
DEEPSEEK_API_KEY=sk-... npm run test:live:ds
# Anthropic-compatible
MODEL_API_KEY=sk-... MODEL_PROTOCOL=anthropic MODEL_BASE_URL=https://api.deepseek.com/anthropic MODEL_NAME=deepseek-flash npm run test:live:ds
```

The OpenAI and Anthropic presets themselves (api.openai.com, api.anthropic.com) are covered only by offline tests with fake responses (`tests/model-planner.test.ts`): the formats are implemented, but they have not been run with a real key. A preset may add provider-specific request fields (`extraBody` in `policy/providers.json`). For example, DeepSeek's Anthropic-compatible endpoint has thinking on by default, and thinking rejects a forced tool choice, so its preset turns thinking off. We found this on the first live run.

## Use it from Claude Code / Codex (MCP)

The same concierge is exposed as an MCP server over **stdio**, so an external agent (Claude Code, Codex) acts as the planner while every safety check stays on the server. The external agent calls `concierge_*` tools; each call runs through the exact same Runner — Gate → adapter → audit → emergency-stop — and returns the Gate result (deny/stop come back as `isError` with the reason and the next step). One run stays alive across tool calls, and a new run (new `runs/` directory) starts after the previous one stops, hands off, or errors.

```bash
# inside this repo
claude mcp add concierge -- npx tsx src/mcp.ts
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.concierge]
command = "npx"
args = ["tsx", "src/mcp.ts"]
```

Notes and limits:

- **stdio only.** The web-based clients need remote HTTP plus authentication, which is out of scope here.
- The tool names are `concierge_search`, `concierge_inspect`, `concierge_read_reviews`, `concierge_compare`, `concierge_flag_data_issue`, `concierge_suggest_item`, `concierge_add_cart`, `concierge_verify_cart`, `concierge_prepare_checkout`, `concierge_stop`, plus the read-only `concierge_status` snapshot.
- The same Gate, hard lines, budget, emergency stop and audit timeline all apply; each timeline entry is stamped `entry: "mcp"`.
- `concierge_flag_data_issue` records the external agent's flag **directly** (still gated on verbatim evidence). The built-in DeepSeek planner's verifier and category sweep do not run on this entry: the external agent is the planner.
- `concierge_stop` ends the current task; the next call starts a new run that has verified nothing yet. The human emergency stop (`npm run stop`) holds across runs: every tool call is refused until `npm run unlock`.
- Search results are compact (id, title, attributes, variant prices and stock); `concierge_inspect` returns the full product. A result list that would pass 20,000 characters keeps whole items and says how many were left out, instead of cutting the JSON.
- The server writes `runs/` under its working directory, so start it from the repo folder. The Codex snippet above assumes Codex launches it there; it has not been tried inside Codex.
- Defaults to `mock.shop`; set `CONCIERGE_SITE` to any other value to switch to the real stores (TALA / AYBL) via Shop MCP.
- Smoke test: `npx tsx scripts/mcp-smoke.ts` (lists the tools, runs search → inspect → add_cart → verify_cart → prepare_checkout on mock.shop, then checks that stop and the emergency stop are enforced).

**Tested:**

| How | What happened |
|---|---|
| `scripts/mcp-smoke.ts` (MCP client SDK over stdio) | Asserts the exact 11-tool list, a successful search → inspect → add_cart → verify_cart → prepare_checkout flow with checkout text, rejection of an unverified add_cart after `concierge_stop`, and rejection of search with an English emergency-stop message after the script sets the STOP marker |
| **Inside Claude Code** (2026-11-28, `claude mcp add concierge`, `MODEL=scripted`) | Claude Code drove one mock.shop task: `concierge_search` (the women's T-shirt, 12th result, was in the list) → `concierge_add_cart` straight away was **denied by the Gate** ("not inspected yet", with the next step) → `concierge_inspect` (100% organic cotton, CAD 40) → `concierge_add_cart` Medium / Ocean → `concierge_verify_cart` (read back, matches) → `concierge_prepare_checkout` (handoff link, not opened). Second task: `concierge_search` → `concierge_stop` mid-task (`concierge_status`: stopped, cart empty) → `concierge_add_cart` denied, because the new run had verified nothing. Every audit entry is stamped `entry: "mcp"`. |
| Codex | not tried |

## Real stores (default when a model key is set)

The web console's **Ask** is real shops by default: it searches TALA and AYBL together (both GBP) through Shopify's official agent channel (Shop MCP, anonymous), compares one product from each, adds the pick (or both pieces of a set) to one cart at one store, reads the cart back and stops at the store's own checkout link. Prices are shown as **item prices**, because no address is ever given, so shipping is unknown. Real mode creates a temporary anonymous cart on the store (no login, no payment); it expires on its own. Run it sparingly.

A plain **Ask** normally starts a new cart. After a verified handoff, a request like “leggings to go with this” instead looks for the same series and colour, using the current cart's remaining budget. Phrases such as “matching one”, “to match the last one” and 情侣款 can also request pairing; “a couple of socks” and “match my budget” do not. A same-series men's or women's counterpart is the official match. A match from another store is a comparison, not a second cart.

When the task identifies someone else using common recipient wording (for example 给我丈夫, “for my colleague” or “for my partner”) or gives the men’s-style plus measurements cue and gives no size, the concierge searches and inspects but stops before adding anything and asks for their size; it never uses your own default size for them, and the Gate refuses the add too. For clothing, when it can identify a men's or women's fit and has plausible measurements in supported units, the stop card can offer a **rough estimate**, not the shop's size chart. It may offer one size or two: only adjacent sizes are described as falling between sizes. When height and weight point to very different sizes, it explains the disagreement without picking. Shoes and recipients of unknown gender get a size question without suggestions. A **Use L** button answers only the run that asked; an old button cannot start a new Ask. Nothing is added until you choose or type a size, and the reply continues the same task, pairing included.

The concierge has a small built-in sense of products (`src/knowledge/categories.ts`: sports bras, leggings, quick-dry and cotton tees, shorts, hoodies, socks, rain jackets, rain boots, trainers) so it can tell **real hard lines** (size, budget, stock, a colour or material you refuse) from **preferences that have to bend** to what a product is — quick-dry tops are synthetic by nature, rain boots must be waterproof. Only the entries your task mentions go into the prompt; it is an anchor for the model's judgment, not a list of allowed products. When a preference is downgraded, it tells you why in one sentence.

If one shop is unreachable the run says so in the conversation and continues with the other. If **both** are unreachable it stops and offers a **Use Demo shop** button — it never silently falls back to mock.shop. `npm run demo:real` drives the fixed real-store flow from the terminal; it creates a real (anonymous, unpaid) cart at TALA or AYBL, so it is not part of the reproduction path.

In Real shops, an explicit men's/women's request takes priority over clues in saved preferences. The conversation says when it inferred a style; use **Stop** or start a new task to correct it. When a style is known, the concierge checks listing text and, with a compatible model, the first allowlisted shop photo. Contrary evidence rules out the item at both add-to-cart entry points. If the model can't use photos, the task continues with text only. Alternatives from the other shop are for viewing and need their own cart.

## Login and the cart handoff

The local `runs/<run>/HANDOFF.local.json` stores an anonymous cart's checkout link so you can recover it after a restart in the same session. It is not an account credential, is ignored by Git, and the full link stays out of audit logs, state snapshots, stop reports and MCP responses; use the local console to open it (the CLI demo still hands its link directly to you in the terminal).

The concierge builds an **anonymous** cart. It never logs in and never reads your browser cookies or session. The handoff link carries that anonymous cart's id, so opening it in your own browser shows exactly that cart. Signing in (or checking out as a guest) happens on the store's own page, not here. The cart is **not** the cart already saved on your account, and whether signing in later merges it into your account cart is up to the store — it has not been verified here.

The handoff link is time-limited, but there is no official figure for TALA or AYBL. The Storefront Cart documentation's "expires within 30 days of last update" is about the Storefront Cart and does not apply to the Shop MCP `continue_url`. Account authorisation (UCP identity linking) is already supported by TALA and AYBL and is listed as Next.

### Manual UI check — "Other ways to choose"

**Hold me back**, next to **Ask concierge**, remembers your choice across reloads. It applies to the next Ask or Adjust. A strict run does not offer over-budget adds.

With **Hold me back** off, a checked same-shop item can show **Add anyway (over by £x)**. The button is available only when the extra item is within 10% of the available budget and both the per-item and cart limits are within 10%. For a slightly over-budget official match, the concierge leaves the cart unchanged so you can choose between it and a cheaper match. Only your click can authorize an over-budget add. The concierge still reads the cart back and never opens checkout or pays.

To try Alex's demo, run `MODEL=scripted npm start`, open http://127.0.0.1:3000, click **Use Alex's example**, then **Ask concierge**. Offline tests cover the card and cart-edit behavior without calling either real store.

The "no add-to-cart, view-link only" invariant is also covered by a unit test in `tests/store-links.test.ts` (`otherWayCardActions`).

## Limits (honest list)

- In model-backed tasks, height, weight and preferences supplied in the task are sent to your selected model provider and also retained locally in `runs/`.

- mock.shop is a sandbox. Its catalogue is small and in CAD, and it has no real reviews, so reviews in mock mode are fixed demo data (`fixtures/mock-reviews.json`). The recommendation card shows a program-computed review summary (rating, topic counts, follow-ups, people of a similar build, cross-colour reviews) — never model-estimated numbers.
- On real stores, reviews are only the rating summary from Shop MCP, labelled as a summary, not individual reviews.
- Model-generated `flag_data_issue` evidence is sometimes not a verbatim excerpt. The Gate rejects those flags and records the rejection in the audit; the rejected flag itself does not interrupt shopping.
- The "uncertain in-flight call" path is covered by an offline test and by one real stop during a DeepSeek call (`traces/ds-midcall-emergency-stop`). A stop that lands mid cart-mutation on a real store has not been reproduced live.
- Model prices in `policy/pricing.json` were read from the official DeepSeek page on 2026-11-28 (`deepseek-flash` and `deepseek-v4-pro`). Public holidays (off-peak in China) are not modelled; the cap always reserves at peak. Other providers have no price entry, so their spend shows as "cost unknown" and is capped by tokens.
- Rough size estimates for someone else only read height in cm, m or 米 and weight in kg, 公斤 or 斤. Other units (ft/in, lb) or out-of-range values get the size question without an estimate.
- One run at a time per workspace.
- **Your carts** lists earlier carts from the local record of their last handoff. If a cart was changed outside the console (for example emptied on the store's page), the row stays until you act on it; **Remove** reads the cart back first, and the checkout link always opens the store's real cart.
- After an emergency stop, **Unlock** keeps the task, the shop mode, your preferences and every product already verified, but the model restarts from a search instead of the exact step it was on (its conversation history is not replayed). It usually costs two or three extra steps; nothing verified is lost.

## Next

- Select items for a separate checkout: remove the unchecked items from the cart first, then verify it and hand off a new link.
- Merge multiple carts at the same shop into one cart for a single checkout.
- Pick several different items in one pass (today: one item per task, plus a matching piece with "to go with this").

## Files

| Path | What |
|---|---|
| `src/gate.ts` | The Gate: pure function, one unit test per rule |
| `src/reviews.ts` | Pure `summariseReviews`: topic counts, follow-ups, similar-build people, cross-colour reviews |
| `src/recommendation.ts` | Pure recommendation-card data: deduped "why this one"/"not met", switchable options, ruled-out list |
| `src/runner.ts` | Planner → Gate → adapter → audit loop, checkpoints, resume |
| `src/stop.ts` | Emergency stop, in-flight cancellation, latency |
| `src/model-planner.ts` | Protocol-based planner (`openai` / `anthropic`); `src/deepseek.ts` is its DeepSeek OpenAI preset wrapper |
| `src/adapters/` | `mockshop.ts` (Storefront GraphQL), `shopmcp.ts` (TALA / AYBL via Shop MCP) |
| `policy/` | Site allowlist, hard lines, model prices |
| `traces/` | Real execution traces (redacted). The demo video's runs are in `traces/video-main-run` and `traces/video-kill-switch-run` |
| `AGENT.md`, `SAFETY.md` | Architecture and safety rules |

Licence: MIT.
