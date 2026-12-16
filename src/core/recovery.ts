import type { Config } from "../config.ts";
import type { SlackApi } from "../slack/api.ts";
import type { Store, ThreadRow } from "../store.ts";
import { SessionsBusy, storedSpec, storedTarget, type SessionManager } from "./manager.ts";
import type { InboundMessage, Router } from "./router.ts";
import { roughDuration, utcMinute } from "./when.ts";

export function resumePrompt(startedAt: number, now = Date.now()): string {
  return (
    `[agent-bridge] The bridge restarted while you were working on your previous turn (started ${utcMinute(startedAt)}, about ${roughDuration(now - startedAt)} ago), ` +
    "so that turn was cut off: tool calls in flight may not have finished, and your last reply may not have reached the thread. " +
    "Check the current state, then continue where you left off. If the work is done or no longer makes sense, say so in a line or two."
  );
}

/**
 * Runs once at startup. Turns that a stop or crash of the bridge cut off are picked up again in
 * their threads (or, when older than `resumeInterruptedHours`, only reported there); runs that
 * never ended are closed as aborted, and the owner of a silent schedule run is told.
 */
export interface RecoveryResult {
  resumed: number;
  reported: number;
  /** Waiting for a free session; retried in the background. */
  waiting: number;
  /** Stops the background retries. */
  cancel: () => void;
}

export async function recoverInterrupted(
  deps: { store: Store; api: SlackApi; manager: SessionManager; config: Config; teamId?: string; retryMs?: number; giveUpMs?: number },
  now = Date.now(),
): Promise<RecoveryResult> {
  const { store, api, manager, config, teamId } = deps;
  const waiting: { thread: ThreadRow; startedAt: number }[] = [];
  const result: RecoveryResult = { resumed: 0, reported: 0, waiting: 0, cancel: () => {} };
  const resume = async (thread: ThreadRow, startedAt: number) => {
    const { binding } = await manager.getOrOpen(storedTarget(thread, config.ownerUserId, teamId), storedSpec(thread));
    store.touchThread(thread.channel, thread.thread_ts);
    await binding.send(resumePrompt(startedAt, now));
  };
  const couldNot = (thread: ThreadRow, why: string) =>
    api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `⚠️ could not resume the interrupted turn: ${why}. Reply to continue.` }).catch(() => {});

  for (const run of store.unfinishedRuns()) {
    store.finishRun(run.id, "aborted", "the bridge stopped during the run");
    if (run.thread_ts || run.schedule_id === null) continue; // a threaded run's turn is handled below
    const schedule = store.getSchedule(run.schedule_id);
    if (!schedule) continue;
    try {
      const dm = await api.openDm(schedule.created_by);
      await api.postMessage({ channel: dm, text: `⚠️ schedule #${schedule.id}${schedule.name ? ` *${schedule.name}*` : ""}: its run started ${utcMinute(run.started_at)} was cut off when the bridge stopped; \`!cron run ${schedule.id}\` runs it again.` });
      result.reported++;
    } catch (err) {
      console.warn(`recovery: could not tell the owner of schedule ${schedule.id}`, err);
    }
  }

  const window = config.resumeInterruptedHours * 3_600_000;
  for (const thread of store.interruptedThreads()) {
    const startedAt = thread.turn_started_at!;
    // Cleared first: a crash while recovering must not resume the same turn on every start.
    store.setThreadTurn(thread.channel, thread.thread_ts, null);
    const inWindow = window > 0 && now - startedAt <= window;
    const age = roughDuration(now - startedAt);
    try {
      if (!inWindow) {
        await api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `🔄 the bridge restarted while a turn was running here (started ${age} ago); reply to continue.` });
        result.reported++;
        continue;
      }
      await api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `🔄 the bridge restarted while a turn was running here (started ${age} ago); asking the agent to pick it up.` });
      await resume(thread, startedAt);
      result.resumed++;
    } catch (err) {
      // More turns were cut off than sessions may run at once: the rest wait for a free one.
      if (err instanceof SessionsBusy) {
        waiting.push({ thread, startedAt });
        continue;
      }
      console.warn(`recovery: thread ${thread.channel}:${thread.thread_ts}`, err);
      await couldNot(thread, (err as Error).message);
    }
  }

  result.waiting = waiting.length;
  if (waiting.length) {
    const giveUpAt = Date.now() + (deps.giveUpMs ?? 30 * 60_000);
    let busy = false;
    const timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        while (waiting.length) {
          const { thread, startedAt } = waiting[0]!;
          try {
            await resume(thread, startedAt);
          } catch (err) {
            if (err instanceof SessionsBusy && Date.now() < giveUpAt) return;
            console.warn(`recovery: thread ${thread.channel}:${thread.thread_ts}`, err);
            await couldNot(thread, err instanceof SessionsBusy ? "every session stayed busy" : (err as Error).message);
          }
          waiting.shift();
        }
        clearInterval(timer);
      } finally {
        busy = false;
      }
    }, deps.retryMs ?? 30_000);
    timer.unref();
    result.cancel = () => clearInterval(timer);
  }
  return result;
}

/**
 * Messages claimed before the last stop that never reached a session (the bridge stopped while
 * opening it) are handled again, once. Older than `resumeInterruptedHours`, they are left alone.
 */
export async function redeliverClaimed(deps: { store: Store; router: Router; config: Config }, now = Date.now()): Promise<number> {
  const messages = deps.store.takeUndispatched<InboundMessage>(now - deps.config.resumeInterruptedHours * 3_600_000);
  for (const msg of messages) {
    console.log(`recovery: handling ${msg.channel}:${msg.ts} again; the bridge stopped before it reached a session`);
    await deps.router.handle(msg, { redelivery: true }).catch((err) => console.warn(`recovery: ${msg.channel}:${msg.ts}`, err));
  }
  return messages.length;
}
