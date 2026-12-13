import type { z } from "zod"

import type { KibitzerToolResult } from "./result"

// One sidecar tool as the OpenCode V2 ToolEditor accepts it: a zod input schema (the host converts
// it to the JSON schema it serves the child model) and a plain-closure execute returning string
// content. Execute receives the calling CHILD session id: the wake runtime (budget, accepted
// nudges, searched paths, parent branch) is resolved from it at call time, so the five tools
// registered once at plugin setup serve any number of concurrent wakes.

export interface V2KibitzerToolCallContext {
  readonly sessionID: string
  readonly signal?: AbortSignal
}

export interface V2KibitzerTool<TInput> {
  readonly name: string
  readonly description: string
  readonly input: z.ZodType<TInput>
  readonly execute: (input: TInput, context: V2KibitzerToolCallContext) => Promise<KibitzerToolResult>
}

/** Registry element: any of the five closures regardless of its concrete input type. */
export interface V2KibitzerToolInstance {
  readonly name: string
  readonly description: string
  readonly input: z.ZodType<unknown>
  readonly execute: (input: never, context: V2KibitzerToolCallContext) => Promise<KibitzerToolResult>
}
