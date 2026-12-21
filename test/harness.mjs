import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { applyBashPolicy } from "../src/bash-policy.ts";
import { applyToolCallPolicy } from "../src/watched-tools.ts";
import { loadConfig } from "../src/config.ts";
import { buildTgrepArgs, createGrepToolOverride } from "../src/grep-tool.ts";
import { repoRoot, ServerManager } from "../src/server-manager.ts";
import { status, stopServer } from "../src/tgrep-client.ts";

const execFileP = promisify(execFile);

// An exported PI_TGREP_INDEX_PATH would redirect the fixture server and the --index-path assertions.
delete process.env.PI_TGREP_INDEX_PATH;

const pi = {
  async exec(command, args, options = {}) {
    try {
      const { stdout, stderr } = await execFileP(command, args, {
        cwd: options.cwd,
        timeout: options.timeout,
      });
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

const FIXTURE = path.resolve(import.meta.dirname, "fixtures/repo");
const IDX = { indexPath: "/repo/.tgrep" };

async function policyCase(command, mode, expect, context) {
  const result = await applyBashPolicy(command, mode, context);
  assert.deepEqual(
    { action: result.action, command: result.command },
    { action: expect.action, command: expect.command },
    `policy(${mode}): ${command}`,
  );
}

async function runPolicyTests() {
  await policyCase("rg -n needle src/", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -n needle src/" }, IDX);
  await policyCase("rg -n 'foo|bar' .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -n 'foo|bar' ." }, IDX);
  await policyCase("rg -g '*.ts' needle src/", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -g '*.ts' needle src/" }, IDX);
  await policyCase('rg -n "two words" .', "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -n 'two words' ." }, IDX);
  // backslash escapes must survive the rewrite, so the shell receives the pattern re-quoted
  await policyCase(String.raw`rg -n "\bbash\b" .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' -n '\bbash\b' .` }, IDX);
  await policyCase(String.raw`rg -n '\bbash\b' .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' -n '\bbash\b' .` }, IDX);
  await policyCase(String.raw`rg -n "\d+" .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' -n '\d+' .` }, IDX);
  await policyCase(String.raw`rg -n "\sfoo" .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' -n '\sfoo' .` }, IDX);
  await policyCase(String.raw`rg -n "\.ts$" .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' -n '\.ts$' .` }, IDX);
  await policyCase(String.raw`rg \bfoo .`, "translate", { action: "rewrite", command: String.raw`tgrep search --index-path '/repo/.tgrep' bfoo .` }, IDX);
  await policyCase('grep -rl "IBehavior<" src --include="*.cs" | head -50', "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --hidden -l -g '*.cs' 'IBehavior<' src | head -50",
  }, IDX);
  await policyCase("tgrep -l 'IBehavior<' src 2>/dev/null | grep -v '\\.Tests' | sort", "translate", {
    action: "allow",
  });
  await policyCase("cat f | grep needle", "translate", { action: "allow" });
  await policyCase("grep needle file.txt | wc -l", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --hidden needle file.txt | wc -l",
  }, IDX);
  await policyCase("rg foo . > out.txt", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' foo . > out.txt" }, IDX);
  // compounds split on ; and &&: the search part translates, other parts run verbatim
  await policyCase("grep foo .; rm x", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden foo .; rm x" }, IDX);
  await policyCase("echo hi && grep foo .", "translate", { action: "rewrite", command: "echo hi && tgrep search --index-path '/repo/.tgrep' --hidden foo ." }, IDX);
  // an untranslatable search part still blocks the whole compound
  await policyCase("grep -d skip foo .; rm x", "translate", { action: "block" });
  await policyCase("echo $(rg foo .)", "translate", { action: "rewrite", command: "echo $(tgrep search --index-path '/repo/.tgrep' foo .)" }, IDX);
  await policyCase("grep foo < in.txt", "translate", { action: "block" });
  await policyCase("grep -rn --include=*.ts needle .", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --hidden -n -g '*.ts' needle .",
  }, IDX);
  await policyCase("zgrep needle x.log", "translate", { action: "allow" });
  await policyCase("git log --grep needle", "translate", { action: "allow" });
  // BRE patterns are converted to the ERE tgrep speaks; back-references run verbatim
  await policyCase("grep 'a\\(b\\)' f", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden 'a(b)' f" }, IDX);
  await policyCase("grep '\\(a\\)\\1' f", "translate", { action: "allow" });
  // tgrep has no file-listing mode, so non-search invocations run verbatim
  await policyCase("rg --files", "translate", { action: "allow" }, IDX);
  await policyCase("rg --files -g '*.md'", "translate", { action: "allow" }, IDX);
  await policyCase("rg --files | head", "translate", { action: "allow" }, IDX);
  await policyCase("rg --files src", "translate", { action: "allow" }, IDX);
  await policyCase("rg --type-list", "translate", { action: "allow" }, IDX);
  await policyCase("rg --version", "translate", { action: "allow" }, IDX);
  await policyCase("rg --help", "translate", { action: "allow" }, IDX);
  await policyCase("rg -h", "translate", { action: "allow" }, IDX);
  await policyCase("grep --help", "translate", { action: "allow" }, IDX);
  await policyCase("grep --version", "translate", { action: "allow" }, IDX);
  // grep -h means --no-filename, so it still translates
  await policyCase("grep -rh needle src", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --hidden -I needle src",
  }, IDX);
  // git-ignored operands drop parent ignore rules; other operands don't
  const ignoredBuild = (cwd, operand) => Promise.resolve(operand === "bin/Debug" || operand === "/abs/obj");
  await policyCase("rg -l ERROR bin/Debug", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --no-ignore-parent -l ERROR bin/Debug",
  }, { ...IDX, isIgnored: ignoredBuild });
  await policyCase("rg -l ERROR src", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' -l ERROR src",
  }, { ...IDX, isIgnored: ignoredBuild });
  await policyCase("grep -rn ERROR /abs/obj", "translate", {
    action: "rewrite",
    command: "tgrep search --no-ignore-parent --hidden -n ERROR /abs/obj",
  }, { isIgnored: ignoredBuild });
  await policyCase("rg -e ERROR -e WARN bin/Debug", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --no-ignore-parent -e ERROR -e WARN bin/Debug",
  }, { ...IDX, isIgnored: ignoredBuild });
  // the ignore check runs against the directory the segment executes in
  const ignoredCwds = [];
  await policyCase("cd /x && rg -l ERROR bin/Debug", "translate", {
    action: "rewrite",
    command: "cd /x && tgrep search --no-ignore-parent -l ERROR bin/Debug",
  }, { isIgnored: async (cwd, operand) => (ignoredCwds.push(cwd), true) });
  assert.deepEqual(ignoredCwds, ["/x"]);
  await policyCase("sudo grep -i needle /etc/hosts", "translate", {
    action: "rewrite",
    command: "sudo tgrep search --hidden -i needle /etc/hosts",
  }, IDX);
  await policyCase("grep -rn needle .", "block", { action: "block" });
  await policyCase("rg -n needle .", "off", { action: "allow" });
  await policyCase("grep -rn needle .", "warn", { action: "warn", command: "grep -rn needle ." });
  await policyCase("ls src/", "translate", { action: "allow" });
  // ag/ack/pt run untranslated: flag semantics diverge from rg/tgrep, slow but correct
  await policyCase("ag -l needle", "translate", { action: "allow" });
  await policyCase("grep --exclude-dir=node_modules -r needle .", "translate", {
    action: "rewrite",
    command: "tgrep search --index-path '/repo/.tgrep' --hidden -g '!node_modules/**' needle .",
  }, IDX);
  await policyCase("fgrep -n 'a.b' .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -F -n a.b ." }, IDX);
  await policyCase("egrep 'ab+c' .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden ab+c ." }, IDX);
  // cd prefixes are preserved on the rewrite; the index is injected for the search part
  await policyCase(
    'cd /Users/danielmarbach/Projects/NServiceBus && grep -rl "IBehavior<" src --include="*.cs" | head -50',
    "translate",
    {
      action: "rewrite",
      command: "cd /Users/danielmarbach/Projects/NServiceBus && tgrep search --index-path '/repo/.tgrep' --hidden -l -g '*.cs' 'IBehavior<' src | head -50",
    },
    IDX,
  );
  await policyCase("cd /a && cd /b && rg -n foo .", "translate", {
    action: "rewrite",
    command: "cd /a && cd /b && tgrep search --index-path '/repo/.tgrep' -n foo .",
  }, IDX);
  await policyCase("cd /x; grep foo .", "translate", { action: "rewrite", command: "cd /x; tgrep search --index-path '/repo/.tgrep' --hidden foo ." }, IDX);
  // an unresolvable cd target (command substitution) runs the whole command verbatim
  await policyCase('cd "$(pwd)" && grep foo .', "translate", { action: "allow" });
  // without an index the rewrite still routes through tgrep search, which scans directly
  await policyCase("rg -n needle src/", "translate", { action: "rewrite", command: "tgrep search -n needle src/" });
  await policyCase("cd /tmp && grep -rn foo .", "translate", {
    action: "rewrite",
    command: "cd /tmp && tgrep search --hidden -n foo .",
  });
  await policyCase(
    "grep -rniE --include=\"*.cs\" '^\\s*(public\\s+)?class' src/NServiceBus.Core 2>/dev/null | grep -v \"/obj/\" | sed \"s|x|y|\" | sort",
    "translate",
    {
      action: "rewrite",
      command:
        "tgrep search --index-path '/repo/.tgrep' --hidden -n -i -g '*.cs' '^\\s*(public\\s+)?class' src/NServiceBus.Core 2>/dev/null | grep -v \"/obj/\" | sed \"s|x|y|\" | sort",
    },
    IDX,
  );
  await policyCase("rg foo . 2>&1", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' foo . 2>&1" }, IDX);
  await policyCase("rg foo . 2>>run.log", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' foo . 2>>run.log" }, IDX);
  await policyCase("grep foo file2>out.txt", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden foo file2 >out.txt" }, IDX);
  await policyCase("cd /x && grep foo . 2>/dev/null", "translate", {
    action: "rewrite",
    command: "cd /x && tgrep search --index-path '/repo/.tgrep' --hidden foo . 2>/dev/null",
  }, IDX);
  // grep --type/-t pass through to tgrep like the rg flags do
  await policyCase("grep -rn needle . --type md", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n --type md needle ." }, IDX);
  await policyCase("grep -rn --type=cs --type-not md needle .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n --type cs --type-not md needle ." }, IDX);
  await policyCase("grep -rn --type-add 'web:*.html' -t web needle .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n --type-add 'web:*.html' -t web needle ." }, IDX);
  // rg has no --include; it becomes -g as it does for grep
  await policyCase("rg --include='*.ts' needle .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -g '*.ts' needle ." }, IDX);
  await policyCase("rg -n --include '*.ts' needle src", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -n -g '*.ts' needle src" }, IDX);
  await policyCase("rg -P 'a(?=b)' .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -P 'a(?=b)' ." }, IDX);
  await policyCase("rg -nP 'a(?=b)' .", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -n -P 'a(?=b)' ." }, IDX);
  // BSD/GNU -r implies -H, tgrep omits the file name for a single file operand
  const fixtureIdx = { ...IDX, cwd: FIXTURE };
  await policyCase("grep -rn needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -H --hidden -n needle src/app.ts" }, fixtureIdx);
  await policyCase("grep -Rn needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -H --hidden -n needle src/app.ts" }, fixtureIdx);
  await policyCase("grep --recursive -n needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' -H --hidden -n needle src/app.ts" }, fixtureIdx);
  await policyCase("grep -rn needle src", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n needle src" }, fixtureIdx);
  await policyCase("grep -rn needle src/app.ts src/util.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n needle src/app.ts src/util.ts" }, fixtureIdx);
  await policyCase("grep -rhn needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -I -n needle src/app.ts" }, fixtureIdx);
  await policyCase("grep -rnH needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n -H needle src/app.ts" }, fixtureIdx);
  await policyCase("grep -n needle src/app.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n needle src/app.ts" }, fixtureIdx);
  await policyCase("grep -rn needle missing.ts", "translate", { action: "rewrite", command: "tgrep search --index-path '/repo/.tgrep' --hidden -n needle missing.ts" }, fixtureIdx);
  console.log("policy tests ok");
}

