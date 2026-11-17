#!/usr/bin/env node
/**
 * Vault revision (docs/revision-design.md). Deterministic steps only — the
 * module makes the model calls and records their results here.
 *
 *   commonplace revise ensure                         recover, enable auto mode where possible
 *   commonplace revise propose --old <ref> --new <ref> --claim "<exact quote>" [--rationale "…"] [--origin …] [--input <ref>]…
 *   commonplace revise next                           the next step's packet (JSON) or {"none":true}
 *   commonplace revise record --proposal <id> --stage <stage>   (result JSON on stdin)
 *   commonplace revise accept --proposal <id>
 *   commonplace revise revert --event <id> [--reason "…"]
 *   commonplace revise log [--note <ref>] [--limit N]
 *   commonplace revise status
 *   commonplace revise waiting | commit-waiting       accepts held by uncommitted notes; commit those notes (the person's press)
 *   commonplace revise pause | resume
 *   commonplace revise checked --note <rel> --event <id>     a concept still holds after a revision
 *   commonplace revise job-enqueue                    (one finished unit's {written, reads, origin, unit, pairs?} on stdin)
 *   commonplace revise job-next | job-done --job <id> (counts on stdin) | job-failed --job <id> --reason "…"
 *
 * Common: [--vault <path>] [--json]. Scope comes from COMMONPLACE_OPEN, which
 * only the module sets (from shards the person opened).
 */

import { readFileSync } from "fs";
import { join } from "path";
import { parseArgs } from "util";
import { resolveVault } from "./lib/vault.ts";
import { parseFrontmatter } from "../hooks/lib/index/yaml.ts";
import { MAIN, append, ledgerFiles, ledgerShards, newId, readAll, type Actor } from "./lib/revision/ledger.ts";
import { acceptBlocker, edgeFor, reduce, type ProposalState } from "./lib/revision/reducer.ts";
import {
  accept,
  checked,
  openStale,
  ensureEnabled,
  propose,
  recover,
  record,
  revert,
  state,
  writeProjections,
  type Ctx,
} from "./lib/revision/engine.ts";
import { loadArtifact, ownRecord, passages, sourceRefs, type Artifact } from "./lib/revision/artifact.ts";
import { openShardsFromEnv } from "./lib/revision/vault-index.ts";
import { enqueue, claim, finish, fail } from "./lib/revision/jobs.ts";
import { captureFraming } from "../hooks/lib/revision/capture-gate.ts";
import { privateHost, pruneCaptures, readCapture, secretUrl, writeCapture, type CaptureClass } from "./lib/revision/capture.ts";
import { blobAt, blobOfFile, commitUnit, headOf, recordAppendOnly, recordTouch, repoOf } from "./lib/git-unit.ts";
import { describeDecision } from "../hooks/lib/revision/review.ts";
import { statusLine } from "../hooks/lib/revision/edges.ts";
import { reviseSubAt } from "../hooks/lib/guard.ts";

const argv = process.argv.slice(2);
const subAt = reviseSubAt(argv);
const sub = argv[subAt] ?? "status";
const { values } = parseArgs({
  args: argv.filter((_, i) => i !== subAt),
  options: {
    vault: { type: "string" },
    json: { type: "boolean", default: false },
    old: { type: "string" },
    new: { type: "string" },
    claim: { type: "string" },
    rationale: { type: "string" },
    origin: { type: "string" },
    input: { type: "string", multiple: true, default: [] },
    proposal: { type: "string" },
    stage: { type: "string" },
    event: { type: "string" },
    reason: { type: "string" },
    note: { type: "string" },
    limit: { type: "string" },
    open: { type: "string" },
    offline: { type: "boolean", default: false },
    job: { type: "string" },
  },
});

const vault = resolveVault(values.vault).vaultPath;
const actor: Actor = {
  type: process.env.COMMONPLACE_ACTOR || "cli",
  session: process.env.COMMONPLACE_SESSION || `cli-${new Date().toISOString().slice(0, 10)}`,
  ...(process.env.COMMONPLACE_UNIT ? { unit: process.env.COMMONPLACE_UNIT } : {}),
};
const ctx: Ctx = { vault, actor, open: openShardsFromEnv() };

const print = (obj: unknown, text?: string) => console.log(values.json || text === undefined ? JSON.stringify(obj) : text);

