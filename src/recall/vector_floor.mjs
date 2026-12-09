/**
 * Distance-band gating for semantic search.
 *
 * A vector backend always returns its nearest neighbours, so the question is never
 * "what is closest" but "is closest close enough to mean anything". An absolute
 * cutoff cannot answer that across models and corpora: the bundled English model
 * scores unrelated Chinese text around 0.5, while a multilingual model or a code
 * corpus sits elsewhere entirely. This gate instead measures each query against its
 * own background — the median similarity of a wide band of candidates — so a flat
 * distribution (which is what an out-of-domain embedding produces) admits nothing,
 * and a peaked one admits exactly the candidates that stand out.
 */

/** Never admit a hit below this similarity, whatever the background looks like. */
export const MIN_VECTOR_COSINE = 0.3

/** How far above the query's own median similarity a hit must sit. */
export const MIN_VECTOR_MARGIN = 0.12

/**
 * Whether the query's own distribution is informative at all.
 *
 * The bundled model is English; on Chinese text an on-topic question and an off-topic
 * one produce the same shape (measured: top-minus-median margin 0.18–0.38 on-topic
 * versus 0.21–0.34 off-topic, overlapping ranges). No threshold separates them, so a
 * margin gate that always fires is worse than useless: it converts noise into
 * confident-looking results. This check reports that case instead of guessing.
 *
 * @param samples - similarities of the wide candidate band.
 * @returns true when the top of the band stands clear of the middle by enough to mean
 * something.
 */
export function vectorDistributionIsInformative(samples) {
  const values = (Array.isArray(samples) ? samples : [])
    .map(Number)
    .filter(value => Number.isFinite(value))
    .sort((left, right) => left - right)
  if (values.length < MIN_BAND_SAMPLES) return false
  const median = values[Math.floor(values.length / 2)]
  return values[values.length - 1] - median >= MIN_INFORMATIVE_MARGIN
}

/** A band whose top barely clears its middle is not carrying a signal. */
const MIN_INFORMATIVE_MARGIN = 0.2

/** Below this many samples the median is not a background level yet. */
const MIN_BAND_SAMPLES = 8

/**
 * Similarity floor for one query's hits.
 *
 * @param samples - similarities of the wide candidate band, in any order.
 * @returns the floor a hit must reach to count as above background.
 */
export function vectorFloorFor(samples) {
  const values = (Array.isArray(samples) ? samples : [])
    .map(Number)
    .filter(value => Number.isFinite(value))
    .sort((left, right) => left - right)
  if (values.length < MIN_BAND_SAMPLES) return MIN_VECTOR_COSINE
  const median = values[Math.floor(values.length / 2)]
  return Math.max(MIN_VECTOR_COSINE, median + MIN_VECTOR_MARGIN)
}

/**
 * Whether a similarity clears the floor.
 * @param similarity - the candidate's cosine similarity.
 * @param floor - the value returned by {@link vectorFloorFor}.
 */
export function clearsVectorFloor(similarity, floor) {
  return Number.isFinite(similarity) && similarity >= floor
}
