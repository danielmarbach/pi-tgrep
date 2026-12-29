# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries describe changes from the perspective of someone installing or using
pi-tgrep — what changed for them, not how it was implemented internally.

## [Unreleased]

## [0.8.0] - 2026-12-29

### Changed

- Steps aside automatically when another extension runs the tools remotely, such as
  [pi-boat](https://github.com/danielmarbach/pi-boat) in a boat session, so `PI_TGREP_DISABLED=1`
  is no longer needed with `pi --boat`. The remote extension emits `pi:tools-remote` on
  `pi.events` with `{ active: true, source }`; pi-tgrep then registers no `grep` tool, starts no
  tgrep server or index for the local checkout, and leaves shell grep commands unchanged. If the
  announcement arrives after startup, it stops a server it started and withdraws its `grep` tool.

## [0.7.1] - 2026-12-27

### Changed

- States its supported Node.js versions: 22.19 and newer, as pi does.

## [0.7.0] - 2026-12-21

### Fixed

- A search right after a file changed no longer returns the file's old contents. The tgrep
  server can lag behind a write, so a search later in the same shell command than a write
  (`sed -i … && grep -rn …`), or within 3 seconds of an `edit`, `write` or file-changing shell
  call, scans the files directly instead of asking the index.
- A shell grep with `/dev/null` as a file operand (`grep -n x /dev/null file`, often used to force
  file name prefixes) runs unchanged instead of failing with `tgrep: Not a directory`. A
  `2>/dev/null` redirect is still translated.
- A translated shell search piped into a reader that stops early (`grep … | head -5`) no longer
  shows `tgrep: Broken pipe (os error 32)` next to the matches, nor, with a server running,
  `Server unavailable or incompatible (Broken pipe …)`; grep stops quietly there too.
  Other tgrep errors are still shown, and under `set -o pipefail` the command still fails, as
  grep's does.

### Changed

- Built and tested against pi 1.10 (previously pi 0.85). The `grep` tool override uses the tool
  execution context pi 1.x passes to tools.

## [0.6.0] - 2026-11-22

### Fixed

- The `grep` tool no longer loses the intended alternation when a pattern like
  `new HomeRenderer|HomeRenderer(` is not a valid regex: it first escapes only the invalid
  characters and searches `new HomeRenderer|HomeRenderer\(`, and only then falls back to a fully
  literal search. The notice now reads `searched as <repaired pattern>` in that case.
- `cd ~` / `cd ~/proj && grep …` is now translated against the index of that directory instead of
  running unchanged, and `grep -r pattern ~/file.txt` keeps the `file:` prefix on every match.
- `rg PATTERN` and `grep -r PATTERN` without a path operand (`rg -l Foo --type cs`,
  `grep -rn Foo --include="*.cs"`) are now translated to `tgrep search` instead of running a
  full scan unchanged; `grep -r` keeps its `./` output prefix.
- A grep that filters a pipe (`git ls-files -z | grep -zv Tests/ | xargs …`) is no longer blocked
  when it uses a flag tgrep can't translate; it runs unchanged. Greps that scan files still block
  on such flags.
- A grep that reads a process substitution (`grep -c x <(cmd)`, `diff <(…) <(…)`) is no longer
  blocked as a `<` stdin redirect; it runs unchanged, and a tree scan inside `<(…)` / `>(…)` is
  translated in place.
- `A=$(git grep -l X -- src)` and other assignments or words that wrap a command substitution,
  backticks or `${…}` are no longer rewritten into `A=$(git tgrep search …)`, which failed with
  `git: 'tgrep' is not a git command`. A `$(…)` inside double quotes
  (`echo "n: $(grep -c x f)"`) is judged like any other substitution instead of having its
  quotes end the string.
- `grep`/`rg` commands inside single-quoted or backslash-escaped JavaScript strings passed to
  `exec`/`execSync` in `ctx_execute` are now translated to `tgrep search` instead of being
  blocked, and argv-style calls such as `execFileSync('rg', ['--files', …])` run unchanged.
- `ctx_execute` scripts that build a command with a template interpolation (`${…}`) or pass it
  through a helper (`run(cmd)`) are no longer blocked wholesale: only a script containing a grep
  that would bypass the index is blocked, so harmless uses such as `… | grep -v x` or "grep" in a
  prompt run as written.
- `grep -E`/`egrep` patterns with a backslash inside a bracket expression (`[A-Za-z0-9_.\-]`,
  `[<>\[\]]`) now run unchanged instead of being translated: real grep reads that backslash
  literally while tgrep read it as an escape, so the translation matched different lines.
- `grep -r pattern dir/*.csproj` keeps the `file:` prefix on every match when the glob expands to
  a single file, as real `grep -r` prints it.
- A translated `grep -c` now prints a `0` count for files without a match, as grep does, instead
  of omitting them (`grep -c foo file.ts` printed nothing when `foo` was absent).
- A translated `grep` now searches hidden files and directories such as `.github/` and
  `.mnemonic/`, as grep does, instead of silently skipping them
  (`grep -rn --include='*.yml' needle .` found nothing in `.github/workflows/`).
- A translated `grep` or `rg` command that repeats a flag (`grep -n 'export MODEL=' -n SKILL.md`,
  `-i … -i`, `-A 1 -A 2`) no longer fails with tgrep's `cannot be used multiple times` error; a
  repeated flag with a value keeps its last value, as grep does.
- A grep or rg that ends its options with `--` (`grep -nF -- "--allow-tool shell" file`) keeps the
  `--` in its translation, so a pattern starting with a dash is searched for instead of failing as
  an unknown tgrep flag.
- `( … )` subshell groups are understood: `grep -n x f && (nohup cmd &)` is no longer blocked as a
  backgrounded grep, a grep that opens a group (`(grep -rn x src)`) is translated, and a `cd` inside a
  group (`(cd /other && grep -rn x .)`) searches that directory's index instead of the session's.

## [0.5.0] - 2026-10-16

### Added

- `grep --type cs` / `-t cs`, `--type-not` and `--type-add` are now translated to tgrep instead
  of being blocked as unrecognized flags.
- `rg --include='*.ts'` (which `rg` itself rejects) is now translated to `-g '*.ts'`, as
  `grep --include` already was, and `rg -P` is translated like `rg --pcre2`.
- The `grep` tool retries a pattern that is not a valid regex (`Generate(`, `Handle(Foo|Bar`) as a
  literal string instead of failing, and says so at the end of the result
  (`[pi-tgrep] pattern is not a valid regex; searched literally`).
- The `grep` tool accepts several paths in one string (`path: "src tests"`) when every
  whitespace-separated part exists.
- A `Path not found` error from the `grep` tool now names the nearest existing parent directory and
  lists up to 20 of its entries.

### Changed

- `grep` patterns written in basic regular expression syntax are now converted and sent to
  tgrep instead of running the original `grep` untranslated. This covers the common
  `grep -rn 'foo\|bar' src` alternation, `\(`/`\)` groups, `\{n,m\}` intervals, `\+`/`\?` and
  `\<`/`\>` word boundaries, and literal `( ) { } + ? |` such as `grep -n 'Project(' x.sln`.
  Back-references and anything else that can't be converted with certainty still run the
  original `grep`.
- A grep inside `$(…)` or backticks is no longer blocked outright. Stdin filters
  (`X=$(git ls-files | grep -v obj/)`, `for f in $(ls | grep ts)`) and commands that merely
  mention `rg` (`X=$(which rg)`) run unchanged, and a real tree scan
  (`for f in $(grep -rl X src | grep -v obj/)`) is now translated in place. It is still blocked
  when an in-place rewrite is unsafe: a backgrounded grep or unsupported flag inside it,
  unparseable quoting, or a backtick body with backslash escapes.

### Fixed

- Searching inside a git-ignored path (`bin/Debug`, `obj/`, `node_modules/pkg`, or a file within
  them) with the `grep` tool or a translated `grep`/`rg` command no longer reports "No matches
  found" for a place that has matches; it now returns the same hits as ripgrep. Searches of
  normal directories still skip their ignored files.
- `rg --files` is no longer translated into a failing `tgrep search` command. `rg --files`,
  `rg --type-list`, `rg --help`/`-h`, `rg --version` and `grep --help`/`--version` now run
  unchanged.
- `grep -rn pattern file` now keeps the file name prefix when translated (`grep -r` prints it
  even for one file; tgrep omitted it).
- A literal `$` or `^` in the middle of a plain `grep` pattern (`grep -rn 'costs $5' .`) and a
  leading `*` (`grep -rn '*.ts' .`) were passed to tgrep as regex operators, so the translated
  command matched nothing or something else. They now match literally, as in `grep`.
- When both tgrep and the ripgrep fallback fail, the `grep` tool error now includes tgrep's reason
  instead of a bare `tgrep exited with code 2`.

## [0.4.0] - 2026-10-01

### Changed

- A `grep` after a shell keyword on the same line (`do grep …`, `then grep …`, `else grep …`,
  `if grep -q …; then`, `while grep …`, `! grep …`, `{ grep …`) is now translated like any other,
  instead of running unchanged. A grep in a condition with a flag tgrep can't translate
  (`if grep -qz …`) is now blocked, as it is on its own line. Grep inside a `case` arm or a
  `( … )` subshell still runs unchanged.
- A `cd` under `if` / `then` / `do` is treated as an unknown directory for the commands after it,
  since it may run conditionally or repeatedly.
- A `grep` on its own line in a multi-line `bash` command or `ctx_execute` / `ctx_execute_file`
  shell script is now translated like any other, including after a heredoc, instead of running
  unchanged (or, after a heredoc in a script, being blocked). `# comments` are ignored.
- Each `grep` in a script uses the index of the directory it runs in, following `cd` lines. After
  a `cd` whose target can't be resolved (`cd "$DIR"`, `cd ~/x`), later greps run unchanged until
  an absolute `cd`.
- A rewritten command keeps your original spacing around `;`, `&&`, `||` and `|` (for example
  `a; grep …` becomes `a; tgrep search …`, not `a ; tgrep search …`).
- A stdin redirect (`<`) or `&` backgrounding now blocks only the grep it applies to, not every
  other command in the same script.
- A grep inside a multi-line `$( … )` in a `ctx_execute` / `ctx_execute_file` script is now
  blocked, as it already was in `bash`; before, the script scan translated it line by line.

### Fixed

- A `>` inside a trailing `# comment` after a grep (`grep foo src # a > b`) is no longer treated
  as a redirect, which made the rewrite create or truncate a file.
- A shell string like `$'it\'s'` elsewhere in a script no longer makes the whole script fail with
  "quoting couldn't be parsed"; only a grep with unparseable quoting is blocked.
- A quoted environment prefix (`FOO='a b' grep …`) keeps its quotes in the rewritten command
  instead of becoming `FOO=a b tgrep …`.
- A `cd` that feeds a pipe or runs in the background no longer changes the directory used to find
  the index for later commands.
- A grep that reads a here-string (`grep foo <<< "x"`) runs unchanged instead of being mistranslated.
- A backslash-newline line continuation in a grep command is no longer passed to `tgrep` as a
  literal argument.

## [0.3.3] - 2026-10-01

### Fixed

- Shell commands that contain a heredoc (`cat > f <<'EOF' … EOF`) next to a `grep` are no longer
  rejected. The heredoc body was scanned as shell, so a `<` (for example XML) was reported as
  "Input redirected via <" and an apostrophe as "quoting couldn't be parsed". Heredoc bodies are
  now left untouched, and here-strings (`<<<`) are allowed.
- `ctx_execute` / `ctx_execute_file` shell code that contains a heredoc no longer blocks a
  `cmd | grep x` pipe (with a misleading `PI_TGREP_BASH_POLICY=block` message), and a here-string
  (`<<<`) is no longer mistaken for a heredoc that hid the grep lines after it from translation.

## [0.3.2] - 2026-09-27

### Fixed

- Shell `grep` patterns with an unescaped `| ( ) { } + ?` (literal in basic regex, but a regex
  operator in tgrep's engine) are no longer silently mistranslated, which could match far more
  than the original pattern or fail with a regex parse error. These now run as plain `grep`
  unchanged.

## [0.3.1] - 2026-09-26

### Fixed

- A translated shell grep with an empty pattern (`grep -c "" file`, often used to count lines)
  no longer loses the pattern. Before, the file name became the pattern and the command printed
  nothing.
- Unquoted globs, `~` and brace expansions in translated shell greps (`grep -n foo src/*.ts`)
  expand again. Before, they reached tgrep as literal text and failed with an IO error.
- Shell greps over a variable or command substitution (`grep -n foo "$f"`, `grep -rn "$PAT" src`)
  no longer search for the literal text `$f`/`$PAT`. They now run unchanged.
- JavaScript run through `ctx_execute` is no longer blocked just for calling `RegExp.exec` (or any
  other `.exec`/`.spawn` method that isn't `child_process`). Unextractable `child_process` calls
  are now only blocked when the code mentions grep at all.

### Changed

- When a translated shell grep fails or prints nothing, the tool result now shows which
  `tgrep search` command ran in place of the original, so the model can tell a real empty
  result from a translation problem instead of assuming grep is blocked.
- Shell greps over `$(…)`, backtick or `$var` file lists, and commands behind a dynamic
  `cd "$DIR" && …`, now run unchanged instead of being blocked. A grep nested inside `$(…)`
  or backticks is still blocked.
- `a || grep …` is split and translated like `&&` instead of being blocked.
- Block messages now say what triggered them (for example command substitution, stdin
  redirect, or the specific unsupported flag) and mention that piping into grep runs unchanged.

## [0.2.3] - 2026-09-18

### Fixed

- Shell `grep`/`rg` commands are now translated to `tgrep search` instead of the bare default
  query mode, which could hang indefinitely and spawn an orphaned server when no tgrep server
  was running for the searched directory.
- A translated command now uses the index of the directory it actually runs in (the leading
  `cd` target when present), so `cd /other/repo && grep …` searches that repo's index rather
  than the session repo's.
- When the searched directory has no index yet (for example during the initial index
  build), the translated `tgrep search` scans the files directly instead of rebuilding an
  index beside the searched path, so the very first search of a session still works.

## [0.2.2] - 2026-09-16

### Fixed

- Compound shell commands joined with `&&` or `;` that contain a `grep`/`rg` call no longer
  block the entire command. Only the search part is rewritten to use the tgrep index and the
  rest of the command runs unchanged. The whole command is still blocked when its search part
  cannot be translated, or when it uses command substitution, backticks, background `&`, or
  input redirection.

## [0.2.1] - 2026-09-16

### Fixed

- Shell `grep`/`rg` commands that use backslash escapes (for example `\b`, `\d`, `\.`) are
  rewritten to `tgrep` with the pattern preserved, instead of being corrupted into a pattern
  that matched nothing.
- The message shown when a shell search is blocked now points at the index-backed `grep` tool
  and tells you to pass `--index-path` when running `tgrep` yourself, instead of suggesting a
  bare `tgrep` run that only looks for the index next to the searched path.

## [0.2.0] - 2026-09-16

### Changed

- npm installs now carry only what runs: the extension, its sources, README, changelog, and
  license. Test fixtures and CI workflow files are no longer downloaded with the package.

## [0.1.0] - 2026-09-16

### Added

- Auto-indexing of the enclosing git repo via a shared, file-watching `tgrep serve` daemon.
- A `grep` tool that transparently routes searches through the trigram index, with fallback
  to ripgrep when the index isn't ready yet.
- A shell policy hook that translates `grep`/`rg` shell commands (including inside pipelines)
  to `tgrep`, with `translate` / `block` / `warn` / `off` modes via `PI_TGREP_BASH_POLICY`.
- Graceful degradation when the `tgrep` binary is missing, with an optional one-time
  Homebrew install prompt (`PI_TGREP_AUTO_INSTALL`).
