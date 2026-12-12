import type { MemoryIdentity } from "@oh-my-opencode/memory-core"
import { Plugin } from "@opencode/plugin"
import { MemoryBindingRegistry } from "./binding"
import { resolveMemoryPluginOptions, type MemoryPluginOptions } from "./config"
import { resolveV2MemoryIdentity } from "./identity"
import { prepareV2MemoryEngineSession, type MemoryEngineSession } from "./store"

type PluginContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

export interface MemoryPluginState {
  readonly options: MemoryPluginOptions
  readonly identity: MemoryIdentity
  readonly bindings: MemoryBindingRegistry
  readonly engine: Promise<MemoryEngineSession>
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
  const state: MemoryPluginState = {
    options,
    identity,
    bindings,
    engine,
    dispose() {
      void promptHook.dispose()
    },
  }
  console.info(`[OMC] memory: identity ${identity.id} at ${identity.paths.root}`)
  return state
}
