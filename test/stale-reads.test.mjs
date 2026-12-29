import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import piTgrep from "../extensions/index.ts";
import { toolCallMayWrite } from "../src/watched-tools.ts";
import { WriteTracker } from "../src/write-tracker.ts";

const execFileP = promisify(execFile);

for (const key of ["PI_TGREP_DISABLED", "PI_TGREP_BASH_POLICY", "PI_TGREP_WATCH_TOOLS", "PI_TGREP_INDEX_PATH", "PI_TGREP_SERVE_ARGS"]) {
  delete process.env[key];
}
process.env.PI_TGREP_AUTO_INSTALL = "never";
process.env.PI_TGREP_SCOPE = "session";

function makePi() {
  const handlers = {};
  return {
    handlers,
    tools: [],
    on(name, handler) {
      (handlers[name] ??= []).push(handler);
    },
    registerTool(tool) {
      this.tools.push(tool);
    },
    getAllTools() {
      return [];
    },
    registerCommand() {},
    async exec(command, args, options = {}) {
      try {
        const { stdout, stderr } = await execFileP(command, args, { cwd: options.cwd, timeout: options.timeout });
        return { stdout, stderr, code: 0, killed: false };
      } catch (err) {
        return { stdout: err.stdout ?? "", stderr: err.stderr ?? String(err.message), code: typeof err.code === "number" ? err.code : 1, killed: false };
      }
    },
  };
}

const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-stale-"));
await execFileP("git", ["init", "-q"], { cwd: dir });
await writeFile(path.join(dir, "a.txt"), "version old\n");

const pi = makePi();
piTgrep(pi);
const ctx = { cwd: dir, hasUI: false, ui: { setStatus() {}, notify() {} } };
let seq = 0;

async function emit(name, event) {
  let result;
  for (const handler of pi.handlers[name] ?? []) result = await handler(event, ctx);
  return result;
}

/** Runs `command` the way the bash tool would after the extension rewrote it. */
async function bash(command) {
  const id = `b${++seq}`;
  const input = { command };
  await emit("tool_call", { type: "tool_call", toolCallId: id, toolName: "bash", input });
  let out;
  try {
    out = { stdout: (await execFileP("bash", ["-c", input.command], { cwd: dir })).stdout, code: 0 };
  } catch (err) {
    out = { stdout: err.stdout ?? "", code: err.code };
  }
  await emit("tool_result", { type: "tool_result", toolCallId: id, toolName: "bash", input, content: [{ type: "text", text: out.stdout }], details: undefined, isError: false });
  await emit("tool_execution_end", { type: "tool_execution_end", toolCallId: id, toolName: "bash", result: {}, isError: false });
  return { ...out, command: input.command };
}

/** Writes `a.txt` the way the write tool would. */
async function writeTool(text) {
  const id = `w${++seq}`;
  const input = { path: "a.txt", content: text };
  await emit("tool_call", { type: "tool_call", toolCallId: id, toolName: "write", input });
  await writeFile(path.join(dir, "a.txt"), text);
  await emit("tool_result", { type: "tool_result", toolCallId: id, toolName: "write", input, content: [{ type: "text", text: "ok" }], details: undefined, isError: false });
  await emit("tool_execution_end", { type: "tool_execution_end", toolCallId: id, toolName: "write", result: {}, isError: false });
}

async function grepTool(pattern) {
  const tool = pi.tools.find((t) => t.name === "grep");
  const result = await tool.execute(`g${++seq}`, { pattern }, undefined, undefined, ctx);
  return result.content[0].text;
}

before(async () => {
  await emit("session_start", { type: "session_start" });
  await emit("resources_discover", { type: "resources_discover" });
  assert.ok(pi.tools.some((t) => t.name === "grep"), "grep tool must be registered");
  // Let the server cache the old contents.
  const warm = await bash("grep -rn version .");
  assert.equal(warm.stdout, "./a.txt:1:version old\n");
  assert.match(warm.command, /--index-path/, "a search with no write before it keeps using the index");
  assert.equal(await grepTool("version"), "a.txt:1: version old");
});

after(async () => {
  await emit("session_shutdown", { type: "session_shutdown" });
  await rm(dir, { recursive: true, force: true });
});

test("a recursive search right after a write in the same command sees the new contents", async () => {
  const changed = await bash("printf 'version new\\n' > a.txt && grep -rn version .");
  assert.equal(changed.stdout, "./a.txt:1:version new\n", changed.command);

  const removed = await bash("printf 'nothing\\n' > a.txt && grep -rn version .");
  assert.equal(removed.stdout, "", `stale positive after removing the match: ${removed.command}`);
  assert.equal(removed.code, 1);

  const added = await bash("printf 'version again\\n' > a.txt && grep -rn version .");
  assert.equal(added.stdout, "./a.txt:1:version again\n", added.command);
});

test("a search right after a write tool call sees the new contents", async () => {
  await writeTool("version via write\n");
  const viaBash = await bash("grep -rn version .");
  assert.equal(viaBash.stdout, "./a.txt:1:version via write\n", viaBash.command);

  await writeTool("version via write again\n");
  assert.equal(await grepTool("version"), "a.txt:1: version via write again");

  await writeTool("nothing\n");
  assert.equal(await grepTool("version"), "No matches found");
});

test("a write is considered recent while in flight and for a settle period after it", () => {
  let now = 1_000;
  const tracker = new WriteTracker(() => now);
  assert.equal(tracker.recent(), false);
  tracker.begin("e1");
  now += 60_000;
  assert.equal(tracker.recent(), true, "an unfinished write keeps searches live");
  tracker.end("e1");
  now += WriteTracker.SETTLE_MS - 1;
  assert.equal(tracker.recent(), true);
  now += 1;
  assert.equal(tracker.recent(), false, "the index is trusted again once the watcher had time to catch up");
  tracker.end("never-started");
  assert.equal(tracker.recent(), false, "a result without a matching call is not a write");
});

test("tool calls that may change files are recognized", () => {
  assert.equal(toolCallMayWrite("edit", { path: "a" }), true);
  assert.equal(toolCallMayWrite("write", { path: "a" }), true);
  assert.equal(toolCallMayWrite("bash", { command: "sed -i '' s/a/b/ f" }), true);
  assert.equal(toolCallMayWrite("bash", { command: "grep -rn foo . | head" }), false);
  assert.equal(toolCallMayWrite("ctx_execute", { language: "python", code: "print(1)" }), true);
  assert.equal(toolCallMayWrite("ctx_execute", { language: "shell", code: "git log -1" }), false);
  assert.equal(toolCallMayWrite("mcp__ctx__ctx_batch_execute", { commands: [{ command: "ls" }, { command: "npm test" }] }), true);
  assert.equal(toolCallMayWrite("read", { path: "a" }), false);
});
