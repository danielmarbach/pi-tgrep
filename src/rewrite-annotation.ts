interface TextLike {
  type: string;
  text?: string;
}

const MAX_COMMAND_LEN = 200;

function truncateCommand(command: string): string {
  if (command.length <= MAX_COMMAND_LEN) return command;
  return `${command.slice(0, MAX_COMMAND_LEN - 1)}…`;
}

// The bash tool renders a run with no stdout/stderr as the literal string "(no output)",
// so that (not just "") is what a silently-failed rewrite looks like to the model.
export function isEmptyBashOutput(content: readonly TextLike[]): boolean {
  const text = content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("")
    .trim();
  return text === "" || text === "(no output)";
}

export function buildRewriteNote(command: string, original: string): string {
  return `[pi-tgrep] ran \`${truncateCommand(command)}\` in place of \`${truncateCommand(original)}\``;
}

// tgrep reports a reader that closed early (`| head`) as an error, and with a server as the server
// failing, where grep just stops quietly (microsoft/tgrep#242). Rust keeps this text English.
const BROKEN_PIPE_LINE =
  /^(?:tgrep: Broken pipe \(os error 32\)|Server unavailable or incompatible \(Broken pipe \(os error 32\)\), falling back to local index)\r?\n?/gm;

/** The content without tgrep's broken-pipe diagnostics, or the same array if there were none. */
export function withoutBrokenPipe<T extends TextLike>(content: T[]): T[] {
  if (!content.some((c) => c.type === "text" && c.text?.match(BROKEN_PIPE_LINE))) return content;
  return content.map((c) => (c.type === "text" && c.text ? { ...c, text: c.text.replace(BROKEN_PIPE_LINE, "") } : c));
}
