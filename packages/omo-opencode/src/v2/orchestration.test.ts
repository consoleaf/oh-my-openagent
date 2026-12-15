import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OpenCodeClient, OpenCodeEvent, SessionMessageInfo } from "@opencode/client"
import {
  archiveBackgroundTask,
  cancelBackgroundTask,
  collectBackgroundOutput,
  forgetBackgroundTask,
  getRegisteredBackgroundTask,
  listDescendantTasks,
  newTaskId,
  registerOrchestration,
  rememberBackgroundTask,
  type BackgroundTask,
} from "./orchestration"

/**
 * [OMC] v2 orchestration unit tests (task 13).
 *
 * Covers the deterministic paths that the isolated harness cannot reach
 * without a real model: collect on a `completed` task (assistant text
 * extraction) and cancel on a `running`/`pending` task. The registry
 * roundtrip and id format are also asserted. The runtime harness proof
 * (spawn → `execution.failed` → `error`, todo metadata roundtrip) lives in
 * the task-13 evidence.
 */

function makeTask(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    id: "bg_test0001",
    parentSessionId: "ses_parent",
    description: "test task",
    prompt: "test prompt",
    agent: "build",
    status: "running",
    ...overrides,
  }
}

function assistantMessage(text: string): SessionMessageInfo {
  return {
    id: "msg_test0001",
    type: "assistant",
    agent: "build",
    model: { providerID: "test", modelID: "test" },
    time: { created: 1 },
    content: [{ type: "text", text }],
  } as unknown as SessionMessageInfo
}

function stubClient(messages: SessionMessageInfo[]): OpenCodeClient {
  return {
    message: {
      list: async () => ({ data: messages, cursor: { previous: null, next: null } }),
    },
  } as unknown as OpenCodeClient
}

function stubClientWithInterrupt(): OpenCodeClient {
  return {
    session: {
      interrupt: async () => ({ interrupted: true }),
    },
  } as unknown as OpenCodeClient
}

const createdTaskIds = new Set<string>()
let isolatedStateHome: string | undefined
let previousStateHome: string | undefined

beforeEach(async () => {
  previousStateHome = process.env.XDG_STATE_HOME
  isolatedStateHome = await mkdtemp(join(tmpdir(), "omo-orch-state-"))
  process.env.XDG_STATE_HOME = isolatedStateHome
})

afterEach(async () => {
  for (const id of ["bg_test0001", "bg_test0002", "bg_test0003", ...createdTaskIds]) {
    forgetBackgroundTask(id)
  }
  createdTaskIds.clear()
  if (previousStateHome === undefined) {
    delete process.env.XDG_STATE_HOME
  } else {
    process.env.XDG_STATE_HOME = previousStateHome
  }
  if (isolatedStateHome) {
    await rm(isolatedStateHome, { recursive: true, force: true })
    isolatedStateHome = undefined
  }
})

describe("orchestration — background task registry", () => {
  it("newTaskId emits bg_ prefixed ids", () => {
    expect(newTaskId()).toMatch(/^bg_[0-9a-f]{8}$/)
  })

  it("remember → get → archive → get roundtrip", () => {
    const task = makeTask({ id: "bg_test0001", sessionId: "ses_child", status: "completed" })
    rememberBackgroundTask(task)
    expect(getRegisteredBackgroundTask("bg_test0001")?.status).toBe("completed")

    archiveBackgroundTask(task)
    expect(getRegisteredBackgroundTask("bg_test0001")?.id).toBe("bg_test0001")

    forgetBackgroundTask("bg_test0001")
    expect(getRegisteredBackgroundTask("bg_test0001")).toBeUndefined()
  })

  it("does not archive non-terminal tasks (V1 parity: forgotten)", () => {
    const running = makeTask({ id: "bg_test0002", sessionId: "ses_running", status: "running" })
    rememberBackgroundTask(running)
    archiveBackgroundTask(running)
    // V1 `archiveBackgroundTask` deletes from active and only re-adds to
    // completed for terminal tasks with a session id → non-terminal is forgotten.
    expect(getRegisteredBackgroundTask("bg_test0002")).toBeUndefined()
  })

  it("lists descendant tasks by parent session", () => {
    const child = makeTask({ id: "bg_test0003", parentSessionId: "ses_parent", status: "running" })
    rememberBackgroundTask(child)
    expect(listDescendantTasks("ses_parent").map((t) => t.id)).toContain("bg_test0003")
  })
})

