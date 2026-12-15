// The V2 Kibitzer lifecycle: per parent session one sidecar, and the tool-runtime registry the
// globally registered kibitzer_* tools route through by child session id.
//
// The senpi sidecar is a resident in-process conversation; the OpenCode V2 host has no in-process
// model, so one wake = one child session created WITHOUT parentID (a parentID would auto-post a
// <background-result> message to the parent when the child settles and wake it, breaking the
// silence contract: the sidecar may only reach the parent through nudge delivery), driven by
// prompt + wait + a final context read, then removed.
//
// Ported from packages/omo-senpi/src/components/memory/kibitzer/sidecar.ts and sidecar-wake.ts
// (senpi-private modules); documented per the packages/AGENTS.md duplication rule. V2 first cut
// omits: steer-while-running (wakes during a running turn are buffered 'busy'), the machine-wide
// wake-slot lease (single host process; cross-edition contention is spec ticket 14), and the
// reseed state (context-budget restart is a later phase).

import {
  PendingNudges,
  RecallLedger,
  type RecallCandidate,
  type RecallNudge,
  validateNudges,
} from "@oh-my-opencode/memory-core"
import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import type { KibitzerBranchMessageLike } from "./tools/session-read"
import type { KibitzerEventBatch, KibitzerEventStream, KibitzerEvent } from "./events"
import {
  renderKibitzerSeedPrompt,
  renderKibitzerWakePrompt,
  type KibitzerSidecarCandidate,
  type KibitzerSidecarDigest,
  type KibitzerSidecarEvent,
} from "./prompt"
import { backoffDelayMs } from "./wake-policy"
import { createWakeToolBudget, type WakeToolBudget } from "./tools/budget"

/** `memory.recall.tool_budget`: tool calls one wake may spend. */
export const KIBITZER_WAKE_TOOL_BUDGET = 8
/** `memory.recall.wake_deadline_ms`: quiet period one wake must settle within. */
export const KIBITZER_WAKE_DEADLINE_MS = 90_000
/** `memory.recall.wake_max_total_ms`: hard cap across a session's whole sidecar lifetime. */
export const KIBITZER_WAKE_MAX_TOTAL_MS = 300_000

const UPSTREAM_FAILURE_PATTERN = /\b503\b|auth[_ -]?unavailable|overloaded/iu

/** The OpenCode session API surface the sidecar needs (plugin `ctx.session` subset). */
export interface V2KibitzerSessionApi {
  create(input: {
    agent?: string
    title?: string
    metadata?: Record<string, unknown>
    location?: { directory: string }
  }): Promise<{ id: string }>
  prompt(input: { sessionID: string; text: string }): Promise<unknown>
  wait(input: { sessionID: string }): Promise<void>
  context(input: { sessionID: string }): Promise<readonly KibitzerBranchMessageLike[]>
  remove(input: { sessionID: string }): Promise<unknown>
  interrupt(input: { sessionID: string }): Promise<unknown>
}

export interface V2KibitzerSidecarOptions {
  /** The registered subagent id for the sidecar child sessions. */
  readonly agentId: string
  readonly toolBudget?: number
  readonly wakeDeadlineMs?: number
  readonly sidecarMaxTotalMs?: number
  readonly now?: () => number
  readonly random?: () => number
  readonly logger?: { warn(message: string, details?: Record<string, unknown>): void }
  readonly env?: Record<string, string | undefined>
}

/** Per-wake state the five registered kibitzer_* tool closures route to by child session id. */
export interface V2KibitzerWakeRuntime {
  readonly parentSessionId: string
  readonly budget: WakeToolBudget
  readonly accepted: RecallNudge[]
  readonly searched: Set<string>
  readonly offered: ReadonlySet<string>
  readonly surfaced: ReadonlySet<string>
  readonly maxItems: number
  readonly branch: () => Promise<readonly KibitzerBranchMessageLike[]>
}

export interface V2KibitzerDeliveries {
  readonly ledger: RecallLedger
  readonly pending: PendingNudges
  /** The directory wakes.ndjson records are appended to, per encoded session id. */
  readonly sidecarsDirectory: string
}

export interface V2KibitzerOfferInput {
  readonly sessionId: string
  readonly candidates: readonly RecallCandidate[]
  readonly surfaced: ReadonlySet<string>
  readonly maxItems: number
  readonly branch: () => Promise<readonly KibitzerBranchMessageLike[]>
  readonly stream: KibitzerEventStream
}

export type V2KibitzerWakeStatus = "completed" | "failed" | "deadline" | "silence"

