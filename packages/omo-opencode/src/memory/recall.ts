// V2 recall collection: which committed memories a session's words lexically
// match, and whether anything fresh remains for the Kibitzer sidecar to judge.
//
// Ported from omo-senpi `components/memory/recall-wiring` (the collection half):
// the senpi composition captures a session snapshot at every prompt and
// tool_call hook, plans queries from the USER-role texts (assistant prose is
// deliberately excluded - it paraphrases memory back at the user and skews
// matching; tool-arg texts get their own planner slots), loads the committed
// corpus through the shared cache, excludes paths the transcript already
// mentions, subtracts the surfaced ledger, and hands the candidates to the
// resident sidecar. This V2 module is the transport-free half of that: it
// collects candidates and runs the wake gate; the sidecar child session that
// consumes them arrives with phase 4c. Every step is fail-open: a failed
// collection drops the recall attempt for that trigger and the turn proceeds.

import {
  GitMemoryRepo,
  type RecallCandidate,
  RecallCorpusCache,
  RecallLedger,
  planRecallQueries,
  selectRecallCandidates,
} from "@oh-my-opencode/memory-core"

import { createAcceptedNudgeCooldown, decideWake, type AcceptedNudgeCooldown, type WakeDecision } from "./kibitzer/wake-policy"
import { createTranscriptMentionIndex, type TranscriptMentionIndex } from "./recall-mentions"

export interface V2RecallOptions {
  /** `memory.recall.enabled`; defaults to true. */
  readonly enabled?: boolean
  /** `memory.recall.max_items`, 1..5; defaults to 2. */
  readonly maxItems?: number
}

export interface ResolvedV2RecallOptions {
  readonly enabled: boolean
  readonly maxItems: number
}

export function resolveV2RecallOptions(raw: V2RecallOptions | undefined): ResolvedV2RecallOptions {
  const enabled = raw?.enabled ?? true
  const requested = raw?.maxItems ?? 2
  const maxItems = Math.min(5, Math.max(1, Math.trunc(requested)))
  return { enabled, maxItems }
}

/** Memory worker children must never judge or consume recall hints; the sentinels mirror the senpi guard. */
const CHILD_SENTINELS = ["SENPI_MEMORY_REFLECTION", "SENPI_MEMORY_FACTS"] as const

export interface V2RecallSessionTexts {
  readonly sessionId: string
  /** USER-role texts, newest first (the planner ranks by firstTextIndex; index 0 wins). */
  readonly userTexts: readonly string[]
  /** Tool-argument texts, newest first (the planner's 8-slot tool window). */
  readonly toolTexts: readonly string[]
  /** The raw branch entries for the transcript-mention scan. */
  readonly entries: readonly unknown[]
}

/**
 * Newest-first user-text window the planner sees; mirrors the senpi RECALL_TEXT_WINDOW (6).
 * The planner ranks terms by firstTextIndex and index 0 wins, so an oldest-first list lets
 * stale turn-one words crowd out the newest turn's terms entirely.
 */
export const RECALL_TEXT_WINDOW = 6

export function plannerUserTexts(branchUserTexts: readonly string[], promptBody?: string): string[] {
  const newestFirst = [...branchUserTexts].reverse()
  if (promptBody !== undefined && promptBody.trim().length > 0) newestFirst.unshift(promptBody)
  return newestFirst.filter((text) => text.trim().length > 0).slice(0, RECALL_TEXT_WINDOW)
}

export interface V2RecallCollectDeps {
  readonly repo: GitMemoryRepo
  readonly recallLedgerPath: string
  readonly options: ResolvedV2RecallOptions
  readonly env?: Record<string, string | undefined>
  readonly corpusCache?: RecallCorpusCache
  readonly logger?: { warn(message: string, details?: Record<string, unknown>): void }
  readonly mentionIndex?: TranscriptMentionIndex
}

export interface CollectedRecallCandidates {
  readonly sessionId: string
  readonly candidates: readonly RecallCandidate[]
  /** Already-surfaced paths: the wake gate subtracts them alongside the offered set. */
  readonly surfaced: ReadonlySet<string>
  readonly maxItems: number
}

export type V2RecallTrigger = "prompt" | "tool_call"

export interface V2RecallOutcome {
  readonly trigger: V2RecallTrigger
  readonly collected: CollectedRecallCandidates | undefined
  readonly decision: WakeDecision
}

