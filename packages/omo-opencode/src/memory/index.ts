import type { MemoryIdentity } from "@oh-my-opencode/memory-core"
import { Plugin } from "@opencode/plugin"
import { MemoryBindingRegistry } from "./binding"
import { resolveMemoryPluginOptions, type MemoryPluginOptions } from "./config"
import { createMemoryEventCapture, type MemoryEventCapture } from "./kibitzer/capture"
import { resolveV2MemoryIdentity } from "./identity"
import { MemoryProjection, projectionPinsDirectory } from "./projection"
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
  const capture = createMemoryEventCapture(
    { session: ctx.session, tool: ctx.tool },
    {
      runtimeDirectory: identity.paths.runtime,
      isMemorySession: (sessionID) => bindings.get(sessionID) !== undefined,
      debugEvents: process.env["OMO_MEMORY_DEBUG_EVENTS"] === "1",
    },
  )
  const state: MemoryPluginState = {
    options,
    identity,
    bindings,
    engine,
    projection,
    tool,
    capture,
    dispose() {
      void promptHook.dispose()
      void contextHook.dispose()
      void compactionHook.dispose()
      void tool.then((registration) => registration.dispose()).catch(() => {})
      void capture.then((instance) => instance.dispose()).catch(() => {})
    },
  }
  console.info(`[OMC] memory: identity ${identity.id} at ${identity.paths.root}`)
  return state
}
