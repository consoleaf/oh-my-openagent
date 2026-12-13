// The sidecar's only output channel: `nudge` records one stored-memory hint against the paths the
// parent offered or the memory tool's search verified, enforcing the hint contract (one factual
// sentence, no secret-like material, never a system/ path, never a repeat) synchronously at call
// time so a rejected call returns a message the judge can read and correct. The parent still runs
// `validateNudges` over the collected set before persisting (defence in depth).
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/{nudge-tool,tools/nudge}.ts
// (senpi-private modules); documented per the packages/AGENTS.md duplication rule.

import { containsSecretLikeMaterial, describeInvalidHint, type RecallNudge } from "@oh-my-opencode/memory-core"
import { z } from "zod"

import type { V2KibitzerTool } from "./definition"
import { budgeted, rejection, type KibitzerToolResult } from "./result"
import type { V2KibitzerWakeRuntime } from "../sidecar"

export const KIBITZER_NUDGE_TOOL_NAME = "kibitzer_nudge"

const KIBITZER_NUDGE_DESCRIPTION =
  "Surface one stored memory to the primary agent as a read-only hint. Call it only when the memory would change what the agent does next."

export const kibitzerNudgeInput = z.object({
  path: z.string().describe("Memory path copied exactly from the candidates input."),
  hint: z.string().describe(
    "One factual sentence stating what the stored note records ('the note records that ...'), at most 200 characters, on a single line. It is reference the agent reads, so never address it or tell it what to do: no second person, no imperative, no judgment about whether to nudge, and never filler such as 'placeholder'.",
  ),
})

export interface KibitzerSidecarNudgeInput {
  readonly runtimeFor: (sessionID: string) => V2KibitzerWakeRuntime | undefined
}

/** `has` consults every source, so a path searched after creation is accepted without rebuilding. */
class UnionPathSet extends Set<string> {
  constructor(private readonly sources: readonly ReadonlySet<string>[]) {
    super()
  }

  override has(path: string): boolean {
    return this.sources.some((source) => source.has(path))
  }
}

export function createKibitzerSidecarNudgeTool(input: KibitzerSidecarNudgeInput): V2KibitzerTool<{ path: string; hint: string }> {
  return {
    name: KIBITZER_NUDGE_TOOL_NAME,
    description: KIBITZER_NUDGE_DESCRIPTION,
    input: kibitzerNudgeInput,
    execute: async (params, context) => {
      const runtime = input.runtimeFor(context.sessionID)
      if (runtime === undefined) {
        return rejection("invalid_argument", "not a kibitzer wake session; this tool only runs inside a sidecar wake")
      }
      const candidates = new UnionPathSet([runtime.offered, runtime.searched])
      return budgeted(
        runtime.budget,
        async (boundedParams: { path: string; hint: string }) => {
          const accepted = runtime.accepted
          const reason = rejectNudge(boundedParams, candidates, runtime.surfaced, accepted.length, runtime.maxItems)
          if (reason !== undefined) {
            return { content: `Nudge rejected: ${reason} Correct the call once, or end the turn.` }
          }
          accepted.push({ path: boundedParams.path, hint: boundedParams.hint })
          const capped = accepted.length >= runtime.maxItems
          return {
            content: capped
              ? `Nudge recorded for ${boundedParams.path}. The maxItems limit (${runtime.maxItems}) is reached; the run ends here.`
              : `Nudge recorded for ${boundedParams.path}.`,
          }
        },
      )(params, context.signal)
    },
  }
}

function rejectNudge(
  params: { path: string; hint: string },
  candidates: ReadonlySet<string>,
  surfaced: ReadonlySet<string>,
  acceptedCount: number,
  maxItems: number,
): string | undefined {
  if (!candidates.has(params.path)) {
    return `"${params.path}" is not one of the offered candidates.`
  }
  if (surfaced.has(params.path)) {
    return `"${params.path}" was already surfaced in this session.`
  }
  if (params.path === "system/" || params.path.startsWith("system/")) {
    return `"${params.path}" is a system/ path and cannot be nudged.`
  }
  // Secret-bearing material is named first: it is the more urgent correction when a hint breaks
  // both rules at once.
  if (containsSecretLikeMaterial(params.hint)) {
    return "The hint was rejected because it contains secret-like material."
  }
  const invalidHint = describeInvalidHint(params.hint)
  if (invalidHint === "addresses-agent") {
    return "The hint addresses the agent (second person or imperative): restate what the note records as a plain observation."
  }
  if (invalidHint !== undefined) {
    return "The hint must state a memory fact in one non-empty line of at most 200 characters, not comment on whether the memory is relevant or worth nudging."
  }
  if (acceptedCount >= maxItems) {
    return `The maxItems limit (${maxItems}) for this run has been reached.`
  }
  return undefined
}

export type { KibitzerToolResult }
