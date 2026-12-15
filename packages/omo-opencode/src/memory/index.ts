import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import {
  PendingNudges,
  RecallCorpusCache,
  RecallLedger,
  type MemoryIdentity,
} from "@oh-my-opencode/memory-core"
import { Plugin } from "@opencode/plugin"
import { MemoryBindingRegistry } from "./binding"
import { resolveMemoryPluginOptions, type MemoryPluginOptions } from "./config"
import { createV2KibitzerDelivery, type V2KibitzerDelivery, type V2KibitzerDeliverySessionApi } from "./kibitzer/delivery"
import { createMemoryEventCapture, sanitizedSessionId, type MemoryEventCapture } from "./kibitzer/capture"
import { type KibitzerEventStream } from "./kibitzer/events"
import {
  createV2KibitzerLifecycle,
  type V2KibitzerLifecycle,
  type V2KibitzerSessionApi,
} from "./kibitzer/sidecar"
import {
  KIBITZER_RECALL_AGENT_ID,
  registerV2KibitzerAgent,
  type V2KibitzerAgentHost,
  type V2KibitzerRegistration,
} from "./kibitzer/sidecar-agent"
import { createKibitzerSidecarTools } from "./kibitzer/tools"
import { type KibitzerBranchMessageLike } from "./kibitzer/tools/session-read"
import { resolveV2MemoryIdentity } from "./identity"
import { MemoryProjection, projectionPinsDirectory } from "./projection"
import { createV2RecallCollector, plannerUserTexts, resolveV2RecallOptions, type V2RecallCollector } from "./recall"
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
  readonly sidecar: Promise<V2KibitzerLifecycle | undefined>
  readonly kibitzer: Promise<V2KibitzerRegistration | undefined>
  readonly delivery: V2KibitzerDelivery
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
  // The recall runtime tree: memory-core writes pending nudges and wake records with atomic
  // tmp+rename, which requires the directories to exist (senpi's recall wiring creates these on
  // the senpi side; the V2 plugin owns them here).
  for (const directory of ["recall", "recall/ledger", "recall/pending", "recall/sidecars", "recall/debug"]) {
    mkdirSync(join(identity.paths.runtime, directory), { recursive: true })
  }
  const engine = prepareV2MemoryEngineSession(identity.id, identity.paths, {
    lockWaitTimeoutMs: options.lockWaitTimeoutMs,
  })
  // One pending store and one ledger serve both the sidecar (writes validated nudges, marks
  // surfaced paths) and the delivery gates below (drain/steer/retract) — two instances would
  // race take-vs-write on the same files.
  const pendingNudges = new PendingNudges(identity.paths.recallPending)
  const recallLedger = new RecallLedger(identity.paths.recallLedger)
  // Structural cast: the plugin session domain satisfies this subset at runtime; the 4d smoke
  // drives synthetic through it.
  const delivery = createV2KibitzerDelivery({
    pending: pendingNudges,
    session: ctx.session as unknown as V2KibitzerDeliverySessionApi,
    logger: {
      warn: (message, details) => console.warn(`[OMC] memory: ${message}`, details),
    },
  })
  // The sidecar lifecycle ref is declared before the hooks so the prompt hook can keep
  // kibitzer CHILD sessions out of the binding pipeline: children must never grow their own
  // capture→collect→wake chains (a child envelope prompt would otherwise look like a user
  // turn) and must never receive the memory projection.
  let kibitzerLifecycle: V2KibitzerLifecycle | undefined
  const promptHook = await ctx.session.hook("prompt", (event) => {
    if (kibitzerLifecycle?.isChildSession(event.sessionID) === true) return
    bindings.bind(event.sessionID)
    // Drain pending nudges into the turn being admitted; fire-and-forget because submitting
    // another inbox item from inside admission must not hold the serialized admission path.
    void delivery.drainForPrompt(event.sessionID).catch(() => {})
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
    // The compacted context no longer matches the one the kibitzer judgment was made
    // against; retract pending nudges (senpi's onCompactionAccepted).
    void delivery.onCompaction(event.sessionID).catch(() => {})
  })
  const tool = registerMemoryTool(
    { tool: ctx.tool, session: ctx.session },
    { identity, bindings, identityPaths: identity.paths, engine },
  )
  // Recall collection rides on the event capture: the senpi composition collects after every
  // prompt and tool_call hook, never after a tool_result. The in-flight guard keeps one
  // collection per session at a time; a wake decision hands its candidates to the kibitzer
  // sidecar lifecycle below.
  const recall = engine
    .then((session) =>
      createV2RecallCollector({
        repo: session.repo,
        recallLedgerPath: identity.paths.recallLedger,
        options: resolveV2RecallOptions(options.recall),
      }),
    )
    .catch(() => undefined)
  // The sidecar lifecycle needs the collector (it owns the offered-pool seam: offeredFor to
  // build each wake runtime, unoffer to return undelivered candidates after a failed wake) and
  // the engine. The lifecycle ref (declared above the hooks) lets the five tool closures and
  // the prompt guard resolve it synchronously after registration settled.
  const sidecar = Promise.all([engine, recall])
    .then(([session, collector]) => {
      if (collector === undefined) return undefined
      const lifecycle = createV2KibitzerLifecycle({
        // Structural cast: the plugin session domain satisfies this subset at runtime; the
        // phase-4c smoke drives every member (create, prompt, wait, context, remove, interrupt).
        session: ctx.session as unknown as V2KibitzerSessionApi,
        sessionDirectory: ctx.location.directory,
        deliveries: {
          ledger: recallLedger,
          pending: pendingNudges,
          sidecarsDirectory: join(identity.paths.runtime, "recall", "sidecars"),
        },
        options: {
          agentId: KIBITZER_RECALL_AGENT_ID,
          logger: {
            warn: (message, details) => console.warn(`[OMC] memory: ${message}`, details),
          },
        },
        offered: {
          for: (sessionId) => collector.offeredFor(sessionId),
          delete: (sessionId, path) => collector.unoffer(sessionId, path),
        },
        cooldown: {
          charge: (sessionId) => collector.cooldownFor(sessionId).charge(),
        },
      })
      kibitzerLifecycle = lifecycle
      return lifecycle
    })
    .catch(() => undefined)
  const kibitzer = Promise.all([sidecar, engine])
    .then(([lifecycle, session]) => {
      if (lifecycle === undefined) return undefined
      // Structural cast: the host view narrows ctx.agent/ctx.tool/ctx.session to the members
      // this module touches; the live registration is verified by the phase-4c smoke.
      return registerV2KibitzerAgent(
        { agent: ctx.agent, tool: ctx.tool, session: ctx.session } as unknown as V2KibitzerAgentHost,
        lifecycle,
        createKibitzerSidecarTools({
          workspaceRoot: ctx.location.directory,
          memory: { repo: session.repo, corpusCache: new RecallCorpusCache({ shared: true }) },
          runtimeFor: (sessionID) => kibitzerLifecycle?.runtimeFor(sessionID),
        }).tools,
      )
    })
    .catch((error) => {
      console.error("[OMC] memory: kibitzer agent and tool registration failed:", error)
      return undefined
    })
  const collectInFlight = new Set<string>()
  const capture = createMemoryEventCapture(
    { session: ctx.session, tool: ctx.tool },
    {
      runtimeDirectory: identity.paths.runtime,
      isMemorySession: (sessionID) => bindings.get(sessionID) !== undefined,
      debugEvents: process.env["OMO_MEMORY_DEBUG_EVENTS"] === "1",
      onEvent: (sessionID, event, branch, stream) => {
        if (event.kind === "tool_result") {
          // Steer gate: a tool result is always followed by a model call, so a steer submitted
          // now merges into the running turn; skipped for kibitzer children (no nudges of
          // their own) and unbound sessions.
          if (
            kibitzerLifecycle?.isChildSession(sessionID) !== true &&
            bindings.get(sessionID) !== undefined
          ) {
            void delivery.steerAfterToolResult(sessionID).catch(() => {})
          }
          return
        }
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
      // The prompt hook fires at admission, before the user message lands on the branch, so the
      // captured prompt body is the newest user text. plannerUserTexts feeds the planner a
      // newest-first window (senpi parity) - an oldest-first list would let turn-one words crowd
      // out the newest turn's terms and starve the wake gate of candidates.
      const userTexts = plannerUserTexts(
        branch.filter((entry): entry is { type: string; text: string } => isUserMessage(entry)).map((entry) => entry.text),
        event.kind === "prompt" ? event.body : undefined,
      )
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
      if (outcome === undefined) return
      tapCollectOutcome(sessionID, outcome)
      if (!outcome.decision.wake || outcome.collected === undefined) return
      const lifecycle = await sidecar
      if (lifecycle === undefined) return
      // Fire-and-forget: a wake runs for up to the wake deadline (90s default) and must never
      // hold this hook or the user's turn open; delivery lands through pending nudge files.
      // Fail-open like the senpi kibitzer wiring, but loudly: a swallowed wake is a silent
      // recall regression, so the failure reason goes to the host log.
      void lifecycle
        .offer({
          sessionId: sessionID,
          candidates: outcome.decision.candidates,
          surfaced: outcome.collected.surfaced,
          maxItems: outcome.collected.maxItems,
          branch: async () =>
            (await ctx.session.context({ sessionID })) as readonly KibitzerBranchMessageLike[],
          stream: stream as unknown as KibitzerEventStream,
        })
        .catch((error: unknown) => {
          console.error("[OMC] memory: kibitzer wake failed:", error)
        })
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
    sidecar,
    kibitzer,
    delivery,
    dispose() {
      void promptHook.dispose()
      void contextHook.dispose()
      void compactionHook.dispose()
      void tool.then((registration) => registration.dispose()).catch(() => {})
      void capture.then((instance) => instance.dispose()).catch(() => {})
      void recall.then((collector) => collector?.dispose()).catch(() => {})
      void kibitzer.then((registration) => registration?.dispose()).catch(() => {})
      void sidecar.then((lifecycle) => lifecycle?.shutdown()).catch(() => {})
    },
  }
  console.info(`[OMC] memory: identity ${identity.id} at ${identity.paths.root}`)
  return state
}
