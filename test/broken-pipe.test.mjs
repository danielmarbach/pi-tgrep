import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import piTgrep from "../extensions/index.ts";

const execFileP = promisify(execFile);

for (const key of ["PI_TGREP_DISABLED", "PI_TGREP_BASH_POLICY", "PI_TGREP_WATCH_TOOLS", "PI_TGREP_INDEX_PATH"]) delete process.env[key];
process.env.PI_TGREP_AUTO_INSTALL = "never";

const handlers = {};
piTgrep({
  on(name, handler) {
    (handlers[name] ??= []).push(handler);
  },
  registerTool() {},
  registerCommand() {},
  async exec() {
    return { stdout: "", stderr: "", code: 1, killed: false };
  },
});

const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-pipe-"));
await execFileP("git", ["init", "-q"], { cwd: dir });
// Far more than a pipe buffer, so the search is still writing when head exits.
await writeFile(path.join(dir, "a.txt"), "Tests\n".repeat(50_000));
await execFileP("tgrep", ["index", "."], { cwd: dir });
after(() => rm(dir, { recursive: true, force: true }));

const ctx = { cwd: dir, ui: { notify() {} } };
let seq = 0;

/** Combined output and status, as the bash tool sees them. */
function runShell(command) {
  const r = spawnSync("bash", ["-c", `{ ${command}; } 2>&1`], { cwd: dir, encoding: "utf8" });
  return { text: r.stdout, code: r.status };
}

/** Runs `command` through the extension's hooks, returning what the model would see. */
async function viaExtension(command) {
  const id = `p${++seq}`;
  const input = { command };
  for (const h of handlers.tool_call) await h({ type: "tool_call", toolCallId: id, toolName: "bash", input }, ctx);
  assert.match(input.command, /tgrep search/, "the grep must be translated");
  const run = runShell(input.command);
  let content = [{ type: "text", text: run.text }];
  for (const h of handlers.tool_result) {
    const patch = await h({ type: "tool_result", toolCallId: id, toolName: "bash", input, content, details: undefined, isError: run.code !== 0 }, ctx);
    if (patch?.content) content = patch.content;
  }
  return { text: content.map((c) => c.text).join(""), code: run.code, command: input.command };
}

test("a search piped into head shows what grep shows", async () => {
  const command = "grep Tests a.txt | head -1";
  const native = runShell(command);
  const translated = await viaExtension(command);
  assert.deepEqual({ text: translated.text, code: translated.code }, native, translated.command);
});

test("under pipefail a search cut short by head fails quietly, like grep", async () => {
  const command = "set -o pipefail; grep Tests a.txt | head -1";
  const native = runShell(command);
  const translated = await viaExtension(command);
  // A failed rewrite also gets the [pi-tgrep] note naming the command that ran.
  assert.equal(translated.text.replace(/\[pi-tgrep\] ran .*$/, ""), native.text, translated.command);
  assert.notEqual(native.code, 0, "grep is killed by SIGPIPE");
  assert.notEqual(translated.code, 0, "a search cut short must not turn into success");
});

test("with a server, the closed pipe is not reported as the server failing", async () => {
  const server = spawn("tgrep", ["serve", "."], { cwd: dir, stdio: "ignore" });
  try {
    for (let i = 0; i < 50 && !/Indexing:\s*complete/.test(spawnSync("tgrep", ["status", "."], { cwd: dir, encoding: "utf8" }).stdout); i++) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const command = "grep -r Tests . | head -1";
    const native = runShell(command);
    const translated = await viaExtension(command);
    assert.deepEqual({ text: translated.text, code: translated.code }, native, translated.command);
  } finally {
    server.kill();
  }
});

test("other tgrep errors stay visible", async () => {
  const id = `p${++seq}`;
  const input = { command: "grep -rn x missing-dir | head -1" };
  for (const h of handlers.tool_call) await h({ type: "tool_call", toolCallId: id, toolName: "bash", input }, ctx);
  const text = [
    "Server unavailable or incompatible (connection refused), falling back to local index",
    "Server unavailable or incompatible (Broken pipe (os error 32)), falling back to local index",
    "tgrep: Not a directory (os error 20)",
    "tgrep: Broken pipe (os error 32)",
    "",
  ].join("\n");
  let content = [{ type: "text", text }];
  for (const h of handlers.tool_result) {
    const patch = await h({ type: "tool_result", toolCallId: id, toolName: "bash", input, content, details: undefined, isError: false }, ctx);
    if (patch?.content) content = patch.content;
  }
  assert.equal(
    content.map((c) => c.text).join(""),
    "Server unavailable or incompatible (connection refused), falling back to local index\ntgrep: Not a directory (os error 20)\n",
  );
});
