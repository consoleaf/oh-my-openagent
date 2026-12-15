import {
  GitCommandError,
  type GitMemoryRepo,
  type ProjectedChanges,
  compileMemoryBlockAtRevision,
  isEmptyProjectedChanges,
  projectedChangesBetween,
} from "@oh-my-opencode/memory-core"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/**
 * The projection pin keeps one session's injected memory bytes stable: the first system-context request pins the
 * repo revision, and every later request for that session compiles at the pinned revision (with the pin's `asOfMs`
 * so an `expires` mid-session cannot flip the bytes). Mirrors the senpi projection pin
 * (packages/omo-senpi/src/components/memory/projection-pin.ts, `ProjectionPinRecord`), persisted per session.
 */
export interface V2ProjectionPinRecord {
  readonly version: 1
  readonly sessionId: string
  readonly revision: string | null
  /** Repo head already announced to this session through a `<memory_notice>` line. */
  readonly noticedThrough: string | null
  readonly pinnedAtMs: number
}

export interface MemoryProjectionOptions {
  readonly repo: GitMemoryRepo
  readonly agentId: string
  readonly pinsDirectory: string
}

/** Duplicated from packages/omo-senpi/src/components/memory/projection-pin.ts `renderProjectedChangesLine` (senpi-private module); documented per the packages/AGENTS.md duplication rule. */
const MEMORY_CHANGES_METADATA_TOKEN = "Memory changed after this session's prompt was pinned to"
const MAX_LISTED_PATHS = 20

/** One session-volatile notice line for a foreign (non-own-session) projected change after the pin. */
function renderProjectedChangesLine(changes: ProjectedChanges, pinnedRevision: string | null): string {
  const groups = [
    ["added", changes.added],
    ["updated", changes.updated],
    ["removed", changes.removed],
  ] as const
  let budget = MAX_LISTED_PATHS
  const parts: string[] = []
  for (const [verb, paths] of groups) {
    if (paths.length === 0) continue
    const shown = paths.slice(0, Math.max(0, budget))
    budget -= shown.length
    const hidden = paths.length - shown.length
    const listed = [...shown, ...(hidden > 0 ? [`${hidden} more`] : [])]
    parts.push(`${verb} ${listed.join(", ")}`)
  }
  const pin = pinnedRevision === null ? "an empty memory repo" : pinnedRevision.slice(0, 7)
  return `- ${MEMORY_CHANGES_METADATA_TOKEN} ${pin}: ${parts.join("; ")}. The prompt keeps the pinned copy; read a file when it matters now.`
}

export class MemoryProjection {
  private readonly repo: GitMemoryRepo
  private readonly agentId: string
  private readonly pinsDirectory: string
  private readonly blockCache = new Map<string, string>()

  constructor(options: MemoryProjectionOptions) {
    this.repo = options.repo
    this.agentId = options.agentId
    this.pinsDirectory = options.pinsDirectory
  }

  /**
   * The system text to append for a session's agent-loop request: the compiled memory block at the pinned revision
   * plus, when memory moved after the pin (and not from this session), a `<memory_notice>` section. Returns
   * `undefined` when nothing should be injected; every failure is fail-open.
   */
  async systemTextForSession(sessionId: string): Promise<string | undefined> {
    try {
      let pin = await this.pinFor(sessionId)
      if (pin.revision === null) {
        // An empty repo has no bytes to keep stable: adopt the first head when one appears, wholesale and without a notice.
        const head = await this.repo.head()
        if (head === null) return undefined
        pin = this.savePin({ ...pin, revision: head, noticedThrough: head, pinnedAtMs: Date.now() })
      }
      const resolved = await this.blockAtRevision(pin)
      if (resolved === undefined) return undefined
      const notice = await this.driftNotice(sessionId, resolved.pin)
      if (notice === undefined) return resolved.block
      return `${resolved.block}\n\n<memory_notice>\n${notice}\n</memory_notice>`
    } catch {
      return undefined
    }
  }

