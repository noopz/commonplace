/**
 * Sealing guard — plan §4.5 tests 21-25 on an invented vault layout.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSealedAccess, normalizePath, shellWords, SEALED_DENY, PROTECTED_DENY } from "./seal.ts";

const V = "/vaults/acme";
const GAMMA = `${V}/04 - Explorations/Gamma`;
const roots = {
  sealed: [GAMMA, `${V}/.wiki/sealed`],
  protectedWrite: [`${V}/.wiki/skills`, `${V}/.wiki/agents`],
};
const check = (tool: string, input: Record<string, unknown>, cwd = "/repos/app") =>
  checkSealedAccess(tool, input, roots, cwd, "/home/u");

test("21: Read under a sealed folder is denied; once open (not in roots) allowed", () => {
  assert.deepEqual(check("Read", { file_path: `${GAMMA}/Gamma Term.md` }), { deny: SEALED_DENY });
  assert.equal(checkSealedAccess("Read", { file_path: `${GAMMA}/Gamma Term.md` }, { sealed: [], protectedWrite: [] }, "/"), null);
  assert.equal(check("Read", { file_path: `${V}/02 - Research/Alpha/Alpha Report.md` }), null);
  // .. tricks are normalised away
  assert.deepEqual(check("Read", { file_path: `${V}/02 - Research/../04 - Explorations/Gamma/x.md` }), { deny: SEALED_DENY });
  // prefix sibling is not inside
  assert.equal(check("Read", { file_path: `${V}/04 - Explorations/Gamma2/x.md` }), null);
});

test("22: Grep/Glob over an ancestor of a sealed root is denied; a public folder is fine", () => {
  assert.deepEqual(check("Grep", { pattern: "x", path: V }), { deny: SEALED_DENY });
  assert.deepEqual(check("Grep", { pattern: "x", path: `${V}/.wiki` }), { deny: SEALED_DENY });
  assert.equal(check("Grep", { pattern: "x", path: `${V}/02 - Research/Alpha` }), null);
  assert.deepEqual(check("Grep", { pattern: "x" }, V), { deny: SEALED_DENY }, "no path = cwd = vault root");
  assert.deepEqual(check("Glob", { pattern: `${V}/**/*.md` }), { deny: SEALED_DENY });
  assert.equal(check("Glob", { pattern: "**/*.ts" }), null, "unrelated repo");
  assert.deepEqual(check("Read", { file_path: `${V}/.wiki/sealed/names.json` }), { deny: SEALED_DENY });
  assert.equal(check("Read", { file_path: `${V}/.wiki/graph/manifest.json` }), null);
});

test("23: Bash recursive scans and direct reads of sealed paths are denied", () => {
  assert.deepEqual(check("Bash", { command: `grep -r term "${V}"` }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: `rg term ${V.replace("/acme", "/acme/")}` }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: `cat "${V}/.wiki/sealed/legacy/concept-index.private.jsonl"` }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: `ls '${GAMMA}'` }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: `cat ${V}/*/Gamma/*.md` }), { deny: SEALED_DENY }, "glob rooted above sealed");
  assert.deepEqual(check("Bash", { command: `find .` }, V), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: `echo hi && grep -rn x` }, V), { deny: SEALED_DENY });
  // Non-recursive reads of public files and anything in an unrelated repo pass.
  assert.equal(check("Bash", { command: `cat "${V}/02 - Research/Alpha/Alpha Report.md"` }), null);
  assert.equal(check("Bash", { command: `ls ${V}` }), null, "a non-recursive ls of the root lists names only");
  assert.equal(check("Bash", { command: "grep -rn TODO src/ && npm test" }), null);
  assert.equal(check("Bash", { command: "git log --oneline | head -5" }), null);
});

test("$HOME, ${HOME} and ~ resolve to the home directory", () => {
  const home = "/home/u";
  const vault = `${home}/notes/acme`;
  const sealed = { sealed: [`${vault}/Gamma`], protectedWrite: [] };
  const at = (command: string, cwd = "/opt/work/repo") => checkSealedAccess("Bash", { command }, sealed, cwd, home);
  assert.deepEqual(at(`cat $HOME/notes/acme/Gamma/a.md`), { deny: SEALED_DENY });
  assert.deepEqual(at(`cat "\${HOME}/notes/acme/Gamma/a.md"`), { deny: SEALED_DENY });
  assert.deepEqual(at(`cat ~/notes/acme/Gamma/a.md`), { deny: SEALED_DENY }, "cwd outside /Users and /home");
  assert.deepEqual(at(`grep -r x $HOME`), { deny: SEALED_DENY });
  assert.equal(at(`cat $HOME/notes/acme/Public/a.md`), null);
  assert.equal(normalizePath("$HOMER/x", "/c", home), "/c/$HOMER/x", "only the exact variable expands");
});

test("a shell glob is a scan only as deep as it reaches", () => {
  const home = "/home/u";
  const sealed = { sealed: [`${home}/notes/acme/Gamma`], protectedWrite: [] };
  const at = (command: string) => checkSealedAccess("Bash", { command }, sealed, "/repos/app", home);
  assert.equal(at(`ls ~/notes/*.png`), null, "one level cannot reach two down");
  assert.equal(at(`mv ~/notes/*.pdf ~/Documents/`), null);
  assert.deepEqual(at(`ls ~/notes/acme/*`), { deny: SEALED_DENY }, "matching the sealed folder lists it");
  assert.deepEqual(at(`cat ~/notes/*/Gamma/a.md`), { deny: SEALED_DENY });
  assert.deepEqual(at(`ls ~/notes/**/*.md`), { deny: SEALED_DENY }, "** reaches every level");
  assert.deepEqual(at(`grep -r x ~/notes/*`), { deny: SEALED_DENY }, "a recursive command reaches every level");
});

test("24: model writes into vault skills/agents are denied; sealed edits too", () => {
  assert.deepEqual(check("Write", { file_path: `${V}/.wiki/skills/alpha/SKILL.md`, content: "x" }), { deny: PROTECTED_DENY });
  assert.deepEqual(check("Edit", { file_path: `${V}/.wiki/agents/beta.md` }), { deny: PROTECTED_DENY });
  assert.equal(check("Read", { file_path: `${V}/.wiki/skills/alpha/SKILL.md` }), null, "reading is fine");
  assert.deepEqual(check("Edit", { file_path: `${GAMMA}/Gamma Term.md` }), { deny: SEALED_DENY });
});

test("deny text never names the sealed domain", () => {
  const v = check("Read", { file_path: `${GAMMA}/Gamma Term.md` });
  assert.doesNotMatch(v!.deny, /gamma/i);
});

test("helpers: path normalisation and shell word split", () => {
  assert.equal(normalizePath("~/x/../y", "/c", "/home/u"), "/home/u/y");
  assert.equal(normalizePath("a/./b//", "/c"), "/c/a/b");
  assert.deepEqual(shellWords(`grep -r "a b" 'c d' e\\ f;ls`), ["grep", "-r", "a b", "c d", "e f", ";", "ls"]);
});

test("a heredoc body is data: code written through one is not a scan above sealed folders", () => {
  const doc = ["cat > src/a.ts <<'EOF'", "/**", " * A comment.", " */", "export const a = 1;", "EOF", "npm test"].join("\n");
  assert.equal(check("Bash", { command: doc }), null);
  const dash = ["cat <<-END > b.ts", "\t/** x */", "\tEND"].join("\n");
  assert.equal(check("Bash", { command: dash }), null);
});