async function runFlagParityExecTest() {
  const originalSortedOutput = async (command, args) => {
    const res = await pi.exec(command, args, { cwd: FIXTURE });
    return { code: res.code, lines: res.stdout.split("\n").filter(Boolean).sort() };
  };
  const translatedSortedOutput = async (command) => {
    const result = await applyBashPolicy(command, "translate", { cwd: FIXTURE });
    assert.equal(result.action, "rewrite", command);
    const res = await pi.exec("bash", ["-c", result.command], { cwd: FIXTURE });
    return { code: res.code, lines: res.stdout.split("\n").filter(Boolean).sort() };
  };

  const rgAvailable = (await pi.exec("rg", ["--version"])).code === 0;
  if (rgAvailable) {
    const parity = [
      ["rg -n --type md needle .", ["-n", "--type", "md", "needle", "."]],
      ["rg -P -n 'ne(?=ed)' .", ["-P", "-n", "ne(?=ed)", "."]],
      ["rg -n --include='*.ts' needle .", ["-n", "-g", "*.ts", "needle", "."]],
      ["grep -rn --type md needle .", ["-n", "--type", "md", "needle", "."]],
    ];
    for (const [command, rgArgs] of parity) {
      const expected = await originalSortedOutput("rg", rgArgs);
      assert.ok(expected.lines.length > 0, `no rg matches for ${command}`);
      assert.deepEqual(await translatedSortedOutput(command), expected, command);
    }
  }

  const singleFile = await translatedSortedOutput("grep -rn needle src/app.ts");
  assert.deepEqual(singleFile.lines, ['src/app.ts:4:  const needle = "gold";', "src/app.ts:5:  return search(needle);"]);
  const grepVersion = await pi.exec("grep", ["--version"]);
  if (/BSD/.test(grepVersion.stdout)) {
    assert.deepEqual(singleFile, await originalSortedOutput("grep", ["-rn", "needle", "src/app.ts"]));
  }
  console.log("flag parity exec tests ok");
}