describe("orchestration — collect output", () => {
  it("returns assistant text for a completed task", async () => {
    const task = makeTask({
      id: "bg_test0001",
      sessionId: "ses_child",
      status: "completed",
      completedAt: Date.now(),
    })
    rememberBackgroundTask(task)
    const client = stubClient([assistantMessage("hello from the child agent")])
    const output = await collectBackgroundOutput(client, "bg_test0001")
    expect(output).toBe("hello from the child agent")
  })

  it("returns Task failed for an error task", async () => {
    const task = makeTask({
      id: "bg_test0002",
      sessionId: "ses_child",
      status: "error",
      error: "provider 400",
      completedAt: Date.now(),
    })
    rememberBackgroundTask(task)
    const output = await collectBackgroundOutput(stubClient([]), "bg_test0002")
    expect(output).toContain("Task failed")
    expect(output).toContain("provider 400")
  })

  it("returns Task not found for an unknown task", async () => {
    const output = await collectBackgroundOutput(stubClient([]), "bg_missing")
    expect(output).toBe("Task not found: bg_missing")
  })
})

describe("orchestration — cancel", () => {
  it("cancels a running task (interrupts the child session)", async () => {
    const task = makeTask({ id: "bg_test0001", sessionId: "ses_child", status: "running" })
    rememberBackgroundTask(task)
    const output = await cancelBackgroundTask(stubClientWithInterrupt(), "bg_test0001")
    expect(output).toContain("Task cancelled successfully")
    expect(getRegisteredBackgroundTask("bg_test0001")?.status).toBe("cancelled")
  })

  it("cancels a pending task without a session", async () => {
    const task = makeTask({ id: "bg_test0002", status: "pending" })
    rememberBackgroundTask(task)
    const output = await cancelBackgroundTask(stubClientWithInterrupt(), "bg_test0002")
    expect(output).toContain("Pending task cancelled successfully")
    // no sessionId → V1 `archiveBackgroundTask` forgets it (not re-added to completed)
    expect(getRegisteredBackgroundTask("bg_test0002")).toBeUndefined()
  })

  it("refuses to cancel a terminal task", async () => {
    const task = makeTask({ id: "bg_test0003", status: "completed" })
    rememberBackgroundTask(task)
    const output = await cancelBackgroundTask(stubClientWithInterrupt(), "bg_test0003")
    expect(output).toContain("Cannot cancel task")
  })
})

type ToolExecuteContext = { readonly sessionID: string }
type RegisteredTool = {
  readonly name: string
  readonly execute: (
    input: { description: string; prompt: string; agent: string } | { taskId?: string; all?: boolean },
    context: ToolExecuteContext,
  ) => Promise<{ content: string }>
}

function createEventFeed() {
  const queue: OpenCodeEvent[] = []
  let wake: (() => void) | undefined
  let pulled: (() => void) | undefined
  let pullCount = 0
  return {
    push(event: OpenCodeEvent) {
      queue.push(event)
      wake?.()
      wake = undefined
    },
    async waitForPulls(count: number): Promise<void> {
      if (pullCount >= count) return
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`waited 2s for event loop pull #${count}`)), 2000)
        pulled = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    },
    stream: {
      async *[Symbol.asyncIterator](): AsyncGenerator<OpenCodeEvent> {
        while (true) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => {
              wake = resolve
            })
          }
          const next = queue.shift()
          if (next) {
            pullCount += 1
            pulled?.()
            pulled = undefined
            yield next
          }
        }
      },
    },
  }
}

function waitForSignal(fire: (cb: () => void) => void, label: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`waited 2s for ${label}, never fired`)), 2000)
    fire(() => {
      clearTimeout(timer)
      resolve()
    })
  })
}

async function setupOrchestration(client: OpenCodeClient) {
  const tools = new Map<string, RegisteredTool>()
  const ctx = {
    location: { directory: "/tmp/omo-orch-test" },
    tool: {
      transform: async (update: (editor: { add: (tool: RegisteredTool) => void }) => void) => {
        update({ add: (tool) => tools.set(tool.name, tool) })
        return { dispose: async () => {} }
      },
    },
    rpc: {
      register: async () => ({ dispose: async () => {} }),
    },
  } as unknown as Parameters<typeof registerOrchestration>[0]
  const dispose = await registerOrchestration(ctx, { client })
  return { tools, dispose }
}

function extractTaskId(content: string): string {
  const match = /Task ID: (bg_[0-9a-f]{8})/.exec(content)
  if (!match?.[1]) throw new Error(`missing task id in launch output: ${content}`)
  createdTaskIds.add(match[1])
  return match[1]
}

