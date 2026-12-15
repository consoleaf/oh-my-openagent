import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { RecallCorpusCache } from "@oh-my-opencode/memory-core"

import { resolveV2MemoryIdentity } from "../../identity"
import { prepareV2MemoryEngineSession } from "../../store"
import type { V2KibitzerWakeRuntime } from "../sidecar"
import { createWakeToolBudget } from "./budget"
import { resolveKibitzerToolCaps } from "./caps"
import type { V2KibitzerTool } from "./definition"
import { createKibitzerSidecarTools } from "./index"
import type { KibitzerBranchMessageLike } from "./session-read"

// The registry array erases each closure's concrete input type; the tests view the five
// elements with the input shapes they exercise.
type ToolsTuple = [
  V2KibitzerTool<{ path: string }>,
  V2KibitzerTool<{ pattern: string; path?: string; ignore_case?: boolean }>,
  V2KibitzerTool<{ since?: number }>,
  V2KibitzerTool<{ operation: "search" | "read"; query?: string; path?: string }>,
  V2KibitzerTool<{ path: string; hint: string }>,
]

let scratch: string | undefined

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

const CHILD_SESSION = "child-1"

interface ToolsFixture {
  root: string
  workspaceRoot: string
  runtime: V2KibitzerWakeRuntime
  tools: ToolsTuple
}

function fixture(branch: readonly KibitzerBranchMessageLike[] = []): ToolsFixture {
  const root = mkdtempSync(join(tmpdir(), "omo-kibitzer-tools-"))
  scratch = root
  const workspaceRoot = join(root, "workspace")
  mkdirSync(join(workspaceRoot, "notes"), { recursive: true })
  const runtime: V2KibitzerWakeRuntime = {
    parentSessionId: "ses_parent",
    budget: createWakeToolBudget(8),
    accepted: [],
    searched: new Set<string>(),
    offered: new Set<string>(["notes/offered.md"]),
    surfaced: new Set<string>(),
    maxItems: 2,
    branch: async () => branch,
  }
  const tools = createKibitzerSidecarTools({
    workspaceRoot,
    memory: {
      repo: { lsTreeBlobs: async () => [] } as unknown as Parameters<
        typeof createKibitzerSidecarTools
      >[0]["memory"]["repo"],
      corpusCache: new RecallCorpusCache(),
    },
    runtimeFor: (sessionID) => (sessionID === CHILD_SESSION ? runtime : undefined),
    caps: resolveKibitzerToolCaps(undefined),
  }).tools as unknown as ToolsTuple
  return { root, workspaceRoot, runtime, tools }
}

function parseRejection(result: { content: string }): { rejected: string; message: string } {
  return JSON.parse(result.content) as { rejected: string; message: string }
}

