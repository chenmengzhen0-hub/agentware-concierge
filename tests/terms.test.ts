import test from "node:test";
import assert from "node:assert/strict";
import { requiredTermVerdict, type TermStatus } from "../src/terms.ts";

const status = (texts: string[], term: string): TermStatus => requiredTermVerdict(texts, term).status;

test("yes: a clean whole-word mention satisfies the required term", () => {
  assert.equal(status(["cotton"], "cotton"), "yes");
  assert.equal(status(["100% cotton"], "cotton"), "yes");
  assert.equal(status(["100% organic cotton"], "cotton"), "yes");
  assert.equal(status(["organic cotton tee"], "cotton"), "yes");
});

test("yes: whole-word matching keeps men's out of women's", () => {
  assert.equal(status(["men's t-shirt"], "men's"), "yes");
  assert.equal(status(["women's t-shirt"], "women's t-shirt"), "yes");
  assert.equal(status(["women's t-shirt"], "men's"), "missing");
  assert.equal(status(["men's t-shirt"], "women's t-shirt"), "missing");
  assert.equal(status(["polycotton"], "cotton"), "missing");
});

test("negated: negation right before, attached, or right after the term", () => {
  assert.equal(status(["not cotton"], "cotton"), "negated");
  assert.equal(status(["no cotton"], "cotton"), "negated");
  assert.equal(status(["without cotton"], "cotton"), "negated");
  assert.equal(status(["non-cotton"], "cotton"), "negated");
  assert.equal(status(["Cotton-free summer tee"], "cotton"), "negated");
  assert.equal(status(["cotton free"], "cotton"), "negated");
  assert.equal(status(["zero cotton"], "cotton"), "negated");
  assert.equal(status(["free of cotton"], "cotton"), "negated");
  assert.equal(status(["isn't cotton"], "cotton"), "negated");
  assert.equal(status(["doesn't contain cotton"], "cotton"), "negated");
  assert.equal(status(["does not contain cotton"], "cotton"), "negated");
});

test("negated: a plain mention is not negated", () => {
  assert.notEqual(status(["cotton"], "cotton"), "negated");
  assert.notEqual(status(["100% cotton"], "cotton"), "negated");
});

test("secondary: cotton only as a lining, trim, pocket, label, or thread", () => {
  assert.equal(status(["Polyester shell with cotton lining"], "cotton"), "secondary");
  assert.equal(status(["lined with cotton"], "cotton"), "secondary");
  assert.equal(status(["trimmed with cotton"], "cotton"), "secondary");
  assert.equal(status(["cotton pocket"], "cotton"), "secondary");
  assert.equal(status(["cotton trim"], "cotton"), "secondary");
  assert.equal(status(["cotton label"], "cotton"), "secondary");
  assert.equal(status(["cotton thread"], "cotton"), "secondary");
  assert.equal(status(["cotton drawstring"], "cotton"), "secondary");
});

test("secondary: only applies to fibre terms, not high-rise", () => {
  assert.notEqual(status(["cotton"], "cotton"), "secondary");
  assert.notEqual(status(["100% cotton"], "cotton"), "secondary");
  assert.equal(status(["high-rise waistband"], "high-rise"), "yes");
});

test("blend: percentages below 100, blends, and mixed fibres", () => {
  assert.equal(status(["60% cotton, 40% polyester"], "cotton"), "blend");
  assert.equal(status(["55% cotton 45% polyester"], "cotton"), "blend");
  assert.equal(status(["cotton blend"], "cotton"), "blend");
  assert.equal(status(["cotton-blend"], "cotton"), "blend");
  assert.equal(status(["cotton/poly"], "cotton"), "blend");
  assert.equal(status(["cotton/polyester"], "cotton"), "blend");
  assert.equal(status(["cotton-rich"], "cotton"), "blend");
});

test("blend: 100% cotton is not a blend", () => {
  assert.notEqual(status(["100% cotton"], "cotton"), "blend");
  assert.notEqual(status(["cotton"], "cotton"), "blend");
});

test("conflict: an affirmation and a contradiction in the same product", () => {
  assert.equal(status(["100% cotton", "Composition: 60% cotton 40% polyester"], "cotton"), "conflict");
  assert.equal(status(["cotton", "not cotton"], "cotton"), "conflict");
  assert.equal(status(["100% cotton", "cotton-free lining"], "cotton"), "conflict");
  assert.notEqual(status(["cotton"], "cotton"), "conflict");
  assert.notEqual(status(["cotton blend"], "cotton"), "conflict");
});

test("missing: no whole-word mention at all", () => {
  assert.equal(status(["polyester"], "cotton"), "missing");
  assert.equal(status([], "cotton"), "missing");
  assert.equal(status(["women's t-shirt"], "men's"), "missing");
  assert.notEqual(status(["cotton"], "cotton"), "missing");
});

test("non-material required terms still obey negation", () => {
  assert.equal(status(["high-rise"], "high-rise"), "yes");
  assert.equal(status(["not high-rise"], "high-rise"), "negated");
  assert.equal(status(["squat-proof"], "squat-proof"), "yes");
  assert.equal(status(["not squat-proof"], "squat-proof"), "negated");
  assert.equal(status(["women's t-shirt"], "women's t-shirt"), "yes");
  assert.equal(status(["not women's t-shirt"], "women's t-shirt"), "negated");
});

test("negation only counts inside the same clause", () => {
  assert.equal(requiredTermVerdict(["No itch, soft organic cotton."], "cotton").status, "yes");
  assert.equal(requiredTermVerdict(["Not see-through, squat-proof and high-rise."], "squat-proof").status, "yes");
  assert.equal(requiredTermVerdict(["This tee is not cotton."], "cotton").status, "negated");
});
