import test from "node:test";
import assert from "node:assert/strict";
import { summariseReviews, type Review } from "../src/reviews.ts";

const person = { heightCm: 160, usualSize: "S", wantedColour: "green" };

test("topics are counted, never estimated", () => {
  const reviews: Review[] = [
    { rating: 4, text: "Runs small, order a size up.", date: "2026-11-01" },
    { rating: 5, text: "Runs small on me too but the fabric is lovely.", date: "2026-11-02" },
    { rating: 5, text: "True to size and soft.", date: "2026-11-03" },
    { rating: 3, text: "It is a bit see-through in the light.", date: "2026-11-04" },
  ];
  const summary = summariseReviews(reviews, person);
  const byKey = (key: string) => summary.topics.find((topic) => topic.key === key);
  assert.equal(byKey("runs-small")?.count, 2);
  assert.equal(byKey("true-to-size")?.count, 1);
  assert.equal(byKey("sheer")?.count, 1);
  assert.equal(summary.count, 4);
});

test("follow-ups are recognised and listed", () => {
  const reviews: Review[] = [
    { rating: 4, text: "Washes well.", date: "2026-11-01", followUp: { date: "2026-11-10", text: "After 3 washes: still soft." } },
    { rating: 2, text: "Shrank a lot.", date: "2026-11-02", followUp: { date: "2026-11-12", text: "Shrank again after another wash." } },
    { rating: 5, text: "Perfect.", date: "2026-11-03" },
  ];
  const summary = summariseReviews(reviews, person);
  assert.equal(summary.followUpCount, 2);
  assert.deepEqual(summary.followUpNotes, ["After 3 washes: still soft.", "Shrank again after another wash."]);
});

test("people-like-you filter uses height ±5cm and the same usual size", () => {
  const reviews: Review[] = [
    { rating: 5, text: "True to size.", date: "2026-11-01", reviewer: { height: 160, usualSize: "S", boughtSize: "S" } },
    { rating: 5, text: "True to size.", date: "2026-11-02", reviewer: { height: 165, usualSize: "S", boughtSize: "S" } },
    { rating: 4, text: "True to size.", date: "2026-11-03", reviewer: { height: 166, usualSize: "S", boughtSize: "S" } },
    { rating: 4, text: "True to size.", date: "2026-11-04", reviewer: { height: 158, usualSize: "M", boughtSize: "M" } },
  ];
  const summary = summariseReviews(reviews, person);
  assert.equal(summary.similarCount, 2);
  assert.deepEqual(summary.similarNotes, ["2 say true to size"]);
});

test("reviews for a different colour are flagged", () => {
  const reviews: Review[] = [
    { rating: 5, text: "Great.", date: "2026-11-01", colour: "green" },
    { rating: 4, text: "Good.", date: "2026-11-02", colour: "white" },
    { rating: 4, text: "Fine.", date: "2026-11-03", colour: "ocean" },
  ];
  const summary = summariseReviews(reviews, person);
  assert.equal(summary.crossColourCount, 2);
  assert.equal(summary.crossColourNotes.length, 1);
  assert.match(summary.crossColourNotes[0]!, /white, ocean/);
});

test("a store with only a rating summary produces no topics and no quotes", () => {
  const summary = summariseReviews(undefined, person);
  assert.equal(summary.ratingSummaryOnly, true);
  assert.equal(summary.count, 0);
  assert.equal(summary.topics.length, 0);
  assert.equal(summary.quotes.length, 0);
  assert.equal(summary.followUpCount, 0);
});

test("quotes are short and rating is the exact average", () => {
  const reviews: Review[] = [
    { rating: 5, text: "A very long review that goes on and on about how comfortable this tee is to wear all day.", date: "2026-11-01" },
    { rating: 3, text: "Soft.", date: "2026-11-02" },
  ];
  const summary = summariseReviews(reviews, person);
  assert.equal(summary.rating, 4);
  assert.deepEqual(summary.quotes, ["Soft.", "A very long review that goes on and on about how comfortable this tee is to wear all day."]);
});
