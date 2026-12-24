/**
 * The sealing guard: private vault domains are explicit-entry, so the model's
 * built-in file tools must not reach a sealed domain's folder either.
 *
 * Sealing commonplace's own tools is not enough — Read/Grep/Glob/Bash can
 * open any file, so without this a sealed note is one `cat` away (review B1).
 * The guard matches only CONCRETE registered vault paths, so an unrelated
 * repo can never false-positive; an exception in the caller fails open.
 *
 * Pure — no `$`, no Node. The adapter in register.tsx computes the roots
 * (realpaths via `$.fs.stat`, lexical fallback) and passes the tool input.
 *
 * Rules, in order:
 *   1. A path argument UNDER a sealed root → deny (read or write).
 *   2. A write (Write/Edit/NotebookEdit) under a protected root
 *      (`.wiki/skills`, `.wiki/agents`) → deny: vault skills are authored by
 *      the user, never by the model (prompt-injection persistence, review B).
 *   3. A recursive scan (Grep, Glob, `grep -r`, `rg`, `find`, `ls -R`, …) or a
 *      shell glob whose root is an ANCESTOR of a sealed root → deny. Scanning
 *      the vault root would read the sealed folder as a side effect.
 * Deny text never names the domain — a deny that names it would itself leak
 * the existence of what is sealed.
 */

export type SealRoots = {
  /** Absolute, normalised: each sealed private-domain folder + `<vault>/.wiki/sealed`. */
  sealed: readonly string[];
  /** Absolute, normalised: `<vault>/.wiki/skills`, `<vault>/.wiki/agents`. */
  protectedWrite: readonly string[];
  /**
   * Denied UNDER but not as a scan ancestor: `.wiki/sealed` of a vault with
   * no sealed domain, so its root stays greppable (user rule Q9).
   */
  sealedNoScan?: readonly string[];
};

export const SEALED_DENY =
  "That path contains sealed vault content. Use vault_search / vault_note, " +
  "or narrow the path to a public folder.";
export const PROTECTED_DENY =
  "Vault skills and agents are authored by the user outside Claude; see /vault skills.";

/**
 * Lexical normalisation: resolve `.`/`..`, collapse slashes, strip trailing
 * `/`, and expand a leading `~`, `$HOME` or `${HOME}` — the shell expands all
 * three, so a literal `$HOME/…` read as a relative path under the cwd and let
 * a sealed note through.
 */
