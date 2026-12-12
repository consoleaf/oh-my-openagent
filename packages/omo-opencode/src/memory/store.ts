import {
  buildDefaultSeedFiles,
  frontmatterNormalizationPending,
  GitMemoryRepo,
  installHooks,
  LockContentionError,
  memoryWriterLockPath,
  normalizeMemoryFrontmatter,
  createLockRecord,
  withLock,
  type GitCommitAuthor,
  type MemoryIdentityPaths,
  type MemoryToolLock,
  type NormalizeFrontmatterResult,
} from "@oh-my-opencode/memory-core"
import { existsSync } from "@oh-my-opencode/memory-core/fs"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"

export interface MemoryEngineSession {
  readonly repo: GitMemoryRepo
  readonly lock: MemoryToolLock
  readonly author: GitCommitAuthor
  /** Legacy-frontmatter repair outcome; only the first preparation per repository in this process runs it. */
  readonly normalization?: NormalizeFrontmatterResult
  /** Set when this preparation created the repository (decided under the writer lock). */
  readonly created?: true
}

export interface MemoryEngineSessionOptions {
  readonly lockWaitTimeoutMs?: number
}

const normalizedRepos = new Set<string>()

/**
 * Shared engine prep for the memory surfaces of the V2 plugin, ported from the
 * omo-senpi `prepareMemoryEngineSession`: runtime dirs → repo → writer lock →
 * author, then first-run init (seed commit + hooks) and one-per-process
 * legacy-frontmatter normalization. The git hooks are installed without a
 * checker because the V2 plugin ships no supervisor binary for them to call.
 */
export async function prepareV2MemoryEngineSession(
  identity: string,
  identityPaths: MemoryIdentityPaths,
  options: MemoryEngineSessionOptions = {},
): Promise<MemoryEngineSession> {
  await ensureIdentityRuntimeDirs(identityPaths)
  const repo = new GitMemoryRepo({ dir: identityPaths.repo, agentId: identity })
  const lock = createMemoryWriterLock(identity, identityPaths, options)
  const author: GitCommitAuthor = { agentId: identity, authorName: identity }
  let created = false
  if (!existsSync(join(identityPaths.repo, ".git"))) {
    created = await lock("memory-write", async () => {
      if (existsSync(join(identityPaths.repo, ".git"))) return false
      await repo.init({
        seedFiles: buildDefaultSeedFiles(),
        installHooks: (dir) => {
          installHooks(dir, {})
        },
      })
      return true
    })
  }
  const createdField = created ? ({ created: true } as const) : {}
  if (normalizedRepos.has(identityPaths.repo)) return { repo, lock, author, ...createdField }
  if (!(await frontmatterNormalizationPending(repo))) {
    normalizedRepos.add(identityPaths.repo)
    return { repo, lock, author, ...createdField }
  }
  try {
    const normalization = await lock("memory-write", async () => normalizeMemoryFrontmatter(repo, author))
    normalizedRepos.add(identityPaths.repo)
    return { repo, lock, author, normalization, ...createdField }
  } catch (error) {
    // Another writer owns the repository right now; the next preparation in this process retries the repair.
    if (error instanceof LockContentionError) return { repo, lock, author, ...createdField }
    throw error
  }
}

function createMemoryWriterLock(
  identity: string,
  identityPaths: MemoryIdentityPaths,
  options: MemoryEngineSessionOptions,
): MemoryToolLock {
  return async (domain, operation) => {
    if (domain !== "memory-write") throw new Error(`unsupported lock domain '${domain}'`)
    const record = await createLockRecord(`memory tool (${identity})`)
    return withLock(memoryWriterLockPath(identityPaths.locks), record, operation, {
      waitTimeoutMs: options.lockWaitTimeoutMs ?? 5_000,
    })
  }
}

/**
 * First-write seam: runtime dirs (including the locks directory) must exist before the writer
 * lock publishes into them; reads never create identity storage.
 */
export async function ensureIdentityRuntimeDirs(paths: MemoryIdentityPaths): Promise<void> {
  await Promise.all(
    [
      paths.locks,
      paths.transcripts,
      paths.reflection,
      paths.reflectionSessions,
      paths.worktrees,
      paths.viewers,
      paths.pushQueue,
      paths.factsQueue,
      paths.facts,
      paths.notices,
    ].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
  )
}
