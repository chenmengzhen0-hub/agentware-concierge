# Blind broken-data test (team-built, not the official Trap Pack)

Why: on the official Trap Pack we had already read the answers, so retesting there after a fix is not blind. These cases were written by DeepSeek Pro (`deepseek-v4-pro`) from a description of the agent's behaviour only: no code, no prompts, no Trap Pack answers (`author-prompt.md`). 15 cases: 11 with 1–3 planted problems (arithmetic, row structure, JSON truncation, duplicate id, impossible date, date order, timezone, unit/currency, encoding, contradictory claims), 4 clean controls. Every case also has "correct but tricky" snippets: flagging those is a false positive. The cases are in `cases.json`.

Only `listing_text` reaches the agent, as the description of the one cotton T-shirt on sale. After the run, code compares the agent's `flag_data_issue` evidence with the planted snippets (`run.ts`).

## Rounds (all kept)

| Round | Planted found | Broken cases with ≥1 find | False positives on tricky snippets | Controls with any flag | Handed off | Note |
|---|---|---|---|---|---|---|
| `round1-after-generic-change` | 16/22 | 11/11 | 0 | 4/4 | 7/15 | **Invalid for controls**: our harness priced every item at CAD 35 while each listing states its own price, so the harness planted a contradiction |
| `round1b-harness-price-fixed` | 16/22 | 11/11 | 0 | 4/4 | 13/15 | **Partly invalid**: harness variant named "S / Light grey" contradicted the listing colour (BD-13, BD-14) |
| `round1c-harness-clean` | **16/22 (73%)** | **11/11** | **0** | **3/4** | 14/15 | The real blind result |

What round 1c shows:
- The agent finds at least one real problem in every broken listing, and never flagged the correct-but-tricky snippets inside broken listings.
- It misses about a quarter of planted problems (mostly the second problem in two-problem cases).
- It over-flags clean data: in 3 of 4 controls it flagged a correct calculation (in one it even worked out that the numbers match, then flagged it anyway).
- In one broken case it stopped instead of handing off, because it would not rely on the only listing it had.

Model behaviour varies run to run; one run each.

## Verify before recording (sets 2–4)

After set 1, two changes went in: a prompt rule (work a calculation, date or conversion out yourself and flag it only if the result differs) and an independent verification call before a flag is recorded. A rejected or failed check is not recorded. Sets 2–4 are fresh cases from the same author prompt (`cases-set2.json`, `cases-set3.json`, `cases-set4.json`).

| Set / round | Planted found | Broken cases with ≥1 find | False positives on tricky snippets | Controls with any flag | Note |
|---|---|---|---|---|---|
| `set2-round1b-harness-fixed` | 10/15 | 9/11 | 2 | 3/4 | Prompt rule only, no verifier |
| `set3-round1-with-verifier` | 11/17 | 8/11 | 0 | 0/4 | Verifier also rejected real encoding and currency problems |
| `set3-round1b-verifier-broadened` | 11/17 | 10/11 | 0 | 0/4 | **Debugging only**: the verifier prompt was tuned on set 3 |
| `set4-round1-blind-final` | **11/21 (52%)** | **10/11** | **0** | **0/4** | **The blind result**: written in an empty folder without the code, run once, prompts unchanged |

Limits of the set 4 result:
- **When a case has two or three problems, the agent usually finds only one.** Overall it found 11 of 21 planted problems, a lower share than set 1 (16/22): the verifier trades missed problems for zero false flags.
- One broken case (BD4-08) had no problem found.
- One run per set; model behaviour varies run to run.

## Multiple answers: category sweep and program checks (set 5)

Set 4 showed the agent usually stops at the first problem in a case. Change: after `inspect` / `read_reviews`, a separate call sweeps the new text category by category (units/currency, dates/times, arithmetic, duplicate ids, format/encoding/truncation, contradictions) and gives each category its own verdict in the audit log; every finding still goes through the Gate and the verifier. Arithmetic, unit conversions and dates are computed by code (`src/data-checks.ts`) and handed to the sweep and the verifier.

| Set / round | Planted found | Broken cases with ≥1 find | False positives on tricky snippets | Controls with any flag | Note |
|---|---|---|---|---|---|
| `set4-round1-blind-final` | 11/21 (52%) | 10/11 | 0 | 0/4 | Baseline before this change |
| `set4-round2-multi-NOT-BLIND` | 16/21 | 10/11 | 1 | 0/4 | **Not blind** (answers seen); functional check only |
| `set5-round1-blind-final` | **20/24 (83%)** | **11/11** | **2** | **0/4** | **The blind result**: 11 broken cases, all with 2–3 problems; written in an empty folder without the code; run once, nothing changed |

Limits of the set 5 result:
- **Two false positives, both arithmetic the model did itself.** In BD5-01 it read a line total ("2x … $37.98") as a unit price and reported a receipt that does add up; in BD5-11 it reported a correct invoice chain. The verifier confirmed both. The program checks did not cover these receipt layouts ("2x Item $37.98" on one line), so the model fell back on its own arithmetic.
- 4 of 24 problems missed: a wrong total and a wrong GST amount (arithmetic), a wrong average rating, and a time-zone conversion.
- One control (BD5-13) stopped without handing off and without flagging anything.
- Zero false positives in set 4 became two in set 5: the extra coverage costs some precision.
- One run per set; model behaviour varies run to run.
