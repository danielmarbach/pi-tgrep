import type { BashPolicyMode } from "./config.ts";
import {
  collectJsStringLiterals,
  decodeJsStringLiteral,
  encodeJsStringLiteralContent,
  scanJsStringLiteral,
} from "./js-strings.ts";
import { applyBashPolicy, BLOCK_REASON, commandMayWrite, FAMILY_PATTERN, type PolicyContext } from "./bash-policy.ts";

export const DEFAULT_WATCHED_TOOLS = ["bash", "ctx_execute", "ctx_execute_file", "ctx_batch_execute"];

export type ToolPolicyAction =
  | { action: "allow"; warned?: boolean }
  | { action: "block"; reason: string }
  | { action: "rewrite"; code?: string };

export function watchedKey(toolName: string, watchedTools: string[]): string | null {
  for (const watched of watchedTools) {
    if (toolName === watched || toolName.endsWith(`__${watched}`)) return watched;
  }
  return null;
}

const JS_EXEC_CALL =
  /(?:([A-Za-z_$][\w$]*(?:\(\s*['"][^'"]*['"]\s*\))?)\s*\.\s*)?\b(execFileSync|execFile|execSync|spawnSync|spawn|exec)\s*\(/g;

// Identifiers bound to the child_process module: `const cp = require('child_process')`, `import cp from …`.
const CHILD_PROCESS_ASSIGN =
  /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?(?:require|import)\(\s*['"](?:node:)?child_process['"]\s*\)/g;
const CHILD_PROCESS_IMPORT =
  /import\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s*['"](?:node:)?child_process['"]/g;
const CHILD_PROCESS_REQUIRE_CALL = /^require\(\s*['"](?:node:)?child_process['"]\s*\)$/;

function boundChildProcessIdentifiers(code: string): Set<string> {
  const names = new Set<string>(["child_process"]);
  for (const match of code.matchAll(CHILD_PROCESS_ASSIGN)) names.add(match[1]!);
  for (const match of code.matchAll(CHILD_PROCESS_IMPORT)) names.add(match[1]!);
  return names;
}

function isChildProcessReceiver(receiver: string, bound: Set<string>): boolean {
  return bound.has(receiver) || CHILD_PROCESS_REQUIRE_CALL.test(receiver);
}

async function anyLiteralBypassesIndex(code: string, mode: BashPolicyMode, context?: PolicyContext): Promise<boolean> {
  for (const text of collectJsStringLiterals(code)) {
    if (!FAMILY_PATTERN.test(text)) continue;
    if ((await applyBashPolicy(text, mode, context)).action !== "allow") return true;
  }
  return false;
}

async function applyJsChildProcessGuard(code: string, mode: BashPolicyMode, context?: PolicyContext): Promise<ToolPolicyAction> {
  const original = code;
  let literalsBypassingIndex: boolean | undefined;
  const bound = boundChildProcessIdentifiers(code);
  const calls = [...code.matchAll(JS_EXEC_CALL)];
  let changed = false;
  for (let k = calls.length - 1; k >= 0; k--) {
    const call = calls[k]!;
    const receiver = call[1];
    const fn = call[2]!;
    // Member calls (X.exec(…)) are only child_process calls when X is bound to the module; bare calls stay guarded.
    if (receiver !== undefined && !isChildProcessReceiver(receiver, bound)) continue;
    let argStart = call.index + call[0].length;
    while (argStart < code.length && /\s/.test(code[argStart]!)) argStart++;
    const literal = scanJsStringLiteral(code, argStart);
    const decoded = literal && decodeJsStringLiteral(code, literal);
    if (!literal || !decoded) {
      if (!FAMILY_PATTERN.test(code)) continue;
      if (!literalsBypassingIndex) {
        literalsBypassingIndex = await anyLiteralBypassesIndex(original, mode, context);
      }
      if (!literalsBypassingIndex) continue;
      return {
        action: "block",
        reason: `${BLOCK_REASON} The command passed to ${fn}() could not be extracted statically, and shell grep inside JavaScript bypasses the tgrep index. Use the grep tool instead.`,
      };
    }
    if (!FAMILY_PATTERN.test(decoded.text)) continue;
    const result = await applyBashPolicy(decoded.text, mode, context);
    if (result.action === "block") {
      return {
        action: "block",
        reason: `${result.reason} (embedded in JavaScript ${fn}(); shell grep inside JavaScript bypasses the tgrep index)`,
      };
    }
    if (result.action === "rewrite") {
      const content = encodeJsStringLiteralContent(result.command, literal.quote, decoded.interpolations);
      if (content === null) continue;
      code = code.slice(0, literal.contentStart) + content + code.slice(literal.contentEnd);
      changed = true;
    }
  }
  return changed ? { action: "rewrite", code } : { action: "allow" };
}

/** Whether a tool call may change files the tgrep index covers; unknown tools are assumed not to. */
export function toolCallMayWrite(toolName: string, input: Record<string, unknown> | undefined, watchedTools: string[] = DEFAULT_WATCHED_TOOLS): boolean {
  if (toolName === "edit" || toolName === "write") return true;
  const key = watchedKey(toolName, watchedTools);
  if (!key || !input) return false;
  if (key === "ctx_batch_execute") {
    const commands = Array.isArray(input.commands) ? input.commands : [];
    return commands.some((entry) => {
      const command = (entry as { command?: unknown } | null)?.command;
      return typeof command === "string" && commandMayWrite(command);
    });
  }
  if (key === "ctx_execute" || key === "ctx_execute_file") {
    if (input.language !== "shell") return true;
    return typeof input.code === "string" && commandMayWrite(input.code);
  }
  return typeof input.command === "string" && commandMayWrite(input.command);
}

export async function applyToolCallPolicy(
  toolName: string,
  input: Record<string, unknown> | undefined,
  mode: BashPolicyMode,
  watchedTools: string[] = DEFAULT_WATCHED_TOOLS,
  context?: PolicyContext,
): Promise<ToolPolicyAction> {
  if (mode === "off") return { action: "allow" };
  const key = watchedKey(toolName, watchedTools);
  if (!key || !input) return { action: "allow" };

  if (key === "ctx_batch_execute") {
    const commands = input.commands;
    if (!Array.isArray(commands)) return { action: "allow" };
    let changed = false;
    for (let i = 0; i < commands.length; i++) {
      const entry = commands[i];
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as { command?: unknown; label?: unknown };
      if (typeof rec.command !== "string" || !rec.command) continue;
      if (mode === "warn") {
        if (FAMILY_PATTERN.test(rec.command)) return { action: "allow", warned: true };
        continue;
      }
      const result = await applyBashPolicy(rec.command, mode, context);
      if (result.action === "block") {
        const label = typeof rec.label === "string" && rec.label ? rec.label : `entry ${i + 1}`;
        return { action: "block", reason: `${result.reason} (entry: ${label})` };
      }
      if (result.action === "rewrite") {
        rec.command = result.command;
        changed = true;
      }
    }
    return changed ? { action: "rewrite" } : { action: "allow" };
  }

  if (key === "ctx_execute" || key === "ctx_execute_file") {
    const language = input.language;
    const code = input.code;
    if (typeof code !== "string" || !code) return { action: "allow" };
    if (language !== "shell") {
      if (mode === "warn") return { action: "allow" };
      const guard = await applyJsChildProcessGuard(code, mode, context);
      if (guard.action === "block") return { action: "block", reason: guard.reason };
      if (guard.action === "rewrite" && typeof guard.code === "string") {
        input.code = guard.code;
        return { action: "rewrite" };
      }
      return { action: "allow" };
    }
    if (mode === "warn") {
      return FAMILY_PATTERN.test(code) ? { action: "allow", warned: true } : { action: "allow" };
    }
    const result = await applyBashPolicy(code, mode, context);
    if (result.action === "block") return { action: "block", reason: result.reason };
    if (result.action === "rewrite") {
      input.code = result.command;
      return { action: "rewrite" };
    }
    return { action: "allow" };
  }

  const command = input.command;
  if (typeof command !== "string" || !command) return { action: "allow" };
  if (mode === "warn") {
    return FAMILY_PATTERN.test(command) ? { action: "allow", warned: true } : { action: "allow" };
  }
  const result = await applyBashPolicy(command, mode, context);
  if (result.action === "block") return { action: "block", reason: result.reason };
  if (result.action === "rewrite") {
    input.command = result.command;
    return { action: "rewrite" };
  }
  return { action: "allow" };
}
