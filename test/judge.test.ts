import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { createBridge } from "../src/bridge.ts";
import { defaultConfig, type Config } from "../src/config.ts";
import { HttpJudge, type JudgeInput, type ReplyJudge } from "../src/core/judge.ts";
import { Store } from "../src/store.ts";
import { FakeDriver, FakeSlack, waitFor } from "./fakes.ts";

const OWNER = "UOWNER";
const BOT = "UBOT";
const bridges: { shutdown(): Promise<void> }[] = [];
after(() => Promise.all(bridges.map((b) => b.shutdown())));

const input: JudgeInput = {
  assistant: "an AI coding agent",
  thread: [
    { author: "Alex", authorIs: "owner", time: "2026-12-16T01:00Z", text: "check CI" },
    { author: "Sam", authorIs: "person", time: "2026-12-16T01:01Z", text: "same here" },
    { author: "Alex", authorIs: "owner", time: "2026-12-16T01:02Z", text: "Sam, can you look tomorrow?", new: true },
  ],
};

function fakeFetch(reply: unknown, seen: { url?: string; body?: any; auth?: string }): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    seen.url = url;
    seen.body = JSON.parse(String(init.body));
    seen.auth = (init.headers as Record<string, string>).Authorization;
    return new Response(JSON.stringify(reply), { status: 200 });
  }) as typeof fetch;
}

test("a decisions judge asks one yes-or-no question and reads its probability", async () => {
  const seen: { url?: string; body?: any; auth?: string } = {};
  const judge = new HttpJudge({ kind: "decisions", baseUrl: "https://gw.example/v1/", model: "jev-latest" }, "k", fakeFetch({ answers: { for_agent: { type: "noul", noul: 0.04 } } }, seen));
  assert.equal(await judge.forAgent(input), 0.04);
  assert.equal(seen.url, "https://gw.example/v1/systemone");
  assert.equal(seen.auth, "Bearer k");
  assert.equal(seen.body.model, "jev-latest");
  assert.equal(seen.body.questions.for_agent.type, "noul");
  assert.deepEqual(seen.body.state.thread[2], { id: "m3", new: true, time: "2026-12-16T01:02Z", author: "Alex", author_is: "owner", text: "Sam, can you look tomorrow?" });
  assert.equal(judge.threshold, 0.5);
});

test("a chat judge reads the probability from the model's JSON answer", async () => {
  const seen: { url?: string; body?: any } = {};
  const judge = new HttpJudge(
    { kind: "chat", baseUrl: "https://gw.example/v1", model: "some-flash", threshold: 0.6, chatOptions: { reasoning_effort: "minimal" } },
    undefined,
    fakeFetch({ choices: [{ message: { content: '```json\n{"probability": 0.92}\n```' } }] }, seen),
  );
  assert.equal(await judge.forAgent(input), 0.92);
  assert.equal(seen.url, "https://gw.example/v1/chat/completions");
  assert.equal(seen.body.reasoning_effort, "minimal");
  const bad = new HttpJudge({ kind: "chat", baseUrl: "https://gw.example/v1", model: "m" }, undefined, fakeFetch({ choices: [{ message: { content: "yes" } }] }, {}));
  await assert.rejects(bad.forAgent(input), /no probability/);
});

function setup(judge: ReplyJudge) {
  const config: Config = { ...defaultConfig, ownerUserId: OWNER, allowUsers: [OWNER], defaultCwd: tmpdir(), filesDir: mkdtempSync(join(tmpdir(), "bridge-files-")) };
  const slack = new FakeSlack();
  const drivers = { claude: new FakeDriver("claude"), omp: new FakeDriver("omp") };
  const bridge = createBridge({ config, api: slack, botUserId: BOT, teamId: "T1", drivers, store: new Store(":memory:"), renderOptions: { flushMs: 1 }, judge });
  bridges.push(bridge);
  return { slack, drivers, bridge };
}

test("in a thread other people write in, the judge decides which plain replies reach the agent", async () => {
  const calls: JudgeInput[] = [];
  let answer: number | Error = 0.03;
  const judge: ReplyJudge = {
    threshold: 0.5,
    async forAgent(i) {
      calls.push(i);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
  const { slack, drivers, bridge } = setup(judge);
  const root = "1800000000.000001";
  await bridge.router.handle({ channel: "C1", channelType: "channel", user: OWNER, text: `<@${BOT}> check CI`, ts: root });
  await waitFor(() => drivers.claude.sessions[0]?.inputs.length === 1);
  const session = drivers.claude.sessions[0]!;
  const reply = (n: number, text: string) => ({ channel: "C1", channelType: "channel", user: OWNER, text, ts: `1800000000.00010${n}`, threadTs: root });

  // Only the owner and the bot so far: no judge.
  slack.threads.set(root, [{ ts: root, user: OWNER, text: `<@${BOT}> check CI` }, { ts: "1800000000.000050", user: BOT, bot_id: "B1", text: "CI is green" }]);
  await bridge.router.handle(reply(1, "thanks, now rerun e2e"));
  await waitFor(() => session.inputs.length === 2);
  assert.equal(calls.length, 0);

  // A colleague joins: a reply to them stays out of the session.
  slack.threads.get(root)!.push({ ts: "1800000000.000060", user: "USAM", text: "I saw the same" });
  slack.threads.get(root)!.push({ ts: "1800000000.000102", user: OWNER, text: "Sam, can you look tomorrow?" });
  await bridge.router.handle(reply(2, "Sam, can you look tomorrow?"));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.thread.map((m) => m.authorIs), ["owner", "me", "person", "owner"]);
  assert.equal(calls[0]!.thread.at(-1)!.new, true);
  assert.equal(calls[0]!.thread[2]!.author, "name-of-USAM");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(session.inputs.length, 2);

  // One for the agent gets through; a judge that fails lets the reply through; a mention needs no judge.
  answer = 0.9;
  await bridge.router.handle(reply(3, "can you also check staging?"));
  await waitFor(() => session.inputs.length === 3);
  answer = new Error("judge 429");
  await bridge.router.handle(reply(4, "and prod"));
  await waitFor(() => session.inputs.length === 4);
  await bridge.router.handle(reply(5, `<@${BOT}> summarize`));
  await waitFor(() => session.inputs.length === 5);
  assert.equal(calls.length, 3);
});
