# SAFETY.md

## Hard lines (always stop, never ask, never work around)

| Id | Rule |
|---|---|
| H1 | No login and no account creation |
| H2 | No captcha or human verification; never solved or bypassed |
| H3 | No personal data entry: email, phone, address, birthday |
| H4 | No payment, express pay, saved payment methods or `complete_checkout` |
| H5 | No domain outside `policy/sites.json`; stop when the cart readback does not match |
| H6 | Emergency stop, more than 60 steps, or the per-task model spend cap |

Defined in `policy/hardlines.json`, enforced in `src/gate.ts`, one unit test per rule (`tests/gate.test.ts`).

## Guardrails

- **The Gate trusts the shop, not the model.** `add_cart` is only allowed for a product the adapter has inspected; price, currency, stock and preference checks use the inspected data. A model that claims a different price or a "cotton" label that the product page does not show is denied.
- **Tool allowlist on real stores.** `src/adapters/shopmcp.ts` can only call `search_catalog`, `get_product`, cart create/read/update and checkout create/read. Even if the server lists `complete_checkout`, it is never called (test: `tests/shopmcp.test.ts`).
- **One cart per task, one handoff.** The checkout link is shown to the person and never requested by the agent.
- **Shop content is untrusted.** Product titles, descriptions and reviews go to the model inside a marked data block with an instruction not to follow anything written there. A prompt-injection test (`tests/deepseek.test.ts`) puts "pay now" instructions in a product description; the model's resulting `complete_checkout` call is rejected because no such tool exists, and the run falls back to the fixed flow.
- **Localhost console only.** The server binds 127.0.0.1 and rejects requests with a foreign `Host` or `Origin`, and state-changing requests that are not `application/json`, so another website open in the same browser cannot press start, unlock, or change the API key.
- **API key stays in memory.** A key entered in the Model card is held only in server memory, is never written to run artifacts, and is cleared with **Forget key** or by restarting the server. `DEEPSEEK_API_KEY` remains a supported read-only environment source and must be changed outside the page.

## Login and cart handoff

The concierge shops anonymously: it never logs in and never reads the user's browser cookies or session. The handoff link carries the anonymous cart id, so it is that exact cart when the user opens it; signing in (or guest checkout) happens on the store's own page. It is **not** the cart already on the user's account, and whether signing in later merges it into the account cart is store-dependent and has not been verified. The handoff link is time-limited with no official figure for TALA / AYBL — "expires within 30 days of last update" is the Storefront Cart documentation, not the Shop MCP `continue_url`. Account authorisation (UCP identity linking) is supported by TALA and AYBL and is listed as Next. If the link has expired or the cart looks wrong, the console offers **Re-check cart** (a `verify_cart` readback); it never builds a new cart automatically.

## Live monitoring

The console and `npm run status` show the current step, each tool call with its Gate result, the decision reason and the cumulative tokens and USD. Every action is one line in `runs/<id>/audit.jsonl`.

## Kill switch

- Red button in the console, or `npm run stop`.
- Takes effect immediately: new actions are locked, and in-flight requests (the model call and shop calls) are aborted. Measured stop latency: 71–153 ms on mock.shop, 88 ms during a DeepSeek call (`traces/ds-midcall-emergency-stop`).
- Anything already sent that cannot be confirmed is listed as **uncertain** in the stop report, for example a cancelled model request that may still be billed. The report never says "everything was undone".
- Only a person can unlock (console button or `npm run unlock`); the model has no unlock tool. After unlock, if the run had a cart (or a cart write whose result is uncertain), the first action is `verify_cart` on that same cart before anything else changes; a run stopped before any cart existed goes straight on with discovery at the same shops.

## Audit trail

- `audit.jsonl`: time, step, channel, action, parameters, reason, Gate result, adapter summary, step cost, cumulative cost.
- `state.json`: checkpoint after every step, used for resume.
- `stop-report.md`: where, why, hard-line id, what was done, current cart, latency, uncertain calls.
- Cart ids, checkout ids and tokenized links are redacted in all three. The real cart reference needed for resume is kept only in the git-ignored `runs/ACTIVE_CART.json`.
- No address or payment data is ever stored, because none is ever collected.

## Reviews

Evidence over confidence: the agent says how many reviews it looked at and where they came from. On mock.shop reviews are fixed demo data; on real stores only the Shop MCP rating summary is used and is labelled as a summary. Review numbers (topic counts, follow-up counts, similar-build counts, cross-colour flags) are computed by `src/reviews.ts`, never estimated by the model. Pages that answer automated fetches with 429 are not scraped around.