export function normalizePath(p: string, cwd: string, home = ""): string {
  let s = String(p ?? "").trim();
  if (!s) return "";
  const homeVar = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/.exec(s);
  if (homeVar) s = "~" + s.slice(homeVar[0].length);
  if (s === "~" || s.startsWith("~/")) s = (home || "/~") + s.slice(1);
  if (!s.startsWith("/")) s = `${cwd.replace(/\/+$/, "")}/${s}`;
  const out: string[] = [];
  for (const part of s.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

export const isUnder = (p: string, root: string) => p === root || p.startsWith(`${root}/`);
const isAncestorOf = (p: string, root: string) => p === root || root.startsWith(`${p === "/" ? "" : p}/`);
/** Path segments of `root` below its ancestor `p` (0 when equal). */
const levelsBelow = (p: string, root: string) => (p === root ? 0 : root.slice(p === "/" ? 1 : p.length + 1).split("/").length);

/**
 * A quoted or escaped `*`, `?` or `[` is a literal the shell never expands: a
 * regex or JSON argument (`echo '{"a":["./b"]}'`) read as a glob was denied as
 * a scan of the cwd. `shellWords(…, true)` swaps them for private-use
 * characters, which `hasGlob` does not match, and `unmark` puts them back.
 */
const GLOB_CHARS = "*?[";
const MARKS = "\uE000\uE001\uE002";
const markGlob = (ch: string) => MARKS[GLOB_CHARS.indexOf(ch)] ?? ch;
const unmark = (w: string) => w.replace(/[\uE000-\uE002]/g, (ch) => GLOB_CHARS[MARKS.indexOf(ch)]);

/** Shell-ish word split honouring single/double quotes and backslash escapes. */
export function shellWords(cmd: string, markQuoted = false): string[] {
  const quoted = (ch: string) => (markQuoted ? markGlob(ch) : ch);
  const words: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  let has = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"' && i + 1 < cmd.length) cur += quoted(cmd[++i]);
      else cur += quoted(ch);
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue; }
    if (ch === "\\" && cmd[i + 1] === "\n") { i++; continue; }
    if (ch === "\\" && i + 1 < cmd.length) { cur += quoted(cmd[++i]); has = true; continue; }
    if (/\s/.test(ch) || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
      if (has || cur) words.push(cur);
      cur = "";
      has = false;
      // A newline ends a command as `;` does.
      if (ch === "\n") words.push(";");
      else if (!/\s/.test(ch)) words.push(ch);
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has || cur) words.push(cur);
  return words;
}

/** Commands that run a heredoc body AS SHELL: judged word by word like the command line. */
const RUNS_SHELL = /(?:^|[\s;|&(])(?:bash|sh|zsh|dash|ksh|fish|eval|source|xargs|env)(?=[\s;|&)]|$)/;
/** Commands that run a heredoc body as CODE in another language. */
const RUNS_CODE = /(?:^|[\s;|&(])(?:python3?|node|deno|bun|perl|ruby|php|osascript)(?=[\s;|&)]|$)/;

/**
 * Separate heredoc bodies (`<<EOF … EOF`, `<<-`, quoted delimiters) from the
 * command line. A body stored to a file is data and dropped: code written
 * through one (a `/**` comment reads as a glob rooted at `/`) was denied as a
 * scan above every sealed folder. A body a shell would run stays in the
 * command text. A body an interpreter would run is returned as `code`, judged
 * by `codePaths` — shell-splitting Python or JS source finds globs in its
 * comments and strings. An unterminated heredoc keeps the rest as shell.
 */
export function splitHeredocs(cmd: string): { shell: string; code: string[] } {
  if (!cmd.includes("<<")) return { shell: cmd, code: [] };
  const lines = cmd.split("\n");
  const out: string[] = [];
  const code: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i++];
    out.push(line);
    const m = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/.exec(line);
    if (!m || line.includes("<<<")) continue;
    const strip = m[1] === "-";
    const end = i + lines.slice(i).findIndex((l) => (strip ? l.replace(/^\t+/, "") : l) === m[3]);
    // Unterminated: keep the rest and judge it, rather than trust it.
    if (end < i) {
      out.push(...lines.slice(i));
      break;
    }
    const body = lines.slice(i, end).join("\n");
    if (RUNS_SHELL.test(line)) out.push(body);
    else if (RUNS_CODE.test(line)) code.push(body);
    out.push(lines[end]);
    i = end + 1;
  }
  return { shell: out.join("\n"), code };
}

/** The command line with stored heredoc bodies dropped (interpreter bodies too: see splitHeredocs). */
export const stripHeredocs = (cmd: string): string => splitHeredocs(cmd).shell;

/**
 * Paths named in interpreter source: string literals and bare tokens that
 * start with `/` or `~`. A literal path under a sealed root is still caught,
 * and so is a glob with a real root (`<vault>/**`). A glob whose fixed part is
 * only `/` is skipped — in source that is a comment (`/**`, `/*`), and a real
 * scan of `/` would have to be written as one with no fixed segment at all.
 * Code can always build a path at runtime; this catches what it names.
 */
