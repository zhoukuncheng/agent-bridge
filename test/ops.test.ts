import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createBridge } from "../src/bridge.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { Backfill } from "../src/core/backfill.ts";
import { SessionBinding } from "../src/core/binding.ts";
import { toInbound } from "../src/slack/app.ts";
import { Store } from "../src/store.ts";
import { FakeDriver, FakeSession, FakeSlack, waitFor } from "./fakes.ts";

const OWNER = "UOWNER";
const BOT = "UBOT";
const bridges: { shutdown(): Promise<void> }[] = [];
after(() => Promise.all(bridges.map((b) => b.shutdown())));

function setup(overrides: Partial<Config> = {}) {
  const config: Config = { ...defaultConfig, ownerUserId: OWNER, allowUsers: [OWNER], defaultCwd: tmpdir(), filesDir: mkdtempSync(join(tmpdir(), "bridge-files-")), ...overrides };
  const slack = new FakeSlack();
  const drivers = { claude: new FakeDriver("claude"), omp: new FakeDriver("omp") };
  const bridge = createBridge({ config, api: slack, botUserId: BOT, teamId: "T1", drivers, store: new Store(":memory:"), renderOptions: { flushMs: 1, holdMs: 5, cardMs: 1 } });
  bridges.push(bridge);
  return { config, slack, drivers, bridge };
}

test("stall watchdog warns once, then aborts when configured", async () => {
  const slack = new FakeSlack();
  const session = new FakeSession("claude", "s1");
  const binding = new SessionBinding(session, slack, { channel: "C1", threadTs: "1.0" }, { flushMs: 1 }, { warnMinutes: 0.0005, abortMinutes: 0.002, checkMs: 10 });
  const ended = binding.nextTurnEnd();
  await binding.send("HANG");
  await waitFor(() => slack.posts("1.0").some((p) => p.text.startsWith("⚠️ no activity")));
  const result = await ended;
  assert.equal(result.outcome, "aborted");
  assert.equal(result.error, "stopped by the stall watchdog");
  assert.equal(slack.posts("1.0").filter((p) => p.text.startsWith("⚠️ no activity")).length, 1);
  assert.ok(slack.posts("1.0").some((p) => p.text.includes("stopping the turn")));
  await binding.dispose();
});

test("backfill routes owner messages Socket Mode never delivered, once", async () => {
  const { bridge, slack, drivers } = setup();
  const now = Date.now() / 1000;
  slack.channelHistory.set("DOWNER", [
    { ts: (now - 30).toFixed(6), user: OWNER, text: "missed while down" },
    { ts: (now - 20).toFixed(6), user: "USOMEONE", text: "not the owner" },
    { ts: (now - 10).toFixed(6), user: BOT, bot_id: "B1", text: "bot's own" },
  ]);
  await bridge.backfill.run(Date.now() - 60_000);
  await waitFor(() => drivers.claude.sessions[0]?.inputs[0] === "missed while down");
  await bridge.backfill.run(Date.now() - 60_000);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drivers.claude.sessions.length, 1);

  // A reply dropped inside one of the bridge's threads is picked up too.
  const root = (now - 30).toFixed(6);
  slack.threads.set(root, [
    { ts: root, user: OWNER, text: "missed while down" },
    { ts: (now - 5).toFixed(6), user: OWNER, text: "dropped reply", thread_ts: root },
  ]);
  await bridge.backfill.run(Date.now() - 60_000);
  await waitFor(() => drivers.claude.sessions[0]!.inputs.includes("dropped reply"));
});

