/**
 * Ask mode (`!ask`): a quick, read-only answer. The instruction follows the
 * user's content, so the prompt's first line (the session's fallback title)
 * stays the user's own. It is added to every prompt sent in an ask-mode thread.
 */
export const ASK_MODE_INSTRUCTION =
  "Answer the question above from the repository, its docs and the tools available to you. " +
  "Do not edit files, create branches, or open pull requests. " +
  "Reply concisely and lead with the answer.";

export function maybeAskModeInstruction(askMode: boolean, content: string): string {
  return askMode ? `${content}\n\n${ASK_MODE_INSTRUCTION}` : content;
}