describe("orchestration — parent completion notifications", () => {
  it("enqueues exactly one synthetic notification to the launching parentSessionId on terminal events", async () => {
    // given a launched background task owned by ses_parent_a
    const feed = createEventFeed()
    const syntheticCalls: Array<{ sessionID: string; text: string; delivery?: string | null }> = []
    let notifySynthetic: (() => void) | undefined
    const client = {
      event: { subscribe: () => feed.stream },
      session: {
        create: async () => ({ id: "ses_child_notify" }),
        prompt: async () => ({}),
        synthetic: async (input: { sessionID: string; text: string; delivery?: string | null }) => {
          syntheticCalls.push(input)
          notifySynthetic?.()
          return { id: "msg_syn_1" }
        },
      },
    } as unknown as OpenCodeClient
    const { tools, dispose } = await setupOrchestration(client)
    try {
      const backgroundTask = tools.get("background_task")
      if (!backgroundTask) throw new Error("background_task was not registered")
      const launched = await backgroundTask.execute(
        { description: "notify child", prompt: "do work", agent: "build" },
        { sessionID: "ses_parent_a" },
      )
      const taskId = extractTaskId(launched.content)

      // when the child session emits duplicate terminal events
      const notified = waitForSignal((cb) => (notifySynthetic = cb), "parent synthetic notification")
      feed.push({ type: "session.execution.succeeded", data: { sessionID: "ses_child_notify" } } as OpenCodeEvent)
      feed.push({ type: "session.execution.succeeded", data: { sessionID: "ses_child_notify" } } as OpenCodeEvent)
      await notified
      await feed.waitForPulls(3)

      // then the parent receives exactly one queued <system-reminder> notification
      expect(syntheticCalls).toHaveLength(1)
      expect(syntheticCalls[0]?.sessionID).toBe("ses_parent_a")
      expect(syntheticCalls[0]?.delivery).toBe("queue")
      expect(syntheticCalls[0]?.text).toContain("<system-reminder>")
      expect(syntheticCalls[0]?.text).toContain("[BACKGROUND TASK COMPLETED]")
      expect(syntheticCalls[0]?.text).toContain(taskId)
      expect(getRegisteredBackgroundTask(taskId)?.status).toBe("completed")
    } finally {
      await dispose()
    }
  })

  it("notifies the launching parentSessionId when the child execution fails", async () => {
    // given a launched background task owned by ses_parent_a
    const feed = createEventFeed()
    const syntheticCalls: Array<{ sessionID: string; text: string }> = []
    let notifySynthetic: (() => void) | undefined
    const client = {
      event: { subscribe: () => feed.stream },
      session: {
        create: async () => ({ id: "ses_child_fail" }),
        prompt: async () => ({}),
        synthetic: async (input: { sessionID: string; text: string }) => {
          syntheticCalls.push(input)
          notifySynthetic?.()
          return { id: "msg_syn_2" }
        },
      },
    } as unknown as OpenCodeClient
    const { tools, dispose } = await setupOrchestration(client)
    try {
      const backgroundTask = tools.get("background_task")
      if (!backgroundTask) throw new Error("background_task was not registered")
      const launched = await backgroundTask.execute(
        { description: "failing child", prompt: "do work", agent: "build" },
        { sessionID: "ses_parent_a" },
      )
      const taskId = extractTaskId(launched.content)

      // when the child session fails
      const notified = waitForSignal((cb) => (notifySynthetic = cb), "failure synthetic notification")
      feed.push({ type: "session.execution.failed", data: { sessionID: "ses_child_fail" } } as OpenCodeEvent)
      await notified

      // then the parent is notified of the failure
      expect(syntheticCalls).toHaveLength(1)
      expect(syntheticCalls[0]?.sessionID).toBe("ses_parent_a")
      expect(syntheticCalls[0]?.text).toContain("FAILED")
      expect(syntheticCalls[0]?.text).toContain(taskId)
      expect(getRegisteredBackgroundTask(taskId)?.status).toBe("error")
    } finally {
      await dispose()
    }
  })
})