export function codePaths(body: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(/(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g)) out.push(m[2]);
  for (const m of body.matchAll(/(?:^|[\s(=,:[{])((?:~|\/)[^\s'"`(),;[\]{}]*)/g)) out.push(m[1]);
  return out.map((t) => t.trim()).filter((t) => t.startsWith("/") || t.startsWith("~"));
}

const RECURSIVE_CMDS = new Set(["rg", "find", "fd", "ag", "ack", "tree", "du", "fzf", "locate"]);
const RECURSE_FLAG = /^-[a-zA-Z]*[rR]/;
const looksLikePath = (w: string) =>
  w.startsWith("/") || w.startsWith("~") || w.startsWith(".") || w.includes("/") || /^\$(?:HOME|\{HOME\})$/.test(w);
const hasGlob = (w: string) => /[*?[]/.test(w);

/**
 * A path a tool call would touch. `scan`: it is a scan root, so an ancestor
 * of a sealed folder is denied too. `reach`: for a shell glob, how many
 * levels below `path` it can match (absent = unbounded).
 */
type Candidate = { path: string; scan: boolean; write: boolean; reach?: number; cd?: true };

/** Shell words that can stand before a command: `if cd x; then …`, `{ cd x; … }`. */
const LEADERS = new Set(["{", "!", "if", "then", "elif", "else", "while", "until", "do", "time", "builtin", "command"]);

/**
 * Where a Bash command's relative paths resolve, followed through `cd`,
 * `pushd` and `popd`. More than one directory only while a `cd` may have
 * failed (`missing`), when every one is judged. A target that cannot be read
 * (`cd "$X"`) leaves the directory as it was.
 */
class Dirs {
  now: string[];
  private prev: string[];
  private stack: string[][] = [];
  private subshells: { now: string[]; prev: string[]; stack: string[][] }[] = [];
  /** Where the shell still is if the last `cd` failed; joined once a command can run after a failure. */
  private failed: string[] = [];
  private readonly home: string;
  private readonly missing: ReadonlySet<string>;

  constructor(cwd: string, home: string, missing: ReadonlySet<string>) {
    this.now = [cwd];
    this.prev = [cwd];
    this.home = home;
    this.missing = missing;
  }

  /** Apply one simple command; answers the directories it enters, or null when it is not a `cd`. */
  enter(cmd: readonly string[]): string[] | null {
    const at = cmd.findIndex((w) => !LEADERS.has(w));
    const name = cmd[at];
    if (name !== "cd" && name !== "pushd" && name !== "popd") return null;
    const from = this.now;
    if (name === "popd") {
      this.now = this.stack.pop() ?? from;
      this.prev = from;
      return this.now;
    }
    const target = cmd.slice(at + 1).find((w) => w === "-" || !w.startsWith("-")) ?? (name === "cd" ? "~" : "-");
    if (target !== "-" && /[$`*?[]/.test(target.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, ""))) return [];
    const to = target === "-" ? this.prev : from.map((d) => normalizePath(unmark(target), d, this.home));
    if (name === "pushd") this.stack.push(from);
    if (to.some((d) => this.missing.has(d))) this.failed = [...new Set([...this.failed, ...from])];
    this.now = to;
    this.prev = from;
    return to;
  }

  /** An operator other than `&&`, which alone guarantees that the `cd` before it worked. */
  after(op: string) {
    if (op === "(") this.subshells.push({ now: this.now, prev: this.prev, stack: [...this.stack] });
    else if (op === ")") Object.assign(this, this.subshells.pop() ?? {});
    else if (this.failed.length) {
      this.now = [...new Set([...this.now, ...this.failed])];
      this.failed = [];
    }
  }
}

/** Paths a tool call would touch, and whether each is a recursive scan root. */
export function candidatePaths(
  tool: string,
  input: Record<string, unknown>,
  cwd: string,
  home = "",
  /** Directories a `cd` in the command names that do not exist (see `cdTargets`). */
  missing: ReadonlySet<string> = new Set(),
): Candidate[] {
  const norm = (p: string) => normalizePath(p, cwd, home);
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const out: Candidate[] = [];
  const write = tool === "Write" || tool === "Edit" || tool === "NotebookEdit" || tool === "MultiEdit";

  if (tool === "Grep" || tool === "Glob") {
    const root = str("path") || cwd;
    out.push({ path: norm(root), scan: true, write: false });
    // A Glob pattern can itself be absolute (`/vault/**/x.md`).
    const pat = str("pattern");
    if (tool === "Glob" && pat.startsWith("/")) {
      const fixed = pat.split("/").filter((seg) => !hasGlob(seg));
      out.push({ path: norm(fixed.join("/") || "/"), scan: true, write: false });
    }
    return out;
  }
  if (tool === "Bash") {
    const split = splitHeredocs(str("command"));
    for (const t of split.code.flatMap(codePaths)) {
      if (hasGlob(t)) {
        const segs = t.split("/");
        const fixed = segs.filter((_, i, a) => !a.slice(0, i + 1).some(hasGlob));
        const root = norm(fixed.join("/") || "/");
        const reach = segs.some((s) => s.includes("**")) ? Infinity : segs.length - fixed.length;
        if (root !== "/") out.push({ path: root, scan: true, write: false, reach });
      } else {
        out.push({ path: norm(t), scan: false, write: false });
      }
    }
    const words = shellWords(split.shell, true);
    const dirs = new Dirs(normalizePath(cwd, "/"), home, missing);
    const add = (p: string, rest: Omit<Candidate, "path" | "write">) => {
      for (const d of dirs.now) out.push({ path: normalizePath(unmark(p), d, home), write: false, ...rest });
    };
    // Judge each simple command (split on ; | & and parens) separately.
    let cmd: string[] = [];
    let redirect = false;
    const flush = () => {
      if (cmd.length === 0) return;
      // An argument another shell or interpreter will run is expanded there.
      const line = cmd.join(" ");
      if (RUNS_SHELL.test(line) || RUNS_CODE.test(line)) cmd = cmd.map(unmark);
      // The word after `<` or `>` is a file, not a command.
      if (redirect && looksLikePath(cmd[0]) && !hasGlob(cmd[0])) add(cmd[0], { scan: false });
      const entered = redirect ? null : dirs.enter(cmd);
      if (entered) {
        for (const path of entered) out.push({ path, scan: false, write: false, cd: true });
        cmd = [];
        return;
      }
      const name = cmd[0].split("/").pop() ?? "";
      const recursive =
        RECURSIVE_CMDS.has(name) ||
        ((name === "grep" || name === "egrep" || name === "ls" || name === "cp" || name === "rsync" || name === "zip" || name === "tar" || name === "chmod" || name === "chown") &&
          cmd.slice(1).some((a) => RECURSE_FLAG.test(a) || a === "--recursive"));
      for (const w of cmd.slice(1)) {
        if (w.startsWith("-") && !w.includes("/")) continue;
        // `--flag=/path` forms
        const val = w.includes("=") && w.startsWith("-") ? w.slice(w.indexOf("=") + 1) : w;
        if (!looksLikePath(val)) {
          // `cp -R <folder> …`: a bare name is a path too when the command takes whole folders.
          if (recursive && !hasGlob(val)) add(val, { scan: false });
        } else if (!hasGlob(val)) {
          add(val, { scan: recursive });
        } else {
          const segs = val.split("/");
          const fixed = segs.filter((_, i, a) => !a.slice(0, i + 1).some(hasGlob));
          // How many levels below its fixed root the glob reaches: a
          // one-level `ls <dir>/*.png` cannot touch a sealed folder two
          // levels down, and denying it blocked ordinary work in every repo.
          // `**` (zsh, bash globstar) or a recursive command reach all.
          const reach = recursive || segs.some((s) => s.includes("**")) ? Infinity : segs.length - fixed.length;
          add(fixed.join("/") || (val.startsWith("/") ? "/" : "."), { scan: true, reach });
        }
      }
      // A recursive tool given no path scans the cwd.
      if (recursive && !cmd.slice(1).some((w) => !w.startsWith("-") && looksLikePath(w))) {
        add(".", { scan: true });
      }
      cmd = [];
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (![";", "|", "&", "(", ")", "<", ">"].includes(w)) {
        cmd.push(w);
        continue;
      }
      flush();
      redirect = w === "<" || w === ">";
      // The second `&` of `&&` was read with the first.
      if (w === "&" && words[i + 1] === "&") i++;
      else if (!redirect) dirs.after(w);
    }
    flush();
    return out;
  }
  for (const k of ["file_path", "path", "notebook_path"]) {
    const v = str(k);
    if (v) out.push({ path: norm(v), scan: false, write });
  }
  return out;
}

/** The directories a Bash command's `cd`s enter, for the adapter to look for. */
export const cdTargets = (tool: string, input: Record<string, unknown>, cwd: string, home = ""): string[] =>
  tool === "Bash" ? [...new Set(candidatePaths(tool, input, cwd, home).filter((c) => c.cd).map((c) => c.path))] : [];

/**
 * The verdict. `null` = allow. Never throws on odd input; the adapter still
 * wraps it so a bug fails open.
 */
export function checkSealedAccess(
  tool: string,
  input: Record<string, unknown>,
  roots: SealRoots,
  cwd: string,
  home = "",
  missing: ReadonlySet<string> = new Set(),
): { deny: string } | null {
  const noScan = roots.sealedNoScan ?? [];
  if (roots.sealed.length === 0 && roots.protectedWrite.length === 0 && noScan.length === 0) return null;
  for (const c of candidatePaths(tool, input, cwd, home, missing)) {
    if (!c.path) continue;
    if (roots.sealed.some((r) => isUnder(c.path, r)) || noScan.some((r) => isUnder(c.path, r))) {
      return { deny: SEALED_DENY };
    }
    if (c.write && roots.protectedWrite.some((r) => isUnder(c.path, r))) return { deny: PROTECTED_DENY };
    // A bounded glob is denied only if it reaches the sealed folder itself
    // (matching the folder is enough: `ls <parent>/*` lists its contents).
    if (c.scan && roots.sealed.some((r) => isAncestorOf(c.path, r) && (c.reach ?? Infinity) >= levelsBelow(c.path, r))) {
      return { deny: SEALED_DENY };
    }
  }
  return null;
}
