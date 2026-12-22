/**
 * Parser for the `!model` and `!reasoning` flags users can put at the start of
 * a bot request (a Slack message or a GitHub `@mention` comment). Parsing is
 * shared so every integration accepts the same grammar; each integration
 * decides how the parsed values are validated and applied.
 */

/** `ask` answers read-only; set on the request that starts a thread. */
type InlinePromptMode = "ask";

export interface InlinePromptOptions {
  model?: string;
  reasoningEffort?: string;
  /** Only set when the caller opted in with `allowModeFlags`. */
  mode?: InlinePromptMode;
}

export const EMPTY_INLINE_PROMPT_OPTIONS: InlinePromptOptions = {};

export type ParseInlinePromptFlagsResult =
  { ok: true; text: string; options: InlinePromptOptions } | { ok: false; error: string };

const VALUE_FLAG_NAMES = ["model", "reasoning"] as const;
type FlagName = (typeof VALUE_FLAG_NAMES)[number];
const MODE_FLAG_NAMES = ["ask"] as const;

/** Read the valueless `!ask` flag at the start of `text`. */
function readModeFlag(text: string): { mode: InlinePromptMode; length: number } | null {
  for (const mode of MODE_FLAG_NAMES) {
    const flag = `!${mode}`;
    if (text.startsWith(flag) && (text.length === flag.length || /\s/.test(text[flag.length]))) {
      return { mode, length: flag.length };
    }
  }
  return null;
}

function readFlag(text: string): { name: FlagName; value: string; length: number } | null {
  for (const name of VALUE_FLAG_NAMES) {
    const colonPrefix = `!${name}:`;
    if (text.startsWith(colonPrefix)) {
      const value = text.slice(colonPrefix.length).match(/^\S*/)?.[0] ?? "";
      return { name, value, length: colonPrefix.length + value.length };
    }

    const spacePrefix = `!${name}`;
    if (text === spacePrefix || text.startsWith(`${spacePrefix} `)) {
      const afterName = text.slice(spacePrefix.length);
      const whitespaceLength = afterName.match(/^\s*/)?.[0].length ?? 0;
      const value = afterName.slice(whitespaceLength).match(/^\S*/)?.[0] ?? "";
      return {
        name,
        value,
        length: spacePrefix.length + whitespaceLength + value.length,
      };
    }
  }
  return null;
}

/**
 * Parse a contiguous prefix of model and reasoning flags. With
 * `allowModeFlags`, the valueless `!ask` flag is accepted too;
 * integrations that do not support them leave the text untouched.
 */
export function parseInlinePromptFlags(
  text: string,
  { allowModeFlags = false }: { allowModeFlags?: boolean } = {}
): ParseInlinePromptFlagsResult {
  let remaining = text.trimStart();
  const options: InlinePromptOptions = {};

  while (remaining) {
    const modeFlag = allowModeFlags ? readModeFlag(remaining) : null;
    if (modeFlag) {
      if (options.mode) {
        return { ok: false, error: `The !${modeFlag.mode} flag can only be specified once.` };
      }
      options.mode = modeFlag.mode;
      remaining = remaining.slice(modeFlag.length).trimStart();
      continue;
    }
    const flag = readFlag(remaining);
    if (!flag) break;
    if (!flag.value || flag.value.startsWith("!")) {
      return { ok: false, error: `The !${flag.name} flag requires a value.` };
    }

    const field = flag.name === "model" ? "model" : "reasoningEffort";
    if (options[field]) {
      return { ok: false, error: `The !${flag.name} flag can only be specified once.` };
    }
    options[field] = flag.value;
    remaining = remaining.slice(flag.length).trimStart();
  }

  return { ok: true, text: remaining.trim(), options };
}

export function hasInlinePromptOptions(options: InlinePromptOptions): boolean {
  return options.model !== undefined || options.reasoningEffort !== undefined;
}