export interface V2RecallCollector {
  /**
   * One trigger's collection plus wake decision. Returns undefined when recall is disabled, a
   * child sentinel is set, or the trigger carries no usable texts; never throws.
   */
  collect(trigger: V2RecallTrigger, texts: V2RecallSessionTexts): Promise<V2RecallOutcome | undefined>
  /** Paths already handed to this sidecar lifetime (the wake gate's `offered` input). */
  offeredFor(sessionId: string): ReadonlySet<string>
  /** A wake judged nothing (it failed, never ran, or hit its deadline): the candidate returns to the offered pool. */
  unoffer(sessionId: string, path: string): void
  /**
   * The session's accepted-nudge cooldown, charged by the delivery half when a wake actually
   * delivered. One per session, like the offered pool: the budget is two delivering wakes per ten
   * minutes per main session.
   */
  cooldownFor(sessionId: string): AcceptedNudgeCooldown
  dispose(): void
}

export function createV2RecallCollector(deps: V2RecallCollectDeps): V2RecallCollector {
  const corpusCache = deps.corpusCache ?? new RecallCorpusCache({ shared: true })
  const mentionIndex = deps.mentionIndex ?? createTranscriptMentionIndex()
  const offeredBySession = new Map<string, Set<string>>()
  const cooldownBySession = new Map<string, AcceptedNudgeCooldown>()

  async function collect(
    trigger: V2RecallTrigger,
    texts: V2RecallSessionTexts,
  ): Promise<V2RecallOutcome | undefined> {
    try {
      const env = deps.env ?? {}
      if (CHILD_SENTINELS.some((sentinel) => env[sentinel] === "1")) return undefined
      if (!deps.options.enabled) return undefined
      if (texts.userTexts.length === 0 && texts.toolTexts.length === 0) return undefined
      const queries = planRecallQueries(texts.userTexts, { toolTexts: texts.toolTexts })
      if (queries.length === 0) return undefined

      const corpus = await corpusCache.load(deps.repo)
      if (corpus.documents.length === 0) return undefined

      const excludePaths = mentionIndex.excludedPaths({
        sessionId: texts.sessionId,
        entries: texts.entries,
        documents: corpus.documents,
      })
      const ledger = new RecallLedger(deps.recallLedgerPath)
      const surfaced = await ledger.surfacedPaths(texts.sessionId)
      const candidates = selectRecallCandidates(corpus.documents, queries, {
        maxItems: deps.options.maxItems,
        surfaced,
        excludePaths,
      })
      const collected: CollectedRecallCandidates = {
        sessionId: texts.sessionId,
        candidates,
        surfaced,
        maxItems: deps.options.maxItems,
      }
      const offered = mutableOfferedFor(texts.sessionId)
      const decision = decideWake({
        candidates,
        offered,
        surfaced,
        maxItems: deps.options.maxItems,
        cooldown: cooldownFor(texts.sessionId),
      })
      if (decision.wake) {
        for (const candidate of decision.candidates) offered.add(candidate.path)
      }
      return { trigger, collected, decision }
    } catch (error) {
      // Read-only advice: any failure drops the collection and leaves the turn untouched.
      deps.logger?.warn("omo v2 memory recall candidate collection skipped", {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }

  function mutableOfferedFor(sessionId: string): Set<string> {
    let offered = offeredBySession.get(sessionId)
    if (offered === undefined) {
      offered = new Set()
      offeredBySession.set(sessionId, offered)
    }
    return offered
  }

  function offeredFor(sessionId: string): ReadonlySet<string> {
    return mutableOfferedFor(sessionId)
  }

  function unoffer(sessionId: string, path: string): void {
    offeredBySession.get(sessionId)?.delete(path)
  }

  function cooldownFor(sessionId: string): AcceptedNudgeCooldown {
    let cooldown = cooldownBySession.get(sessionId)
    if (cooldown === undefined) {
      cooldown = createAcceptedNudgeCooldown()
      cooldownBySession.set(sessionId, cooldown)
    }
    return cooldown
  }

  return {
    collect,
    offeredFor,
    unoffer,
    cooldownFor,
    dispose() {
      offeredBySession.clear()
      cooldownBySession.clear()
    },
  }
}

