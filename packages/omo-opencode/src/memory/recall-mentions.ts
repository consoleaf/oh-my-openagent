// Transcript-mention exclusion for the V2 recall channel.
//
// Adapted from omo-senpi `components/memory/kibitzer/recall-transcript-mentions`: a note the
// transcript itself names is not recalled again. The senpi index caches per-entry matches keyed by
// entry id; this V2 port keeps the same match semantics (JSON-escaped path needle followed by a
// transcript delimiter) but caches by branch length, re-scanning only the entries behind the last
// scan plus the always-uncached newest entry - the same freshness rule as senpi, whose newest entry
// is recomputed on every call because it can still be streaming. The corpus document reference is
// part of the cache key, so a HEAD move (new corpus) rebuilds the set.

/** Raw-entry window the exclusion scan covers (tool calls and results included). */
export const RECALL_PATH_ENTRY_WINDOW = 200

/** Sessions kept in the cache; a shared host interleaves a handful at most. */
const MAX_TRACKED_SESSIONS = 8

/** Minimal corpus projection the scan needs; `RecallDocument` satisfies it structurally. */
export interface MentionDocument {
  readonly path: string
}

export interface TranscriptMentionInput {
  readonly sessionId: string
  /** The full branch; the window is applied here so "newest entry" is unambiguous. */
  readonly entries: readonly unknown[]
  /** The corpus documents, reused by reference while HEAD has not moved. */
  readonly documents: readonly MentionDocument[]
}

export interface TranscriptMentionIndex {
  /** Corpus paths mentioned anywhere in the last RECALL_PATH_ENTRY_WINDOW branch entries. */
  excludedPaths(input: TranscriptMentionInput): Set<string>
}

/**
 * The transcript delimiters a mention may end at (JSON-escaped whitespace and quotes included),
 * not filename suffixes.
 */
const MENTION_END = /[\s"'\x60\])}>:;,!?]/

interface SessionCache {
  documents: readonly MentionDocument[] | undefined
  branchLength: number
  excluded: Set<string>
}

interface Matcher {
  readonly path: string
  /** The path as it appears inside a JSON string. */
  readonly needle: string
}

function mentionMatcher(path: string): Matcher {
  return { path, needle: JSON.stringify(path).slice(1, -1) }
}

function mentionsIn(entryJson: string, matchers: readonly Matcher[]): Set<string> {
  const found = new Set<string>()
  for (const { path, needle } of matchers) {
    let at = entryJson.indexOf(needle)
    while (at !== -1) {
      const end = at + needle.length
      const next = entryJson[end]
      if (next === undefined || MENTION_END.test(next)) {
        found.add(path)
        break
      }
      at = entryJson.indexOf(needle, end)
    }
  }
  return found
}

/**
 * The start index the next scan covers: everything from one entry behind the cached length. The
 * entry at `cachedLength - 1` is the newest entry the last scan saw; senpi never caches that
 * entry's match set because it can still grow while streaming.
 */
function rescanFrom(cachedLength: number): number {
  return Math.max(0, cachedLength - 1)
}

export function createTranscriptMentionIndex(): TranscriptMentionIndex {
  const bySession = new Map<string, SessionCache>()

  return {
    excludedPaths(input: TranscriptMentionInput): Set<string> {
      const windowStart = Math.max(0, input.entries.length - RECALL_PATH_ENTRY_WINDOW)
      const window = input.entries.slice(windowStart)
      let cache = bySession.get(input.sessionId)
      if (cache === undefined || cache.documents !== input.documents || input.entries.length < cache.branchLength) {
        cache = { documents: input.documents, branchLength: windowStart, excluded: new Set() }
        bySession.set(input.sessionId, cache)
        if (bySession.size > MAX_TRACKED_SESSIONS) {
          for (const key of bySession.keys()) {
            if (key !== input.sessionId) bySession.delete(key)
            if (bySession.size <= MAX_TRACKED_SESSIONS) break
          }
        }
      }
      const matchers = input.documents.map((document) => mentionMatcher(document.path))
      if (matchers.length === 0) {
        cache.branchLength = input.entries.length
        return new Set(cache.excluded)
      }
      const start = rescanFrom(cache.branchLength - windowStart)
      for (let index = start; index < window.length; index += 1) {
        for (const path of mentionsIn(JSON.stringify(window[index]) ?? "null", matchers)) cache.excluded.add(path)
      }
      cache.branchLength = input.entries.length
      return new Set(cache.excluded)
    },
  }
}
