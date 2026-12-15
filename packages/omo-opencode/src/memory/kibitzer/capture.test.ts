import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createMemoryEventCapture,
  sanitizedSessionId,
  type MemoryEventCaptureHost,
  type V2PromptHookEvent,
  type V2ToolHookEvent,
} from "./capture"

let scratch: string | undefined

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

function makeScratch(): string {
  const root = mkdtempSync(join(tmpdir(), "omo-capture-"))
  scratch = root
  return root
}

function fakeHost(branches: Record<string, readonly unknown[]>): {
  host: MemoryEventCaptureHost
  callbacks: {
    prompt?: (event: V2PromptHookEvent) => void | Promise<void>
    before?: (event: V2ToolHookEvent) => void | Promise<void>
    after?: (event: V2ToolHookEvent) => void | Promise<void>
  }
  disposals: string[]
} {
  const callbacks: {
    prompt?: (event: V2PromptHookEvent) => void | Promise<void>
    before?: (event: V2ToolHookEvent) => void | Promise<void>
    after?: (event: V2ToolHookEvent) => void | Promise<void>
  } = {}
  const disposals: string[] = []
  const registration = (name: string) => ({
    dispose: async () => {
      disposals.push(name)
    },
  })
  return {
    host: {
      session: {
        hook: async (name: "prompt", callback: (event: V2PromptHookEvent) => void | Promise<void>) => {
          callbacks.prompt = callback
          return registration(name)
        },
        context: async ({ sessionID }: { sessionID: string }) => branches[sessionID] ?? [],
      },
      tool: {
        hook: async (
          name: "execute.before" | "execute.after",
          callback: (event: V2ToolHookEvent) => void | Promise<void>,
        ) => {
          if (name === "execute.before") callbacks.before = callback
          else callbacks.after = callback
          return registration(name)
        },
      },
    },
    callbacks,
    disposals,
  }
}

describe("memory event capture wiring", () => {
  test("captures prompt, tool call and tool result for memory sessions only", async () => {
    const root = makeScratch()
    const bound = "ses_bound"
    const foreign = "ses_foreign"
    const { host, callbacks } = fakeHost({
      [bound]: [{ type: "assistant", content: [{ type: "text", text: "mid answer" }] }],
    })
    const capture = await createMemoryEventCapture(host, {
      runtimeDirectory: root,
      isMemorySession: (sessionID) => sessionID === bound,
    })
    try {
      await callbacks.prompt?.({ sessionID: bound, prompt: { text: "do the thing" } })
      await callbacks.before?.({ sessionID: bound, tool: "grep", id: "call_1", input: { pattern: "x" } })
      await callbacks.after?.({
        sessionID: bound,
        tool: "grep",
        id: "call_1",
        input: { pattern: "x" },
        status: "completed",
        result: { content: "x: 1" },
      })
      await callbacks.prompt?.({ sessionID: foreign, prompt: { text: "other session" } })

      const stream = capture.streamFor(bound)
      expect(stream?.peek().events.map((event) => event.kind)).toEqual([
        "assistant",
        "prompt",
        "tool_call",
        "tool_result",
      ])
      expect(capture.streamFor(foreign)).toBeUndefined()
    } finally {
      await capture.dispose()
    }
  })

  test("a failing branch read still records the hook event", async () => {
    const root = makeScratch()
    const bound = "ses_bound"
    const { host, callbacks } = fakeHost({})
    const capture = await createMemoryEventCapture(
      {
        ...host,
        session: {
          ...host.session,
          context: async () => {
            throw new Error("context read failed")
          },
        },
      },
      { runtimeDirectory: root, isMemorySession: () => true },
    )
    try {
      await callbacks.prompt?.({ sessionID: bound, prompt: { text: "still captured" } })
      const stream = capture.streamFor(bound)
      expect(stream?.peek().events.map((event) => event.kind)).toEqual(["prompt"])
    } finally {
      await capture.dispose()
    }
  })

  test("debugEvents writes one ndjson line per recorded event", async () => {
    const root = makeScratch()
    const bound = "ses/needs/sanitizing"
    const { host, callbacks } = fakeHost({})
    const capture = await createMemoryEventCapture(host, {
      runtimeDirectory: root,
      isMemorySession: () => true,
      debugEvents: true,
    })
    try {
      await callbacks.prompt?.({ sessionID: bound, prompt: { text: "debug me" } })
      await callbacks.after?.({
        sessionID: bound,
        tool: "bash",
        id: "call_1",
        input: {},
        status: "error",
        error: { message: "boom" },
      })
      const debugPath = join(root, "recall", "debug", `${sanitizedSessionId(bound)}.ndjson`)
      expect(existsSync(debugPath)).toBe(true)
      const lines = readFileSync(debugPath, "utf8").trim().split("\n")
      expect(lines.length).toBe(2)
      const first = JSON.parse(lines[0]) as { kind: string; sessionID: string; body: string }
      expect(first.kind).toBe("prompt")
      expect(first.sessionID).toBe(bound)
      expect(first.body).toContain("debug me")
      expect((JSON.parse(lines[1]) as { kind: string }).kind).toBe("tool_result")
    } finally {
      await capture.dispose()
    }
  })

  test("dispose disposes every registered hook", async () => {
    const root = makeScratch()
    const { host, disposals } = fakeHost({})
    const capture = await createMemoryEventCapture(host, { runtimeDirectory: root, isMemorySession: () => false })
    await capture.dispose()
    expect(disposals.sort()).toEqual(["execute.after", "execute.before", "prompt"])
  })
})
