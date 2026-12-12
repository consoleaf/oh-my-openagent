import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import type { MemoryIdentity } from "@oh-my-opencode/memory-core"
import { Plugin } from "@opencode/plugin"
import { MemoryBindingRegistry } from "./binding"
import { resolveMemoryPluginOptions, type MemoryPluginOptions } from "./config"
import { createMemoryEventCapture, sanitizedSessionId, type MemoryEventCapture } from "./kibitzer/capture"
import { resolveV2MemoryIdentity } from "./identity"
import { MemoryProjection, projectionPinsDirectory } from "./projection"
import { createV2RecallCollector, resolveV2RecallOptions, type V2RecallCollector } from "./recall"
import { registerMemoryTool, type Registration } from "./tool"
import { prepareV2MemoryEngineSession, type MemoryEngineSession } from "./store"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

export interface MemoryPluginState {
  readonly options: MemoryPluginOptions
  readonly identity: MemoryIdentity
  readonly bindings: MemoryBindingRegistry
  readonly engine: Promise<MemoryEngineSession>
  readonly projection: Promise<MemoryProjection | undefined>
  readonly tool: Promise<Registration>
  readonly capture: Promise<MemoryEventCapture>
  readonly recall: Promise<V2RecallCollector | undefined>
  dispose(): void
}

/**
 * Registers the memory subsystem for the OpenCode V2 plugin: resolves the
 * identity for this workspace once at load, keeps the session→identity
 * binding registry, and lazily prepares the GitMemoryRepo engine session on
 * first use. Later phases layer the projection injection, the memory tool and
 * the recall surfaces on top of this state. Returns undefined when memory is
 * disabled by plugin options.
 */
export async function registerMemory(ctx: PluginContext): Promise<MemoryPluginState | undefined> {
  const options = resolveMemoryPluginOptions(ctx.options?.memory)
  if (!options.enabled) {
    console.info("[OMC] memory: disabled by plugin options")
    return undefined
  }
  const identity = resolveV2MemoryIdentity({
    cwd: ctx.location.directory,
    ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
    ...(options.memoryDir === undefined ? {} : { memoryDir: options.memoryDir }),
  })
  const bindings = new MemoryBindingRegistry(identity)
  const engine = prepareV2MemoryEngineSession(identity.id, identity.paths, {
    lockWaitTimeoutMs: options.lockWaitTimeoutMs,
  })
  const promptHook = await ctx.session.hook("prompt", (event) => {
    bindings.bind(event.sessionID)
  })
  const projection = engine
    .then(
      (session) =>
        new MemoryProjection({
          repo: session.repo,
          agentId: identity.id,
          pinsDirectory: projectionPinsDirectory(identity.paths.runtime),
        }),
    )
    .catch(() => undefined)
  const contextHook = await ctx.session.hook("context", async (event) => {
    if (bindings.get(event.sessionID) === undefined) return
    const instance = await projection
    if (instance === undefined) return
    const text = await instance.systemTextForSession(event.sessionID)
    if (text === undefined) return
    event.system.push({ type: "text", text })
  })
  const compactionHook = await ctx.session.hook("compaction", async (event) => {
    const instance = await projection
    if (instance === undefined) return
    await instance.repin(event.sessionID)
  })
  const tool = registerMemoryTool(
    { tool: ctx.tool, session: ctx.session },
    { identity, bindings, identityPaths: identity.paths, engine },
  )
  // Recall collection rides on the event capture: the senpi composition collects after every
  // prompt and tool_call hook, never after a tool_result. The in-flight guard keeps one
  // collection per session at a time; a wake decision only records offered paths for now —
  // the sidecar child session that consumes the candidates arrives with phase 4c.
  const recall = engine
    .then((session) =>
      createV2RecallCollector({
        repo: session.repo,
        recallLedgerPath: identity.paths.recallLedger,
        options: resolveV2RecallOptions(options.recall),
      }),
    )
    .catch(() => undefined)
  const collectInFlight = new Set<string>()
  const capture = createMemoryEventCapture(
    { session: ctx.session, tool: ctx.tool },
    {
      runtimeDirectory: identity.paths.runtime,
      isMemorySession: (sessionID) => bindings.get(sessionID) !== undefined,
      debugEvents: process.env["OMO_MEMORY_DEBUG_EVENTS"] === "1",
      onEvent: (sessionID, event, branch, stream) => {
        if (event.kind !== "prompt" && event.kind !== "tool_call") return
        void runRecallCollection(sessionID, event, branch, stream)
      },
    },
  )
  async function runRecallCollection(
    sessionID: string,
    event: { readonly kind: string; readonly body: string },
    branch: readonly unknown[],
    stream: { peek(): { events: ReadonlyArray<{ kind: string; body: string }> } },
  ): Promise<void> {
    const collector = await recall
    if (collector === undefined || collectInFlight.has(sessionID)) return
    collectInFlight.add(sessionID)
    try {
      // The prompt hook fires at admission, before the user message lands on the branch; the
      // captured prompt body is the newest user text (the senpi composition reads it the same
      // way through its before_agent_start capture).
      const userTexts = [
        ...branch
          .filter((entry): entry is { type: string; text: string } => isUserMessage(entry))
          .map((entry) => entry.text),
        ...(event.kind === "prompt" ? [event.body] : []),
      ]
      const toolTexts = stream
        .peek()
        .events.filter((captured) => captured.kind === "tool_call")
        .map((captured) => captured.body)
        .reverse()
      const outcome = await collector.collect(event.kind === "prompt" ? "prompt" : "tool_call", {
        sessionId: sessionID,
        userTexts,
        toolTexts,
        entries: branch,
      })
      if (outcome !== undefined) tapCollectOutcome(sessionID, outcome)
    } catch {
      // Fail-open: a failed recall collection never disturbs the turn.
    } finally {
      collectInFlight.delete(sessionID)
    }
  }
  function tapCollectOutcome(sessionID: string, outcome: { trigger: string; decision: { wake: boolean; reason?: string; candidates?: ReadonlyArray<{ path: string }> } }): void {
    if (process.env["OMO_MEMORY_DEBUG_EVENTS"] !== "1") return
    try {
      const directory = join(identity.paths.runtime, "recall", "debug")
      mkdirSync(directory, { recursive: true })
      const decision = outcome.decision.wake
        ? { wake: true, candidates: outcome.decision.candidates?.map((candidate) => candidate.path) }
        : { wake: false, reason: outcome.decision.reason }
      appendFileSync(
        join(directory, `${sanitizedSessionId(sessionID)}.ndjson`),
        `${JSON.stringify({ sessionID, kind: "collect", trigger: outcome.trigger, decision })}\n`,
      )
    } catch {
      // The debug tap is best-effort by contract.
    }
  }
  function isUserMessage(entry: unknown): entry is { type: string; text: string } {
    return (
      typeof entry === "object" &&
      entry !== null &&
      (entry as { type?: unknown }).type === "user" &&
      typeof (entry as { text?: unknown }).text === "string"
    )
  }
  const state: MemoryPluginState = {
    options,
    identity,
    bindings,
    engine,
    projection,
    tool,
    capture,
    recall,
    dispose() {
      void promptHook.dispose()
      void contextHook.dispose()
      void compactionHook.dispose()
      void tool.then((registration) => registration.dispose()).catch(() => {})
      void capture.then((instance) => instance.dispose()).catch(() => {})
      void recall.then((collector) => collector?.dispose()).catch(() => {})
    },
  }
  console.info(`[OMC] memory: identity ${identity.id} at ${identity.paths.root}`)
  return state
}