test("a DM that only backfill found marks the live path degraded until a live event arrives", async () => {
  const { bridge, slack, drivers, config } = setup();
  const backfill = new Backfill({ api: bridge.api, store: bridge.store, router: bridge.router, config, botUserId: BOT }, Date.now() - 120_000);
  const now = Date.now() / 1000;
  // Sent 3 s ago: the live event may still be on its way, so it does not count as missed.
  slack.channelHistory.set("DOWNER", [{ ts: (now - 3).toFixed(6), user: OWNER, text: "just sent" }]);
  await backfill.run(Date.now() - 60_000);
  assert.equal(backfill.degraded, false);

  slack.channelHistory.set("DOWNER", [{ ts: (now - 40).toFixed(6), user: OWNER, text: "never pushed" }]);
  await backfill.run(Date.now() - 60_000, { dmOnly: true });
  assert.equal(backfill.degraded, true);
  await waitFor(() => drivers.claude.sessions.some((s) => s.inputs.includes("never pushed")));
  const notices = () => slack.posts().filter((p) => p.channel === "DOWNER" && p.text.startsWith("⚠️ Slack is not delivering live events"));
  assert.equal(notices().length, 1);

  backfill.noteLiveEvent();
  assert.equal(backfill.degraded, false);
  // Missing again soon after: degraded again, but the owner is not told twice.
  slack.channelHistory.set("DOWNER", [{ ts: (now - 30).toFixed(6), user: OWNER, text: "dropped again" }]);
  await backfill.run(Date.now() - 60_000);
  assert.equal(backfill.degraded, true);
  assert.equal(notices().length, 1);
});