async function runRedirectExecTest() {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-redirect-"));
  await mkdir(path.join(dir, "src/NServiceBus.Core"), { recursive: true });
  await writeFile(path.join(dir, "src/NServiceBus.Core/Host.cs"), "public class Host {}\nclass Other {}\n");
  const command =
    "grep -rniE --include=\"*.cs\" '^\\s*(public\\s+)?class' src/NServiceBus.Core 2>/dev/null | grep -v \"/obj/\" | sed \"s|x|y|\" | sort";
  const result = await applyBashPolicy(command, "translate", { indexPath: path.join(dir, ".tgrep") });
  assert.equal(result.action, "rewrite");
  assert.ok(result.command.includes("2>/dev/null"), "fd redirect must stay glued");
  assert.ok(!result.command.includes(" 2 >"), "fd digit must not leak as a tgrep path");
  let code = 0;
  let stdout = "";
  let stderr = "";
  try {
    const res = await execFileP("bash", ["-c", result.command], { cwd: dir, encoding: "utf8" });
    stdout = res.stdout;
    stderr = res.stderr;
  } catch (err) {
    code = typeof err.code === "number" ? err.code : 1;
    stdout = err.stdout ?? "";
    stderr = err.stderr ?? "";
  }
  assert.equal(code, 0, `rewritten command failed (code ${code}): ${stderr}`);
  assert.ok(stdout.includes("Host.cs"), `expected matches, got: ${stdout}`);
  assert.ok(!stderr.includes("IO error"), `unexpected IO error: ${stderr}`);
  await rm(dir, { recursive: true, force: true });
  console.log("redirect exec test ok");
}

