import type { MemoryIdentity } from "@oh-my-opencode/memory-core"

export interface MemorySessionRecord {
  readonly identity: string
  readonly identityRoot: string
  readonly boundAt: number
}

/**
 * In-process registry binding OpenCode session ids to the plugin's memory
 * identity. The V2 plugin loads once per workspace, so the identity is fixed
 * at load time and every session in the server binds to the same identity;
 * the registry keeps the per-session bookkeeping (bound-at, reverse index)
 * the recall and tool surfaces need. The durable record — which identity this
 * session used — is the projection pin file, written once per session.
 */
export class MemoryBindingRegistry {
  private readonly sessions = new Map<string, MemorySessionRecord>()

  constructor(private readonly identity: MemoryIdentity) {}

  bind(sessionId: string): MemorySessionRecord {
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    const record: MemorySessionRecord = {
      identity: this.identity.id,
      identityRoot: this.identity.paths.root,
      boundAt: Date.now(),
    }
    this.sessions.set(sessionId, record)
    return record
  }

  get(sessionId: string): MemorySessionRecord | undefined {
    return this.sessions.get(sessionId)
  }

  release(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  get sessionCount(): number {
    return this.sessions.size
  }
}
