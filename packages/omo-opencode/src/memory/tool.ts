import {
  MemoryStaleReadError,
  MemoryToolError,
  runMemoryTool,
  resolveClaimReceipt,
  USER_QUOTE_RULE,
  type ClaimReceipt,
  type ConsentExchange,
  type MemoryIdentity,
  type MemoryIdentityPaths,
} from "@oh-my-opencode/memory-core"
import { z } from "zod"
import type { MemoryEngineSession } from "./store"

/** Structural shape of an @opencode/plugin registration handle ({@link dispose} is the only member). */
export interface Registration {
  dispose(): Promise<void>
}

export const MEMORY_TOOL_NAME = "memory"

export const MEMORY_TOOL_DESCRIPTION = [
  "A convenience tool for memories stored in the omo memory repo that automatically commits changes.",
  "",
  "Supported operations: create, str_replace, insert, delete, rename, update_description, and apply_patch.",
  "apply_patch accepts Codex-style multi-file or multi-hunk patches through the input field.",
  "",
  "Memory files are markdown documents with YAML frontmatter. Paths must remain inside the memory repo.",
  "Time-boxed content: its own system/ file with frontmatter expires: <UTC date or ISO instant with Z/offset>, written via apply_patch; it stops being projected then.",
  "read_only blocks cannot be modified. Commits are authored with the bound omo memory identity; the harness will sync after the turn.",
].join("\n")

const UNBOUND_IDENTITY_MESSAGE =
  "no memory identity bound to this session yet; the binding is re-established on the next user turn, or start a new session if this persists"

const memoryToolInputSchema = z.object({
  command: z
    .enum(["create", "str_replace", "insert", "delete", "rename", "update_description", "apply_patch"])
    .describe("The memory operation to perform."),
  reason: z.string().describe("Git commit message recorded for this memory change."),
  file_path: z
    .string()
    .optional()
    .describe(
      "Target memory file: relative to the memory repo, or absolute inside it. Required by create, str_replace, insert, delete, and update_description.",
    ),
  old_path: z.string().optional().describe("Current path of the memory file. Required by rename."),
  new_path: z.string().optional().describe("Destination path of the memory file. Required by rename."),
  old_string: z.string().optional().describe("Exact text to replace. Required by str_replace."),
  new_string: z.string().optional().describe("Replacement text. Required by str_replace."),
  insert_line: z
    .number()
    .optional()
    .describe("1-based line number at which to insert text. Required by insert."),
  insert_text: z.string().optional().describe("Text to insert. Required by insert."),
  description: z
    .string()
    .optional()
    .describe("Frontmatter description of the memory block. Required by create and update_description."),
  file_text: z.string().optional().describe("Initial body text for create."),
  input: z.string().optional().describe("Codex-style patch text for apply_patch."),
  source: z
    .enum(["user", "agent", "inferred"])
    .optional()
    .describe(
      "Who the saved content came from: user (the user said it), agent (your own suggestion or statement), inferred (your conclusion). Omitted means inferred. Saved as the note's provenance receipt.",
    ),
  user_quote: z.string().optional().describe(USER_QUOTE_RULE),
})

export type MemoryToolInput = z.infer<typeof memoryToolInputSchema>

/**
 * One user or assistant turn of the OpenCode V2 session context list, in the shape
 * `ctx.session.context()` returns it. Structural on purpose: only the fields the
 * consent-exchange port consumes.
 */
export interface V2SessionTurnSource {
  readonly type?: string
  readonly text?: string
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string; readonly id?: string }>
}

/** Structural subset of the OpenCode V2 tool execute context the memory tool consumes. */
export interface V2ToolExecuteContext {
  readonly sessionID: string
  readonly id: string
  readonly agent: string
  readonly messageID: string
  readonly signal: AbortSignal
}

export interface InjectedMemoryToolProvenance {
  readonly sessionId: string
  readonly userTurns: number
  readonly identityId: string
  readonly repoPath: string
  readonly toolCallId?: string
  readonly claim: ClaimReceipt
}

type ConversationMessage =
  | { readonly role: "user"; readonly text: string }
  | { readonly role: "assistant"; readonly text: string; readonly toolCallIds: readonly string[] }

/**
 * The one exchange a memory write may cite as consent (lead ruling on #10498), ported from the
 * omo-senpi `pendingConsentExchange`: the newest user message on the session's message list, and
 * only when the message right before it is the assistant's proposal. The assistant message that is
 * making this very tool call is ignored; any other assistant message after the user's reply means
 * the agent has moved on to a new proposal, so there is no consent for it and the user confirms
 * explicitly.
 */
export function consentExchanges(messages: readonly V2SessionTurnSource[], toolCallId: string): ConsentExchange[] {
  const turns = messages.flatMap(conversationMessage)
  const last = turns.at(-1)
  const turn = last?.role === "assistant" && last.toolCallIds.includes(toolCallId) ? turns.slice(0, -1) : turns
  const reply = turn.at(-1)
  const proposal = turn.at(-2)
  if (reply?.role !== "user" || proposal?.role !== "assistant" || proposal.text.trim().length === 0) return []
  return [{ proposal: proposal.text, reply: reply.text }]
}

