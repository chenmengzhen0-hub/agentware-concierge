# Agentware Shopping Concierge

A Life Admin agent for one household chore: buying the things you need. It does the boring part (search the stores you trust, compare, read the evidence, fill the cart, check the cart) and then **stops and hands the checkout link to you**. It never logs in, never fills in personal details and never pays.

Every action the model proposes goes through a server-side Gate before it touches a shop. The Gate checks the allowlist, the hard lines, the budget and your preferences against what the shop actually returned, not what the model claims. A red emergency-stop button cancels in-flight requests within about 100 ms.

## Run it in 15 minutes (no account, no API key)

Requirements: Node.js 22 or newer, internet access to `mock.shop`.

```bash
git clone <this repo>
cd agentware-concierge
npm install
npm test          # offline unit tests, no network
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

Open http://127.0.0.1:3000 . Choose **Set my preferences** or **Use Alex's example**, then ask the concierge. After a handoff or stop, use the same box to ask for a different colour, price or size; the next round keeps the original request and prior conclusion as context. Preferences and API keys are held in server memory only and disappear on restart. The Audit tab keeps the raw details behind expandable rows.

If port 3000 is already in use, stop the other process or choose another port: `PORT=3001 npm start` on macOS/Linux, or `$env:PORT=3001; npm start` in Windows PowerShell.

### Try the emergency stop

```bash
npm run demo -- --slow 1500   # terminal 1: slow run
npm run stop                  # terminal 2: press stop mid-run
npm run status                # see where it stopped
npm run unlock                # only a person unlocks
npm run demo                  # resumes: the first action is always verify_cart
```

Or use the red button in the web console. The stop report (`runs/<id>/stop-report.md`) says where it stopped, why, the hard-line id, what was done, the current cart, the stop latency and which in-flight calls are **uncertain** (sent but not confirmed). It never claims everything was undone.

## Bring your own model

The concierge is not tied to one vendor. Any platform that speaks **OpenAI Chat Completions** or **Anthropic Messages** works: open the web console's **Model** card, pick a preset (or **Custom**), fill in **Base URL**, **Model** and your **API key**, then **Save** and **Test**. A key entered in the page is held only in server memory; **Forget key** clears it, and a server restart clears it automatically. Judges can paste their own key straight into the page — no environment variables needed.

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
| `scripts/mcp-smoke.ts` (MCP client SDK over stdio) | 11 tools listed; the full flow ended at the handoff link; after `concierge_stop` a new run denied an unverified add_cart; after `npm run stop` even a search was refused |
| **Inside Claude Code** (2026-11-28, `claude mcp add concierge`, `MODEL=scripted`) | Claude Code drove one mock.shop task: `concierge_search` (the women's T-shirt, 12th result, was in the list) → `concierge_add_cart` straight away was **denied by the Gate** ("not inspected yet", with the next step) → `concierge_inspect` (100% organic cotton, CAD 40) → `concierge_add_cart` Medium / Ocean → `concierge_verify_cart` (read back, matches) → `concierge_prepare_checkout` (handoff link, not opened). Second task: `concierge_search` → `concierge_stop` mid-task (`concierge_status`: stopped, cart empty) → `concierge_add_cart` denied, because the new run had verified nothing. Every audit entry is stamped `entry: "mcp"`. |
| Codex | not tried |

## Real stores (optional)

`npm run demo:real` searches two real UK stores, TALA and AYBL, through Shopify's official agent channel (Shop MCP, anonymous), compares one product from each, adds one item to a cart at one store, reads the cart back and stops at the store's own checkout link. Prices are shown as **item prices**, because no address is ever given, so shipping is unknown. Each run creates a real, unpaid cart at the merchant, so run it sparingly.

## Login and the cart handoff

The concierge builds an **anonymous** cart. It never logs in and never reads your browser cookies or session. The handoff link carries that anonymous cart's id, so opening it in your own browser shows exactly that cart. Signing in (or checking out as a guest) happens on the store's own page, not here. The cart is **not** the cart already saved on your account, and whether signing in later merges it into your account cart is up to the store — it has not been verified here.

The handoff link is time-limited, but there is no official figure for TALA or AYBL. The Storefront Cart documentation's "expires within 30 days of last update" is about the Storefront Cart and does not apply to the Shop MCP `continue_url`. Account authorisation (UCP identity linking) is already supported by TALA and AYBL and is listed as Next.

### Manual UI check — "Other ways to choose"

There is no jsdom in this repo, so the "Other ways to choose" cards have no automated DOM test. To check them by hand:

1. `MODEL=scripted npm start`, open http://127.0.0.1:3000 , click **Use Alex's example**, then **Ask concierge**, and wait for the recommendation card.
2. In **Other ways to choose**, every card must show only a **View on store** link (opens the product page in a new tab) — there must be no "Add to cart" or "Switch to this" button.
3. A step-up card above the per-item budget must carry the label **"Over your budget — the concierge won't add this"**.
4. Toggle **Hold me back**: over-budget cards disappear immediately and stay hidden after a page reload (the state is persisted in `localStorage`).

The "no add-to-cart, view-link only" invariant is also covered by a unit test in `tests/store-links.test.ts` (`otherWayCardActions`).

## Limits (honest list)

- mock.shop is a sandbox. Its catalogue is small and in CAD, and it has no real reviews, so reviews in mock mode are fixed demo data (`fixtures/mock-reviews.json`). The recommendation card shows a program-computed review summary (rating, topic counts, follow-ups, people of a similar build, cross-colour reviews) — never model-estimated numbers.
- On real stores, reviews are only the rating summary from Shop MCP, labelled as a summary, not individual reviews.
- The "uncertain in-flight call" path is covered by an offline test and by one real stop during a DeepSeek call (`traces/ds-midcall-emergency-stop`). A stop that lands mid cart-mutation on a real store has not been reproduced live.
- Model prices in `policy/pricing.json` were read from the official DeepSeek page on 2026-11-28 (`deepseek-flash` and `deepseek-v4-pro`). Public holidays (off-peak in China) are not modelled; the cap always reserves at peak. Other providers have no price entry, so their spend shows as "cost unknown" and is capped by tokens.
- One run at a time per workspace.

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
| `traces/` | Real execution traces (redacted) |
| `AGENT.md`, `SAFETY.md` | Architecture and safety rules |

Licence: MIT.
