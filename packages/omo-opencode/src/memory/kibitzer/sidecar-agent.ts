// Host registration for the V2 Kibitzer sidecar: the `kibitzer-recall` agent,
// the five read-only `kibitzer_*` tools routed per child session, and the
// context-hook allowlist that keeps those tools invisible to primary sessions
// (and everything but those tools invisible to the sidecar child).
//
// The tools are registered ONCE at plugin setup; per-wake state is a runtime
// registry keyed by the CHILD session id that the sidecar lifecycle installs
// before prompting the child. A tool call from any other session is rejected
// inertly, so the five tools can never run on a user session even if a
// reference leaks into one.
//
// Registration shapes mirror src/v2/agents.ts and src/v2/tools.ts (the port's
// proven patterns): editor.update upserts the agent, editor.add takes a zod
// schema, and both transforms return a disposable Registration.

import { Agent } from "@opencode/plugin"
import { loadKibitzerPersona } from "@oh-my-opencode/memory-core"

import type { KibitzerToolResult } from "./tools/result"
import type { V2KibitzerToolInstance } from "./tools/definition"
import type { V2KibitzerLifecycle } from "./sidecar"

/** The sidecar agent id; the host config's `agents."kibitzer-recall".model` selects its model. */
export const KIBITZER_RECALL_AGENT_ID = "kibitzer-recall"

const KIBITZER_TOOL_NAMES = [
  "kibitzer_read",
  "kibitzer_grep",
  "kibitzer_session_entries",
  "kibitzer_memory",
  "kibitzer_nudge",
] as const

interface PermissionRule {
  readonly action: string
  readonly resource: string
  readonly effect: "allow" | "deny" | "ask"
}

/** Deny every tool use, then allow exactly the five kibitzer tools (last match wins). */
function sidecarPermissions(): PermissionRule[] {
  return [
    { action: "tool.use", resource: "*", effect: "deny" },
    ...KIBITZER_TOOL_NAMES.map((name) => ({ action: "tool.use", resource: name, effect: "allow" as const })),
  ]
}

export interface V2KibitzerRegistration {
  readonly agent: { readonly id: string }
  readonly toolCount: number
  dispose(): Promise<void>
}

/** Structural host surface for one editor.transform call; matches @opencode/plugin ToolEditor.add. */
export interface V2KibitzerToolHostEditor {
  add(tool: V2KibitzerRegisteredTool): void
}

export interface V2KibitzerRegisteredTool {
  readonly name: string
  readonly description: string
  readonly input: V2KibitzerToolInstance["input"]
  /** `codemode: false` marks the tool direct (native function), not Code Mode-only. */
  readonly options?: { codemode?: boolean | Record<string, unknown> }
  readonly execute: (input: never, context: V2KibitzerToolExecuteContext) => Promise<KibitzerToolResult>
}

export interface V2KibitzerToolExecuteContext {
  readonly sessionID: string
  readonly signal: AbortSignal
}

export interface V2KibitzerAgentHost {
  readonly agent: {
    transform(update: (editor: V2KibitzerAgentEditorLike) => void): Promise<V2KibitzerRegistrationHandle>
  }
  readonly tool: {
    transform(update: (editor: V2KibitzerToolHostEditor) => void): Promise<V2KibitzerRegistrationHandle>
  }
  readonly session: {
    hook(
      name: "context",
      handler: (event: V2KibitzerContextEvent) => void | Promise<void>,
    ): Promise<V2KibitzerRegistrationHandle>
  }
}

export interface V2KibitzerRegistrationHandle {
  dispose(): Promise<void>
}

export interface V2KibitzerAgentEditorLike {
  update(id: string, update: (agent: TypesMutableAgentInfo) => void): void
}

/** The mutable Agent.Info subset this module touches; the host fills the rest from defaults. */
export interface TypesMutableAgentInfo {
  name: string
  description?: string
  mode: "primary" | "subagent" | "all"
  system?: string
  permissions?: readonly PermissionRule[]
}

