import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { ownRecord, sourceRefs } from "./artifact.ts";

function vault(): string {
  const v = mkdtempSync(join(tmpdir(), "cp-art-"));
  for (const f of ["raw/Alpha Report.pdf", "Meta Shelf/raw/Gamma Memo.pdf", "Meta Shelf/raw/Kestrel Brief.md"]) {
    mkdirSync(join(v, f, ".."), { recursive: true });
    writeFileSync(join(v, f), "x");
  }
  return v;
}

test("sourceRefs finds captured files in any raw/ folder, by link or by Original PDF line", () => {
  const v = vault();
  const note = [
    "# Gamma Memo",
    "Archive: ![[raw/Alpha Report.pdf]] and [[Meta Shelf/raw/Gamma Memo.pdf|the memo]].",
    "**Original PDF:** [[Kestrel Brief.md]]",
    "**URL:** https://example.com/gamma",
  ].join("\n");
  const refs = sourceRefs(v, note);
  assert.deepEqual(
    refs.map((r) => (r.kind === "file" ? r.ref.slice(v.length + 1) : r.ref)),
    ["raw/Alpha Report.pdf", "Meta Shelf/raw/Gamma Memo.pdf", "Meta Shelf/raw/Kestrel Brief.md", "https://example.com/gamma"],
  );
});

test("sourceRefs ignores raw links that leave the vault or do not exist", () => {
  const v = vault();
  assert.deepEqual(sourceRefs(v, "[[../raw/Alpha Report.pdf]] [[raw/Missing.pdf]] **Original PDF:** Nowhere.pdf"), []);
});

test("sourceRefs resolves a raw/ link from the note's own folder, however deep", () => {
  const v = vault();
  mkdirSync(join(v, "Shelf/Inner/raw"), { recursive: true });
  writeFileSync(join(v, "Shelf/Inner/raw/Delta Notes.md"), "delta");
  const refs = sourceRefs(v, "**Original:** ![[raw/Delta Notes.md]]", "Shelf/Inner/Delta.md");
  assert.deepEqual(refs.map((r) => r.ref.slice(v.length + 1)), ["Shelf/Inner/raw/Delta Notes.md"]);
  assert.deepEqual(sourceRefs(v, "**Original:** ![[raw/Delta Notes.md]]"), [], "without the note's folder it is not found");
});

test("ownRecord: a note naming no source is its own record; a source note or one naming a source is not", () => {
  const v = vault();
  const own = ownRecord(v, "---\nstatus: draft\n---\n# Plan\n\nThe Acme widget has three gears.\n", "Projects/Plan.md");
  assert.ok(own);
  assert.equal(own.own, true);
  assert.equal(own.ref, "note:Projects/Plan.md");
  assert.match(own.text, /three gears/);
  assert.equal(ownRecord(v, "---\ntype: source\n---\nAn extract whose link was lost.\n", "Notes/A.md"), null);
  assert.equal(ownRecord(v, "**URL:** https://example.com/acme\n\nA summary.\n", "Notes/B.md"), null);
  assert.equal(ownRecord(v, "Read ![[raw/Alpha Report.pdf]]\n", "Notes/C.md"), null);
  assert.equal(ownRecord(v, "---\nstatus: draft\n---\n", "Notes/D.md"), null);
});
