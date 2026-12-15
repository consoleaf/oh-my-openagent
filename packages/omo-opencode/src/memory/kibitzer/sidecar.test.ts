import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PendingNudges, RecallCorpusCache, RecallLedger, type RecallCandidate } from "@oh-my-opencode/memory-core"

import { createKibitzerEventStream, type KibitzerEventStream } from "./events"
import { createV2KibitzerLifecycle, type V2KibitzerSessionApi } from "./sidecar"
import { createKibitzerSidecarTools } from "./tools"
import type { KibitzerBranchMessageLike } from "./tools/session-read"

let scratch: string | undefined

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

interface FakeSession {
  api: V2KibitzerSessionApi
  calls: Array<{ method: string; input?: unknown }>
  resolveWait(): void
}

function fakeSession(behavior: { assistantText?: string }): FakeSession {
  const calls: Array<{ method: string; input?: unknown }> = []
  let childCounter = 0
  let resolveWait: (() => void) | undefined
  const api: V2KibitzerSessionApi = {
    create: async (input) => {
      childCounter += 1
      const id = `child-${childCounter}`
      calls.push({ method: "create", input })
      return { id }
    },
    prompt: async (input) => {
      calls.push({ method: "prompt", input })
      return {}
    },
    wait: async (input) => {
      calls.push({ method: "wait", input })
      await new Promise<void>((resolve) => {
        resolveWait = resolve
      })
    },
    context: async (input) => {
      calls.push({ method: "context", input })
      return [
        {
          type: "assistant",
          content: [{ type: "text", text: behavior.assistantText ?? "" }],
        },
      ]
    },
    remove: async (input) => {
      calls.push({ method: "remove", input })
      return {}
    },
    interrupt: async (input) => {
      calls.push({ method: "interrupt", input })
      return {}
    },
  }
  return {
    api,
    calls,
    resolveWait: () => resolveWait?.(),
  }
}

interface SidecarFixture {
  root: string
  fake: FakeSession
  ledger: RecallLedger
  pending: PendingNudges
  sidecarsDirectory: string
  offeredStore: Map<string, Set<string>>
  lifecycle: ReturnType<typeof createV2KibitzerLifecycle>
  nudge: {
    execute(input: { path: string; hint: string }, context: { sessionID: string }): Promise<{ content: string }>
  }
  offer(stream: KibitzerEventStream, candidates?: readonly RecallCandidate[]): Promise<void>
}

function fixture(behavior: { assistantText?: string; wakeDeadlineMs?: number } = {}): SidecarFixture {
  const root = mkdtempSync(join(tmpdir(), "omo-kibitzer-sidecar-"))
  scratch = root
  const ledger = new RecallLedger(join(root, "ledger"))
  mkdirSync(join(root, "pending"), { recursive: true })
  const pending = new PendingNudges(join(root, "pending"))
  const sidecarsDirectory = join(root, "sidecars")
  const fake = fakeSession(behavior)
  const offeredStore = new Map<string, Set<string>>()
  const lifecycle = createV2KibitzerLifecycle({
    session: fake.api,
    sessionDirectory: root,
    deliveries: { ledger, pending, sidecarsDirectory },
    options: {
      agentId: "kibitzer-recall",
      ...(behavior.wakeDeadlineMs === undefined ? {} : { wakeDeadlineMs: behavior.wakeDeadlineMs }),
      logger: { warn: () => {} },
    },
    offered: {
      for: (sessionId) => offeredStore.get(sessionId) ?? new Set<string>(),
      delete: (sessionId, path) => offeredStore.get(sessionId)?.delete(path),
    },
  })
  const tools = createKibitzerSidecarTools({
    workspaceRoot: root,
    memory: {
      repo: { lsTreeBlobs: async () => [] } as unknown as Parameters<
        typeof createKibitzerSidecarTools
      >[0]["memory"]["repo"],
      corpusCache: new RecallCorpusCache(),
    },
    runtimeFor: (sessionID) => lifecycle.runtimeFor(sessionID),
  }).tools
  return {
    root,
    fake,
    ledger,
    pending,
    sidecarsDirectory,
    offeredStore,
    lifecycle,
    nudge: tools[4] as unknown as SidecarFixture["nudge"],
    offer(
      stream,
      candidates = [
        { path: "notes/tidepool.md", description: "the tidepool note", excerpt: "the tidepool note", score: 1 },
      ],
    ) {
      return lifecycle.offer({
        sessionId: "ses_parent",
        candidates,
        surfaced: new Set<string>(),
        maxItems: 2,
        branch: async () => [] as readonly KibitzerBranchMessageLike[],
        stream,
      })
    },
  }
}

