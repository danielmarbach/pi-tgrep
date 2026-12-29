import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { TgrepConfig } from "./config.ts";
import { hasIndexPathOverride, resolveIndexPath } from "./config.ts";
import { findTgrep, status, stopServer, type TgrepStatus } from "./tgrep-client.ts";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function repoRoot(cwd: string): Promise<string | null> {
  let dir = path.resolve(cwd);
  for (;;) {
    try {
      await stat(path.join(dir, ".git"));
      return dir;
    } catch {}
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function ensureGitExclude(root: string): Promise<void> {
  let gitDir = path.join(root, ".git");
  try {
    const s = await stat(gitDir);
    if (!s.isDirectory()) {
      const raw = await readFile(gitDir, "utf-8");
      const m = /^gitdir:\s*(.+)$/m.exec(raw);
      if (m?.[1]) gitDir = path.resolve(root, m[1].trim());
      else return;
    }
  } catch {
    return;
  }
  try {
    const infoDir = path.join(gitDir, "info");
    await mkdir(infoDir, { recursive: true });
    const excludePath = path.join(infoDir, "exclude");
    let content = "";
    try {
      content = await readFile(excludePath, "utf-8");
    } catch {}
    if (!/^\.tgrep\/?$/m.test(content)) {
      await writeFile(excludePath, (content && !content.endsWith("\n") ? `${content}\n` : content) + ".tgrep/\n");
    }
  } catch {}
}

function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (exited(child)) return true;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(exited(child));
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

export class ServerManager {
  private pi: ExtensionAPI;
  private cfg: TgrepConfig;
  private roots = new Set<string>();
  private spawned = new Map<string, ChildProcess>();

  constructor(pi: ExtensionAPI, cfg: TgrepConfig) {
    this.pi = pi;
    this.cfg = cfg;
  }

  // explicit override only: tgrep's default discovery must stay untouched when PI_TGREP_INDEX_PATH is unset
  private indexDir(root: string): string | undefined {
    return hasIndexPathOverride() ? resolveIndexPath(root) : undefined;
  }

  async ensureRunning(root: string, cancelled?: () => boolean): Promise<TgrepStatus> {
    const indexDir = this.indexDir(root);
    let st = await status(this.pi, root, indexDir);
    if (cancelled?.()) return st;
    if (st.kind === "server") return st;
    const bin = await findTgrep(this.pi);
    if (!bin || cancelled?.()) return st;
    await ensureGitExclude(root);
    if (cancelled?.()) return st;
    const args = ["serve", root, ...this.cfg.serveArgs];
    if (this.cfg.indexPath) args.push("--index-path", resolveIndexPath(root));
    let child: ChildProcess;
    try {
      child = spawn(bin, args, { cwd: root, detached: true, stdio: "ignore" });
      child.unref();
    } catch {
      return st;
    }
    this.roots.add(root);
    this.spawned.set(root, child);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (cancelled?.() || !this.roots.has(root)) {
        await this.stop(root);
        return await status(this.pi, root, indexDir);
      }
      await sleep(250);
      if (cancelled?.() || !this.roots.has(root)) {
        await this.stop(root);
        return await status(this.pi, root, indexDir);
      }
      st = await status(this.pi, root, indexDir);
      if (st.kind === "server") return st;
    }
    if (cancelled?.() || !this.roots.has(root)) {
      await this.stop(root);
      return await status(this.pi, root, indexDir);
    }
    return st;
  }

  describe(st: TgrepStatus): string {
    if (st.kind === "server") {
      return st.indexingComplete
        ? `tgrep: ${st.files.toLocaleString()} files`
        : `tgrep: indexing… (${st.files.toLocaleString()} files)`;
    }
    if (st.kind === "index") return `tgrep: index only, no server (${st.files.toLocaleString()} files)`;
    return "tgrep: no index";
  }

  async monitor(root: string, onUpdate: (line: string) => void, maxMs = 120_000): Promise<void> {
    const indexDir = this.indexDir(root);
    const deadline = Date.now() + maxMs;
    let noneCount = 0;
    for (;;) {
      const st = await status(this.pi, root, indexDir);
      onUpdate(this.describe(st));
      if (st.kind === "server" && st.indexingComplete) return;
      if (st.kind === "index") return;
      if (st.kind === "none") {
        noneCount++;
        if (noneCount >= 2) return;
      } else {
        noneCount = 0;
      }
      if (Date.now() >= deadline) return;
      await sleep(2_000);
    }
  }

  async stop(root: string): Promise<boolean> {
    const child = this.spawned.get(root);
    this.spawned.delete(root);
    this.roots.delete(root);
    let stopped = await stopServer(this.pi, root, this.indexDir(root));
    if (child && !exited(child)) {
      try {
        child.kill("SIGTERM");
      } catch {}
      if (!(await waitForExit(child, 3_000))) {
        try {
          child.kill("SIGKILL");
        } catch {}
        await waitForExit(child, 1_000);
      }
      stopped = true;
      await stopServer(this.pi, root, this.indexDir(root)).catch(() => false);
    }
    return stopped;
  }

  async reindex(root: string, cancelled?: () => boolean): Promise<string> {
    if (cancelled?.()) return "not run: another extension runs the tools remotely";
    const indexDir = this.indexDir(root);
    await this.stop(root);
    if (cancelled?.()) return "stopped: another extension runs the tools remotely";
    const args = ["index", root];
    if (indexDir) args.push("--index-path", indexDir);
    const res = await this.pi.exec("tgrep", args, { timeout: 600_000 });
    if (cancelled?.()) return "stopped: another extension runs the tools remotely";
    if (res.code !== 0) return `index failed: ${res.stderr.trim().slice(0, 300)}`;
    await this.ensureRunning(root, cancelled);
    if (cancelled?.()) return "stopped: another extension runs the tools remotely";
    return `reindexed ${root}`;
  }

  async stopSpawned(): Promise<void> {
    for (const root of [...this.roots]) {
      await this.stop(root);
    }
  }

  async shutdown(): Promise<void> {
    if (this.cfg.scope === "session") await this.stopSpawned();
  }
}
