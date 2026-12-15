// Bounded workspace file read for the sidecar: path containment, regular-file check, redaction and
// a character cap, with 1-based offset/limit line slicing.
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/tools/read.ts (senpi-private
// module); documented per the packages/AGENTS.md duplication rule.

import { readFile, stat } from "@oh-my-opencode/memory-core/fs"
import { z } from "zod"

import type { KibitzerToolCaps } from "./caps"
import type { V2KibitzerTool } from "./definition"
import { resolveWorkspacePath } from "./path-safety"
import { boundedText, budgeted, okText, rejection } from "./result"
import type { V2KibitzerWakeRuntime } from "../sidecar"

export const KIBITZER_READ_TOOL_NAME = "kibitzer_read"

export const kibitzerReadInput = z.object({
  path: z.string().describe("File path relative to the workspace root."),
  offset: z.number().int().min(1).optional().describe("1-based first line to return; defaults to 1."),
  limit: z.number().int().min(1).optional().describe("Maximum number of lines to return."),
})

export interface KibitzerReadToolInput {
  readonly workspaceRoot: string
  readonly caps: KibitzerToolCaps
  readonly runtimeFor: (sessionID: string) => V2KibitzerWakeRuntime | undefined
}

export function createKibitzerReadTool(
  input: KibitzerReadToolInput,
): V2KibitzerTool<{ path: string; offset?: number; limit?: number }> {
  return {
    name: KIBITZER_READ_TOOL_NAME,
    description: `Read a workspace file (bounded to ${input.caps.readChars} characters; secrets are redacted).`,
    input: kibitzerReadInput,
    execute: async (params, context) => {
      const runtime = input.runtimeFor(context.sessionID)
      if (runtime === undefined) {
        return rejection("invalid_argument", "not a kibitzer wake session; this tool only runs inside a sidecar wake")
      }
      return budgeted(runtime.budget, async (boundedParams: { path: string; offset?: number; limit?: number }) => {
        const resolved = await resolveWorkspacePath(input.workspaceRoot, boundedParams.path)
        if (!resolved.ok) return rejection(resolved.code, resolved.message, boundedParams.path)
        let info
        try {
          info = await stat(resolved.path)
        } catch {
          return rejection("not_found", `"${boundedParams.path}" does not exist.`, boundedParams.path)
        }
        if (!info.isFile())
          return rejection("not_a_file", `"${boundedParams.path}" is not a regular file.`, boundedParams.path)
        const content = await readFile(resolved.path, "utf8")
        return okText(boundedText(sliceLines(content, boundedParams.offset, boundedParams.limit), input.caps.readChars))
      })(params, context.signal)
    },
  }
}

function sliceLines(content: string, offset: number | undefined, limit: number | undefined): string {
  if (offset === undefined && limit === undefined) return content
  const lines = content.split("\n")
  const start = Math.max(0, (offset ?? 1) - 1)
  const end = limit === undefined ? lines.length : start + limit
  return lines.slice(start, end).join("\n")
}
