import { resolveMemoryIdentity, type MemoryIdentity } from "@oh-my-opencode/memory-core"

/**
 * Resolves the memory identity for an OpenCode V2 plugin instance.
 *
 * The identity is resolved once per plugin load from the plugin's location
 * directory (the workspace the server was started in), mirroring how OmO
 * Native resolves a session identity from its cwd. An explicit `agentId`
 * option or `OMO_MEMORY_HOME` env override take precedence, exactly like
 * `resolveMemoryIdentity` in memory-core.
 */
export function resolveV2MemoryIdentity(input: {
  readonly cwd: string
  readonly agentId?: string
  readonly memoryDir?: string
}): MemoryIdentity {
  return resolveMemoryIdentity(
    input.agentId,
    input.cwd,
    input.memoryDir === undefined ? {} : { OMO_MEMORY_HOME: input.memoryDir },
  )
}