function conversationMessage(message: V2SessionTurnSource): ConversationMessage[] {
  // An image-only user message carries files with no meaningful text: it is still a user turn, not
  // consent, and it breaks adjacency (the empty text never matches a consent phrase).
  if (message.type === "user") return [{ role: "user", text: message.text ?? "" }]
  if (message.type !== "assistant") return []
  const content = message.content ?? []
  return [
    {
      role: "assistant",
      text: content
        .filter((part) => part.type === "text" && typeof part.text === "string")
        .map((part) => part.text ?? "")
        .join("\n"),
      toolCallIds: content.flatMap((part) => (part.type === "tool" && typeof part.id === "string" ? [part.id] : [])),
    },
  ]
}

/** Count of user messages on the session list; the provenance receipt's userTurns field. */
export function countUserTurns(messages: readonly V2SessionTurnSource[]): number {
  return messages.filter((message) => message.type === "user").length
}

/**
 * Duplicated from packages/omo-senpi/src/components/memory/memory-tool-provenance.ts (senpi-private
 * module; documented per the packages/AGENTS.md duplication rule). In the V2 plugin there is no
 * host-side tool-call bridge to inject provenance into the tool params, so the wrapper builds it
 * inside execute from harness facts: the identity and repo path come from plugin state, the session
 * id and tool call id from the execute context, and the claim is resolved against the session's own
 * message list — model-supplied `source`/`user_quote` inputs only ever reach the resolver, never the
 * identity keys, so neither the identity fields nor the claim receipt can be forged from tool
 * arguments.
 */
export function buildMemoryProvenance(input: {
  readonly sessionId: string
  readonly userTurns: number
  readonly identity: MemoryIdentity
  readonly identityPaths: MemoryIdentityPaths
  readonly toolCallId: string
  readonly source: unknown
  readonly userQuote: unknown
  readonly messages: readonly V2SessionTurnSource[]
}): InjectedMemoryToolProvenance {
  return {
    sessionId: input.sessionId,
    userTurns: input.userTurns,
    identityId: input.identity.id,
    repoPath: input.identityPaths.repo,
    ...(input.toolCallId.length > 0 ? { toolCallId: input.toolCallId } : {}),
    claim: resolveClaimReceipt(
      { source: input.source, userQuote: input.userQuote },
      consentExchanges(input.messages, input.toolCallId),
    ),
  }
}

export interface MemoryToolRegistration {
  readonly identity: MemoryIdentity
  readonly bindings: { get(sessionId: string): unknown }
  readonly identityPaths: MemoryIdentityPaths
  readonly engine: Promise<MemoryEngineSession>
}

/** Session domain subset the tool needs at execute time; structural so tests can fake it. */
export interface MemoryToolSessionContextApi {
  context(input: { readonly sessionID: string }): Promise<readonly V2SessionTurnSource[]>
}

export interface MemoryToolHost {
  readonly tool: {
    transform(update: (editor: V2ToolEditor) => void): Promise<Registration>
  }
  readonly session: MemoryToolSessionContextApi
}

/** Structural subset of the @opencode/plugin ToolEditor the memory tool registers through. */
export interface V2ToolEditor {
  add(tool: {
    readonly name: string
    readonly description: string
    readonly input: typeof memoryToolInputSchema
    readonly execute: (input: MemoryToolInput, context: V2ToolExecuteContext) => Promise<{ readonly content: string }>
  }): void
}

/**
 * Registers the `memory` tool on the OpenCode V2 tool editor over the memory-core engine
 * (`runMemoryTool`): every write acquires the cross-process memory-write lock, applies one
 * operation, and commits only the affected paths. Model-supplied provenance never enters the params
 * — the zod schema strips the key and the wrapper sets the field itself from harness facts.
 */
export async function registerMemoryTool(host: MemoryToolHost, registration: MemoryToolRegistration): Promise<Registration> {
  return host.tool.transform((editor) => {
    editor.add({
      name: MEMORY_TOOL_NAME,
      description: MEMORY_TOOL_DESCRIPTION,
      input: memoryToolInputSchema,
      execute: async (input, context) => {
        if (registration.bindings.get(context.sessionID) === undefined) {
          throw new Error(`${MEMORY_TOOL_NAME}: ${UNBOUND_IDENTITY_MESSAGE}`)
        }
        const session = await registration.engine
        const messages = await host.session
          .context({ sessionID: context.sessionID })
          .catch(() => [] as readonly V2SessionTurnSource[])
        const provenance = buildMemoryProvenance({
          sessionId: context.sessionID,
          userTurns: countUserTurns(messages),
          identity: registration.identity,
          identityPaths: registration.identityPaths,
          toolCallId: context.id,
          source: input.source,
          userQuote: input.user_quote,
          messages,
        })
        try {
          const result = await runMemoryTool({
            repo: session.repo,
            lock: session.lock,
            params: { ...input, author: session.author, provenance },
          })
          return { content: result.message }
        } catch (error) {
          if (error instanceof MemoryStaleReadError || error instanceof MemoryToolError) {
            throw new Error(error.message)
          }
          throw error
        }
      },
    })
  })
}
