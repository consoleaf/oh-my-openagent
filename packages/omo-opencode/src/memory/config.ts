import type { V2RecallOptions } from "./recall"

/**
 * Memory plugin options for the OpenCode V2 plugin.
 *
 * OpenCode delivers plugin entry options through the config entry
 * (`{"plugins": [{"package": "file://…", "options": {"memory": {…}}}]}`) and
 * hands them to `setup` as `ctx.options` — an opaque readonly record. This
 * module validates the `memory` subsection and applies defaults.
 *
 * Options are resolved once at plugin load; changing them requires a plugin
 * reload (server restart), the same convention the V1 plugin follows.
 */

export interface MemoryPluginOptions {
  /** Master switch; disables every memory feature when false. */
  readonly enabled: boolean
  /**
   * Explicit memory agent identity. `undefined`/`"auto"` derives the identity
   * from the workspace directory (path mode), exactly like OmO Native.
   */
  readonly agentId?: string
  /** Memory root override; the `OMO_MEMORY_HOME` equivalent. Default `~/.omo/memory`. */
  readonly memoryDir?: string
  /** Writer-lock wait timeout in milliseconds. */
  readonly lockWaitTimeoutMs: number
  /** Recall collection options (`memory.recall` in the V1/omo config). */
  readonly recall?: V2RecallOptions
}

export const DEFAULT_MEMORY_LOCK_WAIT_TIMEOUT_MS = 5_000

export function resolveMemoryPluginOptions(raw: unknown): MemoryPluginOptions {
  const source = isRecord(raw) ? raw : {}
  const enabled = source.enabled === undefined ? true : source.enabled === true
  const lockWaitTimeoutMs =
    typeof source.lockWaitTimeoutMs === "number" &&
    Number.isFinite(source.lockWaitTimeoutMs) &&
    source.lockWaitTimeoutMs > 0
      ? source.lockWaitTimeoutMs
      : DEFAULT_MEMORY_LOCK_WAIT_TIMEOUT_MS
  return {
    enabled,
    ...(typeof source.agentId === "string" && source.agentId.trim() !== "" ? { agentId: source.agentId.trim() } : {}),
    ...(typeof source.memoryDir === "string" && source.memoryDir.trim() !== ""
      ? { memoryDir: source.memoryDir.trim() }
      : {}),
    lockWaitTimeoutMs,
    ...(source.recall === undefined ? {} : { recall: resolveNestedRecallOptions(source.recall) }),
  }
}

/** Validates the nested `memory.recall` record the same way the flat options are validated. */
function resolveNestedRecallOptions(raw: unknown): V2RecallOptions {
  const source = isRecord(raw) ? raw : {}
  const enabled = source.enabled === undefined ? undefined : source.enabled === true
  const maxItems =
    typeof source.maxItems === "number" && Number.isFinite(source.maxItems) && source.maxItems > 0
      ? Math.trunc(source.maxItems)
      : undefined
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(maxItems === undefined ? {} : { maxItems }),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
