import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig, resolveIndexPath } from "../src/config.ts";
import { buildTgrepArgs, createGrepToolOverride } from "../src/grep-tool.ts";
import { ServerManager } from "../src/server-manager.ts";
import { pidAlive, resetBinaryCache, status } from "../src/tgrep-client.ts";
import piTgrep from "../extensions/index.ts";

const execFileP = promisify(execFile);
const FIXTURE = path.resolve(import.meta.dirname, "fixtures/repo");

const ENV_KEYS = [
  "PI_TGREP_DISABLED",
  "PI_TGREP_AUTO_INSTALL",
  "PI_TGREP_BASH_POLICY",
  "PI_TGREP_SERVE_ARGS",
  "PI_TGREP_INDEX_PATH",
  "PI_TGREP_SCOPE",
  "PI_TGREP_WATCH_TOOLS",
];

function setEnv(overrides) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) process.env[key] = value;
  return saved;
}

function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function makeEvents() {
  const listeners = new Map();
  return {
    on(channel, handler) {
      const list = listeners.get(channel) ?? [];
      list.push(handler);
      listeners.set(channel, list);
      return () => listeners.set(channel, list.filter((entry) => entry !== handler));
    },
    emit(channel, data) {
      for (const handler of listeners.get(channel) ?? []) handler(data);
    },
  };
}

function makeFakePi(commandOverrides = {}) {
  const calls = [];
  const pi = {
    calls,
    handlers: {},
    events: makeEvents(),
    on(event, handler) {
      pi.handlers[event] = handler;
    },
    registerTool(tool) {
      calls.push({ kind: "registerTool", name: tool.name, exposure: tool.exposure });
    },
    registerCommand(name) {
      calls.push({ kind: "registerCommand", name });
    },
    getAllTools() {
      return [];
    },
    async exec(command, args, options = {}) {
      calls.push({ kind: "exec", command, args });
      const override = commandOverrides[command];
      if (override) return typeof override === "function" ? override(args) : override;
      try {
        const { stdout, stderr } = await execFileP(command, args, { cwd: options.cwd, timeout: options.timeout });
        return { stdout, stderr, code: 0, killed: false };
      } catch (err) {
        return {
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? String(err.message),
          code: typeof err.code === "number" ? err.code : 1,
          killed: Boolean(err.killed),
        };
      }
    },
  };
  return pi;
}

function makeUi(calls) {
  return {
    confirm: async (...args) => {
      calls.push({ kind: "confirm", args });
      return true;
    },
    setStatus: (key, value) => calls.push({ kind: "setStatus", key, value }),
    notify: (...args) => calls.push({ kind: "notify", args }),
  };
}

async function makeTempRepo(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  await cp(FIXTURE, dir, { recursive: true });
  await execFileP("git", ["init"], { cwd: dir });
  return dir;
}