test("a heredoc a shell or interpreter would run is still judged, and so is an unterminated one", () => {
  const run = (head: string) => [head, `cat "${GAMMA}/Gamma Term.md"`, "EOF"].join("\n");
  assert.deepEqual(check("Bash", { command: run("bash <<'EOF'") }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: run("cat <<EOF | sh") }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: run("python3 - <<EOF") }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: ["cat <<EOF", `see "${GAMMA}/x.md"`].join("\n") }), { deny: SEALED_DENY });
  // Paths outside the heredoc are judged as before.
  assert.deepEqual(check("Bash", { command: ["cat > a.txt <<EOF", "hi", "EOF", `cat "${GAMMA}/y.md"`].join("\n") }), { deny: SEALED_DENY });
});

test("interpreter heredocs are judged as code: comments are not scans, named sealed paths still are", () => {
  const py = (body: string[]) => ["python3 - <<'EOF'", ...body, "EOF"].join("\n");
  // Source that writes TypeScript doc comments through Python.
  assert.equal(check("Bash", { command: py([`s = '''/**`, " * Doc.", ` */'''`, "open('src/a.ts','w').write(s)"]) }), null);
  assert.equal(check("Bash", { command: py(["# /* a C-style note */", "x = 1 /2"]) }), null);
  assert.deepEqual(check("Bash", { command: py([`open("${GAMMA}/Gamma Term.md").read()`]) }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: py([`import glob; glob.glob("${V}/**/*.md")`]) }), { deny: SEALED_DENY });
  assert.deepEqual(check("Bash", { command: ["node <<EOF", `require("fs").readdirSync('${V}/.wiki/sealed')`, "EOF"].join("\n") }), { deny: SEALED_DENY });
  // A shell heredoc keeps shell judging: a bare /** there is still a scan of /.
  assert.deepEqual(check("Bash", { command: ["bash <<'EOF'", "ls /**", "EOF"].join("\n") }), { deny: SEALED_DENY });
});

const denied = { deny: SEALED_DENY };
const EX = `${V}/04 - Explorations`;

