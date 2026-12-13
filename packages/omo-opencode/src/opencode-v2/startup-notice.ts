import { NATIVE_EDITION_GUIDE_URL, NATIVE_EDITION_INSTALL_COMMAND } from "../cli/native-edition-hint"

export const OPENCODE_V2_NOTICE_TITLE = "Oh My OpenAgent on OpenCode 2"

export const OPENCODE_V2_NOTICE_MESSAGE = [
  "OmO Ultimate runs on OpenCode 2: the agent roster, tools, hooks and the memory system register through the V2 plugin entry.",
  `OmO Native remains the standalone edition with the full TUI: run ${NATIVE_EDITION_INSTALL_COMMAND}, then omo.`,
  `Guide: ${NATIVE_EDITION_GUIDE_URL}`,
].join("\n")

export const OPENCODE_V2_NOTICE_DURATION_MS = 15_000
