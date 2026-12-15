// Wires the OpenCode V2 prompt/tool hooks into one Kibitzer event stream per memory-bound session.
//
// The hook payloads and the session-message branch snapshot are read inside each hook (the senpi
// composition reads `sessionManager.getBranch()` the same way) so the newest assistant message is
// synthesized ahead of the hook event that revealed it and cursors stay monotonic. A failing branch
// read degrades to an absent branch: the stream still records the hook event with the last known
// cursor, and no hook ever throws into the host.
//
// `debugEvents` appends every recorded event to <runtime>/recall/debug/<sanitized-session>.ndjson;
// it is off unless the host sets it (the V2 registration gates it on OMO_MEMORY_DEBUG_EVENTS) and
// exists so the capture path is observable end-to-end from outside the server process.

import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import {
  createKibitzerEventStream,
  type KibitzerEvent,
  type KibitzerEventLogger,
  type KibitzerEventStream,
} from "./events"

export interface V2HookRegistration {
  dispose(): Promise<void>
}

export interface V2PromptHookEvent {
  readonly sessionID: string
  readonly prompt: { readonly text: string }
}

export interface V2ToolHookEvent {
  readonly sessionID: string
  readonly tool: string
  readonly id: string
  readonly input: unknown
  readonly status?: string
  readonly result?: { readonly content?: unknown }
  readonly error?: { readonly message?: string }
}

export interface MemoryEventCaptureHost {
  readonly session: {
    readonly hook: (
      name: "prompt",
      callback: (event: V2PromptHookEvent) => void | Promise<void>,
    ) => Promise<V2HookRegistration>
    readonly context: (input: { sessionID: string }) => Promise<readonly unknown[]>
  }
  readonly tool: {
    readonly hook: (
      name: "execute.before" | "execute.after",
      callback: (event: V2ToolHookEvent) => void | Promise<void>,
    ) => Promise<V2HookRegistration>
  }
}

export interface MemoryEventCaptureOptions {
  readonly runtimeDirectory: string
  /** Only sessions bound to a memory identity get a stream; the binding owns the gate. */
  readonly isMemorySession: (sessionID: string) => boolean
  /**
   * Post-record observer (fail-open): the recall wiring subscribes here to collect candidates
   * after every prompt and tool_call, exactly the two hooks the senpi composition collects on.
   */
  readonly onEvent?: (
    sessionID: string,
    event: KibitzerEvent,
    branch: readonly unknown[],
    stream: KibitzerEventStream,
  ) => void | Promise<void>
  readonly debugEvents?: boolean
  readonly logger?: KibitzerEventLogger
}

export interface MemoryEventCapture {
  /** The stream for a memory-bound session, created on first capture; undefined for foreign sessions. */
  streamFor(sessionID: string): KibitzerEventStream | undefined
  dispose(): Promise<void>
}

export async function createMemoryEventCapture(
  host: MemoryEventCaptureHost,
  options: MemoryEventCaptureOptions,
): Promise<MemoryEventCapture> {
  const streams = new Map<string, KibitzerEventStream>()
  const debugDirectories = new Set<string>()
  // Registration failures mean the host has no prompt/tool domains; capture stays inert rather
  // than taking the rest of the memory plugin down with it.
  const hooks: V2HookRegistration[] = [
    await host.session.hook("prompt", (event) => onPrompt(event)).catch(() => inertRegistration()),
    await host.tool.hook("execute.before", (event) => onToolCall(event)).catch(() => inertRegistration()),
    await host.tool.hook("execute.after", (event) => onToolResult(event)).catch(() => inertRegistration()),
  ]

  function streamFor(sessionID: string): KibitzerEventStream | undefined {
    return streams.get(sessionID)
  }

  async function capture(
    sessionID: string,
    record: (stream: KibitzerEventStream, branch: readonly unknown[]) => boolean,
  ): Promise<void> {
    if (!options.isMemorySession(sessionID)) return
    let stream = streams.get(sessionID)
    if (stream === undefined) {
      stream = createKibitzerEventStream({ logger: options.logger })
      streams.set(sessionID, stream)
    }
    const active = stream
    const branch = await host.session.context({ sessionID }).catch(() => [] as readonly unknown[])
    record(active, branch)
    tap(sessionID, active)
    if (options.onEvent !== undefined) {
      const event = active.peek().events.at(-1)
      if (event !== undefined) {
        try {
          await options.onEvent(sessionID, event, branch, active)
        } catch {
          // Read-only advice: a failing observer never breaks capture or the host turn.
        }
      }
    }
  }

  function tap(sessionID: string, stream: KibitzerEventStream): void {
    if (options.debugEvents !== true) return
    try {
      const directory = join(options.runtimeDirectory, "recall", "debug")
      if (!debugDirectories.has(directory)) {
        mkdirSync(directory, { recursive: true })
        debugDirectories.add(directory)
      }
      const event = stream.peek().events.at(-1)
      if (event === undefined) return
      appendFileSync(
        join(directory, `${sanitizedSessionId(sessionID)}.ndjson`),
        `${JSON.stringify({ sessionID, ...event })}\n`,
      )
    } catch (error: unknown) {
      options.logger?.warn("omo v2 kibitzer debug tap skipped", {
        sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  async function onPrompt(event: V2PromptHookEvent): Promise<void> {
    await capture(event.sessionID, (stream, branch) => stream.onPrompt(event, branch))
  }

  async function onToolCall(event: V2ToolHookEvent): Promise<void> {
    await capture(event.sessionID, (stream, branch) => stream.onToolCall(event, branch))
  }

  async function onToolResult(event: V2ToolHookEvent): Promise<void> {
    await capture(event.sessionID, (stream, branch) => stream.onToolResult(event, branch))
  }

  return {
    streamFor,
    async dispose(): Promise<void> {
      for (const hook of hooks) await hook.dispose().catch(() => undefined)
      hooks.length = 0
      streams.clear()
    },
  }
}

export function sanitizedSessionId(sessionID: string): string {
  return sessionID.replace(/[^a-zA-Z0-9._-]/g, "_")
}

function inertRegistration(): V2HookRegistration {
  return { dispose: async () => undefined }
}

export type { KibitzerEvent, KibitzerEventStream }
