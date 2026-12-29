import { isBashToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { hasIndexPathOverride, loadConfig, resolveIndexPath } from "../src/config.ts";
import { applyToolCallPolicy, toolCallMayWrite, watchedKey } from "../src/watched-tools.ts";
import { isGitIgnored } from "../src/git-ignore.ts";
import { createGrepToolOverride } from "../src/grep-tool.ts";
import { buildRewriteNote, isEmptyBashOutput, withoutBrokenPipe } from "../src/rewrite-annotation.ts";
import { repoRoot, ServerManager } from "../src/server-manager.ts";
import { findTgrep, resetBinaryCache, status } from "../src/tgrep-client.ts";
import { WriteTracker } from "../src/write-tracker.ts";

const DECISIONS_FILE = path.join(homedir(), ".cache", "pi-tgrep", "auto-install.json");
const REMOTE_TOOLS_EVENT = "pi:tools-remote";

async function loadDecision(): Promise<"yes" | "no" | null> {
  try {
    const raw = JSON.parse(await readFile(DECISIONS_FILE, "utf-8")) as { decision?: unknown };
    return raw.decision === "yes" || raw.decision === "no" ? raw.decision : null;
  } catch {
    return null;
  }
}

async function persistDecision(decision: "yes" | "no"): Promise<void> {
  try {
    await mkdir(path.dirname(DECISIONS_FILE), { recursive: true });
    await writeFile(DECISIONS_FILE, JSON.stringify({ decision }));
  } catch {}
}

export default function piTgrep(pi: ExtensionAPI) {
  const cfg = loadConfig();
  if (cfg.disabled) return;

  const manager = new ServerManager(pi, cfg);
  let toolRegistered = false;
  let sessionSeq = 0;
  let currentContext: ExtensionContext | undefined;
  let activation: { seq: number; promise: Promise<void> } | undefined;
  const remoteSources = new Set<string>();
  const remoting = () => remoteSources.size > 0;
  // toolCallId -> rewritten provenance; session logs persist pre-rewrite args, so the
  // tool_result details stamp is the only observable trace of a translation
  const rewritten = new Map<string, { command: string; original: string }>();
  const writes = new WriteTracker();

  // Positives only: a directory gets cached once its index exists; negatives are rechecked so
  // an index built later in the session is picked up.
  const indexPositive = new Map<string, string>();
  const shellIndexPath = async (cwd: string): Promise<string | undefined> => {
    const cached = indexPositive.get(cwd);
    if (cached) return cached;
    const root = await repoRoot(cwd);
    if (!root) return undefined;
    const dir = resolveIndexPath(root);
    try {
      if (!(await stat(dir)).isDirectory()) return undefined;
    } catch {
      return undefined;
    }
    indexPositive.set(cwd, dir);
    return dir;
  };

  const shellIsIgnored = async (cwd: string, operand: string): Promise<boolean> => {
    const root = await repoRoot(cwd);
    return root ? isGitIgnored(root, path.resolve(cwd, operand)) : false;
  };

  const otherOwnsGrep = (): boolean => {
    if (toolRegistered) return false;
    const all = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
    const source = all.find((tool) => tool.name === "grep")?.sourceInfo.source;
    return source !== undefined && source !== "builtin";
  };

  const ensureToolRegistered = async (): Promise<"ready" | "missing" | "owned"> => {
    if (remoting()) return "missing";
    if (otherOwnsGrep()) return "owned";
    const bin = await findTgrep(pi);
    if (!bin || remoting()) return "missing";
    if (otherOwnsGrep()) return "owned";
    if (!toolRegistered) {
      pi.registerTool(createGrepToolOverride(pi, { liveScan: () => writes.recent() }));
      toolRegistered = true;
    }
    return "ready";
  };

  const tryAutoInstall = async (ctx: ExtensionContext): Promise<boolean> => {
    if (remoting() || cfg.autoInstall === "never") return false;
    if (cfg.autoInstall === "ask") {
      const prior = await loadDecision();
      if (remoting()) return false;
      if (prior === "no") return false;
      if (!prior) {
        if (!ctx.hasUI) return false;
        const ok = await ctx.ui.confirm("pi-tgrep", "tgrep is not installed. Install it with brew?").catch(() => false);
        if (remoting()) return false;
        void persistDecision(ok ? "yes" : "no");
        if (!ok) return false;
      }
    }
    if (remoting()) return false;
    ctx.ui.setStatus("tgrep", "tgrep: installing via brew…");
    try {
      const res = await pi.exec("brew", ["install", "tgrep"], { timeout: 600_000 });
      if (remoting()) return false;
      if (res.code !== 0) {
        ctx.ui.notify(`pi-tgrep: brew install failed: ${res.stderr.trim().slice(0, 200)}`, "warning");
        return false;
      }
    } catch {
      return false;
    }
    resetBinaryCache();
    return (await ensureToolRegistered()) === "ready";
  };

  const stepAside = async (): Promise<void> => {
    sessionSeq++;
    rewritten.clear();
    writes.clear();
    currentContext?.ui.setStatus("tgrep", undefined);
    if (toolRegistered) {
      toolRegistered = false;
      pi.registerTool({ ...createGrepToolOverride(pi, { liveScan: () => writes.recent() }), exposure: "hidden" });
    }
    await manager.stopSpawned();
  };

  const activate = (ctx: ExtensionContext, seq: number): Promise<void> => {
    if (seq !== sessionSeq || remoting()) return Promise.resolve();
    if (activation?.seq === seq) return activation.promise;
    const cancelled = () => seq !== sessionSeq || remoting();
    const promise = (async () => {
      const ensured = await ensureToolRegistered();
      if (cancelled()) {
        await manager.stopSpawned();
        return;
      }
      if (ensured === "owned") return;
      if (ensured === "missing") {
        const installed = await tryAutoInstall(ctx);
        if (cancelled()) {
          await manager.stopSpawned();
          return;
        }
        if (!installed) return;
      }
      const root = await repoRoot(ctx.cwd);
      if (cancelled()) {
        await manager.stopSpawned();
        return;
      }
      if (!root) {
        ctx.ui.setStatus("tgrep", "tgrep: not a git repo");
        return;
      }
      const st = await manager.ensureRunning(root, cancelled);
      if (cancelled()) {
        await manager.stopSpawned();
        return;
      }
      ctx.ui.setStatus("tgrep", manager.describe(st));
      if (!(st.kind === "server" && st.indexingComplete)) {
        void manager.monitor(root, (line) => {
          if (seq === sessionSeq) ctx.ui.setStatus("tgrep", line);
        });
      }
    })();
    activation = { seq, promise };
    return promise;
  };

  pi.events?.on(REMOTE_TOOLS_EVENT, async (data) => {
    if (typeof data !== "object" || data === null) return;
    const { active, source } = data as { active?: unknown; source?: unknown };
    if (typeof active !== "boolean") return;
    const name = typeof source === "string" && source ? source : "remote";
    if (!active) {
      remoteSources.delete(name);
      return;
    }
    remoteSources.add(name);
    await stepAside();
  });

  pi.on("session_start", async (_event, ctx) => {
    sessionSeq++;
    currentContext = ctx;
    activation = undefined;
  });

  // Both events run after every session_start handler, so an extension that announces remote tools
  // later in session_start is seen before the grep tool is registered or the server is started.
  pi.on("resources_discover", async (_event, ctx) => {
    if (sessionSeq > 0) await activate(ctx, sessionSeq);
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    if (sessionSeq > 0) await activate(ctx, sessionSeq);
  });

  pi.on("tool_call", async (event, ctx) => {
    if (remoting()) return;
    const input = event.input as unknown as Record<string, unknown>;
    const working: Record<string, unknown> = { ...input };
    if (Array.isArray(working.commands)) {
      working.commands = working.commands.map((entry) =>
        entry && typeof entry === "object" ? { ...(entry as Record<string, unknown>) } : entry,
      );
    }
    const original = watchedKey(event.toolName, cfg.watchedTools) === "bash" && typeof working.command === "string"
      ? working.command
      : undefined;
    // The policy resolves the index for the command's effective cwd (after any leading `cd`),
    // so `cd /repo && grep …` searches repo's index, not the session repo's.
    const context = cfg.bashPolicy === "translate"
      ? { cwd: ctx.cwd, resolveIndex: shellIndexPath, isIgnored: shellIsIgnored, liveScan: writes.recent() }
      : undefined;
    const mayWrite = toolCallMayWrite(event.toolName, working, cfg.watchedTools);
    const result = await applyToolCallPolicy(event.toolName, working, cfg.bashPolicy, cfg.watchedTools, context);
    if (remoting()) return;
    if (result.action === "block") return { block: true, reason: result.reason };
    if (result.action === "rewrite") {
      if (typeof working.command === "string") input.command = working.command;
      if (typeof working.code === "string") input.code = working.code;
      if (Array.isArray(working.commands) && Array.isArray(input.commands)) {
        for (let i = 0; i < working.commands.length; i++) {
          const source = working.commands[i] as { command?: unknown } | undefined;
          const target = input.commands[i] as { command?: unknown } | undefined;
          if (target && typeof target === "object" && source && typeof source === "object" && typeof source.command === "string") {
            target.command = source.command;
          }
        }
      }
    }
    if (mayWrite) writes.begin(event.toolCallId);
    if (result.action === "rewrite" && original !== undefined && typeof working.command === "string") {
      rewritten.set(event.toolCallId, { command: working.command, original });
    }
    if (result.action === "allow" && result.warned) {
      ctx.ui.notify("pi-tgrep: shell grep bypasses the tgrep index; prefer the grep tool", "warning");
    }
  });

  // Blocked and aborted calls skip tool_result, so a write ends here.
  pi.on("tool_execution_end", async (event) => {
    writes.end(event.toolCallId);
  });

  pi.on("tool_result", async (event) => {
    const stamp = rewritten.get(event.toolCallId);
    if (!stamp) return;
    rewritten.delete(event.toolCallId);
    if (!isBashToolResult(event)) return;
    const details = { ...(event.details ?? {}), engine: "tgrep", command: stamp.command, original: stamp.original };
    const content = withoutBrokenPipe(event.content);
    if (event.isError || isEmptyBashOutput(content)) {
      const note = buildRewriteNote(stamp.command, stamp.original);
      return { details, content: [...content, { type: "text", text: note }] };
    }
    return content === event.content ? { details } : { details, content };
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    sessionSeq++;
    activation = undefined;
    remoteSources.clear();
    currentContext = undefined;
    rewritten.clear();
    writes.clear();
    ctx.ui.setStatus("tgrep", undefined);
    await manager.shutdown();
  });

  const remoteNotice = (ctx: ExtensionContext): boolean => {
    if (!remoting()) return false;
    ctx.ui.notify("tgrep: not active in this session because another extension runs the tools remotely", "info");
    return true;
  };

  pi.registerCommand("tgrep-status", {
    description: "Show tgrep index/server status for this repo",
    handler: async (_args, ctx) => {
      if (remoteNotice(ctx)) return;
      const root = await repoRoot(ctx.cwd);
      if (!root) {
        ctx.ui.notify("tgrep: not a git repo", "info");
        return;
      }
      const st = await status(pi, root, hasIndexPathOverride() ? resolveIndexPath(root) : undefined);
      let detail = manager.describe(st);
      if (st.kind === "server") detail += `\n  PID: ${st.pid}  Port: ${st.port}  Watcher: ${st.watcherActive ? "active" : "off"}  Indexing: ${st.indexingComplete ? "complete" : "in progress"}`;
      ctx.ui.notify(detail, "info");
    },
  });

  pi.registerCommand("tgrep-reindex", {
    description: "Rebuild the tgrep index for this repo",
    handler: async (_args, ctx) => {
      if (remoteNotice(ctx)) return;
      const root = await repoRoot(ctx.cwd);
      if (!root) {
        ctx.ui.notify("tgrep: not a git repo", "info");
        return;
      }
      ctx.ui.notify(`tgrep: rebuilding index for ${root}…`, "info");
      ctx.ui.notify(`tgrep: ${await manager.reindex(root, () => remoting())}`, "info");
    },
  });

  pi.registerCommand("tgrep-stop", {
    description: "Stop the tgrep server for this repo",
    handler: async (_args, ctx) => {
      if (remoteNotice(ctx)) return;
      const root = await repoRoot(ctx.cwd);
      if (!root) {
        ctx.ui.notify("tgrep: not a git repo", "info");
        return;
      }
      const stopped = await manager.stop(root);
      ctx.ui.notify(stopped ? `tgrep: stopped server for ${root}` : `tgrep: no server running for ${root}`, "info");
    },
  });
}
