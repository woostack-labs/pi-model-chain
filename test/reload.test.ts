import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { installChain } from "../src/chain.ts";
import { parseConfig } from "../src/config.ts";
import { reloadOnChange } from "../src/reload.ts";
import { fixture } from "./sdk-fixture.ts";

const file = (chains: Record<string, string[]>) =>
  JSON.stringify({
    version: 1,
    chains: Object.fromEntries(
      Object.entries(chains).map(([name, models]) => [
        name,
        models.map((model) => ({ provider: "fixture", model, effort: "off" })),
      ]),
    ),
  });
/** Replace the file the way editors and `/chain` do: write a temporary file, then rename it. */
async function replace(path: string, raw: string) {
  await writeFile(`${path}.tmp`, raw);
  await rename(`${path}.tmp`, path);
}
async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 300 && !condition(); i++) await delay(10);
  assert.ok(condition(), `timed out waiting for ${what}`);
}

/** A session whose chains come from a config file that the test edits while it runs. */
async function live(t: test.TestContext, chains: Record<string, string[]>) {
  const dir = await mkdtemp(join(tmpdir(), "model-chain-reload-"));
  const path = join(dir, "model-chain.json");
  await writeFile(path, file(chains));
  const warnings: string[] = [];
  let reloader!: ReturnType<typeof reloadOnChange>;
  const f = await fixture("insufficient_quota", (pi) => {
    const chain = installChain(pi, parseConfig(JSON.parse(file(chains))), { path });
    reloader = reloadOnChange(pi, path, chain, {
      debounceMs: 20,
      pollMs: 50,
      warn: (message) => warnings.push(message),
    });
    pi.on("agent_start", () => onRun?.());
  });
  let onRun: (() => void) | undefined;
  await f.session.bindExtensions({});
  t.after(async () => {
    reloader.close();
    await f.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    f,
    path,
    warnings,
    reloader,
    duringRun(fn: () => void) {
      onRun = fn;
    },
    model: (chain: string) => f.runtime.getModel("chain", chain),
  };
}

test("a chain added to the file after load resolves and answers without a restart", async (t) => {
  const s = await live(t, { work: ["a", "b"] });
  assert.equal(s.model("late"), undefined);
  await replace(s.path, file({ work: ["a", "b"], late: ["b"] }));
  await until(() => s.model("late") !== undefined, "chain/late to register");
  assert.ok(s.f.session.modelRuntime.getAvailableSnapshot().some((m) => m.id === "late"));
  await s.f.session.setModel(s.model("late")!);
  await s.f.session.prompt("hello from a chain added after load");
  assert.deepEqual(s.f.calls, ["b"]);
  assert.equal(s.f.session.getLastAssistantText(), "recovered");
  // A chain removed from the file is unregistered too.
  await replace(s.path, file({ late: ["b"] }));
  await until(() => s.model("work") === undefined, "chain/work to unregister");
});

test("an invalid edit keeps the last valid chains and warns once per bad version", async (t) => {
  const s = await live(t, { work: ["b"] });
  await replace(s.path, "{ not json");
  await until(() => s.warnings.length > 0, "a warning");
  // More events and polls for the same bad content add no warnings.
  await replace(s.path, "{ not json");
  await s.reloader.check();
  await delay(150);
  assert.equal(s.warnings.length, 1);
  assert.match(s.warnings[0], /Ignoring invalid model-chain\.json; the last valid chains stay/);
  await s.f.session.setModel(s.model("work")!);
  await s.f.session.prompt("the old chain still answers");
  assert.deepEqual(s.f.calls, ["b"]);
  // A different bad version warns again; a valid one applies and clears the warning state.
  await replace(s.path, file({ work: [] }));
  await until(() => s.warnings.length === 2, "a second warning");
  assert.match(s.warnings[1], /Invalid or empty chain: work/);
  await replace(s.path, file({ work: ["b"], other: ["a"] }));
  await until(() => s.model("other") !== undefined, "chain/other to register");
  assert.equal(s.warnings.length, 2);
});

test("an edit during a run applies when the run settles; the edited chain restarts at step 1", async (t) => {
  const s = await live(t, { work: ["b"] });
  await s.f.session.setModel(s.model("work")!);
  let edited = false;
  s.duringRun(() => {
    if (edited) return;
    edited = true;
    void replace(s.path, file({ work: ["a", "b"], added: ["a"] })).then(() => s.reloader.check());
  });
  await s.f.session.prompt("edit the file mid-run");
  assert.deepEqual(s.f.calls, ["b"]);
  await until(() => s.model("added") !== undefined, "the deferred config to apply");
  // The chain this session already used changed: its next turn starts at the new step 1
  // instead of refusing with a manual reset, then fails over to step 2 as usual.
  await s.f.session.prompt("next turn on the changed chain");
  assert.deepEqual(s.f.calls, ["b", "a", "a", "a", "b"]);
  const notices = s.f.session.sessionManager
    .getBranch()
    .filter((e) => e.type === "custom" && e.customType === "model-chain.warning")
    .map((e) => (e.type === "custom" ? (e.data as { warning: string }).warning : ""));
  assert.deepEqual(notices, ["Chain work changed; reset to step 1"]);
});
