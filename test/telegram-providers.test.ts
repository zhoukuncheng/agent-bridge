import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "@botiverse/oar";
import { scriptedRuntime, type ScriptedTurn } from "@botiverse/oar/testing";
import { collectReply } from "../src/telegram/providers.ts";

type SessionRecord = ReturnType<Session["records"]>[number];

async function openAntigravityStub(turn: (t: ScriptedTurn) => void | Promise<void>, stopReason?: string) {
  const runtime = scriptedRuntime({ id: "antigravity", model: "gemini-4-neon", turn });
  const installation = await runtime.installation!();
  assert.equal(installation.kind, "available");
  const session = await runtime.session(installation, { cwd: process.cwd() });
  const originalRecords = session.records.bind(session);
  const patched: Session = Object.assign(Object.create(Object.getPrototypeOf(session)), session, {
    records(): readonly SessionRecord[] {
      const base = originalRecords();
      if (stopReason === undefined) return base;
      const seq = (base.at(-1)?.seq ?? 0) + 1;
      const receipt: SessionRecord = {
        kind: "frame",
        seq,
        receivedAt: Date.now(),
        sessionId: session.id,
        agentPath: [],
        body: { type: "session/prompt", native: { stopReason }, events: [] },
      };
      return [...base, receipt];
    },
  });
  return { session, patched };
}

test("Antigravity turn succeeds after recovering from a failed tool call", async () => {
  const { session, patched } = await openAntigravityStub(async turn => {
    try {
      await turn.tool("run_command", "jikan fetch", () => {
        throw new Error("Tool execution was canceled");
      });
    } catch {
      // Agent recovers and falls back to another source.
    }
    await turn.tool("run_command", "anilist fetch", () => "ok");
    turn.say("Weekly report summary ready.");
  }, "end_turn");
  try {
    const result = await collectReply("antigravity", patched, "run report", new AbortController().signal);
    assert.equal(result.answer, "Weekly report summary ready.");
    assert.equal(result.sessionId, session.id);
    assert.equal(result.model, "gemini-4-neon");
  } finally {
    await session.dispose();
  }
});

test("Antigravity turn still fails on non-end_turn stop reasons or missing receipt", async () => {
  for (const [stopReason, expected] of [
    ["refusal", /Antigravity ended with refusal/],
    ["max_tokens", /Antigravity ended with max_tokens/],
    [undefined, /Antigravity ended with no ACP stop reason/],
  ] as const) {
    const { session, patched } = await openAntigravityStub(turn => {
      turn.say("partial answer");
    }, stopReason);
    try {
      await assert.rejects(
        collectReply("antigravity", patched, "prompt", new AbortController().signal),
        expected,
      );
    } finally {
      await session.dispose();
    }
  }
});

test("Antigravity turn still fails when it ends without a final answer", async () => {
  const { session, patched } = await openAntigravityStub(async turn => {
    try {
      await turn.tool("run_command", "failing cmd", () => {
        throw new Error("boom");
      });
    } catch {
      // No final answer emitted.
    }
  }, "end_turn");
  try {
    await assert.rejects(
      collectReply("antigravity", patched, "prompt", new AbortController().signal),
      /antigravity ended without a final answer/,
    );
  } finally {
    await session.dispose();
  }
});