async function waitFor(check, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function activate(pi, ctx) {
  await pi.handlers.resources_discover({ type: "resources_discover" }, ctx);
}

test("PI_TGREP_SCOPE=session shutdown stops the spawned server", async () => {
  const saved = setEnv({ PI_TGREP_SCOPE: "session" });
  const dir = await makeTempRepo("pi-tgrep-lifecycle-");
  const pi = makeFakePi();
  let manager;
  try {
    const cfg = loadConfig();
    assert.equal(cfg.scope, "session");
    manager = new ServerManager(pi, cfg);

    const st = await manager.ensureRunning(dir);
    assert.equal(st.kind, "server", `expected server, got ${JSON.stringify(st)}`);
    assert.equal(st.indexingComplete, true);
    assert.ok(st.pid > 0, "status must report the spawned pid");
    assert.ok(pidAlive(st.pid), "spawned server must be alive before shutdown");

    await manager.shutdown();

    assert.ok(!pidAlive(st.pid), "shutdown must kill the spawned server");
    const after = await status(pi, dir);
    assert.equal(after.kind, "index", `expected index-only after shutdown, got ${JSON.stringify(after)}`);
    assert.ok(!existsSync(path.join(dir, ".tgrep", "serve.json")), "stale serve.json must be removed");
  } finally {
    await manager?.shutdown().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("PI_TGREP_AUTO_INSTALL=never stays dormant without prompting", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "never" });
  const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-nogit-"));
  resetBinaryCache();
  const pi = makeFakePi({
    which: () => ({ stdout: "", stderr: "", code: 1, killed: false }),
    brew: () => ({ stdout: "", stderr: "", code: 0, killed: false }),
  });
  const uiCalls = [];
  try {
    piTgrep(pi);
    assert.ok(pi.handlers.session_start, "extension must subscribe to session_start");
    const ctx = { cwd: dir, hasUI: true, ui: makeUi(uiCalls) };
    await pi.handlers.session_start({}, ctx);
    await activate(pi, ctx);

    assert.ok(!pi.calls.some((c) => c.kind === "exec" && c.command === "brew"), "never must not run brew");
    assert.ok(!pi.calls.some((c) => c.kind === "registerTool"), "missing binary + never must stay dormant");
    assert.ok(!uiCalls.some((c) => c.kind === "confirm"), "never must not prompt");
  } finally {
    resetBinaryCache();
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("PI_TGREP_AUTO_INSTALL=always installs via brew without prompting", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "always" });
  const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-nogit-"));
  resetBinaryCache();
  let tgrepInstalled = false;
  const pi = makeFakePi({
    which: () =>
      tgrepInstalled
        ? { stdout: "/opt/homebrew/bin/tgrep\n", stderr: "", code: 0, killed: false }
        : { stdout: "", stderr: "", code: 1, killed: false },
    brew: () => {
      tgrepInstalled = true;
      return { stdout: "", stderr: "", code: 0, killed: false };
    },
  });
  const uiCalls = [];
  try {
    piTgrep(pi);
    const ctx = { cwd: dir, hasUI: true, ui: makeUi(uiCalls) };
    await pi.handlers.session_start({}, ctx);
    await activate(pi, ctx);

    const brewCalls = pi.calls.filter((c) => c.kind === "exec" && c.command === "brew");
    assert.equal(brewCalls.length, 1, "always must attempt exactly one brew install");
    assert.deepEqual(brewCalls[0].args, ["install", "tgrep"]);
    assert.ok(!uiCalls.some((c) => c.kind === "confirm"), "always must bypass the interactive prompt");
    const registered = pi.calls.filter((c) => c.kind === "registerTool");
    assert.equal(registered.length, 1, "grep override must register after install");
    assert.equal(registered[0].name, "grep");
  } finally {
    resetBinaryCache();
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("PI_TGREP_INDEX_PATH override reaches server args and tool args", async () => {
  const work = await mkdtemp(path.join(tmpdir(), "pi-tgrep-indexpath-"));
  const dir = path.join(work, "repo");
  await cp(FIXTURE, dir, { recursive: true });
  await execFileP("git", ["init"], { cwd: dir });
  const customIdx = path.join(work, "custom-index");
  await mkdir(customIdx, { recursive: true });

  const saved = setEnv({ PI_TGREP_INDEX_PATH: customIdx, PI_TGREP_SCOPE: "session" });
  const pi = makeFakePi();
  const manager = new ServerManager(pi, loadConfig());
  try {
    const st = await manager.ensureRunning(dir);
    assert.equal(st.kind, "server", `expected server via custom index dir, got ${JSON.stringify(st)}`);
    assert.equal(st.indexingComplete, true);
    assert.ok(existsSync(path.join(customIdx, "serve.json")), "serve args must pin serve.json to the override dir");
    assert.ok(!existsSync(path.join(dir, ".tgrep")), "default .tgrep dir must not be created when override is set");

    const toolArgs = buildTgrepArgs({ pattern: "needle" }, dir, { root: dir, indexDirExists: true });
    const idx = toolArgs.indexOf("--index-path");
    assert.notEqual(idx, -1, "tool args must include --index-path");
    assert.equal(toolArgs[idx + 1], resolveIndexPath(dir));
    assert.equal(toolArgs[idx + 1], customIdx);

    const tool = createGrepToolOverride(pi);
    const res = await tool.execute("t1", { pattern: "needle" }, undefined, undefined, { cwd: dir, ui: {} });
    assert.equal(res.details.engine, "tgrep");
    assert.match(res.content[0].text, /src\/app\.ts:\d+: /);

    await manager.shutdown();
    assert.ok(!pidAlive(st.pid), "shutdown must kill the custom-index server");
    const after = await status(pi, dir, resolveIndexPath(dir));
    assert.equal(after.kind, "index", `expected index-only after shutdown, got ${JSON.stringify(after)}`);
  } finally {
    await manager.shutdown().catch(() => {});
    await rm(work, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("waits for session_start handlers, then stays dormant when another extension runs the tools remotely", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "never" });
  const dir = await makeTempRepo("pi-tgrep-remote-early-");
  const pi = makeFakePi();
  try {
    piTgrep(pi);
    const uiCalls = [];
    const ctx = { cwd: dir, hasUI: true, ui: makeUi(uiCalls) };
    await pi.handlers.session_start({}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!pi.calls.some((c) => c.kind === "registerTool"), "must wait for later session_start handlers");
    assert.ok(!pi.calls.some((c) => c.kind === "exec"), "must not look for tgrep during session_start");

    pi.events.emit("pi:tools-remote", { active: true, source: "test-remote" });
    await activate(pi, ctx);

    assert.ok(!pi.calls.some((c) => c.kind === "registerTool"), "must not register grep");
    assert.ok(!pi.calls.some((c) => c.kind === "exec"), "must not look for or install tgrep");
    assert.ok(!existsSync(path.join(dir, ".tgrep")), "must not create an index");
    assert.ok(!uiCalls.some((c) => c.kind === "setStatus" && c.value !== undefined), "must not show tgrep status");

    const input = { command: "grep -rn needle src" };
    const result = await pi.handlers.tool_call({ type: "tool_call", toolCallId: "r1", toolName: "bash", input }, ctx);
    assert.equal(result, undefined);
    assert.equal(input.command, "grep -rn needle src");
  } finally {
    await pi.handlers.session_shutdown({}, { ui: makeUi([]) }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("leaves grep to another extension that already provides it", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "never" });
  const dir = await makeTempRepo("pi-tgrep-other-grep-");
  const pi = makeFakePi();
  pi.getAllTools = () => [{ name: "grep", sourceInfo: { source: "extension" } }];
  try {
    piTgrep(pi);
    const ctx = { cwd: dir, hasUI: true, ui: makeUi([]) };
    await pi.handlers.session_start({}, ctx);
    await activate(pi, ctx);
    assert.ok(!pi.calls.some((c) => c.kind === "registerTool"), "must not shadow another grep");
    assert.ok(!pi.calls.some((c) => c.kind === "exec"), "must not start local setup");
    assert.ok(!existsSync(path.join(dir, ".tgrep")), "must not create an index");
  } finally {
    await pi.handlers.session_shutdown({}, { ui: makeUi([]) }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("steps aside after startup: hides grep, stops its server and stops rewriting", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "never" });
  delete process.env.PI_TGREP_SCOPE;
  const dir = await makeTempRepo("pi-tgrep-remote-late-");
  const pi = makeFakePi();
  try {
    piTgrep(pi);
    const uiCalls = [];
    const ctx = { cwd: dir, hasUI: true, ui: makeUi(uiCalls) };
    await pi.handlers.session_start({}, ctx);
    await activate(pi, ctx);

    const registered = pi.calls.filter((c) => c.kind === "registerTool");
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, "grep");
    assert.notEqual(registered[0].exposure, "hidden");
    const running = await status(pi, dir);
    assert.equal(running.kind, "server");
    assert.ok(pidAlive(running.pid));

    pi.events.emit("pi:tools-remote", { active: true, source: "test-remote" });
    await waitFor(async () => !pidAlive(running.pid) && pi.calls.filter((c) => c.kind === "registerTool").length === 2);

    const withdrawn = pi.calls.filter((c) => c.kind === "registerTool")[1];
    assert.equal(withdrawn.name, "grep");
    assert.equal(withdrawn.exposure, "hidden");
    assert.notEqual((await status(pi, dir)).kind, "server");
    assert.ok(uiCalls.some((c) => c.kind === "setStatus" && c.value === undefined), "status is cleared");

    const input = { command: "grep -rn needle src" };
    const result = await pi.handlers.tool_call({ type: "tool_call", toolCallId: "r2", toolName: "bash", input }, ctx);
    assert.equal(result, undefined);
    assert.equal(input.command, "grep -rn needle src");
  } finally {
    await pi.handlers.session_shutdown({}, { ui: makeUi([]) }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("cancelling server startup leaves no server behind, even before serve.json exists", async () => {
  const saved = setEnv({ PI_TGREP_SCOPE: "session" });
  const dir = await makeTempRepo("pi-tgrep-cancel-start-");
  const realTgrep = (await execFileP("which", ["tgrep"])).stdout.trim();
  const wrapper = path.join(dir, "slow-tgrep");
  writeFileSync(wrapper, `#!/bin/sh\nsleep 1\nexec ${JSON.stringify(realTgrep)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const pi = makeFakePi({
    which: () => ({ stdout: `${wrapper}\n`, stderr: "", code: 0, killed: false }),
  });
  const manager = new ServerManager(pi, loadConfig());
  try {
    let cancelled = true;
    await manager.ensureRunning(dir, () => cancelled);
    assert.equal(manager.roots.size, 0, "cancelled before spawn must not spawn");
    assert.ok(!existsSync(path.join(dir, ".tgrep", "serve.json")));

    cancelled = false;
    const running = manager.ensureRunning(dir, () => cancelled);
    await waitFor(() => manager.roots.size === 1);
    cancelled = true;
    const st = await running;
    assert.notEqual(st.kind, "server");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.notEqual((await status(pi, dir)).kind, "server", "a delayed server must not appear after cancellation");
    assert.equal(manager.roots.size, 0);
  } finally {
    await manager.stopSpawned().catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("a remote announcement during auto-install stops it from registering or showing status", async () => {
  const saved = setEnv({ PI_TGREP_AUTO_INSTALL: "always" });
  resetBinaryCache();
  const dir = await makeTempRepo("pi-tgrep-remote-install-");
  let releaseBrew;
  let brewStarted = false;
  const pi = makeFakePi({
    which: () => ({ stdout: "", stderr: "", code: 1, killed: false }),
    brew: () =>
      new Promise((resolve) => {
        brewStarted = true;
        releaseBrew = () => resolve({ stdout: "", stderr: "", code: 0, killed: false });
      }),
  });
  const uiCalls = [];
  try {
    piTgrep(pi);
    const ctx = { cwd: dir, hasUI: true, ui: makeUi(uiCalls) };
    await pi.handlers.session_start({}, ctx);
    const activating = activate(pi, ctx);
    await waitFor(() => brewStarted);
    pi.events.emit("pi:tools-remote", { active: true, source: "test-remote" });
    releaseBrew();
    await activating;
    await waitFor(() => uiCalls.some((c) => c.kind === "setStatus" && c.value === undefined));
    assert.ok(!pi.calls.some((c) => c.kind === "registerTool"), "must not register grep after stepping aside");
    const statuses = uiCalls.filter((c) => c.kind === "setStatus");
    assert.equal(statuses.at(-1)?.value, undefined, "must not put back a status after stepping aside");
  } finally {
    resetBinaryCache();
    await pi.handlers.session_shutdown({}, { ui: makeUi([]) }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
    restoreEnv(saved);
  }
});

test("a remote announcement during shell policy leaves the tool input untouched", async () => {
  const dir = await makeTempRepo("pi-tgrep-remote-policy-");
  const realGit = (await execFileP("which", ["git"])).stdout.trim();
  const binDir = path.join(dir, "bin");
  await mkdir(binDir);
  const wrapper = path.join(binDir, "git");
  writeFileSync(wrapper, `#!/bin/sh\nsleep 0.3\nexec ${JSON.stringify(realGit)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}:${previousPath}`;
  const pi = makeFakePi();
  const ctx = { cwd: dir, ui: { setStatus() {}, notify() {} } };
  try {
    piTgrep(pi);
    const input = { command: "grep -rn needle src" };
    const call = pi.handlers.tool_call({ type: "tool_call", toolCallId: "p-remote", toolName: "bash", input }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 50));
    pi.events.emit("pi:tools-remote", { active: true, source: "test-remote" });
    const result = await call;
    assert.equal(result, undefined);
    assert.equal(input.command, "grep -rn needle src", "input must stay unrewritten");
    assert.equal(await pi.handlers.tool_result({ type: "tool_result", toolCallId: "p-remote", toolName: "bash", content: [], details: undefined, isError: false }), undefined);
  } finally {
    process.env.PATH = previousPath;
    await pi.handlers.session_shutdown({}, { ui: { setStatus() {} } }).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
