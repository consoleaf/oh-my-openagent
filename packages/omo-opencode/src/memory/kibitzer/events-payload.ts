// From raw OpenCode V2 hook payloads and the session-message snapshot to the fields of one
// KibitzerEvent. Every reader here is tolerant: a malformed payload yields `undefined` and the
// stream records nothing.
//
// Adapted from omo-senpi `components/memory/kibitzer/events-payload` for the V2 hook shapes: the
// prompt hook's `{prompt: {text}}`, tool execute.before/after with `tool`/`id`/`input`/`result`/`error`,
// and `newestAssistant` over OpenCode session messages (text parts of assistant content) instead of
// senpi branch entries. Payloads arrive as `unknown` here on purpose: structural reads keep this
// module free of @opencode imports and of shape drift between SDK minors.

const IDENTIFIER_MAX_CHARS = 64
const UNSERIALIZABLE_INPUT = "[unserializable tool input]"

export function promptText(payload: unknown): string | undefined {
  const text =
    typeof payload === "string"
      ? payload
      : isRecord(payload) && isRecord(payload.prompt) && typeof payload.prompt.text === "string"
        ? payload.prompt.text
        : undefined
  if (text === undefined) return undefined
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

export function toolCallOf(
  payload: unknown,
): { readonly tool: string; readonly callId?: string; readonly input: Record<string, unknown> } | undefined {
  if (!isRecord(payload) || typeof payload.tool !== "string" || !isRecord(payload.input)) return undefined
  const callId = identifier(payload.id)
  return {
    tool: identifier(payload.tool) ?? payload.tool,
    ...(callId === undefined ? {} : { callId }),
    input: payload.input,
  }
}

export function toolResultOf(
  payload: unknown,
): { readonly tool: string; readonly callId?: string; readonly text: string; readonly isError: boolean } | undefined {
  if (!isRecord(payload) || typeof payload.tool !== "string") return undefined
  const callId = identifier(payload.id)
  if (payload.status === "error") {
    return {
      tool: identifier(payload.tool) ?? payload.tool,
      ...(callId === undefined ? {} : { callId }),
      text: errorText(payload.error),
      isError: true,
    }
  }
  return {
    tool: identifier(payload.tool) ?? payload.tool,
    ...(callId === undefined ? {} : { callId }),
    text: resultText(isRecord(payload.result) ? payload.result.content : undefined),
    isError: false,
  }
}

/** `eval.summary` when present, otherwise the code head; every other tool gets its compact JSON input. */
export function toolArgsText(tool: string, input: Record<string, unknown>): string {
  if (tool === "eval") {
    if (typeof input.summary === "string" && input.summary.trim().length > 0) return input.summary.trim()
    if (typeof input.code === "string") return input.code
  }
  try {
    return JSON.stringify(input) ?? UNSERIALIZABLE_INPUT
  } catch {
    return UNSERIALIZABLE_INPUT
  }
}

function errorText(error: unknown): string {
  if (isRecord(error) && typeof error.message === "string") return error.message
  if (typeof error === "string") return error
  return ""
}

function resultText(content: unknown): string {
  const text = textOf(content).trim()
  if (text.length > 0 || !Array.isArray(content)) return text
  const files = content.filter((block) => isRecord(block) && block.type === "file").length
  return files === 0 ? "" : `[${files} file${files === 1 ? "" : "s"}]`
}

/** Text parts of one OpenCode message content, joined; string content passes through. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .filter((block): block is Record<string, unknown> => isRecord(block) && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
}

export function newestAssistant(
  branch: readonly unknown[],
): { readonly index: number; readonly text: string } | undefined {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]
    if (!isRecord(entry) || entry.type !== "assistant") continue
    return { index, text: textOf(entry.content).trim() }
  }
  return undefined
}

function identifier(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined
  return value.length > IDENTIFIER_MAX_CHARS ? value.slice(0, IDENTIFIER_MAX_CHARS) : value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
