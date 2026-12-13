// Result shapes and rejections for the V2 sidecar's read-only tools. A rejection is a structured
// JSON body the CHILD MODEL reads as an ordinary tool result (the OpenCode V2 Tool.Result carries no
// isError flag; the structured body is the contract the senpi sidecar expresses with isError), and
// every successful body is redacted and bounded before it reaches the child.
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/tools/result.ts (senpi-private
// module); documented per the packages/AGENTS.md duplication rule.

import { redactUrl } from "@oh-my-opencode/memory-core"

import type { WakeToolBudget } from "./budget"

/** The OpenCode V2 Tool.Result surface the sidecar closures use: plain string content. */
export interface KibitzerToolResult {
  readonly content: string
}

export type KibitzerRejectionCode =
  | "tool_budget_exceeded"
  | "path_escape"
  | "path_traversal"
  | "path_absolute"
  | "path_separator"
  | "path_empty"
  | "system_path"
  | "not_found"
  | "not_a_file"
  | "not_committed"
  | "invalid_pattern"
  | "unsupported_operation"
  | "missing_argument"
  | "invalid_argument"

export interface KibitzerRejection {
  readonly rejected: KibitzerRejectionCode
  readonly message: string
  readonly path?: string
}

export function rejection(code: KibitzerRejectionCode, message: string, path?: string): KibitzerToolResult {
  const body: KibitzerRejection = { rejected: code, message, ...(path === undefined ? {} : { path }) }
  return { content: JSON.stringify(body) }
}

export function okText(text: string): KibitzerToolResult {
  return { content: text }
}

export function okJson(value: unknown): KibitzerToolResult {
  return okText(JSON.stringify(value))
}

/** Redaction FIRST (a secret split by truncation would escape the pattern), then the cap. */
export function boundedText(text: string, cap: number): string {
  const redacted = redactUrl(text)
  if (redacted.length <= cap) return redacted
  return `${redacted.slice(0, cap)}\n[truncated: ${cap} of ${redacted.length} chars]`
}

/**
 * Wraps a closure so it charges the per-wake budget on entry. Exceeding the budget is a structured,
 * non-failing rejection: the lifecycle classifies the wake as `tool_budget_exceeded`, never as a
 * diagnostic failure.
 */
export function budgeted<TParams>(
  budget: WakeToolBudget,
  run: (params: TParams, signal?: AbortSignal) => Promise<KibitzerToolResult>,
): (params: TParams, signal?: AbortSignal) => Promise<KibitzerToolResult> {
  return async (params, signal) => {
    if (!budget.charge()) {
      return rejection(
        "tool_budget_exceeded",
        `The tool-call budget for this wake (${budget.limit}) is exhausted; end the turn.`,
      )
    }
    return run(params, signal)
  }
}
