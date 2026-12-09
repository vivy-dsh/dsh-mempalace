/**
 * Recall scoring: the four signals are cosine similarity, lexical overlap, stored
 * importance and recency. Weights are fixed so a ranking can be explained, and the
 * lexical fallback renormalizes the three signals that survive without a query vector
 * instead of inventing a cosine of zero.
 */

export const RECALL_WEIGHTS = Object.freeze({ cosine: 0.65, lexical: 0.15, importance: 0.1, recency: 0.1 })

/** Same three signals, renormalized to sum to 1 (0.15 + 0.10 + 0.10 = 0.35). */
export const KEYWORD_WEIGHTS = Object.freeze({
  cosine: 0,
  lexical: 0.15 / 0.35,
  importance: 0.1 / 0.35,
  recency: 0.1 / 0.35,
})

/**
 * The same signals with recency removed, renormalized. Used to decide *whether* a memory
 * is relevant, while the full weights decide *how relevant*.
 *
 * Recency is a preference, not evidence: a memory's age says nothing about whether it
 * answers the question. Gating on the recency-inclusive composite made age a filter — at
 * the default `recallMinScore` of 0.4, a memory sitting exactly on the coverage floor
 * (0.35) stopped being recallable after ~60 days and never recovered (measured: 0.398 at
 * day 60, 0.293 by day 240, versus a 0.4 threshold). A palace that forgets everything
 * older than two months contradicts its own purpose.
 */
export const RECALL_GATE_WEIGHTS = Object.freeze({ cosine: 0.65 / 0.9, lexical: 0.15 / 0.9, importance: 0.1 / 0.9, recency: 0 })

/** Keyword-mode gate weights: lexical + importance, renormalized. */
export const KEYWORD_GATE_WEIGHTS = Object.freeze({ cosine: 0, lexical: 0.15 / 0.25, importance: 0.1 / 0.25, recency: 0 })

const RECENCY_HALF_LIFE_DAYS = 60
const PUNCTUATION = /[\s，。！？、；：""''（）()【】[\]{}·,.!?;:"'`~@#$%^&*+=|\\/<>-]+/g

function normalize(text) {
  return String(text ?? '').toLowerCase().replace(PUNCTUATION, '')
}

/** Character bigrams; CJK text has no word boundaries, so bigrams are the cheap unit. */
export function bigrams(text) {
  const value = normalize(text)
  const grams = new Set()
  if (value.length === 1) grams.add(value)
  for (let index = 0; index + 1 < value.length; index += 1) grams.add(value.slice(index, index + 2))
  return grams
}

/** Jaccard overlap of character bigrams in `[0, 1]`. */
export function lexicalSimilarity(query, text) {
  const left = bigrams(query)
  if (left.size === 0) return 0
  const right = bigrams(text)
  if (right.size === 0) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return shared / (left.size + right.size - shared)
}

/**
 * How much of the query the memory actually contains, in `[0, 1]`.
 *
 * Jaccard divides by the union, so a 600-character memory that quotes the whole
 * query still scores ~0.06 — the longer the memory, the lower it goes. That made
 * the classic "long note, exact phrasing" hit lose to any short note sharing a
 * couple of characters. Coverage keeps the query as the denominator, which is
 * the quantity recall actually asks about: did we find the thing that was asked?
 *
 * **Short memories get a floor, not a pass.** A one-line note ("记忆卡要用四工具")
 * cannot cover a long question ("记忆卡的工具是怎么设计的") no matter how on-topic it is:
 * measured coverage 0.27 against a 0.35 threshold, purely because the question has
 * ten bigrams and the answer has three. When the memory is shorter than the query,
 * the denominator becomes the memory's own size — the question is then "did this
 * memory say what it could about the query", which is answerable in both directions.
 *
 * @returns `{coverage, shared}` — the ratio and the raw shared-bigram count; the
 * count is what lets a caller ignore matches that are real but too thin to trust.
 */
export function queryCoverage(query, text) {
  const left = bigrams(query)
  if (left.size === 0) return { coverage: 0, shared: 0 }
  const right = bigrams(text)
  if (right.size === 0) return { coverage: 0, shared: 0 }
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  // A memory cannot be expected to cover more than it contains. Without this, short
  // notes are unreachable from long questions even when they are the answer.
  const denominator = Math.min(left.size, Math.max(right.size, 1))
  return { coverage: shared / denominator, shared }
}

/** Exponential decay with a 60-day half-life; an unparseable date scores 0. */
export function recencyScore(timestamp, now = Date.now(), halfLifeDays = RECENCY_HALF_LIFE_DAYS) {
  const then = Date.parse(timestamp)
  if (!Number.isFinite(then)) return 0
  const days = Math.max(0, (now - then) / 86_400_000)
  return Math.exp(-days / halfLifeDays)
}

/**
 * @param signals - `{cosine, lexical, importance, recency}`, each clamped to `[0, 1]`.
 * @param weights - `RECALL_WEIGHTS` when a query vector exists, else `KEYWORD_WEIGHTS`.
 * @returns the weighted score in `[0, 1]`.
 */
export function scoreCandidate(signals, weights = RECALL_WEIGHTS) {
  const clamp = value => {
    const number = Number(value)
    if (!Number.isFinite(number)) return 0
    return Math.min(1, Math.max(0, number))
  }
  return clamp(
    clamp(signals.cosine) * weights.cosine
    + clamp(signals.lexical) * weights.lexical
    + clamp(signals.importance) * weights.importance
    + clamp(signals.recency) * weights.recency,
  )
}
