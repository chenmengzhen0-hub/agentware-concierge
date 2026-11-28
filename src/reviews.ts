/**
 * Pure review-summarisation. Every number here is computed from the review list; the model is
 * never allowed to estimate a count, a rating or a follow-up. Nothing here reaches a shop.
 */

export interface Review {
  rating: number;
  text: string;
  date: string;
  followUp?: { date: string; text: string };
  reviewer?: { height?: number; usualSize?: string; boughtSize?: string };
  colour?: string;
}

export interface Person {
  heightCm?: number;
  usualSize?: string;
  /** The colour the person is actually buying (from the chosen variant), used to flag cross-colour reviews. */
  wantedColour?: string;
}

export type Sentiment = "positive" | "negative" | "neutral";

export interface Topic {
  key: string;
  label: string;
  count: number;
  sentiment: Sentiment;
}

export interface ReviewSummary {
  demoData: boolean;
  /** True when the store only gives a rating summary and no individual reviews. */
  ratingSummaryOnly: boolean;
  rating?: number;
  count: number;
  topics: Topic[];
  followUpCount: number;
  followUpNotes: string[];
  similarCount: number;
  similarHeightCm?: number;
  similarUsualSize?: string;
  similarNotes: string[];
  crossColourCount: number;
  crossColourNotes: string[];
  quotes: string[];
}

interface TopicRule {
  key: string;
  label: string;
  match: RegExp;
  positive?: RegExp;
  negative?: RegExp;
  defaultSentiment: Sentiment;
}

const TOPICS: TopicRule[] = [
  { key: "runs-small", label: "Runs small", match: /\bruns? (a bit )?small\b|\bsize up\b|\bsize down\b|fits? small|too small|smaller than|snug|tight/i, defaultSentiment: "negative" },
  { key: "runs-large", label: "Runs large", match: /\bruns? (a bit )?(large|big)\b|fits? (large|big)|too (large|big)|roomy|loose fit|baggy|larger than/i, defaultSentiment: "negative" },
  { key: "true-to-size", label: "True to size", match: /true to size|\btts\b|fits? true|perfect fit|fits perfectly|as expected/i, defaultSentiment: "positive" },
  { key: "fabric", label: "Fabric feel", match: /\bsoft\b|scratchy|itchy|smooth|comfortable|stiff|rough|cozy|cosy|breathable|irritat/i, defaultSentiment: "neutral", positive: /\bsoft\b|smooth|comfortable|cozy|cosy|breathable/i, negative: /scratchy|itchy|stiff|rough|irritat/i },
  { key: "after-wash", label: "After washing", match: /wash|shrank|shrunk|shrink|faded|pilled|pilling|held up/i, defaultSentiment: "neutral", positive: /held up|still soft|soft after|great after|washes well|no pilling/i, negative: /shrank|shrunk|shrink|faded|pilled|pilling|fell apart|shrank again/i },
  { key: "colour", label: "Colour accuracy", match: /colou?r|as pictured|photo|picture|darker|lighter|faded/i, defaultSentiment: "neutral", positive: /matches?|as pictured|exactly like|true to the|as shown/i, negative: /darker|lighter|differs?|different|off|faded/i },
  { key: "sheer", label: "See-through", match: /see[- ]?through|sheer|transparent|too thin|very thin/i, defaultSentiment: "negative" },
  { key: "static", label: "Static", match: /\bstatic\b|clingy|static cling|\bcling\b|shocks?/i, defaultSentiment: "negative" },
];

function fullText(review: Review): string {
  return `${review.text ?? ""} ${review.followUp?.text ?? ""}`;
}

function sentimentOf(rule: TopicRule, text: string): Sentiment {
  if (rule.negative?.test(text)) return "negative";
  if (rule.positive?.test(text)) return "positive";
  return rule.defaultSentiment;
}

/** Dominant sentiment among the matching reviews; ties resolve toward negative so a warning is never hidden. */
function dominant(hits: Array<{ sentiment: Sentiment }>): Sentiment {
  let negative = 0, positive = 0;
  for (const hit of hits) { if (hit.sentiment === "negative") negative++; else if (hit.sentiment === "positive") positive++; }
  if (negative > positive) return "negative";
  if (positive > negative) return "positive";
  return negative ? "negative" : "neutral";
}

function similarNotes(similar: Review[]): string[] {
  if (!similar.length) return [];
  const trueToSize = similar.filter((review) => /true to size|\btts\b|fits? true|perfect fit/i.test(review.text)).length;
  const runsSmall = similar.filter((review) => /\bruns? small|too small|snug|tight/i.test(review.text)).length;
  const runsLarge = similar.filter((review) => /\bruns? (large|big)|too (large|big)|baggy|loose fit/i.test(review.text)).length;
  const notes: string[] = [];
  if (trueToSize) notes.push(`${trueToSize} say true to size`);
  if (runsSmall) notes.push(`${runsSmall} say it runs small`);
  if (runsLarge) notes.push(`${runsLarge} say it runs large`);
  return notes;
}

/**
 * Summarise a product's reviews for one person. `reviews` is the individual-review list; when the
 * store only exposes a rating summary, pass undefined/[] and the result is `ratingSummaryOnly`.
 */
export function summariseReviews(reviews: Review[] | null | undefined, person: Person = {}, options: { demoData?: boolean } = {}): ReviewSummary {
  const list = (reviews ?? []).filter((review) => review && typeof review.rating === "number");
  if (!list.length) {
    return {
      demoData: Boolean(options.demoData), ratingSummaryOnly: true, count: 0,
      topics: [], followUpCount: 0, followUpNotes: [], similarCount: 0, similarNotes: [],
      crossColourCount: 0, crossColourNotes: [], quotes: [],
    };
  }
  const count = list.length;
  const rating = Number((list.reduce((sum, review) => sum + review.rating, 0) / count).toFixed(1));

  const topics: Topic[] = [];
  for (const rule of TOPICS) {
    const hits = list.filter((review) => rule.match.test(fullText(review))).map((review) => ({ sentiment: sentimentOf(rule, fullText(review)) }));
    if (!hits.length) continue;
    topics.push({ key: rule.key, label: rule.label, count: hits.length, sentiment: dominant(hits) });
  }

  const withFollowUps = list.filter((review) => review.followUp?.text);
  const similar = person.heightCm != null
    ? list.filter((review) => review.reviewer && review.reviewer.height != null
      && Math.abs(review.reviewer.height - person.heightCm!) <= 5
      && (person.usualSize == null || !review.reviewer.usualSize || review.reviewer.usualSize === person.usualSize))
    : [];
  const wanted = person.wantedColour?.trim().toLowerCase();
  const crossColour = wanted ? list.filter((review) => review.colour && review.colour.trim().toLowerCase() !== wanted) : [];
  const otherColours = [...new Set(crossColour.map((review) => review.colour!.trim().toLowerCase()))];
  const quotes = list.map((review) => review.text).filter((text) => text && text.trim()).sort((a, b) => a.length - b.length).slice(0, 2);

  return {
    demoData: Boolean(options.demoData), ratingSummaryOnly: false, rating, count, topics,
    followUpCount: withFollowUps.length, followUpNotes: withFollowUps.map((review) => review.followUp!.text),
    similarCount: similar.length, similarHeightCm: person.heightCm, similarUsualSize: person.usualSize,
    similarNotes: similarNotes(similar),
    crossColourCount: crossColour.length,
    crossColourNotes: otherColours.length ? [`${crossColour.length} ${crossColour.length === 1 ? "review is" : "reviews are"} for a different colour (${otherColours.join(", ")})`] : [],
    quotes,
  };
}
