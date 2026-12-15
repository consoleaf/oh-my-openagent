// Bounded transcript read for the sidecar: converts parent-session branch messages into compact
// entries (`[tool name] args` blocks, `[result name]` prefixes) with per-entry and total caps, so
// the judge sees recent context without a full transcript.
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/tools/session-read.ts
// (senpi-private module); documented per the packages/AGENTS.md duplication rule.

import { z } from "zod"

import type { KibitzerToolCaps } from "./caps"
import type { V2KibitzerTool } from "./definition"
import { budgeted, okJson, rejection } from "./result"
import type { V2KibitzerWakeRuntime } from "../sidecar"

export const KIBITZER_SESSION_ENTRIES_TOOL_NAME = "kibitzer_session_entries"

export const kibitzerSessionEntriesInput = z.object({
  since: z
    .number()
    .int()
    .min(-1)
    .optional()
    .describe(
      "Cursor after which to list entries; 0 lists from the start, -1 (default) skips nothing, and the previous call's next_since is the right value.",
    ),
})

/** Structural parent-branch message: the plugin feeds `ctx.session.context` rows through this. */
export interface KibitzerBranchMessageLike {
  readonly type: string
  readonly text?: string
  readonly content?: ReadonlyArray<KibitzerContentPartLike>
  /** Assistant turn finish reason; `"error"` marks a provider-failed turn (schema Assistant.finish). */
  readonly finish?: string
  /** Provider failure detail for an assistant turn that finished with `finish: "error"`. */
  readonly error?: { readonly message?: string; readonly retryAfterMs?: number }
}

export interface KibitzerContentPartLike {
  readonly type: string
  readonly text?: string
  readonly name?: string
  readonly state?: {
    readonly status?: string
    readonly input?: unknown
    readonly content?: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>
  }
}

export interface KibitzerSessionEntryRow {
  readonly cursor: number
  readonly type: string
  readonly role?: "user" | "assistant"
  readonly text?: string
}

export interface KibitzerSessionEntriesPage {
  readonly entries: ReadonlyArray<KibitzerSessionEntryRow>
  readonly next_since: number
  readonly truncated: boolean
}

export interface KibitzerSessionEntriesToolInput {
  readonly caps: KibitzerToolCaps
  readonly runtimeFor: (sessionID: string) => V2KibitzerWakeRuntime | undefined
}

export function createKibitzerSessionEntriesTool(
  input: KibitzerSessionEntriesToolInput,
): V2KibitzerTool<{ since?: number }> {
  return {
    name: KIBITZER_SESSION_ENTRIES_TOOL_NAME,
    description: `List recent parent-session entries (bounded to ${input.caps.sessionEntries} entries of ${input.caps.sessionEntryChars} characters each).`,
    input: kibitzerSessionEntriesInput,
    execute: async (params, context) => {
      const runtime = input.runtimeFor(context.sessionID)
      if (runtime === undefined) {
        return rejection("invalid_argument", "not a kibitzer wake session; this tool only runs inside a sidecar wake")
      }
      return budgeted(runtime.budget, async (boundedParams: { since?: number }) => {
        const branch = await runtime.branch()
        const page = sessionEntriesSince(branch, boundedParams.since ?? -1, input.caps)
        return okJson(page)
      })(params, context.signal)
    },
  }
}

export function sessionEntriesSince(
  branch: readonly KibitzerBranchMessageLike[],
  since: number,
  caps: Pick<KibitzerToolCaps, "sessionEntries" | "sessionEntryChars">,
): KibitzerSessionEntriesPage {
  const entries: KibitzerSessionEntryRow[] = []
  let nextSince = since
  for (let index = Math.max(0, since); index < branch.length; index += 1) {
    const message = branch[index]
    if (message === undefined) continue
    const cursor = index + 1
    if (message.type === "user") {
      entries.push({
        cursor,
        type: "user",
        role: "user",
        text: boundedRowText(message.text ?? "", caps.sessionEntryChars),
      })
    } else if (message.type === "assistant") {
      entries.push({
        cursor,
        type: "assistant",
        role: "assistant",
        text: boundedRowText(assistantText(message), caps.sessionEntryChars),
      })
    } else {
      entries.push({ cursor, type: message.type })
    }
    nextSince = cursor
    if (entries.length >= caps.sessionEntries) {
      return { entries, next_since: nextSince, truncated: index + 1 < branch.length }
    }
  }
  return { entries, next_since: nextSince, truncated: false }
}

function assistantText(message: KibitzerBranchMessageLike): string {
  const parts: string[] = []
  for (const part of message.content ?? []) {
    if (part.type === "text" && part.text !== undefined) {
      parts.push(part.text)
    } else if (part.type === "tool") {
      parts.push(`[tool ${part.name ?? "unknown"}] ${stableJson(part.state?.input)}`)
      if (part.state?.status === "completed" && part.state.content !== undefined) {
        parts.push(`[result ${part.name ?? "unknown"}] ${resultText(part.state.content)}`)
      }
    }
  }
  return parts.join("\n")
}

function resultText(content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>): string {
  if (typeof content === "string") return content
  return content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n")
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "[unserializable tool input]"
  } catch {
    return "[unserializable tool input]"
  }
}

function boundedRowText(text: string, cap: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= cap) return trimmed
  return `${trimmed.slice(0, cap)} [truncated: ${cap} of ${trimmed.length} chars]`
}