describe("kibitzer sidecar tools", () => {
  test("read returns bounded workspace file content", async () => {
    const f = fixture()
    writeFileSync(
      join(f.workspaceRoot, "notes", "file.md"),
      "The tidepool octopus rearranges the shells quietly at dusk.",
    )
    const read = f.tools[0]
    const result = await read.execute({ path: "notes/file.md" }, { sessionID: CHILD_SESSION })
    expect(result.content).toContain("tidepool octopus")
  })

  test("read rejects path escape and unknown sessions", async () => {
    const f = fixture()
    const read = f.tools[0]
    const escape = await read.execute({ path: "../outside.md" }, { sessionID: CHILD_SESSION })
    expect(parseRejection(escape).rejected).toBe("path_escape")
    const unknown = await read.execute({ path: "notes/file.md" }, { sessionID: "child-9" })
    expect(parseRejection(unknown).rejected).toBe("invalid_argument")
  })

  test("grep finds matches through the fallback walk", async () => {
    const f = fixture()
    writeFileSync(join(f.workspaceRoot, "notes", "a.md"), "needle once\nplain line\nneedle twice\n")
    writeFileSync(join(f.workspaceRoot, "notes", "b.md"), "no match here\n")
    const grep = f.tools[1]
    const result = await grep.execute({ pattern: "needle" }, { sessionID: CHILD_SESSION })
    expect(result.content).toContain("notes/a.md")
    expect(result.content).not.toContain("notes/b.md")
  })

  test("session entries render user text, tool blocks, and result prefixes", async () => {
    const branch: readonly KibitzerBranchMessageLike[] = [
      { type: "user", text: "what happens at dusk" },
      {
        type: "assistant",
        content: [
          { type: "text", text: "checking the notes" },
          {
            type: "tool",
            name: "grep",
            state: { status: "completed", input: { pattern: "dusk" }, content: "matched 2" },
          },
        ],
      },
    ]
    const f = fixture(branch)
    const sessionEntries = f.tools[2]
    const result = await sessionEntries.execute({}, { sessionID: CHILD_SESSION })
    const page = JSON.parse(result.content) as {
      entries: Array<{ cursor: number; type: string; role?: string; text?: string }>
      next_since: number
      truncated: boolean
    }
    expect(page.entries.length).toBe(2)
    expect(page.entries[0]?.text).toBe("what happens at dusk")
    expect(page.entries[1]?.text).toContain("checking the notes")
    expect(page.entries[1]?.text).toContain('[tool grep] {"pattern":"dusk"}')
    expect(page.entries[1]?.text).toContain("[result grep] matched 2")
    expect(page.next_since).toBe(2)
    const tail = await sessionEntries.execute({ since: 2 }, { sessionID: CHILD_SESSION })
    const tailPage = JSON.parse(tail.content) as { entries: unknown[] }
    expect(tailPage.entries.length).toBe(0)
  })

  test("nudge accepts an offered path and rejects classes of bad hints", async () => {
    const f = fixture()
    const nudge = f.tools[4]
    const accepted = await nudge.execute(
      { path: "notes/offered.md", hint: "the note records the tidepool feeding schedule" },
      { sessionID: CHILD_SESSION },
    )
    expect(accepted.content).toContain("Nudge recorded")
    expect(f.runtime.accepted.length).toBe(1)
    const secret = await nudge.execute(
      { path: "notes/offered.md", hint: "the key is sk-abcdef1234567890 for the night shift" },
      { sessionID: CHILD_SESSION },
    )
    expect(secret.content).toContain("secret-like material")
    const addresses = await nudge.execute(
      { path: "notes/offered.md", hint: "you should check the tidepool note before answering" },
      { sessionID: CHILD_SESSION },
    )
    expect(addresses.content).toContain("addresses the agent")
    const notCandidate = await nudge.execute(
      { path: "notes/unknown.md", hint: "the note records a lighthouse schedule" },
      { sessionID: CHILD_SESSION },
    )
    expect(notCandidate.content).toContain("not one of the offered candidates")
    expect(f.runtime.accepted.length).toBe(1)
  })

  test("budget exhaustion rejects with tool_budget_exceeded", async () => {
    const f = fixture()
    const read = f.tools[0]
    for (let index = 0; index < 8; index += 1) {
      await read.execute({ path: "notes/none.md" }, { sessionID: CHILD_SESSION })
    }
    const exhausted = await read.execute({ path: "notes/none.md" }, { sessionID: CHILD_SESSION })
    expect(parseRejection(exhausted).rejected).toBe("tool_budget_exceeded")
  })
})

describe("kibitzer memory tool against a committed repo", () => {
  test("search lists committed documents and read returns description and body", async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-kibitzer-memory-"))
    scratch = root
    const identity = resolveV2MemoryIdentity({ cwd: root })
    const session = await prepareV2MemoryEngineSession(identity.id, identity.paths)
    mkdirSync(join(identity.paths.repo, "notes"), { recursive: true })
    writeFileSync(
      join(identity.paths.repo, "notes/lighthouse.md"),
      "---\ndescription: the lighthouse note\n---\n\nThe lighthouse keeper trims the beacon wick every night.\n",
    )
    await session.repo.commitWrite(["notes/lighthouse.md"], "test: add lighthouse note", session.author)

    const runtime: V2KibitzerWakeRuntime = {
      parentSessionId: "ses_parent",
      budget: createWakeToolBudget(8),
      accepted: [],
      searched: new Set<string>(),
      offered: new Set<string>(),
      surfaced: new Set<string>(),
      maxItems: 2,
      branch: async () => [],
    }
    const tools = createKibitzerSidecarTools({
      workspaceRoot: root,
      memory: { repo: session.repo, corpusCache: new RecallCorpusCache() },
      runtimeFor: (sessionID) => (sessionID === CHILD_SESSION ? runtime : undefined),
    }).tools as unknown as ToolsTuple
    const memory = tools[3]
    const search = await memory.execute(
      { operation: "search", query: "lighthouse keeper" },
      { sessionID: CHILD_SESSION },
    )
    expect(search.content).toContain("notes/lighthouse.md")
    expect(runtime.searched.has("notes/lighthouse.md")).toBe(true)
    const read = await memory.execute({ operation: "read", path: "notes/lighthouse.md" }, { sessionID: CHILD_SESSION })
    expect(read.content).toContain("description: the lighthouse note")
    expect(read.content).toContain("beacon wick")
    const uncommitted = await memory.execute(
      { operation: "read", path: "notes/absent.md" },
      { sessionID: CHILD_SESSION },
    )
    expect(parseRejection(uncommitted).rejected).toBe("not_committed")
  })
})
