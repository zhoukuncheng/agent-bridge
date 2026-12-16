import type { Config } from "../config.ts";
import type { SlackApi } from "../slack/api.ts";
import type { Store } from "../store.ts";
import { storedSpec, storedTarget, type SessionManager } from "./manager.ts";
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
export async function recoverInterrupted(deps: { store: Store; api: SlackApi; manager: SessionManager; config: Config; teamId?: string }, now = Date.now()): Promise<{ resumed: number; reported: number }> {
  const { store, api, manager, config, teamId } = deps;
  const result = { resumed: 0, reported: 0 };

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
    const resume = window > 0 && now - startedAt <= window;
    const age = roughDuration(now - startedAt);
    try {
      if (!resume) {
        await api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `🔄 the bridge restarted while a turn was running here (started ${age} ago); reply to continue.` });
        result.reported++;
        continue;
      }
      await api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `🔄 the bridge restarted while a turn was running here (started ${age} ago); asking the agent to pick it up.` });
      const { binding } = await manager.getOrOpen(storedTarget(thread, config.ownerUserId, teamId), storedSpec(thread));
      store.touchThread(thread.channel, thread.thread_ts);
      await binding.send(resumePrompt(startedAt, now));
      result.resumed++;
    } catch (err) {
      console.warn(`recovery: thread ${thread.channel}:${thread.thread_ts}`, err);
      await api.postMessage({ channel: thread.channel, thread_ts: thread.thread_ts, text: `⚠️ could not resume the interrupted turn: ${(err as Error).message}. Reply to continue.` }).catch(() => {});
    }
  }
  return result;
}
