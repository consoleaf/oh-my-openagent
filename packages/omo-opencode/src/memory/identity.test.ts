import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import { DEFAULT_MEMORY_LOCK_WAIT_TIMEOUT_MS, resolveMemoryPluginOptions } from "./config"
import { resolveV2MemoryIdentity } from "./identity"
import { prepareV2MemoryEngineSession } from "./store"

const scratchDirs: string[] = []

function scratch(): string {
  const dir = join(tmpdir(), `omo-v2-memory-${Math.random().toString(36).slice(2)}`)
  mkdirSync(dir, { recursive: true })
  scratchDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("resolveMemoryPluginOptions", () => {
  test("defaults to enabled with no overrides", () => {
    const options = resolveMemoryPluginOptions(undefined)
    expect(options.enabled).toBe(true)
    expect(options.agentId).toBeUndefined()
    expect(options.memoryDir).toBeUndefined()
    expect(options.lockWaitTimeoutMs).toBe(DEFAULT_MEMORY_LOCK_WAIT_TIMEOUT_MS)
  })

  test("accepts explicit values and falls back on non-positive timeouts", () => {
    const options = resolveMemoryPluginOptions({
      enabled: false,
      agentId: "my-agent",
      memoryDir: "/tmp/m",
      lockWaitTimeoutMs: 0,
    })
    expect(options.enabled).toBe(false)
    expect(options.agentId).toBe("my-agent")
    expect(options.memoryDir).toBe("/tmp/m")
    expect(options.lockWaitTimeoutMs).toBe(DEFAULT_MEMORY_LOCK_WAIT_TIMEOUT_MS)
  })

  test("ignores non-record input", () => {
    const options = resolveMemoryPluginOptions("nope")
    expect(options.enabled).toBe(true)
  })
})

describe("resolveV2MemoryIdentity", () => {
  test("auto mode derives the identity from the workspace directory name", () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root })
    expect(identity.safeSlug).toBe(basename(root))
    expect(identity.id.startsWith(`${basename(root)}-`)).toBe(true)
    expect(identity.paths.root.endsWith(join("agents", identity.id))).toBe(true)
    expect(identity.paths.repo).toBe(join(identity.paths.root, "repo"))
  })

  test("distinct workspace directories derive distinct identities", () => {
    const first = resolveV2MemoryIdentity({ cwd: scratch() })
    const second = resolveV2MemoryIdentity({ cwd: scratch() })
    expect(first.id).not.toBe(second.id)
  })

  test("explicit agentId wins over path derivation", () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root, agentId: "explicit-id" })
    expect(identity.safeSlug).toBe("explicit-id")
    expect(identity.paths.root.endsWith(join("agents", identity.id))).toBe(true)
  })

  test("memoryDir overrides the memory root", () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: "/somewhere/else", memoryDir: root })
    expect(identity.paths.root.startsWith(root)).toBe(true)
  })
})

describe("prepareV2MemoryEngineSession", () => {
  test("creates the repository with seed files and reuses it on the next preparation", async () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root })
    const session = await prepareV2MemoryEngineSession(identity.id, identity.paths, {})
    expect(session.created).toBe(true)
    expect(session.repo.dir).toBe(identity.paths.repo)
    expect(session.author.authorName).toBe(identity.id)
    const head = await session.repo.head()
    expect(typeof head).toBe("string")
    const blobs = await session.repo.lsTreeBlobs(head as string)
    expect(blobs.some((entry) => entry.path.startsWith("system/"))).toBe(true)

    const second = await prepareV2MemoryEngineSession(identity.id, identity.paths)
    expect(second.created).toBeUndefined()
    expect((await second.repo.head()) === head).toBe(true)
  })

  test("commits a written note through the engine session", async () => {
    const root = scratch()
    const identity = resolveV2MemoryIdentity({ cwd: root })
    const session = await prepareV2MemoryEngineSession(identity.id, identity.paths)
    mkdirSync(join(identity.paths.repo, "notes"), { recursive: true })
    writeFileSync(join(identity.paths.repo, "notes", "test.md"), "---\ndescription: test\n---\nhello\n")
    const before = await session.repo.status(["notes/test.md"])
    expect(before).not.toBe("")
    const commit = await session.repo.commitWrite([join("notes", "test.md")], "test write", session.author)
    expect(commit.committed).toBe(true)
    expect((await session.repo.status()).trim()).toBe("")
  })
})
