// The sidecar's tool registry: five member-scoped read-only closures (read, grep, session_entries,
// memory, nudge) routed per child session through the wake-runtime resolver the lifecycle owns.
// Registry order is normative: the envelope's TOOL_CONTRACTS list and the senpi sidecar list the
// same five in this order. Per-wake state (budget, accepted nudges, searched paths, the parent
// branch) is resolved at execute time from the calling session, so the five instances registered
// once at plugin setup serve any number of concurrent wakes.
// Adapted from packages/omo-senpi/src/components/memory/kibitzer/tools/index.ts (senpi-private
// module); documented per the packages/AGENTS.md duplication rule.

import type { GitMemoryRepo, RecallCorpusCache } from "@oh-my-opencode/memory-core"

import { resolveKibitzerToolCaps, type KibitzerToolCaps } from "./caps"
import type { V2KibitzerToolInstance } from "./definition"
import type { V2KibitzerWakeRuntime } from "../sidecar"
import { createKibitzerGrepTool } from "./grep"
import { createKibitzerMemoryTool } from "./memory"
import { createKibitzerSidecarNudgeTool } from "./nudge"
import { createKibitzerReadTool } from "./read"
import { createKibitzerSessionEntriesTool } from "./session-read"

export interface KibitzerSidecarToolsInput {
  readonly workspaceRoot: string
  readonly memory: {
    readonly repo: GitMemoryRepo
    readonly corpusCache: RecallCorpusCache
  }
  readonly runtimeFor: (sessionID: string) => V2KibitzerWakeRuntime | undefined
  readonly caps?: KibitzerToolCaps
}

export interface KibitzerSidecarTools {
  readonly tools: ReadonlyArray<V2KibitzerToolInstance>
}

export function createKibitzerSidecarTools(input: KibitzerSidecarToolsInput): KibitzerSidecarTools {
  const caps = resolveKibitzerToolCaps(input.caps)
  const read = createKibitzerReadTool({ workspaceRoot: input.workspaceRoot, caps, runtimeFor: input.runtimeFor })
  const grep = createKibitzerGrepTool({ workspaceRoot: input.workspaceRoot, caps, runtimeFor: input.runtimeFor })
  const sessionEntries = createKibitzerSessionEntriesTool({ caps, runtimeFor: input.runtimeFor })
  const memory = createKibitzerMemoryTool({
    repo: input.memory.repo,
    corpusCache: input.memory.corpusCache,
    caps,
    runtimeFor: input.runtimeFor,
  })
  const nudge = createKibitzerSidecarNudgeTool({ runtimeFor: input.runtimeFor })
  return { tools: [read, grep, sessionEntries, memory, nudge] }
}
