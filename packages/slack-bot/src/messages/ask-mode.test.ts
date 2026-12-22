import { describe, expect, it } from "vitest";
import { ASK_MODE_INSTRUCTION, maybeAskModeInstruction } from "./ask-mode";

describe("maybeAskModeInstruction", () => {
  it("follows the user's content with the read-only instruction", () => {
    const content = maybeAskModeInstruction(true, "[Ann]: where is auth handled?");
    expect(content.startsWith("[Ann]: where is auth handled?")).toBe(true);
    expect(content.endsWith(ASK_MODE_INSTRUCTION)).toBe(true);
    expect(ASK_MODE_INSTRUCTION).toMatch(
      /do not edit files, create branches, or open pull requests/i
    );
  });

  it("passes content through unchanged outside ask mode", () => {
    expect(maybeAskModeInstruction(false, "fix it")).toBe("fix it");
  });
});