export interface V2KibitzerWakeOutcome {
  readonly sessionId: string
  readonly status: V2KibitzerWakeStatus
  readonly cause?: "child_failed" | "child_failed_upstream" | "start_failed" | "empty"
  /** Bounded provider error message when the child's turn finished with an error. */
  readonly reason?: string
  /** Provider-reported retry delay (rate limits); drives the backoff window when present. */
  readonly retryAfterMs?: number
  readonly nudges: readonly RecallNudge[]
  readonly candidateCount: number
  readonly durationMs: number
}

export interface V2KibitzerSidecar {
  readonly sessionId: string
  offer(input: V2KibitzerOfferInput): Promise<void>
  shutdown(): Promise<void>
}

interface SidecarState {
  state: "idle" | "turn_running" | "backoff" | "disposed"
  childId?: string
  generation: number
  consecutiveFailures: number
  backoffUntil: number
  emptyResponses: number
  startedAt?: number
  inFlight?: Promise<void>
  taskSummary?: string
}

export function createV2KibitzerLifecycle(
  deps: {
    session: V2KibitzerSessionApi
    sessionDirectory: string
    deliveries: V2KibitzerDeliveries
    options: V2KibitzerSidecarOptions
    offered: {
      for(sessionId: string): ReadonlySet<string>
      delete(sessionId: string, path: string): void
    }
    /**
     * Charges a main session's accepted-nudge cooldown, once per wake that delivered a nudge.
     * Keyed by session: the budget is per main session, never one pool for every session in the host.
     */
    cooldown: { charge(sessionId: string): void }
  },
): V2KibitzerLifecycle {
  const sidecars = new Map<string, V2KibitzerSidecar & { state(): SidecarState }>()
  const runtimes = new Map<string, V2KibitzerWakeRuntime>()
  // Every live child session id across all sidecars, so host-wide seams (prompt binding,
  // capture, the tool allowlist) can recognize a kibitzer child and keep it out of the
  // memory-binding pipeline — children must never grow their own wake chains.
  const childSessions = new Set<string>()

  return {
    offer(input) {
      let sidecar = sidecars.get(input.sessionId)
      if (sidecar === undefined) {
        sidecar = createSidecar(input.sessionId, deps, runtimes, childSessions)
        sidecars.set(input.sessionId, sidecar)
      }
      return sidecar.offer(input)
    },
    runtimeFor(childSessionId) {
      return runtimes.get(childSessionId)
    },
    isChildSession(sessionID) {
      return childSessions.has(sessionID)
    },
    async shutdown() {
      await Promise.all([...sidecars.values()].map((sidecar) => sidecar.shutdown()))
      sidecars.clear()
      runtimes.clear()
      childSessions.clear()
    },
  }
}

export interface V2KibitzerLifecycle {
  offer(input: V2KibitzerOfferInput): Promise<void>
  runtimeFor(childSessionId: string): V2KibitzerWakeRuntime | undefined
  /** True while `sessionID` is a live kibitzer child session (bound or mid-wake). */
  isChildSession(sessionID: string): boolean
  shutdown(): Promise<void>
}