async function stdinJson(): Promise<Record<string, unknown>> {
  if (process.stdin.isTTY) return {};
  const chunks: string[] = [];
  process.stdin.setEncoding("utf-8");
  for await (const c of process.stdin) chunks.push(c as string);
  const t = chunks.join("").trim();
  return t ? (JSON.parse(t) as Record<string, unknown>) : {};
}

const noteText = (rel: string) => {
  try {
    return parseFrontmatter(readFileSync(join(vault, rel), "utf-8")).body.trim();
  } catch {
    return "";
  }
};
const rawText = (rel: string) => {
  try {
    return readFileSync(join(vault, rel), "utf-8");
  } catch {
    return "";
  }
};

async function artifactOf(rel: string): Promise<Artifact | null> {
  const text = rawText(rel);
  for (const r of sourceRefs(vault, text, rel)) {
    const a = await loadArtifact(vault, r, { offline: values.offline });
    if (a) return a;
  }
  return ownRecord(vault, text, rel);
}

/**
 * Cases closed only because neither note's source could be read (the verifier
 * never ran: `model: "none"`), retried once where a note now counts as its own
 * record (`ownRecord`): the same propose under a new id. A later case on the
 * same identity means it was retried already.
 */
function reopenUnreachable(): number {
  const all = [...state(ctx).proposals.values()];
  const own = (rel: string) => ownRecord(vault, rawText(rel), rel) !== null;
  let n = 0;
  for (const p of all) {
    if (p.status !== "pending" || p.propose.capture || !p.verifies.some((v) => v.model === "none")) continue;
    if (all.some((q) => q.identity === p.identity && q.propose.at > p.propose.at)) continue;
    if (!own(p.propose.old.rel) && !own(p.propose.new.rel)) continue;
    const { id: _id, at: _at, actor: _actor, ...body } = p.propose;
    append(vault, p.shard, actor, body);
    n++;
  }
  return n;
}

/**
 * The newer notes that decided-on accepts are waiting for: proposals at
 * "accept" whose newer note has uncommitted changes (engine.accept defers on
 * those, since an uncommitted edit there is the person's work, not ours).
 */
function waitingNotes(red: ReturnType<typeof state>): { rels: string[]; proposals: number } {
  const repo = repoOf(vault);
  if (!repo) return { rels: [], proposals: 0 };
  const head = headOf(repo);
  const rels = new Set<string>();
  let proposals = 0;
  for (const p of red.proposals.values()) {
    if (p.status !== "accept") continue;
    const rel = p.propose.new.rel;
    if (blobOfFile(repo, rel) === blobAt(repo, head, rel)) continue;
    rels.add(rel);
    proposals++;
  }
  return { rels: [...rels].sort(), proposals };
}

const DEFER_MS = 10 * 60_000;
const STAGES = new Set(["review", "verify", "escalate", "because", "accept"]);

/** The vault's HEAD commit, or undefined outside git. */
function currentHead(): string | undefined {
  try {
    const repo = repoOf(vault);
    return (repo && headOf(repo)) || undefined;
  } catch {
    return undefined;
  }
}

function nextProposal(): ProposalState | null {
  const red = state(ctx);
  const now = Date.now();
  const head = currentHead();
  // A deferred accept waits DEFER_MS, unless a commit has landed since: that
  // is what clears "uncommitted changes" and most other deferrals.
  const waiting = (p: ProposalState) =>
    p.status === "accept" && !!p.deferredAt && now - Date.parse(p.deferredAt) < DEFER_MS && (!p.deferredHead || p.deferredHead === head);
  const ready = [...red.proposals.values()].filter((p) => STAGES.has(p.status) && !waiting(p));
  // Deepest stage first, so a case finishes before new ones start.
  const depth: Record<string, number> = { accept: 0, because: 1, escalate: 2, verify: 3, review: 4 };
  ready.sort((a, b) => depth[a.status] - depth[b.status] || (a.id < b.id ? -1 : 1));
  return ready[0] ?? null;
}

