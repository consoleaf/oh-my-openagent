// Memory-repo search/read for the sidecar: the read side of the shared store. `search` ranks the
// committed corpus with the same selector the parent uses, `read` returns a committed file's
// description and body — every byte comes from HEAD through the recall corpus, never the working
// tree; no write operation exists by design.
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/tools/memory.ts (senpi-private
// module); documented per the packages/AGENTS.md duplication rule. V2 first cut: own corpus only
// (project corpora are a senpi config feature), query expansion off.

import {
  selectRecallCandidates,
  type GitMemoryRepo,
  type RecallCorpusCache,
  type RecallNudge,
} from "@oh-my-opencode/memory-core"
import { z } from "zod"

import type { KibitzerToolCaps } from "./caps"
import type { V2KibitzerTool } from "./definition"
import { normalizeMemoryPath } from "./path-safety"
import { boundedText, budgeted, okJson, okText, rejection } from "./result"
import type { V2KibitzerWakeRuntime } from "../sidecar"

export const KIBITZER_MEMORY_TOOL_NAME = "kibitzer_memory"

export const kibitzerMemoryInput = z.object({
  operation: z
    .enum(["search", "read"])
    .describe("search: find committed memories by query. read: return one committed memory body."),
  query: z.string().optional().describe("Search terms (double quotes group a phrase). Required by search."),
  path: z.string().optional().describe("Memory path relative to the memory repo. Required by read."),
})

export interface KibitzerSidecarMemoryToolInput {
  readonly repo: GitMemoryRepo
  readonly corpusCache: RecallCorpusCache
  readonly caps: KibitzerToolCaps
  readonly runtimeFor: (sessionID: string) => V2KibitzerWakeRuntime | undefined
}

export interface KibitzerMemorySearchHit {
  readonly path: string
  readonly description: string
  readonly excerpt: string
}

export function createKibitzerMemoryTool(
  input: KibitzerSidecarMemoryToolInput,
): V2KibitzerTool<{ operation: "search" | "read"; query?: string; path?: string }> {
  return {
    name: KIBITZER_MEMORY_TOOL_NAME,
    description: "Read-only access to committed memories: search by query or read one path. This tool cannot write.",
    input: kibitzerMemoryInput,
    execute: async (params, context) => {
      const runtime = input.runtimeFor(context.sessionID)
      if (runtime === undefined) {
        return rejection("invalid_argument", "not a kibitzer wake session; this tool only runs inside a sidecar wake")
      }
      return budgeted(
        runtime.budget,
        async (boundedParams: { operation: "search" | "read"; query?: string; path?: string }) => {
          switch (boundedParams.operation) {
            case "search":
              return search(boundedParams.query, runtime, input)
            case "read":
              return read(boundedParams.path, input)
            default:
              return rejection("unsupported_operation", "Unsupported operation; use one of: search, read.")
          }
        },
      )(params, context.signal)
    },
  }
}

async function search(
  query: string | undefined,
  runtime: V2KibitzerWakeRuntime,
  input: KibitzerSidecarMemoryToolInput,
): Promise<{ content: string }> {
  if (query === undefined || query.trim().length === 0) {
    return rejection("missing_argument", "search requires a non-empty query.")
  }
  const corpus = await input.corpusCache.load(input.repo)
  // One over the cap tells us whether the page is truncated without a second selection pass.
  const pageProbe = input.caps.memorySearchResults + 1
  const selected = selectRecallCandidates(corpus.documents, [query], {
    maxItems: pageProbe,
    surfaced: new Set(),
  })
  const truncated = selected.length > input.caps.memorySearchResults
  const results: KibitzerMemorySearchHit[] = selected.slice(0, input.caps.memorySearchResults).map((candidate) => ({
    path: candidate.path,
    description: boundedText(candidate.description, input.caps.memoryReadChars),
    excerpt: boundedText(candidate.excerpt, input.caps.memoryReadChars),
  }))
  for (const hit of results) runtime.searched.add(hit.path)
  return okJson({ revision: corpus.revision, results, truncated })
}

async function read(path: string | undefined, input: KibitzerSidecarMemoryToolInput): Promise<{ content: string }> {
  if (path === undefined) return rejection("missing_argument", "read requires a path.")
  const normalized = normalizeMemoryPath(path)
  if (!normalized.ok) return rejection(normalized.code, normalized.message, path)
  const corpus = await input.corpusCache.load(input.repo)
  const document = corpus.documents.find((candidate) => candidate.path === normalized.path)
  if (document === undefined) {
    return rejection("not_committed", `"${normalized.path}" is not a committed memory file at HEAD.`, normalized.path)
  }
  return okText(boundedText(`description: ${document.description}\n\n${document.body}`, input.caps.memoryReadChars))
}