function createSidecar(
  parentSessionId: string,
  deps: {
    session: V2KibitzerSessionApi
    sessionDirectory: string
    deliveries: V2KibitzerDeliveries
    options: V2KibitzerSidecarOptions
    offered: { for(sessionId: string): ReadonlySet<string>; delete(sessionId: string, path: string): void }
    cooldown: { charge(sessionId: string): void }
  },
  runtimes: Map<string, V2KibitzerWakeRuntime>,
  childSessions: Set<string>,
): V2KibitzerSidecar & { state(): SidecarState } {
  const options = deps.options
  const now = options.now ?? Date.now
  const random = options.random ?? Math.random
  const logger = options.logger
  const toolBudget = options.toolBudget ?? KIBITZER_WAKE_TOOL_BUDGET
  const deadlineMs = options.wakeDeadlineMs ?? KIBITZER_WAKE_DEADLINE_MS
  const maxTotalMs = options.sidecarMaxTotalMs ?? KIBITZER_WAKE_MAX_TOTAL_MS
  const startedAt = now()
  const state: SidecarState = { state: "idle", generation: 0, consecutiveFailures: 0, backoffUntil: 0, emptyResponses: 0 }

  const sidecar: V2KibitzerSidecar & { state(): SidecarState } = {
    sessionId: parentSessionId,
    async offer(input) {
      // The early returns below run no wake, so nothing judges their candidates: hand them back to
      // the offered pool, or the collector would never offer them to a wake again. That includes a
      // sidecar the plugin already shut down while this trigger was in flight.
      if (state.state === "disposed") return unoffer(input.candidates)
      if (state.state === "backoff") {
        if (now() < state.backoffUntil) return unoffer(input.candidates)
        state.state = "idle"
      }
      if (state.state === "turn_running") return unoffer(input.candidates)
      if (now() - startedAt > maxTotalMs) return unoffer(input.candidates)
      state.inFlight = runWake(input)
      try {
        await state.inFlight
      } finally {
        state.inFlight = undefined
      }
    },
    async shutdown() {
      if (state.childId !== undefined) {
        try {
          await deps.session.remove({ sessionID: state.childId })
        } catch {
          // Removal is best-effort; the host's own retention sweeps stale sessions.
        }
        runtimes.delete(state.childId)
        childSessions.delete(state.childId)
        state.childId = undefined
      }
      state.state = "disposed"
    },
    state: () => state,
  }
  return sidecar

  async function runWake(input: V2KibitzerOfferInput): Promise<void> {
    state.state = "turn_running"
    state.generation += 1
    const wakeStart = now()
    try {
      const batch = input.stream.drain()
      const envelopeInput = {
        sessionId: parentSessionId,
        maxItems: input.maxItems,
        events: sidecarEvents(batch),
        candidates: candidatesOf(input.candidates),
        digest: digestOf(batch),
        taskSummary: state.taskSummary ?? firstPromptText(batch),
        toolBudget,
      }
      if (state.taskSummary === undefined) state.taskSummary = envelopeInput.taskSummary
      const childId = state.childId ?? (await createChild(input))
      state.childId = childId

      const runtime: V2KibitzerWakeRuntime = {
        parentSessionId,
        budget: createWakeToolBudget(toolBudget),
        accepted: [],
        searched: new Set<string>(),
        offered: deps.offered.for(parentSessionId),
        surfaced: input.surfaced,
        maxItems: input.maxItems,
        branch: input.branch,
      }
      runtimes.set(childId, runtime)

      const envelope = state.generation === 1 || state.emptyResponses > 0
        ? renderKibitzerSeedPrompt(envelopeInput)
        : renderKibitzerWakePrompt(envelopeInput)
      await deps.session.prompt({ sessionID: childId, text: envelope })

      const settled = await Promise.race([
        deps.session.wait({ sessionID: childId }).then(() => true),
        sleep(deadlineMs).then(() => false),
      ])
      if (!settled) {
        await settleByInterrupt(childId, input, wakeStart)
        return
      }
      const reply = await lastAssistantReply(childId)
      const accepted = runtime.accepted
      if (accepted.length > 0) {
        await deliver(childId, input, accepted, wakeStart)
        return
      }
      if (reply.error !== undefined) {
        // The child's turn itself failed (provider rate limit, auth, overload...): a failed
        // model call is not an "empty" judge verdict — surface it as a failed wake so the
        // record carries the cause and the provider's retry hint drives the backoff.
        const message = reply.error.message
        await fail(
          UPSTREAM_FAILURE_PATTERN.test(message) ? "child_failed_upstream" : "child_failed",
          input,
          { reason: message, retryAfterMs: reply.error.retryAfterMs, wakeStart },
        )
        return
      }
      if (reply.text !== undefined && reply.text.trim().length > 0) {
        await recordOutcome({ sessionId: parentSessionId, status: "silence", nudges: [], candidateCount: input.candidates.length, durationMs: now() - wakeStart })
        state.consecutiveFailures = 0
        state.state = "idle"
        return
      }
      state.emptyResponses += 1
      if (state.emptyResponses >= 2) {
        await fail("empty", input, { wakeStart })
        return
      }
      // One empty reply: retry once with the next wake; the counter resets on any text or nudge.
      state.state = "idle"
    } catch (error) {
      logger?.warn("omo v2 kibitzer wake failed", {
        sessionId: parentSessionId,
        error: error instanceof Error ? error.message : String(error),
      })
      await fail(
        UPSTREAM_FAILURE_PATTERN.test(error instanceof Error ? error.message : String(error))
          ? "child_failed_upstream"
          : "child_failed",
        input,
        { reason: error instanceof Error ? error.message : String(error), wakeStart },
      )
    }
  }

  async function createChild(input: V2KibitzerOfferInput): Promise<string> {
    const session = await deps.session.create({
      agent: options.agentId,
      title: "omo kibitzer",
      metadata: { omoKibitzer: parentSessionId },
      location: { directory: deps.sessionDirectory },
    })
    childSessions.add(session.id)
    return session.id
  }

  async function settleByInterrupt(
    childId: string,
    input: V2KibitzerOfferInput,
    wakeStart: number,
  ): Promise<void> {
    try {
      await deps.session.interrupt({ sessionID: childId })
    } catch {
      // The child already settled or the host dropped it; removal below still runs.
    }
    const runtime = runtimes.get(childId)
    if (runtime !== undefined && runtime.accepted.length > 0) {
      await deliver(childId, input, runtime.accepted, wakeStart)
      return
    }
    try {
      await deps.session.remove({ sessionID: childId })
    } catch {
      // Best-effort cleanup.
    }
    runtimes.delete(childId)
    childSessions.delete(childId)
    state.childId = undefined
    // The removed child accepted nothing, so it judged none of this wake's candidates.
    unoffer(input.candidates)
    state.emptyResponses = 0
    state.state = "idle"
    await recordOutcome({ sessionId: parentSessionId, status: "deadline", nudges: runtime?.accepted ?? [], candidateCount: input.candidates.length, durationMs: now() - wakeStart })
  }

  async function deliver(
    childId: string,
    input: V2KibitzerOfferInput,
    accepted: readonly RecallNudge[],
    wakeStart: number,
  ): Promise<void> {
    const runtime = runtimes.get(childId)
    const offered = new Set<string>([...(runtime?.offered ?? [])])
    for (const path of runtime?.searched ?? []) offered.add(path)
    const validated = validateNudges(accepted, {
      candidates: offered,
      surfaced: input.surfaced,
      maxItems: input.maxItems,
    })
    if (validated.length > 0) {
      deps.deliveries.ledger.markSurfaced(parentSessionId, validated.map((nudge) => ({ path: nudge.path, hash: "kibitzer-gate" })))
      await deps.deliveries.pending.write(parentSessionId, validated)
      // One delivering wake spends one of this session's accepted-nudge wakes; empty wakes are free.
      deps.cooldown.charge(parentSessionId)
    }
    try {
      await deps.session.remove({ sessionID: childId })
    } catch {
      // Best-effort cleanup.
    }
    runtimes.delete(childId)
    childSessions.delete(childId)
    state.childId = undefined
    state.emptyResponses = 0
    state.consecutiveFailures = 0
    state.state = "idle"
    await recordOutcome({
      sessionId: parentSessionId,
      status: "completed",
      nudges: validated,
      candidateCount: input.candidates.length,
      durationMs: now() - wakeStart,
    })
  }

  /**
   * A wake that judged nothing - it never ran, or its child was removed before accepting a nudge -
   * returns its candidates to the offered pool so a later wake can judge them; delivered paths
   * stay consumed through the ledger instead.
   */
  function unoffer(candidates: readonly RecallCandidate[]): void {
    for (const candidate of candidates) deps.offered.delete(parentSessionId, candidate.path)
  }

  async function fail(
    cause: "child_failed" | "child_failed_upstream" | "start_failed" | "empty",
    input: V2KibitzerOfferInput,
    detail?: { reason?: string; retryAfterMs?: number; wakeStart?: number },
  ): Promise<void> {
    if (state.childId !== undefined) {
      try {
        await deps.session.remove({ sessionID: state.childId })
      } catch {
        // Best-effort cleanup.
      }
      runtimes.delete(state.childId)
      childSessions.delete(state.childId)
      state.childId = undefined
    }
    // A failed wake judged nothing: its candidates go back to the offered pool (see unoffer).
    unoffer(input.candidates)
    state.consecutiveFailures += 1
    // A provider that reported a retry delay (rate limit) says exactly when retrying is sane;
    // the jittered short backoff otherwise would hammer a quota that is already exhausted.
    const retryAfterMs = detail?.retryAfterMs
    const delay = retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
      ? Math.min(Math.max(retryAfterMs, 1_000), 24 * 60 * 60 * 1_000)
      : backoffDelayMs(state.consecutiveFailures, random)
    state.backoffUntil = now() + delay
    state.state = "backoff"
    await recordOutcome({
      sessionId: parentSessionId,
      status: "failed",
      cause,
      nudges: [],
      candidateCount: input.candidates.length,
      durationMs: detail?.wakeStart === undefined ? 0 : now() - detail.wakeStart,
      ...(detail?.reason === undefined ? {} : { reason: boundedReason(detail.reason) }),
      ...(retryAfterMs === undefined || !Number.isFinite(retryAfterMs) ? {} : { retryAfterMs: Math.trunc(retryAfterMs) }),
    })
  }

  interface ChildReply {
    text?: string
    error?: { message: string; retryAfterMs?: number }
  }

  async function lastAssistantReply(childId: string): Promise<ChildReply> {
    const messages = await deps.session.context({ sessionID: childId })
    const assistant = findLast(messages, (message) => message.type === "assistant")
    if (assistant === undefined) return {}
    // A turn the provider failed surfaces finish:"error" + error{message,retryAfterMs?} on the
    // assistant message (schema Assistant.finish / Assistant.error); that is a failed wake,
    // not an empty judge verdict.
    if (assistant.finish === "error" && assistant.error?.message !== undefined) {
      return { error: { message: assistant.error.message, ...(assistant.error.retryAfterMs === undefined ? {} : { retryAfterMs: assistant.error.retryAfterMs }) } }
    }
    return { text: textOfAssistant(assistant) }
  }

  async function recordOutcome(outcome: V2KibitzerWakeOutcome): Promise<void> {
    appendWakesRecord(outcome)
    tapOutcome(outcome)
  }

  function appendWakesRecord(outcome: V2KibitzerWakeOutcome): void {
    try {
      const dir = deps.deliveries.sidecarsDirectory
      mkdirSync(dir, { recursive: true })
      const line = JSON.stringify({
        at: now(),
        session: outcome.sessionId,
        status: outcome.status,
        ...(outcome.cause === undefined ? {} : { cause: outcome.cause }),
        candidates: outcome.candidateCount,
        nudges: outcome.nudges.map((nudge) => ({ path: nudge.path, hint: nudge.hint })),
        durationMs: outcome.durationMs,
      })
      appendFileSync(join(dir, `${sanitize(parentSessionId)}.wakes.ndjson`), `${line}\n`)
    } catch {
      // Observability must never fail the wake.
    }
  }

  function tapOutcome(outcome: V2KibitzerWakeOutcome): void {
    if ((deps.options.env ?? process.env).OMO_MEMORY_DEBUG_EVENTS !== "1") return
    try {
      const dir = join(deps.deliveries.sidecarsDirectory, "..", "debug")
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, `${sanitize(parentSessionId)}.ndjson`), `${JSON.stringify({ kind: "sidecar", ...outcome })}\n`)
    } catch {
      // Best-effort debug tap.
    }
  }
}

