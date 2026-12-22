import { describe, expect, it } from "vitest";
import { hasInlinePromptOptions, parseInlinePromptFlags } from "./inline-prompt-flags";

describe("parseInlinePromptFlags", () => {
  it("parses model and reasoning flags in either supported form", () => {
    expect(
      parseInlinePromptFlags(
        "!model openai/gpt-5.6-sol !reasoning:high investigate the failing test"
      )
    ).toEqual({
      ok: true,
      text: "investigate the failing test",
      options: { model: "openai/gpt-5.6-sol", reasoningEffort: "high" },
    });
    expect(parseInlinePromptFlags("!reasoning low !model:claude-sonnet-4-6 fix it")).toEqual({
      ok: true,
      text: "fix it",
      options: { model: "claude-sonnet-4-6", reasoningEffort: "low" },
    });
  });

  it("keeps ':' and '.' inside Bedrock model ids in both flag forms", () => {
    const id = "amazon-bedrock/global.amazon.nova-2-lite-v1:0";
    expect(parseInlinePromptFlags(`!model:${id} !reasoning:none fix it`)).toEqual({
      ok: true,
      text: "fix it",
      options: { model: id, reasoningEffort: "none" },
    });
    expect(parseInlinePromptFlags(`!model ${id} fix it`)).toEqual({
      ok: true,
      text: "fix it",
      options: { model: id },
    });
  });

  it("only treats a contiguous leading prefix as flags", () => {
    expect(parseInlinePromptFlags("fix docs mentioning !model openai/gpt-5.6-sol")).toEqual({
      ok: true,
      text: "fix docs mentioning !model openai/gpt-5.6-sol",
      options: {},
    });
    expect(parseInlinePromptFlags("!unknown !model openai/gpt-5.6-sol fix it")).toEqual({
      ok: true,
      text: "!unknown !model openai/gpt-5.6-sol fix it",
      options: {},
    });
  });

  it("rejects missing and duplicate values", () => {
    expect(parseInlinePromptFlags("!model")).toEqual({
      ok: false,
      error: "The !model flag requires a value.",
    });
    expect(parseInlinePromptFlags("!reasoning high !reasoning low fix it")).toEqual({
      ok: false,
      error: "The !reasoning flag can only be specified once.",
    });
  });

  it("leaves !ask in the text unless mode flags are allowed", () => {
    expect(parseInlinePromptFlags("!ask what does this do")).toEqual({
      ok: true,
      text: "!ask what does this do",
      options: {},
    });
  });

  describe("mode flags", () => {
    const allow = { allowModeFlags: true };

    it("parses !ask alongside value flags in any order", () => {
      expect(
        parseInlinePromptFlags("!ask !model gpt-5.6-sol where is auth handled?", allow)
      ).toEqual({
        ok: true,
        text: "where is auth handled?",
        options: { mode: "ask", model: "gpt-5.6-sol" },
      });
      expect(parseInlinePromptFlags("!reasoning low !ask why?", allow)).toEqual({
        ok: true,
        text: "why?",
        options: { mode: "ask", reasoningEffort: "low" },
      });
    });

    it("parses a bare !ask", () => {
      expect(parseInlinePromptFlags("!ask", allow)).toEqual({
        ok: true,
        text: "",
        options: { mode: "ask" },
      });
    });

    it("does not treat longer words as mode flags", () => {
      expect(parseInlinePromptFlags("!asking about it", allow)).toEqual({
        ok: true,
        text: "!asking about it",
        options: {},
      });
    });

    it("rejects a repeated !ask", () => {
      expect(parseInlinePromptFlags("!ask !ask hi", allow)).toEqual({
        ok: false,
        error: "The !ask flag can only be specified once.",
      });
    });

    it("does not count !ask as a model override", () => {
      expect(hasInlinePromptOptions({ mode: "ask" })).toBe(false);
    });
  });
});
