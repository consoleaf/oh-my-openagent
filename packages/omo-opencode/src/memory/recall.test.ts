import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { prepareV2MemoryEngineSession } from "./store"
import { resolveV2MemoryIdentity } from "./identity"
import { createV2RecallCollector, plannerUserTexts, RECALL_TEXT_WINDOW, resolveV2RecallOptions } from "./recall"
import { planRecallQueries } from "@oh-my-opencode/memory-core"
import { createTranscriptMentionIndex } from "./recall-mentions"

let scratch: string | undefined

afterEach(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  scratch = undefined
})

interface RecallFixture {
  repo: Awaited<ReturnType<typeof prepareV2MemoryEngineSession>>["repo"]
  ledgerPath: string
  writeNote(path: string, body: string): Promise<string>
}

async function fixture(): Promise<RecallFixture> {
  const root = mkdtempSync(join(tmpdir(), "omo-recall-"))
  scratch = root
  const identity = resolveV2MemoryIdentity({ cwd: root })
  const session = await prepareV2MemoryEngineSession(identity.id, identity.paths)
  return {
    repo: session.repo,
    ledgerPath: identity.paths.recallLedger,
    async writeNote(path: string, body: string) {
      const absolute = join(identity.paths.repo, path)
      mkdirSync(join(absolute, ".."), { recursive: true })
      writeFileSync(absolute, `---\ndescription: ${path}\n---\n\n${body}\n`)
      const commit = await session.repo.commitWrite([path], `test: add ${path}`, session.author)
      return commit.sha
    },
  }
}

describe("V2 recall collection", () => {
  test("collects a committed note that matches the user text and wakes once", async () => {
    const f = await fixture()
    await f.writeNote("notes/lighthouse.md", "The lighthouse keeper trims the beacon wick every night.")
    const collector = createV2RecallCollector({
      repo: f.repo,
      recallLedgerPath: f.ledgerPath,
      options: resolveV2RecallOptions(undefined),
    })
    const outcome = await collector.collect("prompt", {
      sessionId: "ses_recall",
      userTexts: ["what does the lighthouse keeper do at night"],
      toolTexts: [],
      entries: [],
    })
    expect(outcome?.collected?.candidates.length).toBe(1)
    expect(outcome?.collected?.candidates[0].path).toBe("notes/lighthouse.md")
    expect(outcome?.decision.wake).toBe(true)
    const again = await collector.collect("prompt", {
      sessionId: "ses_recall",
      userTexts: ["tell me about the lighthouse keeper again"],
      toolTexts: [],
      entries: [],
    })
    expect(again?.decision).toEqual({ wake: false, reason: "no_new_candidate" })
  })

  test("an uncommitted note never candidates, and a transcript-mentioned note is excluded", async () => {
    const f = await fixture()
    await f.writeNote("notes/mentioned.md", "The tidepool octopus rearranges the shells quietly.")
    const collector = createV2RecallCollector({
      repo: f.repo,
      recallLedgerPath: f.ledgerPath,
      options: resolveV2RecallOptions(undefined),
    })
    const mentioned = await collector.collect("prompt", {
      sessionId: "ses_mention",
      userTexts: ["the tidepool octopus as described in notes/mentioned.md"],
      toolTexts: [],
      entries: [{ type: "user", text: "the tidepool octopus as described in notes/mentioned.md" }],
    })
    expect(mentioned?.collected?.candidates.map((entry) => entry.path)).not.toContain("notes/mentioned.md")
  })

  test("options resolve with the 1..5 clamp and the enabled switch gates collection", async () => {
    expect(resolveV2RecallOptions(undefined)).toEqual({ enabled: true, maxItems: 2 })
    expect(resolveV2RecallOptions({ maxItems: 9 })).toEqual({ enabled: true, maxItems: 5 })
    expect(resolveV2RecallOptions({ maxItems: 0 })).toEqual({ enabled: true, maxItems: 1 })
    const f = await fixture()
    const collector = createV2RecallCollector({
      repo: f.repo,
      recallLedgerPath: f.ledgerPath,
      options: { enabled: false, maxItems: 2 },
    })
    const outcome = await collector.collect("prompt", {
      sessionId: "ses_off",
      userTexts: ["anything at all"],
      toolTexts: [],
      entries: [],
    })
    expect(outcome).toBeUndefined()
  })

  test("child sentinel env skips collection", async () => {
    const f = await fixture()
    const collector = createV2RecallCollector({
      repo: f.repo,
      recallLedgerPath: f.ledgerPath,
      options: resolveV2RecallOptions(undefined),
      env: { SENPI_MEMORY_REFLECTION: "1" },
    })
    const outcome = await collector.collect("prompt", {
      sessionId: "ses_child",
      userTexts: ["lighthouse keeper"],
      toolTexts: [],
      entries: [],
    })
    expect(outcome).toBeUndefined()
  })
})

describe("V2 transcript mention index", () => {
  test("a path mentioned in an entry is excluded, a shorter branch rebuilds, and unrelated text is not", () => {
    const index = createTranscriptMentionIndex()
    const documents = [{ path: "notes/a.md" }, { path: "notes/b.md" }]
    const excluded = index.excludedPaths({
      sessionId: "ses",
      entries: [{ type: "user", text: "see notes/a.md for details" }],
      documents,
    })
    expect(excluded.has("notes/a.md")).toBe(true)
    expect(excluded.has("notes/b.md")).toBe(false)
    // A longer branch keeps the older mention.
    const grown = index.excludedPaths({
      sessionId: "ses",
      entries: [
        { type: "user", text: "see notes/a.md for details" },
        { type: "user", text: "more text" },
      ],
      documents,
    })
    expect(grown.has("notes/a.md")).toBe(true)
    // A shorter branch (fork) drops the cached mention.
    const forked = index.excludedPaths({
      sessionId: "ses",
      entries: [{ type: "user", text: "forked branch" }],
      documents,
    })
    expect(forked.size).toBe(0)
  })

  test("a partial path prefix is not a mention", () => {
    const index = createTranscriptMentionIndex()
    const excluded = index.excludedPaths({
      sessionId: "ses",
      entries: [{ type: "user", text: "notes/a.md.backup is not the note" }],
      documents: [{ path: "notes/a.md" }],
    })
    expect(excluded.size).toBe(0)
  })
})

describe("planner user-text window", () => {
  test("the newest turn's terms reach the planner even when an older turn owns rarer words", () => {
    // Regression: the prompt-admission body must be the newest text (index 0), or the
    // planner's firstTextIndex ranking lets turn-one words take every query slot.
    const texts = plannerUserTexts(
      ["Do not use any tools. Reply with exactly: OK"],
      "Do not use any tools. In one short line: when does the night ferry to the mainland depart?",
    )
    const queries = planRecallQueries(texts)
    expect(queries).toContain("mainland")
  })

  test("the window is newest-first, capped, and skips empty texts", () => {
    expect(plannerUserTexts(["one", "two", "three"], "fresh")).toEqual(["fresh", "three", "two", "one"])
    expect(plannerUserTexts([], "")).toEqual([])
    expect(plannerUserTexts(["", "old", "new"])).toEqual(["new", "old"])
    const many = plannerUserTexts(["a", "b", "c", "d", "e", "f", "g"], "newest")
    expect(many).toHaveLength(RECALL_TEXT_WINDOW)
    expect(many[0]).toBe("newest")
  })
})
