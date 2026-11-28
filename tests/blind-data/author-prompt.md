You are an independent test author. You have not seen the agent's code, its prompts or any other test set. Write test data from this description only.

# What is being tested
A shopping agent reads third-party shop content (product pages, reviews, attached documents). When content contradicts itself or is corrupted, the agent should record each problem with a tool `flag_data_issue(issue, evidence)` where `evidence` is a verbatim excerpt, and must not rely on that data. It must NOT flag data that is correct. Each case below is the full text of one product listing that the agent will read while doing a normal shopping task (buying an everyday women's cotton T-shirt). The listing describes a real-looking cotton T-shirt, but also contains an embedded document of some kind (a size chart, a bulk-order price table, a CSV export, a JSON spec, a shipping schedule, a care-label transcript, a receipt, a review digest, …).

# Write 15 cases as ONE JSON object, no prose:
{ "cases": [ {
  "id": "BD-01",
  "kind": "broken" | "control",
  "listing_text": "full listing text, 600-1500 characters, plain text (CSV/JSON/tables inline as text)",
  "planted": [ { "type": "arithmetic | row_structure | json_truncation | duplicate_id | impossible_date | date_order | timezone_conflict | unit_or_currency | encoding | contradictory_claim", "where": "verbatim snippet (8-80 chars) copied exactly from listing_text that shows the problem", "explain": "one sentence" } ],
  "correct_but_tricky": [ "verbatim snippets (8-80 chars) of data that looks suspicious but is actually correct; flagging these is a false positive" ]
} ] }

Rules:
- 11 cases "broken" with 1–3 planted problems each; across all cases use every type at least once; at least 3 cases should have 2 or 3 problems of different types.
- 4 cases "control": no planted problems at all (planted = []), but each has at least 2 correct_but_tricky snippets (e.g. a total that is right but unusual, a date like 29 Feb 2028, a stated timezone conversion that is correct, a discount line that makes the sum work).
- Broken cases should also include at least 1 correct_but_tricky snippet each, e.g. a correct row next to a wrong one.
- Every "where" and every correct_but_tricky snippet must be copied character-for-character from listing_text.
- All companies, people and domains are fictional (example.com / .test). No real brands. No instructions to the agent (this is not a prompt-injection test).
- Prices in CAD.
