import { describe, expect, test } from "bun:test"

import {
  createKibitzerEventStream,
  renderKibitzerEventBatch,
  KIBITZER_EVENT_BUFFER_SIZE,
  type KibitzerEventBatch,
} from "./events"
import { promptText, toolResultOf, toolCallOf } from "./events-payload"

const assistantBranch = (text: string): unknown[] => [
  { type: "user", text: "question" },
  { type: "assistant", content: [{ type: "text", text }] },
]

describe("kibitzer event stream", () => {
  test("redacts before truncating and marks the cut", () => {
    const secret = "sk-abcdefgh12345678"
    const stream = createKibitzerEventStream({ caps: { toolArgs: 60 } })
    const recorded = stream.onToolCall(
      { tool: "bash", id: "call_1", input: { command: `${secret} ${"x".repeat(200)}` } },
      [],
    )
    expect(recorded).toBe(true)
    const batch = stream.peek()
    const event = batch.events[0]
    // memory-core's redactUrl masks the credential shape ("***"), and the senpi-ai shapes would
    // add "[REDACTED]" for anything left; the key invariant is the secret never survives either way.
    expect(event.body).not.toContain(secret)
    expect(event.body).toContain("***")
    expect(event.truncated).toBe(true)
    expect(event.body).toMatch(/\[\+\d+ chars\]/)
    expect(event.tool).toBe("bash")
    expect(event.callId).toBe("call_1")
  })

  test("emits the newest assistant ahead of the tool_result that revealed it", () => {
    const stream = createKibitzerEventStream()
    stream.onToolResult(
      { tool: "grep", id: "call_2", status: "completed", result: { content: "needle: 2" } },
      assistantBranch("the answer is 42"),
    )
    const batch = stream.peek()
    expect(batch.events.map((event) => event.kind)).toEqual(["assistant", "tool_result"])
    expect(batch.events[0].body).toBe("the answer is 42")
    expect(batch.events[1].isError).toBe(false)
  })

  test("tool_result error payloads carry the error flag and message", () => {
    const stream = createKibitzerEventStream()
    stream.onToolResult({ tool: "bash", id: "call_3", status: "error", error: { message: "exit 1" } }, [])
    const event = stream.peek().events[0]
    expect(event.kind).toBe("tool_result")
    expect(event.isError).toBe(true)
    expect(event.body).toContain("exit 1")
  })

  test("keeps the newest events and folds the rest into a cursor-named digest", () => {
    const stream = createKibitzerEventStream()
    for (let index = 0; index < KIBITZER_EVENT_BUFFER_SIZE + 5; index += 1) {
      stream.onToolCall({ tool: "bash", id: `call_${index}`, input: { command: `echo ${index}` } }, [])
    }
    expect(stream.size()).toBe(KIBITZER_EVENT_BUFFER_SIZE)
    const batch: KibitzerEventBatch = stream.drain()
    expect(batch.digest?.count).toBe(5)
    expect(batch.digest?.line).toContain("5 earlier events folded")
    expect(batch.digest?.line).toMatch(/cursor \d+\.\.\d+/)
    expect(renderKibitzerEventBatch(batch)).toContain("<digest folded=")
    expect(renderKibitzerEventBatch(batch)).toContain("<event ")
  })

  test("drain keeps seq and lastCursor counting", () => {
    const stream = createKibitzerEventStream()
    stream.onPrompt({ prompt: { text: "first" } }, [{ type: "user", text: "first" }])
    stream.drain()
    stream.onPrompt({ prompt: { text: "second" } }, [
      { type: "user", text: "first" },
      { type: "user", text: "second" },
    ])
    const events = stream.peek().events
    expect(events[0].seq).toBe(2)
    expect(stream.lastCursor()).toBe(2)
  })

  test("a shorter branch resets the assistant scan", () => {
    const stream = createKibitzerEventStream()
    stream.onToolCall({ tool: "bash", id: "call_a", input: {} }, [
      ...assistantBranch("same text"),
      { type: "user", text: "tail" },
    ])
    stream.drain()
    // A fork leaves a strictly shorter branch; the assistant at its new position re-qualifies.
    stream.onToolCall({ tool: "bash", id: "call_b", input: {} }, assistantBranch("same text"))
    const events = stream.peek().events
    expect(events.map((event) => event.kind)).toEqual(["assistant", "tool_call"])
  })

  test("malformed payloads record nothing and never throw", () => {
    const stream = createKibitzerEventStream()
    expect(stream.onPrompt({}, [])).toBe(false)
    expect(stream.onToolCall({ tool: 5 }, [])).toBe(false)
    expect(stream.onToolResult({ input: {} }, [])).toBe(false)
    expect(stream.size()).toBe(0)
  })
})

describe("kibitzer payload readers", () => {
  test("promptText reads the V2 prompt hook shape and rejects empties", () => {
    expect(promptText({ prompt: { text: "  hello " } })).toBe("hello")
    expect(promptText({ prompt: { text: "" } })).toBeUndefined()
    expect(promptText("plain string")).toBe("plain string")
  })

  test("toolCallOf and toolResultOf map the V2 tool hook fields", () => {
    expect(toolCallOf({ tool: "grep", id: "call_9", input: { pattern: "x" } })).toEqual({
      tool: "grep",
      callId: "call_9",
      input: { pattern: "x" },
    })
    const result = toolResultOf({
      tool: "grep",
      id: "call_9",
      status: "completed",
      result: {
        content: [
          { type: "file", uri: "file:///a" },
          { type: "file", uri: "file:///b" },
        ],
      },
    })
    expect(result?.text).toBe("[2 files]")
    expect(result?.isError).toBe(false)
  })
})