switch (sub) {
  case "ensure": {
    const rec = recover(ctx);
    const reopened = reopenUnreachable();
    const en = await ensureEnabled(ctx);
    const red = state(ctx);
    const work = [...red.proposals.values()].filter((p) => STAGES.has(p.status)).length;
    const jobs = [...red.jobs.values()].filter((j) => j.status === "queued").length;
    // Captures a live proposal or queued job still rests on stay past the TTL,
    // in every scope, sealed ones too (only hashes leave this block).
    const keep = new Set<string>();
    const all = reduce(readAll(vault, [MAIN, ...ledgerShards(vault)]));
    for (const p of all.proposals.values()) if (p.propose.capture && STAGES.has(p.status)) keep.add(p.propose.capture.hash);
    for (const j of all.jobs.values()) if (j.queued.capture && j.status !== "done" && j.status !== "abandoned") keep.add(j.queued.capture.hash);
    pruneCaptures(ctx.vault, keep);
    print({ ...en, recovered: rec, ...(reopened ? { reopened } : {}), paused: red.paused, work, jobs, scopes: Object.fromEntries([...red.scopes].map(([s, v]) => [s === MAIN ? "main" : "private", v.mode])) });
    break;
  }

  case "propose": {
    const body = await stdinJson();
    const r = await propose(ctx, {
      old: String(values.old ?? body.old ?? ""),
      new: String(values.new ?? body.new ?? ""),
      claim: String(values.claim ?? body.claim ?? ""),
      inputs: [...((values.input as string[]) ?? []), ...(Array.isArray(body.inputs) ? body.inputs.map(String) : [])],
      origin: (values.origin ?? body.origin ?? "agent") as never,
      rationale: String(values.rationale ?? body.rationale ?? "") || undefined,
    });
    print(r, r.status === "proposed" ? `Proposed (${r.id}); reviewers will judge it blind.` : r.status === "duplicate" ? `Already proposed (${r.id}, ${r.state}).` : `Not proposed: ${r.reason}`);
    if (r.status === "refused") process.exitCode = 1;
    break;
  }

  case "next": {
    const p = nextProposal();
    if (!p) {
      print({ none: true });
      break;
    }
    const old = { title: p.propose.old.title, rel: p.propose.old.rel };
    const neu = { title: p.propose.new.title, rel: p.propose.new.rel };
    const base = { proposal: p.id, stage: p.status, claim: p.propose.old.claim, older: old, newer: neu };
    // A capture's newer side is the captured text itself: not yet a note, and
    // its own artifact (the proposer's summary is never in it).
    const cap = p.propose.capture ? readCapture(vault, p.propose.capture.hash) : null;
    const newerText = () => (cap ? captureFraming(cap) : noteText(neu.rel));
    const newerArtifact = async (): Promise<Artifact | null> =>
      cap ? { ref: `capture:${cap.hash}`, hash: `sha256:${cap.hash}`, text: cap.text, fetchedAt: cap.capturedAt } : artifactOf(neu.rel);
    if (p.status === "review") {
      print({ ...base, olderText: noteText(old.rel), newerText: newerText(), oldFirst: Math.random() < 0.5 });
    } else if (p.status === "verify" || p.status === "escalate") {
      const [oa, na] = await Promise.all([artifactOf(old.rel), newerArtifact()]);
      const d = p.decision;
      if (p.status === "verify") {
        const query = [p.propose.old.claim, d?.within ?? "", ...(p.reviews[0]?.quotesOld ?? [])].join(" ");
        const nquery = [p.propose.old.claim, d?.because ?? "", ...(p.reviews[0]?.quotesNew ?? [])].join(" ");
        print({
          ...base,
          decision: d ? describeDecision(d) : "",
          olderArtifact: oa ? { hash: oa.hash, passages: passages(oa, query), ...(oa.own ? { own: true } : {}) } : null,
          newerArtifact: na ? { hash: na.hash, passages: passages(na, nquery), ...(na.own ? { own: true } : {}) } : null,
        });
      } else {
        print({
          ...base,
          olderText: noteText(old.rel),
          newerText: newerText(),
          olderSource: oa ? { hash: oa.hash, text: oa.text.slice(0, 60_000), ...(oa.own ? { own: true } : {}) } : null,
          newerSource: na ? { hash: na.hash, text: na.text.slice(0, 60_000), ...(na.own ? { own: true } : {}) } : null,
        });
      }
    } else if (p.status === "because") {
      const v = p.verifies[p.verifies.length - 1];
      print({
        ...base,
        decision: p.decision ? describeDecision(p.decision) : "",
        confirmed: [p.decision?.because ?? "", p.decision?.escalated ? "" : v?.reason ?? ""].filter(Boolean).join(" "),
        draft: p.decision?.because ?? "",
        rationale: p.propose.rationale ?? "",
      });
    } else {
      print({ ...base, blocker: acceptBlocker(p) });
    }
    break;
  }

  case "record": {
    const id = values.proposal ?? "";
    const stage = values.stage ?? "";
    const body = await stdinJson();
    const red = state(ctx);
    const p = red.proposals.get(id);
    if (!p) {
      print({ error: "no such proposal" });
      process.exitCode = 1;
      break;
    }
    const model = String(body.model ?? "");
    const verdictFields = () => ({
      verdict: body.verdict as never,
      ...(body.kindOf ? { kindOf: body.kindOf as never } : {}),
      ...(body.within ? { within: String(body.within) } : {}),
      ...(body.effective ? { effective: String(body.effective) } : {}),
      ...(body.because ? { because: String(body.because) } : {}),
      quotesOld: Array.isArray(body.quotesOld) ? body.quotesOld.map(String) : [],
      quotesNew: Array.isArray(body.quotesNew) ? body.quotesNew.map(String) : [],
      model,
    });
    if (stage === "review") {
      record(ctx, id, { kind: "review", proposal: id, ...verdictFields(), oldFirst: body.oldFirst === true });
      if (body.verdict === "none") record(ctx, id, { kind: "reject", proposal: id, reason: "the reviewer found no relation", packet: p.packet });
    } else if (stage === "verify") {
      const ev = Array.isArray(body.evidence) ? (body.evidence as Array<Record<string, string>>).map((e) => ({ note: String(e.note), artifact: String(e.artifact), locator: String(e.locator) })) : [];
      record(ctx, id, { kind: "verify", proposal: id, result: (body.result as never) ?? "abstain", evidence: ev, ...(body.reason ? { reason: String(body.reason) } : {}), model });
    } else if (stage === "escalate") {
      const grounded = body.grounded === true;
      const verdict = grounded ? body.verdict : "insufficient";
      record(ctx, id, { kind: "escalate", proposal: id, ...verdictFields(), verdict: verdict as never });
      if (verdict === "none") record(ctx, id, { kind: "reject", proposal: id, reason: "the stronger review found no relation", packet: p.packet });
      else if (verdict === "insufficient") {
        record(ctx, id, { kind: "pending", proposal: id, reason: grounded ? "the stronger review could not decide" : body.unreachable ? "the sources could not be reached" : "the stronger review could not ground its verdict in the sources", packet: p.packet });
      }
    } else if (stage === "because") {
      if (typeof body.flipped === "boolean") record(ctx, id, { kind: "rationale-seen", proposal: id, flipped: body.flipped });
      record(ctx, id, { kind: "because", proposal: id, text: String(body.text ?? p.decision?.because ?? ""), checked: body.checked === true });
    } else if (stage === "deferred") {
      const head = currentHead();
      record(ctx, id, { kind: "deferred", proposal: id, reason: String(body.reason ?? ""), ...(head ? { head } : {}) });
    } else {
      print({ error: `unknown stage "${stage}"` });
      process.exitCode = 1;
      break;
    }
    const after = state(ctx).proposals.get(id);
    print({ proposal: id, status: after?.status });
    break;
  }

  case "accept": {
    const r = await accept(ctx, values.proposal ?? "");
    if (r.status === "deferred") {
      const head = currentHead();
      record(ctx, values.proposal ?? "", { kind: "deferred", proposal: values.proposal ?? "", reason: r.reason, ...(head ? { head } : {}) });
    }
    let line: string | undefined;
    if (r.status === "accepted") {
      const p = state(ctx).proposals.get(values.proposal ?? "");
      const e = p && edgeFor(p);
      if (p && e) line = statusLine({ relation: e.relation, by: p.propose.new.title, rel: e.rel, reviewed: true }).replace(/^⚠ /, "");
      print({ ...r, ...(p ? { old: p.propose.old.title, new: p.propose.new.title, line } : {}) });
    } else print(r);
    break;
  }

  case "revert": {
    // `last`: the most recent accepted revision in the open scopes.
    const ev = values.event === "last" ? (state(ctx).accepted.at(-1)?.event ?? "") : (values.event ?? "");
    const r = await revert(ctx, ev, values.reason ?? "reverted");
    print(r, r.status === "reverted" ? `Reverted (${r.revert})${r.commit ? `, commit ${r.commit.slice(0, 10)}` : ""}${r.conflict ? `; the file kept its edge: ${r.conflict}` : ""}.` : `Not reverted: ${r.reason}`);
    if (r.status !== "reverted") process.exitCode = 1;
    break;
  }

  case "ledger-commit": {
    // At session end: whatever the ledgers gained since the last commit (job
    // and step events written after it) is committed once, so a session never
    // leaves revision history only on disk. Nothing grew: no commit.
    const rels = [...new Set([...ledgerFiles(vault, MAIN), ...ctx.open.flatMap((s) => ledgerFiles(vault, s))])];
    if (!rels.length) {
      print({ status: "empty" }, "Nothing to commit.");
      break;
    }
    const unit = `ledger-${actor.session}-${Date.now().toString(36)}`.replace(/[^A-Za-z0-9._-]/g, "_");
    recordAppendOnly(vault, unit, { actor: "commonplace", session: actor.session }, rels);
    const r = commitUnit(vault, unit, { message: "commonplace revision: ledger" });
    print(r, r.status === "committed" ? `Committed the revision ledger as ${r.commit.slice(0, 10)}.` : `Ledger not committed: ${r.status}.`);
    break;
  }

  case "waiting": {
    const w = waitingNotes(state(ctx));
    print(w, w.proposals ? `${w.proposals} accepts wait on ${w.rels.length} notes with uncommitted changes:\n${w.rels.map((r) => `  ${r}`).join("\n")}` : "No accept is waiting on an uncommitted note.");
    break;
  }

  case "commit-waiting": {
    // The person's press (the notice's button, /vault revise commit-waiting):
    // commit THEIR edits in exactly the notes an accept is waiting on, as they
    // stand, so the accepts can land. Never anything else in the worktree.
    const repo = repoOf(vault);
    const w = waitingNotes(state(ctx));
    if (!repo || !w.rels.length) {
      print({ status: "empty" }, "No accept is waiting on an uncommitted note.");
      break;
    }
    const head = headOf(repo);
    const unit = `owner-${actor.session}-${Date.now().toString(36)}`.replace(/[^A-Za-z0-9._-]/g, "_");
    const who = { actor: "owner", session: actor.session };
    for (const rel of w.rels) recordTouch(vault, unit, who, rel, blobAt(repo, head, rel), blobOfFile(repo, rel, true), repo);
    const r = commitUnit(vault, unit, { message: `Commit ${w.rels.length} edited notes so ${w.proposals} vault revisions can land` });
    print(
      { ...r, notes: w.rels.length, proposals: w.proposals },
      r.status === "committed" ? `Committed ${w.rels.length} notes as ${r.commit.slice(0, 10)}; ${w.proposals} accepts can land now.` : `Not committed: ${r.status === "conflict" ? r.conflicts.map((c) => `${c.path}: ${c.reason}`).join("; ") : r.status}.`,
    );
    break;
  }

  case "pause":
  case "resume": {
    append(vault, MAIN, actor, { kind: sub });
    print({ ok: true, paused: sub === "pause" }, sub === "pause" ? "Revision paused: nothing will be accepted until /vault revise resume." : "Revision resumed.");
    break;
  }

  case "checked": {
    const ok = checked(ctx, values.note ?? "", values.event ?? "");
    print({ ok }, ok ? "Recorded: the note was checked against that revision and still holds." : "No such stale mark for that note and event.");
    break;
  }

  case "job-enqueue": {
    const body = await stdinJson();
    const r = await enqueue(ctx, {
      written: Array.isArray(body.written) ? body.written.map(String) : [],
      reads: Array.isArray(body.reads)
        ? (body.reads as unknown[]).map((r) => (r && typeof r === "object" ? { rel: String((r as Record<string, unknown>).rel), rev: String((r as Record<string, unknown>).rev ?? "") } : String(r)))
        : [],
      ...(Array.isArray(body.pairs) ? { pairs: (body.pairs as Array<Record<string, unknown>>).map((p) => ({ written: String(p.written), old: String(p.old), why: String(p.why ?? "") })) } : {}),
      ...(body.capture && typeof body.capture === "object"
        ? (() => {
            const c = body.capture as Record<string, unknown>;
            const pairs = Array.isArray(c.pairs) ? (c.pairs as Array<Record<string, unknown>>).map((p) => ({ written: String(p.written), old: String(p.old), why: String(p.why ?? "") })) : undefined;
            return { capture: { hash: String(c.hash), pool: ((c.pool as unknown[]) ?? []).map(String), ...(pairs ? { pairs } : {}) } };
          })()
        : {}),
      origin: String(body.origin ?? actor.type),
      ...(body.unit ? { unit: String(body.unit) } : {}),
    });
    print(r);
    break;
  }

  case "capture": {
    // Module-only (the Bash guard denies it to the model): store what was read.
    const body = await stdinJson();
    let cls = String(body.class ?? "") as CaptureClass;
    if (!["owner", "connector", "web"].includes(cls)) {
      print({ error: "class must be owner, connector or web" });
      process.exitCode = 1;
      break;
    }
    let text = String(body.text ?? "");
    const source = String(body.source ?? "");
    // A web page is fetched here, never taken from WebFetch's summary of it.
    // The store call after the gate passes the dry call's text and landing back.
    let landed = typeof body.landed === "string" ? body.landed : source;
    // A signed or one-time link (a token, a login, a pre-signed download) is not fetched again: that would spend or replay it.
    if (cls === "web" && !text && secretUrl(source)) {
      print({ none: true, why: "a signed or tokened link is not fetched again" });
      break;
    }
    if (cls === "web" && !text && /^https?:\/\//.test(source)) {
      const art = await loadArtifact(vault, { kind: "url", ref: source }, { fresh: true });
      text = art?.text ?? "";
      landed = art?.url ?? source;
    }
    // A page on (or redirected to) a host only this network reaches is private, like a connector.
    if (cls === "web" && (privateHost(source) || privateHost(landed))) cls = "connector";
    // Dry first: nothing read outside the vault is stored until the gate finds notes it bears on.
    const c = writeCapture(vault, { class: cls, source, text, ...(landed !== source ? { landed } : {}), ...(body.asOf ? { asOf: String(body.asOf) } : {}) }, body.dry === true);
    print(c ? { hash: c.hash, class: c.class, title: c.title, chars: c.text.length, text: c.text, ...(c.landed ? { landed: c.landed } : {}) } : { none: true, why: "too little text" });
    break;
  }

  case "job-next": {
    print(claim(ctx));
    break;
  }

  case "job-done": {
    const body = await stdinJson();
    print({ ok: finish(ctx, values.job ?? "", body) });
    break;
  }

  case "job-failed": {
    print({ status: fail(ctx, values.job ?? "", values.reason ?? "failed") });
    break;
  }

  case "projection": {
    writeProjections(ctx);
    print({ ok: true });
    break;
  }

  case "log": {
    const red = state(ctx);
    const limit = Number(values.limit ?? 20) || 20;
    let list = [...red.proposals.values()];
    if (values.note) {
      const q = values.note.toLowerCase().replace(/\.md$/, "");
      list = list.filter((p) => [p.propose.old.title, p.propose.new.title, p.propose.old.rel, p.propose.new.rel].some((x) => x.toLowerCase().replace(/\.md$/, "").includes(q)));
    }
    list.sort((a, b) => (a.id < b.id ? 1 : -1));
    const rows = list.slice(0, limit).map((p) => {
      const e = edgeFor(p);
      return {
        proposal: p.id,
        accept: p.accept?.id,
        status: p.status,
        old: p.propose.old.title,
        new: p.propose.new.title,
        claim: p.propose.old.claim,
        relation: e?.relation,
        because: e?.rel.because,
        commit: p.committed?.commit,
        reason: p.terminal && "reason" in p.terminal ? p.terminal.reason : p.revert?.reason,
        private: p.shard !== MAIN || undefined,
      };
    });
    const text = rows.length
      ? rows
          .map((r) => `${r.status.padEnd(9)} [[${r.old}]] ← [[${r.new}]]${r.relation ? ` (${r.relation})` : ""}\n          claim: "${r.claim}"${r.because ? `\n          because: ${r.because}` : ""}${r.reason ? `\n          note: ${r.reason}` : ""}${r.accept ? `\n          event ${r.accept}${r.commit ? ` · commit ${r.commit.slice(0, 10)}` : ""}` : ""}`)
          .join("\n")
      : "No revisions yet.";
    print(rows, text);
    break;
  }

  case "status":
  default: {
    const red = state(ctx);
    const counts: Record<string, number> = {};
    for (const p of red.proposals.values()) counts[p.status] = (counts[p.status] ?? 0) + 1;
    const mode = red.scopes.get(MAIN)?.mode ?? "manual";
    const stale = openStale(ctx, red).length;
    const waiting = waitingNotes(red);
    const out = { mode, paused: red.paused, accepted: red.accepted.length, counts, stale, waiting: { notes: waiting.rels.length, proposals: waiting.proposals } };
    print(
      out,
      `revision: ${mode}${red.paused ? " (paused)" : ""} · ${Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(" · ") || "no proposals"}${stale ? ` · ${stale} summaries to recheck` : ""}${waiting.proposals ? ` · ${waiting.proposals} accepts waiting on ${waiting.rels.length} uncommitted notes` : ""}`,
    );
  }
}