test("missed cron firings are caught up once and the owner is told", async () => {
  const { bridge, slack, drivers } = setup();
  const row = bridge.scheduler.add({ cron: "0 * * * *", channel: "C1", agent: "omp", cwd: tmpdir(), prompt: "hourly", mode: "fresh", silent: true, createdBy: OWNER, name: "hourly check" });
  bridge.scheduler.stop();
  // Created two hours ago, never run: the last top-of-hour was missed.
  bridge.store.db.prepare("UPDATE schedules SET created_at = ? WHERE id = ?").run(Date.now() - 2 * 3_600_000, row.id);
  await bridge.scheduler.start();
  bridge.scheduler.stop();
  const notice = slack.posts().find((p) => p.channel === "DOWNER");
  assert.match(notice!.text, /schedule #1 \*hourly check\* missed its .* run while the bridge was down; running it now/);
  assert.equal(drivers.omp.sessions.length, 1);
  assert.equal(bridge.store.lastRuns(1)[0]!.outcome, "completed");
  // Started again right away: nothing missed any more.
  await bridge.scheduler.start();
  bridge.scheduler.stop();
  assert.equal(drivers.omp.sessions.length, 1);
});

test("catch-up can be notify-only", async () => {
  const { bridge, slack, drivers } = setup({ cronCatchUp: "notify" });
  const row = bridge.scheduler.add({ cron: "0 * * * *", channel: "C1", agent: "omp", cwd: tmpdir(), prompt: "hourly", mode: "fresh", createdBy: OWNER });
  bridge.scheduler.stop();
  bridge.store.db.prepare("UPDATE schedules SET created_at = ? WHERE id = ?").run(Date.now() - 2 * 3_600_000, row.id);
  await bridge.scheduler.start();
  bridge.scheduler.stop();
  assert.match(slack.posts().find((p) => p.channel === "DOWNER")!.text, /run it with `!cron run 1`/);
  assert.equal(drivers.omp.sessions.length, 0);
});

test("an edit that adds the bot mention is routed; other edits are not", () => {
  const edit = (before: string, now: string) =>
    toInbound(
      { subtype: "message_changed", channel: "C1", channel_type: "channel", message: { user: OWNER, text: now, ts: "5.0" }, previous_message: { user: OWNER, text: before, ts: "5.0" } },
      "T1",
      BOT,
    );
  assert.equal(edit("look at this", `<@${BOT}> look at this`)?.text, `<@${BOT}> look at this`);
  assert.equal(edit(`<@${BOT}> a`, `<@${BOT}> b`), undefined);
  assert.equal(edit("a", "b"), undefined);
});

test("file_share messages carry their files", () => {
  const msg = toInbound({ subtype: "file_share", channel: "D1", user: OWNER, text: "", ts: "1.0", files: [{ id: "F1", name: "a.png" }, { id: "F2", mode: "tombstone" }] });
  assert.deepEqual(msg?.files, [{ id: "F1", name: "a.png" }]);
});

test("backfill finds missed mentions in any member channel and its threads, and resumes after the last scan", async () => {
  const { bridge, slack, drivers } = setup();
  slack.memberOf = [
    { id: "C9", kind: "channel" },
    { id: "DGUEST", kind: "im", user: "UGUEST" },
  ];
  const now = Date.now() / 1000;
  const parent = (now - 600).toFixed(6);
  slack.channelHistory.set("C9", [
    { ts: parent, user: "UOTHER", text: "deploy is stuck", latest_reply: (now - 20).toFixed(6) },
    { ts: (now - 30).toFixed(6), user: OWNER, text: `<@${BOT}> missed top-level mention` },
    { ts: (now - 25).toFixed(6), user: OWNER, text: "chatter without a mention" },
  ]);
  slack.threads.set(parent, [
    { ts: parent, user: "UOTHER", text: "deploy is stuck" },
    { ts: (now - 20).toFixed(6), user: OWNER, text: `<@${BOT}> missed mention in a thread`, thread_ts: parent },
  ]);
  slack.channelHistory.set("DGUEST", [{ ts: (now - 10).toFixed(6), user: "UGUEST", text: "a guest DM" }]);

  await bridge.backfill.run(Date.now() - 900_000);
  await waitFor(() => drivers.claude.sessions.filter((s) => s.inputs.length).length === 2);
  const inputs = drivers.claude.sessions.flatMap((s) => s.inputs);
  assert.ok(inputs.some((i) => i.includes("missed top-level mention")));
  assert.ok(inputs.some((i) => i.includes("missed mention in a thread") && i.includes("deploy is stuck")));
  assert.ok(!inputs.some((i) => i.includes("chatter") || i.includes("guest DM")));
  assert.ok(!slack.historyCalls.some((c) => c.channel === "DGUEST"));

  // The next scan of C9 starts after the newest message it read.
  slack.historyCalls = [];
  await bridge.backfill.run(Date.now() - 60_000);
  assert.equal(bridge.store.getBackfillCursor("C9"), (now - 20).toFixed(6));
  assert.equal(drivers.claude.sessions.flatMap((s) => s.inputs).length, 2);
});

test("bridge wake: sessions get the command, and a due wake resumes the thread's session with its note", async () => {
  const { bridge, slack, drivers } = setup();
  const root = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> start`, ts: "1800000000.000100" };
  await bridge.router.handle(root);
  await waitFor(() => slack.calls.some((c) => c.method === "stopStream"));
  const opened = drivers.claude.opens[0]!;
  assert.equal(opened.env?.BRIDGE_CHANNEL, "C1");
  assert.equal(opened.env?.BRIDGE_THREAD_TS, root.ts);
  assert.match(opened.pathPrepend ?? "", /\/bin$/);
  assert.match(opened.systemNote ?? "", /bridge wake/);
  await bridge.manager.release("C1", root.ts);

  const now = Date.now();
  bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: now + 60_000, note: "not yet" });
  const self = bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: now - 600_000, note: "check CI" }).row;
  const job = bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: now - 1000, note: "3 findings", origin: "review-job" }).row;
  assert.equal(await bridge.waker.poll(), 2);
  const resumed = drivers.claude.sessions.at(-1)!;
  assert.equal(resumed.resumedFrom, "claude-session-1");
  await waitFor(() => resumed.inputs.length === 2);
  assert.match(resumed.inputs[0]!, /You asked to be woken here: check CI/);
  assert.match(resumed.inputs[0]!, /late by 10 min/);
  assert.match(resumed.inputs[1]!, /`review-job`, a command on this computer, not from a person/);
  assert.ok(slack.posts(root.ts).some((p) => p.text === `⏰ wake #${job.id} from \`review-job\`: 3 findings`));
  assert.equal(bridge.store.getWake(self.id)!.state, "delivered");
  assert.equal(bridge.store.pendingWakes(`C1:${root.ts}`).length, 1);
  assert.equal(await bridge.waker.poll(), 0);
});

test("bridge wake from a silent run waits for the run, then continues its session in a thread", async () => {
  const { bridge, slack, drivers } = setup();
  const row = bridge.scheduler.add({ cron: "0 0 1 1 *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "NOREPLY check", mode: "fresh", silent: true, createdBy: OWNER });
  const pending = bridge.scheduler.fire(row.id);
  await waitFor(() => drivers.claude.opens.length === 1);
  const env = drivers.claude.opens[0]!.env!;
  assert.ok(env.BRIDGE_RUN_ID && !env.BRIDGE_THREAD_TS);
  const runId = Number(env.BRIDGE_RUN_ID);
  bridge.store.addWake({ channel: "C1", runId, dueAt: Date.now() - 1, note: "look again" });
  await pending;
  assert.equal(await bridge.waker.poll(), 1);
  const header = slack.posts().find((p) => p.text.startsWith(`⏰ wake for schedule #${row.id}`))!;
  assert.ok(header && !header.thread_ts);
  const thread = bridge.store.getThread("C1", header.ts)!;
  assert.equal(thread.session_id, drivers.claude.sessions[0]!.id);
  await waitFor(() => drivers.claude.sessions.at(-1)!.inputs.some((i) => i.includes("look again")));

  // A run that has not ended keeps its wake pending.
  const running = bridge.store.startRun(row.id, "C1", "", "claude");
  bridge.store.addWake({ channel: "C1", runId: running, dueAt: Date.now() - 1, note: "later" });
  assert.equal(await bridge.waker.poll(), 0);
  assert.equal(bridge.store.pendingWakes(`C1:run-${running}`).length, 1);
});

test("restricted sessions get no bridge command", async () => {
  const { bridge, drivers } = setup({ ownerOnly: false });
  await bridge.router.handle({ channel: "C1", channelType: "channel", user: "UGUEST", text: `<@${BOT}> hi`, ts: "1800000000.000200" });
  await waitFor(() => drivers.claude.opens.length === 1);
  assert.equal(drivers.claude.opens[0]!.env, undefined);
  assert.equal(drivers.claude.opens[0]!.systemNote, undefined);
});

test("a wake waits while every live session is busy", async () => {
  const { bridge, slack, drivers } = setup({ maxLiveSessions: 1 });
  const a = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> first`, ts: "1800000000.000500" };
  await bridge.router.handle(a);
  await waitFor(() => slack.calls.some((c) => c.method === "stopStream"));
  await bridge.manager.release("C1", a.ts);
  const b = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> HANG busy`, ts: "1800000000.000501" };
  await bridge.router.handle(b);
  await waitFor(() => drivers.claude.sessions.at(-1)!.running);
  const wake = bridge.store.addWake({ channel: "C1", threadTs: a.ts, dueAt: Date.now() - 1, note: "later" }).row;
  assert.equal(await bridge.waker.poll(), 0);
  assert.equal(bridge.store.getWake(wake.id)!.state, "pending");
  assert.ok(!slack.posts(a.ts).some((p) => p.text.startsWith("⏰ wake")));
  await drivers.claude.sessions.at(-1)!.abort();
  await waitFor(() => !drivers.claude.sessions.at(-1)!.running);
  assert.equal(await bridge.waker.poll(), 1);
});

test("a wake key can be used again once its wake is done; a failed delivery is retried before it fails", async () => {
  const { bridge, slack, drivers } = setup();
  const root = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> start`, ts: "1800000000.000600" };
  await bridge.router.handle(root);
  await waitFor(() => slack.calls.some((c) => c.method === "stopStream"));
  await bridge.manager.release("C1", root.ts);
  const first = bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: Date.now() - 1, note: "ci", key: "ci-check" });
  assert.equal(bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: Date.now() - 1, note: "ci again", key: "ci-check" }).existing, true);
  assert.equal(await bridge.waker.poll(), 1);
  const again = bridge.store.addWake({ channel: "C1", threadTs: root.ts, dueAt: Date.now() - 1, note: "ci later", key: "ci-check" });
  assert.equal(again.existing, false);
  assert.notEqual(again.row.id, first.row.id);
  await bridge.manager.release("C1", root.ts);

  const open = drivers.claude.open.bind(drivers.claude);
  let failures = 1;
  drivers.claude.open = async (o) => (failures-- > 0 ? Promise.reject(new Error("spawn EAGAIN")) : open(o));
  assert.equal(await bridge.waker.poll(), 0);
  const retried = bridge.store.getWake(again.row.id)!;
  assert.equal(retried.state, "pending");
  assert.equal(retried.attempts, 1);
  assert.ok(retried.due_at > Date.now());
  bridge.store.db.prepare("UPDATE wakes SET due_at = ? WHERE id = ?").run(Date.now() - 1, again.row.id);
  assert.equal(await bridge.waker.poll(), 1);
  assert.equal(bridge.store.getWake(again.row.id)!.state, "delivered");

  // A thread the bridge never had is refused at once, not retried.
  const lost = bridge.store.addWake({ channel: "C1", threadTs: "1700000000.000001", dueAt: Date.now() - 1, note: "x" }).row;
  await bridge.waker.poll();
  assert.equal(bridge.store.getWake(lost.id)!.state, "failed");
});

test("bridge wake list/cancel only take their exact forms; other notes starting with those words are wakes", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "wake-cli-"));
  const db = join(dir, "bridge.db");
  new Store(db).close();
  const bin = join(import.meta.dirname, "..", "bin", "bridge");
  const env = { ...process.env, BRIDGE_DB: db, BRIDGE_NODE: process.execPath, BRIDGE_CHANNEL: "C1", BRIDGE_THREAD_TS: "1800000000.000700" };
  const run = (...args: string[]) => execFileSync(bin, args, { env, encoding: "utf8" });
  assert.match(run("wake", "--in", "10m", "list", "the", "open", "PRs"), /wake #1/);
  assert.match(run("wake", "--in", "10m", "cancel", "the", "deploy", "if", "red"), /wake #2/);
  assert.match(run("wake", "list"), /list the open PRs/);
  run("wake", "cancel", "1");
  assert.doesNotMatch(run("wake", "list"), /list the open PRs/);
});

test("a turn cut off by a restart is resumed in its thread; old ones are only reported", async () => {
  const { recoverInterrupted } = await import("../src/core/recovery.ts");
  const { bridge, slack, drivers, config } = setup();
  const root = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> HANG long job`, ts: "1800000000.000300" };
  await bridge.router.handle(root);
  await waitFor(() => bridge.store.getThread("C1", root.ts)?.turn_started_at != null);
  // The bridge stops mid-turn: the turn stays recorded as running.
  bridge.manager.stopping = true;
  await bridge.manager.release("C1", root.ts).catch(() => {});
  bridge.store.setThreadTurn("C1", root.ts, Date.now() - 60_000);
  bridge.manager.stopping = false;
  // An old one, and a silent run that never ended.
  bridge.store.upsertThread({ channel: "C2", thread_ts: "1.0", agent: "claude", session_id: "old", cwd: tmpdir(), model: null, kind: "chat" });
  bridge.store.setThreadTurn("C2", "1.0", Date.now() - 10 * 3_600_000);
  const sched = bridge.scheduler.add({ cron: "0 0 1 1 *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "x", mode: "fresh", silent: true, createdBy: OWNER, name: "nightly" });
  const run = bridge.store.startRun(sched.id, "C1", "", "claude");

  const result = await recoverInterrupted({ store: bridge.store, api: bridge.api, manager: bridge.manager, config });
  assert.deepEqual({ ...result, cancel: undefined }, { resumed: 1, reported: 2, waiting: 0, cancel: undefined });
  const resumed = drivers.claude.sessions.at(-1)!;
  assert.equal(resumed.resumedFrom, "claude-session-1");
  assert.match(resumed.inputs[0]!, /The bridge restarted while you were working on your previous turn/);
  assert.ok(slack.posts(root.ts).some((p) => p.text.includes("asking the agent to pick it up")));
  assert.ok(slack.posts("1.0").some((p) => p.text.includes("reply to continue")));
  assert.equal(drivers.claude.sessions.filter((s) => s.resumedFrom === "old").length, 0);
  assert.ok(slack.posts().some((p) => p.channel === "DOWNER" && p.text.includes("*nightly*: its run started")));
  assert.equal(bridge.store.getRun(run)!.outcome, "aborted");
  // The resumed turn runs (and is recorded) as usual; nothing else is left marked.
  await waitFor(() => bridge.store.interruptedThreads().length === 0);
});

test("a turn that ends, or a thread released on purpose, is not resumed after a restart", async () => {
  const { bridge, msg } = (() => {
    const s = setup();
    let n = 400;
    return { ...s, msg: (text: string) => ({ channel: "C1", channelType: "channel", user: OWNER, text, ts: `1800000000.000${n++}` }) };
  })();
  const done = msg(`<@${BOT}> quick`);
  await bridge.router.handle(done);
  await waitFor(() => bridge.store.getThread("C1", done.ts) !== undefined && bridge.store.getThread("C1", done.ts)!.turn_started_at === null && bridge.store.getThread("C1", done.ts)!.last_active > 0);
  const hung = msg(`<@${BOT}> HANG`);
  await bridge.router.handle(hung);
  await waitFor(() => bridge.store.getThread("C1", hung.ts)?.turn_started_at != null);
  await bridge.manager.release("C1", hung.ts);
  assert.equal(bridge.store.interruptedThreads().length, 0);
});

test("schedules edited in the database are re-armed without a restart", async () => {
  const { bridge } = setup();
  const row = bridge.scheduler.add({ cron: "0 9 * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "x", mode: "fresh", createdBy: OWNER });
  const before = bridge.scheduler.nextRun(row.id)!;
  bridge.store.db.prepare("UPDATE schedules SET cron = '30 7 * * *' WHERE id = ?").run(row.id);
  bridge.scheduler.reload();
  const after = bridge.scheduler.nextRun(row.id)!;
  assert.notEqual(after.getTime(), before.getTime());
  assert.equal(after.getMinutes(), 30);
  const added = bridge.store.addSchedule({ cron: "0 12 * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "y", mode: "fresh", created_by: OWNER });
  bridge.store.setScheduleEnabled(row.id, false);
  bridge.scheduler.reload();
  assert.equal(bridge.scheduler.nextRun(row.id), null);
  assert.ok(bridge.scheduler.nextRun(added.id));
  bridge.store.deleteSchedule(added.id);
  bridge.scheduler.reload();
  assert.equal(bridge.scheduler.nextRun(added.id), null);
});

test("an invalid cron edited into the database does not stop the other schedules from starting", async () => {
  const { bridge } = setup();
  const bad = bridge.store.addSchedule({ cron: "0 9 * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "x", mode: "fresh", created_by: OWNER });
  const good = bridge.store.addSchedule({ cron: "0 10 * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "y", mode: "fresh", created_by: OWNER });
  bridge.store.db.prepare("UPDATE schedules SET cron = 'not a cron' WHERE id = ?").run(bad.id);
  await bridge.scheduler.start();
  assert.equal(bridge.scheduler.nextRun(bad.id), null);
  assert.ok(bridge.scheduler.nextRun(good.id));
  bridge.scheduler.stop();
});

test("a turn that completes while the bridge is stopping is not resumed after the restart", async () => {
  const { bridge, slack } = setup();
  const root = { channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> quick`, ts: "1800000000.000800" };
  bridge.manager.stopping = true;
  await bridge.router.handle(root);
  await waitFor(() => slack.calls.some((c) => c.method === "stopStream"));
  await waitFor(() => bridge.store.getThread("C1", root.ts)?.last_active !== undefined);
  assert.equal(bridge.store.getThread("C1", root.ts)!.turn_started_at, null);
  bridge.manager.stopping = false;
});

test("gated schedules: no output skips the agent, output goes to it, a failing gate is reported once until it works", async () => {
  const { bridge, slack, drivers } = setup();
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  const { writeFileSync } = await import("node:fs");
  const gateFile = join(dir, "mode");
  writeFileSync(gateFile, "quiet");
  const gate = `m=$(cat ${gateFile}); if [ "$m" = quiet ]; then echo debug >&2; elif [ "$m" = found ]; then echo "PR 42 needs review"; else exit 4; fi`;
  const row = bridge.scheduler.add({ cron: "0 0 1 1 *", channel: "C1", agent: "claude", cwd: dir, prompt: "NOREPLY review what the gate found", mode: "fresh", silent: true, gate, createdBy: OWNER, name: "reviews" });

  await bridge.scheduler.fire(row.id);
  assert.equal(drivers.claude.opens.length, 0);
  assert.equal(bridge.store.runSummary(row.id).last!.outcome, "nothing");

  writeFileSync(gateFile, "found");
  await bridge.scheduler.fire(row.id);
  assert.match(drivers.claude.sessions[0]!.inputs[0]!, /<gate-output>\nPR 42 needs review\n<\/gate-output>/);

  writeFileSync(gateFile, "broken");
  await bridge.scheduler.fire(row.id);
  await bridge.scheduler.fire(row.id);
  const failures = slack.posts().filter((p) => p.channel === "C1" && p.text.includes("gate") && p.text.includes("exit code 4"));
  assert.equal(failures.length, 1);
  assert.ok(bridge.store.getSchedule(row.id)!.failing_since);

  writeFileSync(gateFile, "quiet");
  await bridge.scheduler.fire(row.id);
  assert.equal(bridge.store.getSchedule(row.id)!.failing_since, null);
  assert.ok(slack.posts().some((p) => p.channel === "DOWNER" && p.text.includes("*reviews* ran successfully again")));
});

test("a catch-up run is told it is late; exec commands get when they were due", async () => {
  const { bridge, drivers, slack } = setup();
  const now = new Date();
  const agentRow = bridge.scheduler.add({ cron: "0 * * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "NOREPLY hourly", mode: "fresh", silent: true, createdBy: OWNER });
  const execRow = bridge.scheduler.add({ cron: "0 * * * *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: 'echo "due=$BRIDGE_DUE_TIMES"', mode: "fresh", exec: true, createdBy: OWNER });
  const threeHoursAgo = now.getTime() - 3 * 3_600_000 - 60_000;
  bridge.store.db.prepare("UPDATE schedules SET created_at = ?, last_run_at = ?").run(threeHoursAgo, threeHoursAgo);
  await bridge.scheduler.start(now);
  await waitFor(() => drivers.claude.sessions.length === 1 && slack.posts().some((p) => p.text.includes("due=")));
  assert.match(drivers.claude.sessions[0]!.inputs[0]!, /^\[Late: this scheduled run was due .*; 3 of its times passed while the bridge was down/);
  assert.ok(slack.posts().some((p) => p.text.includes("due=3")));
  bridge.scheduler.stop();
  void agentRow;
  void execRow;
});

test("a firing skipped because the last run still runs is recorded and listed", async () => {
  const { bridge, slack } = setup();
  const row = bridge.scheduler.add({ cron: "0 0 1 1 *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "HANG", mode: "fresh", createdBy: OWNER, timeout_min: 1 });
  const first = bridge.scheduler.fire(row.id);
  await waitFor(() => bridge.scheduler.isRunning(row.id));
  assert.equal(await bridge.scheduler.fire(row.id), false);
  assert.equal(bridge.store.runSummary(row.id).skipped, 1);
  await bridge.router.handle({ channel: "DOWNER", channelType: "im", user: OWNER, text: "!cron list", ts: "1800000000.000900" });
  assert.ok(slack.posts().some((p) => p.text.includes("1 skipped since (still running)")));
  void first;
});

test("a failure whose notice could not be posted does not start the quiet streak", async () => {
  const { bridge, slack } = setup();
  const row = bridge.scheduler.add({ cron: "0 0 1 1 *", channel: "C1", agent: "claude", cwd: tmpdir(), prompt: "exit 5", mode: "fresh", exec: true, createdBy: OWNER });
  const post = slack.postMessage.bind(slack);
  let down = true;
  slack.postMessage = async (m) => (down && m.channel === "C1" ? Promise.reject(new Error("channel_not_found")) : post(m));
  await bridge.scheduler.fire(row.id).catch(() => {});
  assert.equal(bridge.store.getSchedule(row.id)!.failing_since, null);
  down = false;
  await bridge.scheduler.fire(row.id);
  assert.equal(slack.posts().filter((p) => p.channel === "C1" && p.text.includes("exit code 5")).length, 1);
  assert.ok(bridge.store.getSchedule(row.id)!.failing_since);
});

test("two sessions opening at once do not go past maxLiveSessions", async () => {
  const { bridge, drivers } = setup({ maxLiveSessions: 1 });
  const open = drivers.claude.open.bind(drivers.claude);
  drivers.claude.open = async (o) => {
    await new Promise((r) => setTimeout(r, 20));
    return open(o);
  };
  const a = bridge.manager.getOrOpen({ channel: "C1", threadTs: "1800000000.000901" }, { agent: "claude", cwd: tmpdir(), kind: "chat" });
  const b = bridge.manager.getOrOpen({ channel: "C1", threadTs: "1800000000.000902" }, { agent: "claude", cwd: tmpdir(), kind: "chat" });
  await Promise.allSettled([a, b]);
  assert.ok(bridge.manager.liveCount() <= 1);
});

test("interrupted turns beyond maxLiveSessions wait for a free session instead of being dropped", async () => {
  const { recoverInterrupted } = await import("../src/core/recovery.ts");
  const { bridge, slack, drivers, config } = setup({ maxLiveSessions: 1 });
  for (const ts of ["1.0", "2.0"]) {
    bridge.store.upsertThread({ channel: "C1", thread_ts: ts, agent: "claude", session_id: `s-${ts}`, cwd: tmpdir(), model: null, kind: "chat" });
    bridge.store.setThreadTurn("C1", ts, Date.now() - 60_000);
  }
  // The first resumed turn keeps its session busy.
  const send = FakeSession.prototype.send;
  FakeSession.prototype.send = function (text: string) {
    return send.call(this, this.resumedFrom === "s-1.0" ? `HANG ${text}` : text);
  };
  try {
    const result = await recoverInterrupted({ store: bridge.store, api: bridge.api, manager: bridge.manager, config, retryMs: 10, giveUpMs: 5_000 });
    assert.equal(result.resumed, 1);
    assert.equal(result.waiting, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(drivers.claude.sessions.filter((s) => s.resumedFrom === "s-2.0").length, 0);
    await drivers.claude.sessions.find((s) => s.resumedFrom === "s-1.0")!.abort();
    await waitFor(() => drivers.claude.sessions.some((s) => s.resumedFrom === "s-2.0"));
    assert.ok(!slack.posts("2.0").some((p) => p.text.startsWith("⚠️ could not resume")));
    result.cancel();
  } finally {
    FakeSession.prototype.send = send;
  }
});

test("a message claimed before a crash, but never sent to a session, is handled again once at start", async () => {
  const { redeliverClaimed } = await import("../src/core/recovery.ts");
  const { bridge, drivers, config } = setup();
  const msg = { channel: "DOWNER", channelType: "im", user: OWNER, text: "look at the flaky test", ts: "1800000000.000950" };
  // The crash: claimed, never dispatched.
  assert.ok(bridge.store.claimMessage(msg.channel, msg.ts, msg));
  const done = { ...msg, ts: "1800000000.000951", text: "already answered" };
  await bridge.router.handle(done);
  await waitFor(() => drivers.claude.sessions[0]?.inputs.length === 1);
  assert.equal(await redeliverClaimed({ store: bridge.store, router: bridge.router, config }), 1);
  await waitFor(() => drivers.claude.sessions.some((s) => s.inputs.some((i) => i.includes("look at the flaky test"))));
  assert.equal(drivers.claude.sessions.flatMap((s) => s.inputs).filter((i) => i.includes("already answered")).length, 1);
  // Never twice, even if that one never got through either.
  bridge.store.db.prepare("UPDATE handled SET dispatched_at = NULL, msg = ? WHERE ts = ?").run(JSON.stringify(msg), msg.ts);
  assert.equal(await redeliverClaimed({ store: bridge.store, router: bridge.router, config }), 0);
});


test("the router keeps a claimed message until it reaches the session", async () => {
  const { bridge, drivers } = setup();
  const open = drivers.claude.open.bind(drivers.claude);
  let release!: () => void;
  const opened = new Promise<void>((r) => (release = r));
  drivers.claude.open = async (o) => {
    await opened;
    return open(o);
  };
  const msg = { channel: "DOWNER", channelType: "im", user: OWNER, text: "slow to open", ts: "1800000000.000960" };
  const handling = bridge.router.handle(msg);
  await waitFor(() => bridge.store.isClaimed(msg.channel, msg.ts));
  const row = () => bridge.store.db.prepare("SELECT msg, dispatched_at FROM handled WHERE ts = ?").get(msg.ts) as { msg: string | null; dispatched_at: number | null };
  assert.equal(JSON.parse(row().msg!).text, "slow to open");
  assert.equal(row().dispatched_at, null);
  release();
  await handling;
  assert.equal(row().msg, null);
  assert.ok(row().dispatched_at);
});