export interface V2KibitzerContextEvent {
  readonly sessionID: string
  tools: Record<string, { description?: string }>
}

/**
 * Registers agent + tools + allowlist. `lifecycle.runtimeFor(childSessionId)` is the routing
 * seam for tool EXECUTION (only live wake runtimes run); `lifecycle.isChildSession` is the
 * seam for the allowlist, because a child stays a kibitzer session between wakes too (it is
 * kept for follow-ups) and must never see host built-ins at any context read.
 */
export async function registerV2KibitzerAgent(
  host: V2KibitzerAgentHost,
  lifecycle: V2KibitzerLifecycle,
  tools: readonly V2KibitzerToolInstance[],
): Promise<V2KibitzerRegistration> {
  const debug = process.env.OMO_MEMORY_DEBUG_EVENTS === "1"
  const trace = (message: string) => {
    if (debug) console.info(`[OMC] memory: kibitzer ${message}`)
  }
  trace("agent registration starting")
  const agentRegistration = await host.agent.transform((editor) => {
    trace("agent editor callback entered")
    editor.update(KIBITZER_RECALL_AGENT_ID, (agent) => {
      agent.name = Agent.Name.make("Kibitzer")
      agent.description =
        "Resident memory advisor. Judges recall candidates and hands back nudges; never writes memory."
      agent.mode = "subagent"
      agent.system = loadKibitzerPersona()
      agent.permissions = sidecarPermissions()
    })
    trace("agent editor callback done")
  })
  trace("agent transform resolved")

  const toolRegistration = await host.tool.transform((editor) => {
    trace("tool editor callback entered")
    for (const tool of tools) {
      const registered = tool as V2KibitzerToolInstance
      const name = registered.name
      if (!KIBITZER_TOOL_NAMES.includes(name as (typeof KIBITZER_TOOL_NAMES)[number])) continue
      // `codemode: false` is what makes the tool DIRECT: OpenCode's registry sends every
      // plugin tool without it to Code Mode only (packages/core/src/tool.ts snapshot puts
      // defaultCodeMode tools into codemodeEntries, never the native function list), where
      // the judge model cannot call it. Direct + the session context allowlist hook below
      // gives the child exactly these five native tools and hides them everywhere else.
      editor.add({
        name,
        description: registered.description,
        input: registered.input,
        options: { codemode: false },
        execute: async (input, context) => {
          const runtime = lifecycle.runtimeFor(context.sessionID)
          if (runtime === undefined) {
            return {
              content: JSON.stringify({
                rejected: true,
                message: "not a kibitzer wake session; this tool only runs inside a sidecar wake",
              }),
            }
          }
          const result = await registered.execute(input as never, {
            sessionID: context.sessionID,
            signal: context.signal,
          })
          return result
        },
      })
    }
  })
  trace("tool transform resolved")

  trace("allowlist registration starting")
  const allowlistRegistration = await host.session.hook("context", (event) => {
    const isChild = lifecycle.isChildSession(event.sessionID)
    if (isChild) {
      for (const key of Object.keys(event.tools)) {
        if (!KIBITZER_TOOL_NAMES.includes(key as (typeof KIBITZER_TOOL_NAMES)[number])) {
          delete event.tools[key]
        }
      }
    } else {
      for (const name of KIBITZER_TOOL_NAMES) {
        delete event.tools[name]
      }
    }
    if (debug) {
      // Post-deletion key list: the decisive trace for tool-surface regressions.
      console.info(
        `[OMC] memory: kibitzer allowlist hook fired session=${event.sessionID} child=${isChild} tools=${Object.keys(event.tools).join(",")}`,
      )
    }
  })
  trace("allowlist registration resolved")
  console.info("[OMC] memory: kibitzer agent, tools and allowlist registered")

  return {
    agent: { id: KIBITZER_RECALL_AGENT_ID },
    toolCount: KIBITZER_TOOL_NAMES.length,
    async dispose() {
      await agentRegistration.dispose()
      await toolRegistration.dispose()
      await allowlistRegistration.dispose()
    },
  }
}
