import { renderNudgeBlock, type PendingNudges, type RecallNudge } from "@oh-my-opencode/memory-core"

/**
 * Nudge delivery for the V2 kibitzer (spec ticket 09/10 remainder).
 *
 * The sidecar writes validated nudges to the durable pending store; this module
 * moves them into the parent session at the two senpi-parity gates:
 * the prompt path (a new user turn is admitted) and the steer path (a tool
 * result just landed while the turn runs — the only moment a steer is
 * guaranteed to merge into a pending model call, because a tool result is
 * always followed by one). Both gates submit a synthetic message with
 * `delivery: "steer"`: OpenCode maps a synthetic message to a user-role model
 * message (runner/to-llm-message.ts), which is the V2 analog of senpi's
 * hidden injected entry.
 *
 * A submitted-but-undelivered steer is not lost: when the turn has already
 * settled it queues and drains with the next turn. A failed submission puts
 * the nudges back into the pending store (take is read-and-delete, so the
 * re-write must happen before returning).
 *
 * Compaction retracts pending nudges: the compacted context no longer matches
 * the one the judgment was made against (senpi's onCompactionAccepted).
 */
export interface V2KibitzerDeliverySessionApi {
  synthetic(input: {
    readonly sessionID: string
    readonly text: string
    readonly description?: string
    readonly delivery?: "steer" | "queue"
  }): Promise<unknown>
}

export interface V2KibitzerDeliveryOptions {
  readonly pending: PendingNudges
  readonly session: V2KibitzerDeliverySessionApi
  readonly logger?: { warn: (message: string, details?: unknown) => void }
}

export interface V2KibitzerDelivery {
  /** Drain pending nudges into the turn being admitted (prompt-path gate). */
  drainForPrompt(sessionId: string): Promise<boolean>
  /** Steer pending nudges into the running turn right after a tool result. */
  steerAfterToolResult(sessionId: string): Promise<boolean>
  /** Retract pending nudges when the session's context is compacted. */
  onCompaction(sessionId: string): Promise<void>
}

const SYNTHETIC_DESCRIPTION = "omo kibitzer recall"

function renderNudges(nudges: readonly RecallNudge[]): string {
  return nudges.map((nudge) => renderNudgeBlock(nudge)).join("\n\n")
}

export function createV2KibitzerDelivery(options: V2KibitzerDeliveryOptions): V2KibitzerDelivery {
  const inFlight = new Set<string>()

  async function submit(sessionId: string): Promise<boolean> {
    if (inFlight.has(sessionId)) return false
    inFlight.add(sessionId)
    try {
      let nudges: RecallNudge[] | undefined
      try {
        nudges = await options.pending.take(sessionId)
      } catch {
        // A missing or unreadable pending file is the no-nudge case; fail-open.
        return false
      }
      if (nudges === undefined || nudges.length === 0) return false
      try {
        await options.session.synthetic({
          sessionID: sessionId,
          text: renderNudges(nudges),
          description: SYNTHETIC_DESCRIPTION,
          delivery: "steer",
        })
        return true
      } catch (error) {
        // The take above consumed the file; put the nudges back so the next gate retries.
        try {
          await options.pending.write(sessionId, nudges)
        } catch {
          // Last resort loss; logged once with the submit failure.
        }
        options.logger?.warn("kibitzer nudge delivery failed; nudges restored to pending", error)
        return false
      }
    } finally {
      inFlight.delete(sessionId)
    }
  }

  return {
    drainForPrompt: (sessionId) => submit(sessionId),
    steerAfterToolResult: (sessionId) => submit(sessionId),
    async onCompaction(sessionId) {
      try {
        await options.pending.delete(sessionId)
      } catch {
        // Retraction is best-effort; a stale pending file only delays a nudge.
      }
    },
  }
}