test("cd moves where later paths resolve: into a sealed folder's parent, or out of the vault", () => {
  const sh = (command: string, cwd = V) => check("Bash", { command }, cwd);
  // Out of the vault: the scan is of the other repo.
  assert.equal(sh("cd /repos/app; grep -rn foo hooks"), null);
  assert.equal(sh("cd /repos/app && ls -R ."), null);
  assert.equal(sh("cd /repos/app\ngrep -rn foo\nfind ."), null);
  // Toward a sealed folder, in one step or several.
  assert.deepEqual(sh('cd "04 - Explorations" && cat Gamma/a.md'), denied);
  assert.deepEqual(sh(`cd "${EX}"; cat ./Gamma/a.md`, "/repos/app"), denied);
  assert.deepEqual(sh(`cd "${EX}"\ncat Gamma/a.md`, "/repos/app"), denied);
  assert.deepEqual(sh('cd "04 - Explorations" && cd Gamma && cat a.md'), denied, "a bare folder name is a cd target");
  assert.deepEqual(sh(`cd ${V} && grep -rn x`, "/repos/app"), denied, "a scan of the new directory");
  assert.deepEqual(sh(`if cd "${EX}"; then cat Gamma/a.md; fi`, "/repos/app"), denied);
  assert.deepEqual(sh(`{ cd "${EX}"; cat Gamma/a.md; }`, "/repos/app"), denied);
  assert.deepEqual(sh(`pushd "${EX}" >/dev/null && cat Gamma/a.md`, "/repos/app"), denied);
  assert.equal(sh('cd "02 - Research/Alpha" && grep -rn x .'), null, "a public folder stays scannable");
});

test("cd: subshells, going back, home, and targets that cannot be read", () => {
  const sh = (command: string, cwd = V) => check("Bash", { command }, cwd);
  assert.deepEqual(sh("(cd /repos/app && ls); grep -rn x"), denied, "a subshell's cd ends with it");
  assert.equal(sh("(cd /repos/app && grep -rn x)"), null);
  assert.deepEqual(sh("cd /repos/app && cd - && grep -rn x"), denied);
  assert.deepEqual(sh("pushd /repos/app; popd; grep -rn x"), denied);
  assert.equal(sh("cd && grep -rn x src"), null, "home holds no vault here");
  assert.deepEqual(sh('cd "$SOMEWHERE" && grep -rn x'), denied, "unknown target: judged where it was");
  assert.deepEqual(sh("cd -- /repos/app/.. && cat ../vaults/acme/.wiki/sealed/names.json"), denied);
});

test("a cd to a directory that is not there may leave the shell where it was", () => {
  const missing = new Set(["/repos/gone"]);
  const sh = (command: string) => checkSealedAccess("Bash", { command }, roots, V, "/home/u", missing);
  assert.deepEqual(sh("cd /repos/gone; grep -rn x"), denied);
  assert.deepEqual(sh("cd /repos/gone || grep -rn x"), denied);
  assert.deepEqual(sh("cd /repos/gone 2>/dev/null; grep -rn x"), denied);
  assert.equal(sh("mkdir -p /repos/gone && cd /repos/gone && grep -rn x"), null, "&& runs only if the cd worked");
  assert.equal(sh("cd /repos/app || exit 1; grep -rn x"), null, "a directory that is there");
});

test("a sealed file behind a redirect, and a recursive copy naming the folder bare", () => {
  assert.deepEqual(check("Bash", { command: `cat < "${GAMMA}/a.md"` }), denied);
  assert.deepEqual(check("Bash", { command: `echo x > "${GAMMA}/a.md"` }), denied);
  assert.deepEqual(check("Bash", { command: "cp -R Gamma /tmp/out" }, EX), denied);
  assert.equal(check("Bash", { command: "make 2>&1 > /tmp/log" }, V), null);
});

test("lines are separate commands; a continued line is one", () => {
  assert.deepEqual(check("Bash", { command: "echo hi\ngrep -rn x" }, V), denied);
  assert.equal(check("Bash", { command: `grep -rn x \\\n  "${V}/02 - Research/Alpha"` }, V), null);
});

test("a quoted glob character is text, not a scan; an unquoted or re-run one still is", () => {
  const sh = (command: string, cwd = EX) => check("Bash", { command }, cwd);
  assert.equal(sh(`echo '{"modules":["./register.ts"]}'`), null);
  assert.equal(sh(`grep -o "id: [A-Za-z0-9/_-]*" /tmp/probe.out`), null);
  assert.equal(sh(`sed -i '' 's|a/b*|c|' /tmp/x`), null);
  assert.deepEqual(sh("cat ./*/a.md"), denied);
  assert.deepEqual(sh(`cat "${EX}"/*/a.md`, "/repos/app"), denied, "quoted folder, live glob");
  assert.deepEqual(sh(`cat "${GAMMA}/[a].md"`, "/repos/app"), denied, "still a path under the sealed folder");
  assert.deepEqual(sh(`eval cat './*/a.md'`), denied);
  assert.deepEqual(sh(`cat < "${GAMMA}/[a].md"`, "/repos/app"), denied);
  assert.equal(sh(`cd "/repos/app[1]" && grep -rn x`), null);
});
