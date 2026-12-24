/**
 * The home pane: `/vault` and `/vault list` open it, its presses do what the
 * typed commands do, and the command's own reply (which the model reads)
 * never names a sealed domain.
 */
import { test, expect, mock } from "claude-code/testing";
import { serveVault, engineFloor, VAULT } from "./fixture.tsx";

const PANE = { component: "Pane", requestId: "commonplace-home", props: { title: "x", isFocused: true, bodyColumns: 60, placement: "dock" } } as const;

for (const surface of ["terminal", "desktop"] as const) {
  test(`${surface}: /vault list opens the home pane, and Open / Close act on a private domain`, async ($, on) => {
    mock.store(on);
    mock.clock(on, { now: 1_000_000 });
    serveVault(on, { revise: (sub) => (sub === "status" ? { mode: "auto", counts: { committed: 3 } } : undefined) });
    engineFloor(on);
    const opened: string[] = [];
    const appended: string[] = [];
    on("session.end", async (_$, e) => ({ sessionId: (e as { sessionId?: string }).sessionId ?? "fixture-session-0001" }) as never);
    on("ui.open", async (_$, e) => {
      opened.push(String((e as { id: string }).id));
      return { value: { isPlaced: true } } as never;
    });
    on("session.append", async (_$, e, next) => {
      appended.push(JSON.stringify(e));
      return next(e);
    });
    await $.session.start({ cwd: "/fixture/project", surface, isInteractive: true });
    const run = async (args: string) => String(((await $.command.run({ command: "vault", args } as never)) as { text?: unknown }).text);

    const reply = await run("list");
    expect(reply).toMatch(/^Vault pane open/);
    expect(reply).not.toMatch(/gamma/i);
    expect(opened).toEqual(["commonplace-home"]);

    const ui = await $.ui.mount({ plugin: "commonplace", surface, ...PANE } as never);
    const until = async (text: RegExp) => {
      for (let i = 0; i < 50 && !(await ui.find({ text })); i++);
      return (await ui.find({ text }))?.text;
    };
    expect(await until(/● Acme/)).toBeTruthy();
    expect(await until(/3 public notes/)).toBeTruthy();
    expect(await until(/Revision: auto · 3 committed/)).toBeTruthy();
    expect(await until(/🔒 gamma/)).toBeTruthy();

    const inLinks = async (id: string) =>
      String(((await $.tool.call({ tool: "mcp__commonplace__vault_links", tool_use_id: id, note: "Drift Budget", direction: "in" } as never)) as { result?: unknown }).result);
    expect(await inLinks("toolu_h1")).not.toMatch(/Gamma Orchard Ledger/);
    await ui.press({ key: "cp-home-scope-gamma" } as never);
    expect(await until(/🔓 gamma/)).toBeTruthy();
    expect(appended.join("\n")).toMatch(/opened the private vault domain/);
    expect(await inLinks("toolu_h2")).toMatch(/Gamma Orchard Ledger/);

    await ui.press({ key: "cp-home-scope-gamma" } as never);
    expect(await until(/🔒 gamma/)).toBeTruthy();
    expect(await inLinks("toolu_h3")).not.toMatch(/Gamma Orchard Ledger/);

    // A typed command redraws the pane too, and so does /clear.
    await run("open gamma");
    expect(await until(/🔓 gamma/)).toBeTruthy();
    await $.session.end({ reason: "clear" } as never);
    expect(await until(/🔒 gamma/)).toBeTruthy();
  });

  test(`${surface}: with no pane placed, /vault and /vault list answer in text`, async ($, on) => {
    mock.store(on);
    mock.clock(on, { now: 1_000_000 });
    serveVault(on);
    engineFloor(on);
    await $.session.start({ cwd: "/fixture/project", surface, isInteractive: true });
    const run = async (args: string) => String(((await $.command.run({ command: "vault", args } as never)) as { text?: unknown }).text);
    expect(await run("list")).toMatch(/^1 registered vault \(● active\):\n● acme/);
    expect(await run("")).toMatch(/3 public notes/);
  });

  test(`${surface}: the guard follows cd into a sealed folder's parent, and out of the vault`, async ($, on) => {
    mock.store(on);
    mock.clock(on, { now: 1_000_000 });
    serveVault(on, { dirs: ["/fixture/other-repo"] });
    engineFloor(on, VAULT);
    on("tool.call", { tool: "Bash" }, async () => ({ result: { stdout: "fixture: it ran", stderr: "", interrupted: false } }) as never);
    await $.session.start({ cwd: VAULT, surface, isInteractive: true });
    const bash = async (command: string, id: string) => JSON.stringify(await $.tool.call({ tool: "Bash", tool_use_id: id, command } as never));
    expect(await bash("cd Research && cat Gamma/ledger.md", "toolu_c1")).not.toMatch(/it ran/);
    expect(await bash("cd /fixture/other-repo; grep -rn foo hooks", "toolu_c2")).toMatch(/it ran/);
    expect(await bash("cd /fixture/not-there; grep -rn foo hooks", "toolu_c3")).not.toMatch(/it ran/);
  });
}