function streamWithPrompt(text: string): KibitzerEventStream {
  const stream = createKibitzerEventStream()
  stream.onPrompt(text, [{ type: "user", text }])
  return stream
}

async function until(predicate: () => boolean, label: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms}ms: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

function methodsOf(fake: FakeSession): string[] {
  return fake.calls.map((call) => call.method)
}

describe("V2 kibitzer sidecar lifecycle", () => {
  test("a wake with an accepted nudge delivers to the pending store and records completed", async () => {
    const f = fixture()
    f.offeredStore.set("ses_parent", new Set(["notes/tidepool.md"]))
    const offerPromise = f.offer(streamWithPrompt("what happens in the tidepool at dusk"))
    await until(() => methodsOf(f.fake).includes("prompt"), "prompt dispatched")
    const runtime = f.lifecycle.runtimeFor("child-1")
    expect(runtime).toBeDefined()
    const recorded = await f.nudge.execute(
      { path: "notes/tidepool.md", hint: "the note records the tidepool feeding schedule" },
      { sessionID: "child-1" },
    )
    expect(recorded.content).toContain("Nudge recorded")
    f.fake.resolveWait()
    await offerPromise
    const nudges = await f.pending.take("ses_parent")
    expect(nudges?.length).toBe(1)
    expect(nudges?.[0]?.path).toBe("notes/tidepool.md")
    const surfaced = await f.ledger.surfacedPaths("ses_parent")
    expect(surfaced.has("notes/tidepool.md")).toBe(true)
    expect(methodsOf(f.fake)).toContain("remove")
    expect(f.lifecycle.runtimeFor("child-1")).toBeUndefined()
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"completed"')
    expect(record).toContain("notes/tidepool.md")
  })

  test("an unsettled wake hits the deadline, interrupts, and records deadline", async () => {
    const f = fixture({ wakeDeadlineMs: 40 })
    const offerPromise = f.offer(streamWithPrompt("deadline probe"))
    await offerPromise
    expect(methodsOf(f.fake)).toContain("interrupt")
    expect(methodsOf(f.fake)).toContain("remove")
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"deadline"')
    expect(f.lifecycle.runtimeFor("child-1")).toBeUndefined()
  })

  test("a silent judge keeps the child for follow-up and the second wake reuses it", async () => {
    const f = fixture({ assistantText: "I considered the candidates and chose silence." })
    const first = f.offer(streamWithPrompt("first probe"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 1, "first prompt")
    f.fake.resolveWait()
    await first
    expect(methodsOf(f.fake)).not.toContain("remove")
    expect(f.lifecycle.runtimeFor("child-1")).toBeDefined()
    const record1 = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record1).toContain('"status":"silence"')
    const second = f.offer(streamWithPrompt("second probe"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 2, "second prompt")
    const secondPrompt = f.fake.calls.find(
      (call, index) =>
        call.method === "prompt" && f.fake.calls.slice(0, index).filter((c) => c.method === "prompt").length === 1,
    )
    expect((secondPrompt?.input as { text: string }).text).toContain("kibitzer-wake")
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(1)
    f.fake.resolveWait()
    await second
  })

  test("two empty replies fail the wake, un-offer the candidates, and back off", async () => {
    const f = fixture({ assistantText: "" })
    f.offeredStore.set("ses_parent", new Set(["notes/tidepool.md"]))
    const first = f.offer(streamWithPrompt("first empty"))
    await until(() => methodsOf(f.fake).includes("prompt"), "first prompt")
    f.fake.resolveWait()
    await first
    expect(f.offeredStore.get("ses_parent")?.has("notes/tidepool.md")).toBe(true)
    const second = f.offer(streamWithPrompt("second empty"))
    await until(() => methodsOf(f.fake).filter((m) => m === "prompt").length === 2, "second prompt")
    f.fake.resolveWait()
    await second
    expect(methodsOf(f.fake)).toContain("remove")
    expect(f.offeredStore.get("ses_parent")?.has("notes/tidepool.md")).toBe(false)
    const record = readFileSync(join(f.sidecarsDirectory, "ses_parent.wakes.ndjson"), "utf8")
    expect(record).toContain('"status":"failed"')
    expect(record).toContain('"cause":"empty"')
    const createCount = methodsOf(f.fake).filter((m) => m === "create").length
    const third = f.offer(streamWithPrompt("third during backoff"))
    await third
    expect(methodsOf(f.fake).filter((m) => m === "create").length).toBe(createCount)
  })
})