describe("orchestration — session-scoped background_cancel", () => {
  it("never interrupts another session's tasks when called with all=true", async () => {
    // given running background tasks launched from session A and session B
    const feed = createEventFeed()
    const interrupted: string[] = []
    let nextSession = 0
    const client = {
      event: { subscribe: () => feed.stream },
      session: {
        create: async () => ({ id: `ses_child_${++nextSession}` }),
        prompt: async () => ({}),
        interrupt: async (input: { sessionID: string }) => {
          interrupted.push(input.sessionID)
          return { interrupted: true }
        },
        synthetic: async () => ({ id: "msg_syn_unused" }),
      },
    } as unknown as OpenCodeClient
    const { tools, dispose } = await setupOrchestration(client)
    try {
      const backgroundTask = tools.get("background_task")
      const backgroundCancel = tools.get("background_cancel")
      if (!backgroundTask || !backgroundCancel) throw new Error("background tools were not registered")
      const launchA = await backgroundTask.execute(
        { description: "task A", prompt: "work A", agent: "build" },
        { sessionID: "ses_parent_a" },
      )
      const launchB = await backgroundTask.execute(
        { description: "task B", prompt: "work B", agent: "build" },
        { sessionID: "ses_parent_b" },
      )
      const taskA = extractTaskId(launchA.content)
      const taskB = extractTaskId(launchB.content)

      // when session A cancels all of its background tasks
      const result = await backgroundCancel.execute({ all: true }, { sessionID: "ses_parent_a" })

      // then only session A's child is interrupted; session B's task keeps running
      expect(interrupted).toContain("ses_child_1")
      expect(interrupted).not.toContain("ses_child_2")
      expect(getRegisteredBackgroundTask(taskA)?.status).toBe("cancelled")
      expect(getRegisteredBackgroundTask(taskB)?.status).toBe("running")
      expect(result.content).toContain(taskA)
      expect(result.content).not.toContain(taskB)
    } finally {
      await dispose()
    }
  })
})

type CancelInput = { taskId?: string; all?: boolean }
type SyntheticCall = { sessionID: string; text: string; delivery?: string | null }

/**
 * Self-cancels a running child of `ses_parent_a`. The stub server pushes the
 * child's `session.execution.interrupted` frame on `interrupt()` and holds the
 * `interrupt()` response until the event loop has handled that frame.
 */
async function selfCancelWithInterruptFrameHandledFirst(
  cancelInput: (taskId: string) => CancelInput,
): Promise<{ syntheticCalls: SyntheticCall[]; interruptHandshakes: number; finalStatus: string | undefined }> {
  const feed = createEventFeed()
  const syntheticCalls: SyntheticCall[] = []
  let interruptHandshakes = 0
  const client = {
    event: { subscribe: () => feed.stream },
    session: {
      create: async () => ({ id: "ses_child_self_cancel" }),
      prompt: async () => ({}),
      interrupt: async (input: { sessionID: string }) => {
        feed.push({ type: "session.execution.interrupted", data: { sessionID: input.sessionID } } as OpenCodeEvent)
        await feed.waitForPulls(1)
        // The event loop pulls the next frame only after handling this one, so a second pull proves the interrupt frame was handled.
        feed.push({ type: "session.execution.started", data: { sessionID: "ses_sentinel" } } as OpenCodeEvent)
        await feed.waitForPulls(2)
        interruptHandshakes += 1
        return { interrupted: true }
      },
      synthetic: async (input: SyntheticCall) => {
        syntheticCalls.push(input)
        return { id: "msg_syn_self_cancel" }
      },
    },
  } as unknown as OpenCodeClient
  const { tools, dispose } = await setupOrchestration(client)
  try {
    const backgroundTask = tools.get("background_task")
    const backgroundCancel = tools.get("background_cancel")
    if (!backgroundTask || !backgroundCancel) throw new Error("background tools were not registered")
    const launched = await backgroundTask.execute(
      { description: "self cancelled child", prompt: "do work", agent: "build" },
      { sessionID: "ses_parent_a" },
    )
    const taskId = extractTaskId(launched.content)
    await backgroundCancel.execute(cancelInput(taskId), { sessionID: "ses_parent_a" })
    return { syntheticCalls, interruptHandshakes, finalStatus: getRegisteredBackgroundTask(taskId)?.status }
  } finally {
    await dispose()
  }
}

describe("orchestration - self-cancelled tasks", () => {
  it("all=true: sends no parent notification when the interrupt frame is handled before interrupt() resolves", async () => {
    // given a running child whose session.execution.interrupted frame is handled before interrupt() responds
    // when the parent cancels its own task with all=true
    const result = await selfCancelWithInterruptFrameHandledFirst(() => ({ all: true }))

    // then the interrupt frame was handled first, yet the parent is not told a task failed
    expect(result.interruptHandshakes).toBe(1)
    expect(result.syntheticCalls.map((call) => call.text)).toEqual([])
    expect(result.finalStatus).toBe("cancelled")
  })

  it("taskId: sends no parent notification when the interrupt frame is handled before interrupt() resolves", async () => {
    // given a running child whose session.execution.interrupted frame is handled before interrupt() responds
    // when the parent cancels its own task by taskId
    const result = await selfCancelWithInterruptFrameHandledFirst((taskId) => ({ taskId }))

    // then the interrupt frame was handled first, yet the parent is not told a task failed
    expect(result.interruptHandshakes).toBe(1)
    expect(result.syntheticCalls.map((call) => call.text)).toEqual([])
    expect(result.finalStatus).toBe("cancelled")
  })
})
