import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { GitMemoryRepo, MEMORY_SESSION_TRAILER } from "@oh-my-opencode/memory-core"
import { resolveV2MemoryIdentity } from "./identity"
import { MemoryProjection, projectionPinsDirectory, type V2ProjectionPinRecord } from "./projection"
import { prepareV2MemoryEngineSession, type MemoryEngineSession } from "./store"

const scratchDirs: string[] = []

function scratch(): string {
  const dir = join(tmpdir(), `omo-v2-projection-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const EDITED_PERSONA = "---\ndescription: test persona\n---\n# replaced persona\n"
const REBORN_PERSONA = "---\ndescription: reborn\n---\n# reborn\n"

async function createProjection(): Promise<{
  session: MemoryEngineSession
  projection: MemoryProjection
  pinsDirectory: string
  agentId: string
}> {
  const root = scratch()
  const identity = resolveV2MemoryIdentity({ cwd: root })
  const session = await prepareV2MemoryEngineSession(identity.id, identity.paths)
  const pinsDirectory = projectionPinsDirectory(identity.paths.runtime)
  return {
    session,
    projection: new MemoryProjection({ repo: session.repo, agentId: identity.id, pinsDirectory }),
    pinsDirectory,
    agentId: identity.id,
  }
}

async function commitForeignPersonaEdit(session: MemoryEngineSession, content: string): Promise<void> {
  writeFileSync(join(session.repo.dir, "system", "persona.md"), content)
  await session.repo.commitWrite(["system/persona.md"], "foreign persona edit", session.author)
}

async function commitOwnSessionPersonaEdit(
  session: MemoryEngineSession,
  sessionId: string,
  content: string,
): Promise<void> {
  writeFileSync(join(session.repo.dir, "system", "persona.md"), content)
  await Bun.$`git -C ${session.repo.dir} add system/persona.md`
  await Bun.$`git -C ${session.repo.dir} commit -m "own-session edit" -m "${MEMORY_SESSION_TRAILER}: ${sessionId}"`
}

function readPin(pinsDirectory: string, sessionId: string): V2ProjectionPinRecord {
  return JSON.parse(readFileSync(join(pinsDirectory, `${sessionId}.json`), "utf8")) as V2ProjectionPinRecord
}

describe("MemoryProjection", () => {
  test("pins the current revision on first request and injects the compiled block", async () => {
    const { session, projection, pinsDirectory } = await createProjection()
    const head = await session.repo.head()

    const text = await projection.systemTextForSession("ses_one")

    expect(text).toBeDefined()
    expect(text).toContain("<self>")
    expect(text).toContain("persistent memory")
    const pin = readPin(pinsDirectory, "ses_one")
    expect(pin.revision).toBe(head)
    expect(pin.noticedThrough).toBe(head)
  })

  test("keeps the pinned bytes across a foreign edit and announces it exactly once", async () => {
    const { session, projection } = await createProjection()
    const pinned = await projection.systemTextForSession("ses_two")
    expect(pinned).toBeDefined()

    await commitForeignPersonaEdit(session, EDITED_PERSONA)
    const afterForeignEdit = await projection.systemTextForSession("ses_two")

    expect(afterForeignEdit).toBeDefined()
    expect((afterForeignEdit as string).startsWith(pinned as string)).toBe(true)
    expect(afterForeignEdit).toContain("<memory_notice>")
    expect(afterForeignEdit).toContain("Memory changed after this session's prompt was pinned to")
    expect(afterForeignEdit).toContain("updated system/persona.md")

    const unchanged = await projection.systemTextForSession("ses_two")
    expect(unchanged).toBe(pinned)
  })

  test("own-session commits keep the pinned bytes and produce no notice", async () => {
    const { session, projection } = await createProjection()
    const pinned = await projection.systemTextForSession("ses_three")
    expect(pinned).toBeDefined()

    await commitOwnSessionPersonaEdit(session, "ses_three", EDITED_PERSONA)
    const afterOwnEdit = await projection.systemTextForSession("ses_three")

    expect(afterOwnEdit).toBe(pinned)
  })

  test("re-pins at the current head when the pinned revision no longer exists", async () => {
    const { session, pinsDirectory, agentId } = await createProjection()
    const projection = new MemoryProjection({ repo: session.repo, agentId, pinsDirectory })
    expect(await projection.systemTextForSession("ses_four")).toBeDefined()
    const oldHead = await session.repo.head()

    rmSync(join(session.repo.dir, ".git"), { recursive: true, force: true })
    const repo = new GitMemoryRepo({ dir: session.repo.dir, agentId })
    await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: REBORN_PERSONA }] })
    const newHead = await repo.head()
    expect(newHead).not.toBe(oldHead)
    const restarted = new MemoryProjection({ repo, agentId, pinsDirectory })

    const text = await restarted.systemTextForSession("ses_four")
    expect(text).toContain("# reborn")
    const pin = readPin(pinsDirectory, "ses_four")
    expect(pin.revision).toBe(newHead)
  })

  test("returns undefined for an empty repo and adopts the first commit when one appears", async () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root })
    const repoDir = join(root, "repo")
    mkdirSync(repoDir, { recursive: true })
    await Bun.$`git -C ${repoDir} init`.quiet()
    const repo = new GitMemoryRepo({ dir: repoDir, agentId: identity.id })
    const pinsDirectory = projectionPinsDirectory(identity.paths.runtime)
    const projection = new MemoryProjection({ repo, agentId: identity.id, pinsDirectory })

    expect(await projection.systemTextForSession("ses_five")).toBeUndefined()

    await repo.init({ seedFiles: [{ relativePath: "system/persona.md", content: REBORN_PERSONA }] })

    const text = await projection.systemTextForSession("ses_five")
    expect(text).toContain("# reborn")
    const pin = readPin(pinsDirectory, "ses_five")
    expect(pin.revision).toBe(await repo.head())
  })

  test("compaction re-pin takes the freshest memory without a drift notice", async () => {
    const { session, projection, pinsDirectory } = await createProjection()
    const pinned = await projection.systemTextForSession("ses_seven")
    expect(pinned).toBeDefined()

    await commitForeignPersonaEdit(session, EDITED_PERSONA)
    const newHead = await session.repo.head()
    await projection.repin("ses_seven")

    const text = await projection.systemTextForSession("ses_seven")
    expect(text).toBeDefined()
    expect(text).toContain("# replaced persona")
    expect(text).not.toContain("<memory_notice>")
    const pin = readPin(pinsDirectory, "ses_seven")
    expect(pin.revision).toBe(newHead)
    expect(pin.noticedThrough).toBe(newHead)
  })

  test("repin ignores sessions that never took a pin", async () => {
    const { session, projection, pinsDirectory } = await createProjection()

    await projection.repin("ses_never_pinned")

    expect(existsSync(join(pinsDirectory, "ses_never_pinned.json"))).toBe(false)
    expect(await session.repo.status()).toBe("")
  })

  test("fail-open on a repo that cannot be read", async () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root })
    const projection = new MemoryProjection({
      repo: new GitMemoryRepo({ dir: join(root, "missing-repo"), agentId: identity.id }),
      agentId: identity.id,
      pinsDirectory: projectionPinsDirectory(identity.paths.runtime),
    })

    expect(await projection.systemTextForSession("ses_six")).toBeUndefined()
  })
})
