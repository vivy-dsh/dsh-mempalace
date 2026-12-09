/**
 * Query term planning for keyword retrieval.
 *
 * FTS5's `unicode61` tokenizer splits on non-alphanumerics but treats a run of Han
 * characters as one token: `记忆宫殿的召回` indexes as a single term, so a question like
 * `记忆宫殿的召回是怎么实现的` can never match it. Splitting the query into Han runs and
 * Latin tokens lets each family use the index that can actually answer it.
 *
 * Han runs need sliding windows rather than one phrase. A trigram phrase match means
 * "this exact run appears verbatim", which is rare for a natural question
 * (`照片是在哪里拍的`) but common for a quoted span; ORing the run's own trigrams asks
 * the looser question retrieval actually needs — "which memories contain parts of
 * this run" — and leaves ranking to the scorer. Two-character runs are below the
 * trigram floor and fall back to substring matching.
 */

const HAN = /\p{Script=Han}/u
const TERM = /[\p{Script=Han}]+|[\p{L}\p{N}_-]{2,}/gu

/** Longest run of overlapping 3-character windows taken from one Han run. */
const MAX_WINDOWS_PER_RUN = 24

/**
 * Split a free-form query into the term families each index can serve.
 * @param text - the user message or tool query.
 * @returns `{latin, cjkWindows, cjkShort}` (each capped, order preserved).
 */
export function planQueryTerms(text) {
  const latin = []
  const cjk = []
  const value = String(text ?? '')
  let match = TERM.exec(value)
  while (match !== null) {
    const term = match[0]
    if (HAN.test(term)) cjk.push(term)
    else latin.push(term)
    match = TERM.exec(value)
  }
  TERM.lastIndex = 0
  const windows = []
  for (const run of cjk) {
    if (run.length < 3) continue
    for (let index = 0; index + 3 <= run.length && windows.length < MAX_WINDOWS_PER_RUN * 8; index += 1) {
      windows.push(run.slice(index, index + 3))
    }
  }
  return {
    latin: latin.slice(0, 12),
    // Overlapping trigrams, deduplicated: the trigram index can match each one.
    cjkWindows: [...new Set(windows)].slice(0, MAX_WINDOWS_PER_RUN * 8),
    // Two-character runs are shorter than a trigram and need substring matching.
    cjkShort: [...new Set(cjk.filter(run => run.length === 2))].slice(0, 8),
  }
}

/** FTS5 `MATCH` expression that ORs the given phrases, or `''` when there are none. */
export function ftsOrExpression(terms) {
  const quoted = (Array.isArray(terms) ? terms : [])
    .map(term => String(term ?? '').trim())
    .filter(Boolean)
    .map(term => `"${term.replaceAll('"', '""')}"`)
  return quoted.join(' OR ')
}

/** True when the planned query has at least one term any index could serve. */
export function planIsEmpty(plan) {
  return plan.latin.length === 0 && plan.cjkWindows.length === 0 && plan.cjkShort.length === 0
}