  /**
   * Compaction re-pin: after a compaction rebuilds the context, the session takes the freshest memory instead of
   * the bytes it started with. Senpi detects compaction from branch entries (`compactionId` in the pin record);
   * OpenCode V2 exposes a compaction hook, so the trigger is host-native and the record keeps no marker. The pin
   * file is the durable "this session uses memory" marker: the compaction may fire in a process that never saw
   * this session's prompts, so the in-memory binding registry cannot gate here.
   */
  async repin(sessionId: string): Promise<void> {
    try {
      const existing = this.loadPin(sessionId)
      if (existing === undefined) return
      const head = await this.repo.head()
      // Unchanged head keeps the original pinnedAtMs so the bytes stay byte-identical (an `expires` flip mid-session must not ride on a compaction).
      if (head === null || head === existing.revision) return
      this.savePin({ ...existing, revision: head, noticedThrough: head, pinnedAtMs: Date.now() })
    } catch {
      // Fail-open: a failed re-pin keeps the session on its previously pinned bytes.
    }
  }

  private async pinFor(sessionId: string): Promise<V2ProjectionPinRecord> {
    const existing = this.loadPin(sessionId)
    if (existing !== undefined) return existing
    const head = await this.repo.head()
    const pin: V2ProjectionPinRecord = {
      version: 1,
      sessionId,
      revision: head,
      noticedThrough: head,
      pinnedAtMs: Date.now(),
    }
    this.savePin(pin)
    return pin
  }

  /** The compiled block for a pinned revision, plus the pin actually in effect (a re-pin replaces the caller's). */
  private async blockAtRevision(
    pin: V2ProjectionPinRecord,
  ): Promise<{ block: string; pin: V2ProjectionPinRecord } | undefined> {
    if (pin.revision === null) return undefined
    const cached = this.blockCache.get(pin.revision)
    if (cached !== undefined) return { block: cached, pin }
    try {
      const block = await compileMemoryBlockAtRevision(
        this.repo,
        pin.revision,
        { agentId: this.agentId },
        pin.pinnedAtMs,
      )
      if (block.length === 0) return undefined
      this.blockCache.set(pin.revision, block)
      return { block, pin }
    } catch (error) {
      if (!(error instanceof GitCommandError)) return undefined
      // The pinned revision is gone (repo re-initialized or history rewritten): re-pin at the current head.
      const head = await this.repo.head()
      if (head === null) {
        this.savePin({ ...pin, revision: null, noticedThrough: null })
        return undefined
      }
      const repin = this.savePin({ ...pin, revision: head, noticedThrough: head, pinnedAtMs: Date.now() })
      const block = await compileMemoryBlockAtRevision(this.repo, head, { agentId: this.agentId }, repin.pinnedAtMs)
      if (block.length === 0) return undefined
      this.blockCache.set(head, block)
      return { block, pin: repin }
    }
  }

  private async driftNotice(sessionId: string, pin: V2ProjectionPinRecord): Promise<string | undefined> {
    const head = await this.repo.head()
    if (head === null || head === pin.noticedThrough) return undefined
    const changes = await projectedChangesBetween(this.repo, pin.noticedThrough, head, {
      excludeSessionId: sessionId,
    })
    if (isEmptyProjectedChanges(changes)) {
      this.savePin({ ...pin, noticedThrough: head })
      return undefined
    }
    this.savePin({ ...pin, noticedThrough: head })
    return renderProjectedChangesLine(changes, pin.revision)
  }

  private pinPath(sessionId: string): string {
    return join(this.pinsDirectory, `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`)
  }

  private loadPin(sessionId: string): V2ProjectionPinRecord | undefined {
    try {
      const raw = readFileSync(this.pinPath(sessionId), "utf8")
      const parsed = JSON.parse(raw) as V2ProjectionPinRecord
      if (parsed.version !== 1 || typeof parsed.sessionId !== "string") return undefined
      return parsed
    } catch {
      return undefined
    }
  }

  private savePin(pin: V2ProjectionPinRecord): V2ProjectionPinRecord {
    try {
      mkdirSync(this.pinsDirectory, { recursive: true })
      const path = this.pinPath(pin.sessionId)
      const temporary = `${path}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify(pin, null, 2)}\n`)
      renameSync(temporary, path)
    } catch {
      // A pin that fails to persist still serves this process; the next one re-pins at its own head.
    }
    return pin
  }
}

export function projectionPinsDirectory(runtimeDirectory: string): string {
  return join(runtimeDirectory, "projection-pins")
}