async function runBackslashPatternExecTest() {
  const dir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-backslash-"));
  await writeFile(path.join(dir, "data.txt"), "foo\nfoobar\nbarfoo\n");
  const indexPath = path.join(dir, ".tgrep");
  const result = await applyBashPolicy(String.raw`rg -n "\bfoo\b" .`, "translate", { indexPath });
  assert.equal(result.action, "rewrite");
  assert.equal(result.command, String.raw`tgrep search --index-path '${indexPath}' -n '\bfoo\b' .`);
  let stdout = "";
  try {
    ({ stdout } = await execFileP("bash", ["-c", result.command], { cwd: dir, encoding: "utf8" }));
  } catch (err) {
    stdout = err.stdout ?? "";
  }
  const matches = stdout.split("\n").filter((line) => line.includes("foo"));
  assert.equal(matches.length, 1, `expected exactly one word-boundary match, got: ${JSON.stringify(stdout)}`);
  assert.match(matches[0], /data\.txt:1:/);
  await rm(dir, { recursive: true, force: true });
  console.log("backslash pattern exec test ok");
}

async function runWatchedToolsTests() {
  const watched = ["bash", "ctx_execute", "ctx_execute_file", "ctx_batch_execute"];

  let input = { language: "shell", code: "grep -rl foo src | head" };
  let r = await applyToolCallPolicy("ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "tgrep search --index-path '/repo/.tgrep' --hidden -l foo src | head");

  input = { language: "javascript", code: "const grep = 'grep foo';" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");
  assert.equal(input.code, "const grep = 'grep foo';");

  input = { language: "shell", code: "echo start\ngrep -rl foo src | head\necho done" };
  r = await applyToolCallPolicy("ctx_execute_file", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "echo start\ntgrep search --index-path '/repo/.tgrep' --hidden -l foo src | head\necho done");

  input = { commands: [{ label: "list", command: "ls src/" }, { label: "scan", command: "rg -n x ." }] };
  r = await applyToolCallPolicy("ctx_batch_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.commands[0].command, "ls src/");
  assert.equal(input.commands[1].command, "tgrep search --index-path '/repo/.tgrep' -n x .");

  input = { commands: [{ label: "cleanup", command: "grep -d skip foo .; rm x" }] };
  r = await applyToolCallPolicy("ctx_batch_execute", input, "translate", watched);
  assert.equal(r.action, "block");
  assert.match(r.reason ?? "", /cleanup/);

  input = { commands: [{ label: "scan", command: "grep -n foo . && ls" }] };
  r = await applyToolCallPolicy("ctx_batch_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.commands[0].command, "tgrep search --index-path '/repo/.tgrep' --hidden -n foo . && ls");

  input = { language: "shell", code: "grep -rl foo src" };
  r = await applyToolCallPolicy("mcp__context-mode__ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "tgrep search --index-path '/repo/.tgrep' --hidden -l foo src");

  const heredoc = "cat > filter.sh <<'EOF'\ngrep -rl foo src | head\nEOF";
  input = { language: "shell", code: heredoc };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");
  assert.equal(input.code, heredoc);

  // A grep after a heredoc is translated; the heredoc body is kept byte for byte, and the file it
  // just wrote is searched live.
  input = { language: "shell", code: "cat > f <<EOF\n<hi> it's\nEOF\ngrep -rl foo src" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "cat > f <<EOF\n<hi> it's\nEOF\ntgrep search --no-index -g '!.git' -g '!.tgrep' --hidden -l foo src");

  // Piping into grep runs unchanged, heredoc or not.
  const heredocThenPipe = "cat > a.csproj <<'EOF'\n<Project Sdk=\"x\">\nEOF\ndotnet build 2>&1 | grep -E \"warning\" | sort -u";
  input = { language: "shell", code: heredocThenPipe };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");
  assert.equal(input.code, heredocThenPipe);

  // PI_TGREP_BASH_POLICY=block still blocks piped grep in heredoc blocks.
  input = { language: "shell", code: heredocThenPipe };
  r = await applyToolCallPolicy("ctx_execute", input, "block", watched);
  assert.equal(r.action, "block");

  // A here-string is not a heredoc: the lines after it are still rewritten.
  input = { language: "shell", code: "cat <<< \"x\"\ngrep -rl foo src" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "cat <<< \"x\"\ntgrep search --index-path '/repo/.tgrep' --hidden -l foo src");

  process.env.PI_TGREP_WATCH_TOOLS = "custom_tool";
  const cfg = loadConfig();
  assert.ok(cfg.watchedTools.includes("custom_tool"));
  input = { command: "grep -rn foo ." };
  r = await applyToolCallPolicy("custom_tool", input, "translate", cfg.watchedTools, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.command, "tgrep search --index-path '/repo/.tgrep' --hidden -n foo .");
  delete process.env.PI_TGREP_WATCH_TOOLS;

  input = { language: "shell", code: "cd /repo && grep -rl needle src | head -3" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", undefined, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "cd /repo && tgrep search --index-path '/repo/.tgrep' --hidden -l needle src | head -3");

  input = { command: "grep -rn needle src" };
  r = await applyToolCallPolicy("bash", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.command, "tgrep search --index-path '/repo/.tgrep' --hidden -n needle src");

  input = { command: "grep -rn needle src" };
  r = await applyToolCallPolicy("bash", input, "translate", watched);
  assert.equal(r.action, "rewrite");
  assert.equal(input.command, "tgrep search --hidden -n needle src");

  input = { command: "rg foo /etc" };
  r = await applyToolCallPolicy("bash", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.command, "tgrep search foo /etc");

  input = { command: "rg --index-path /custom -n foo src" };
  r = await applyToolCallPolicy("bash", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.ok(!input.command.includes("'/repo/.tgrep'"), "must not double-inject --index-path");

  input = { language: "javascript", code: "const out = execSync(`grep -rn foo .`);" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "const out = execSync(`tgrep search --index-path '/repo/.tgrep' --hidden -n foo .`);");

  input = { language: "javascript", code: 'exec("grep -rl foo src");' };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched, IDX);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, 'exec("tgrep search --index-path \'/repo/.tgrep\' --hidden -l foo src");');

  input = { language: "javascript", code: 'execSync("grep -rn foo .");' };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, 'execSync("tgrep search --hidden -n foo .");');

  input = { language: "javascript", code: "execSync('grep -rn foo .');" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "execSync('tgrep search --hidden -n foo .');");

  input = { language: "javascript", code: "execSync('ls -la');" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");

  input = { language: "javascript", code: "// grep stuff\nls();" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");

  input = { language: "javascript", code: "execSync(cmd);" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");

  input = { language: "javascript", code: "execSync(`grep ${name} .`);" };
  r = await applyToolCallPolicy("ctx_execute", input, "translate", watched);
  assert.equal(r.action, "allow");

  input = { language: "javascript", code: "const out = spawnSync('grep -rn foo .');" };
  r = await applyToolCallPolicy("ctx_execute_file", input, "translate", watched);
  assert.equal(r.action, "rewrite");
  assert.equal(input.code, "const out = spawnSync('tgrep search --hidden -n foo .');");

  console.log("watched tools tests ok");
}

function runGrepArgsTests(repoDir) {
  const sub = path.join(repoDir, "src");
  const idx = { root: repoDir, indexDirExists: true };
  const subpath = buildTgrepArgs({ pattern: "needle" }, sub, idx);
  assert.ok(subpath.includes("--index-path"), "subpath search with index must inject --index-path");
  assert.ok(subpath.includes(path.join(repoDir, ".tgrep")));
  const atRoot = buildTgrepArgs({ pattern: "needle" }, repoDir, idx);
  assert.ok(atRoot.includes("--index-path"), "root search with index must inject --index-path");
  const outside = buildTgrepArgs({ pattern: "needle" }, "/etc", idx);
  assert.ok(!outside.includes("--index-path"), "search outside root must not inject");
  const noIndexDir = buildTgrepArgs({ pattern: "needle" }, sub, { root: repoDir, indexDirExists: false });
  assert.ok(!noIndexDir.includes("--index-path"), "missing index dir must not inject");
  const noRoot = buildTgrepArgs({ pattern: "needle" }, sub);
  assert.ok(!noRoot.includes("--index-path"), "no root context must not inject");
  console.log("grep args tests ok");
}

async function runGrepToolTests(repoDir) {
  const tool = createGrepToolOverride(pi);
  const ctx = { cwd: repoDir, ui: {} };
  const signal = undefined;

  const plain = await tool.execute("t1", { pattern: "needle" }, signal, undefined, ctx);
  assert.equal(plain.details.engine, "tgrep");
  assert.match(plain.content[0].text, /src\/app\.ts:\d+: /);
  assert.ok(!plain.content[0].text.includes("notes.log"), "gitignored file must be excluded");
  assert.ok(!plain.content[0].text.includes("secrets/"), "gitignored dir must be excluded");

  const limited = await tool.execute("t2", { pattern: "needle", limit: 1 }, signal, undefined, ctx);
  assert.equal(limited.details.matchLimitReached, 1);
  assert.match(limited.content[0].text, /1 matches limit reached/);

  const withCtx = await tool.execute("t3", { pattern: "haystack", context: 1, path: "docs" }, signal, undefined, ctx);
  assert.match(withCtx.content[0].text, /guide\.md-\d+- /);
  assert.match(withCtx.content[0].text, /guide\.md:\d+: The needle is in the haystack\./);

  const globbed = await tool.execute("t4", { pattern: "needle", glob: "*.md" }, signal, undefined, ctx);
  assert.ok(globbed.content[0].text.includes("guide.md"));
  assert.ok(!globbed.content[0].text.includes("app.ts"));

  const literal = await tool.execute("t5", { pattern: "a.b", literal: true, path: "src" }, signal, undefined, ctx);
  assert.equal(literal.content[0].text, "No matches found");

  const noMatch = await tool.execute("t6", { pattern: "zzznotfound" }, signal, undefined, ctx);
  assert.equal(noMatch.content[0].text, "No matches found");
  assert.equal(noMatch.details.engine, "tgrep");

  const ignoreCase = await tool.execute("t7", { pattern: "NEEDLE", ignoreCase: true, path: "docs" }, signal, undefined, ctx);
  assert.ok(ignoreCase.content[0].text.includes("guide.md"));

  console.log("grep tool tests ok");
}

async function runServerManagerTests(workDir) {
  const manager = new ServerManager(pi, {
    disabled: false,
    autoInstall: "never",
    bashPolicy: "translate",
    serveArgs: [],
    scope: "repo",
  });

  const root = await repoRoot(workDir);
  assert.equal(root, path.resolve(workDir));
  assert.equal(await repoRoot("/private/tmp"), null, "non-git directory must yield null repoRoot");

  const st = await manager.ensureRunning(root);
  assert.equal(st.kind, "server", `expected server, got ${JSON.stringify(st)}`);
  assert.equal(st.indexingComplete, true);

  const exclude = await readFile(path.join(root, ".git", "info", "exclude"), "utf-8");
  assert.match(exclude, /^\.tgrep\/$/m);

  const search = await pi.exec("tgrep", ["-n", "needle", "."], { cwd: workDir });
  assert.equal(search.code, 0);
  assert.match(search.stdout, /app\.ts/);

  const monitorDone = new Promise((resolve) => {
    void manager.monitor(root, () => {}, 5_000).then(resolve);
  });
  await monitorDone;

  assert.equal(await manager.stop(root), true);
  const after = await status(pi, root);
  assert.equal(after.kind, "index", `expected index-only after stop, got ${JSON.stringify(after)}`);

  console.log("server manager tests ok");
}

const repoDir = await mkdtemp(path.join(tmpdir(), "pi-tgrep-fixture-"));
await cp(FIXTURE, repoDir, { recursive: true });
await execFileP("git", ["init"], { cwd: repoDir });
try {
  await runPolicyTests();
  await runRedirectExecTest();
  await runBackslashPatternExecTest();
  await runFlagParityExecTest();
  await runWatchedToolsTests();
  runGrepArgsTests(repoDir);
  await runGrepToolTests(repoDir);
  await runServerManagerTests(repoDir);
} finally {
  await rm(repoDir, { recursive: true, force: true });
}
console.log("ALL HARNESS TESTS PASSED");