function sidecarEvents(batch: KibitzerEventBatch): KibitzerSidecarEvent[] {
  return batch.events.map((event) => {
    if (event.kind === "tool_call") return { cursor: event.cursor, kind: event.kind, tool: event.tool, args: event.body }
    if (event.kind === "tool_result") return { cursor: event.cursor, kind: event.kind, tool: event.tool, resultHead: event.body }
    return { cursor: event.cursor, kind: event.kind, text: event.body }
  })
}

function digestOf(batch: KibitzerEventBatch): KibitzerSidecarDigest | undefined {
  if (batch.digest === undefined) return undefined
  return {
    text: batch.digest.line,
    cursorFrom: batch.digest.firstCursor,
    cursorTo: batch.digest.lastCursor,
    folded: batch.digest.count,
  }
}

function candidatesOf(candidates: readonly RecallCandidate[]): KibitzerSidecarCandidate[] {
  return candidates.map((candidate) => ({
    path: candidate.path,
    ...(candidate.description === undefined ? {} : { description: candidate.description }),
    ...(candidate.excerpt === undefined ? {} : { excerpt: candidate.excerpt }),
    ...(candidate.score === undefined ? {} : { score: candidate.score }),
  }))
}

function firstPromptText(batch: KibitzerEventBatch): string | undefined {
  const prompt = batch.events.find((event) => event.kind === "prompt")
  return prompt?.body
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

function findLast<T>(items: readonly T[], predicate: (item: T) => boolean): T | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]
    if (item !== undefined && predicate(item)) return item
  }
  return undefined
}

function textOfAssistant(message: KibitzerBranchMessageLike): string | undefined {
  if (message.content === undefined) return message.text
  return message.content
    .filter((part): part is { type: string; text: string } => part.type === "text" && part.text !== undefined)
    .map((part) => part.text)
    .join("\n")
}

function sanitize(sessionId: string): string {
  const cleaned = sessionId.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 80)
  return cleaned.length === 0 ? "session" : cleaned
}

/** Bound a provider error message for the wake record: control chars stripped, capped. */
function boundedReason(reason: string): string {
  return reason.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 300)
}
