import { Cron } from "croner";
import type { SessionManager } from "../core/manager.ts";
import { runHeadless, type Runner } from "../core/runner.ts";
import type { SlackApi } from "../slack/api.ts";
import type { NewScheduleRow, ScheduleRow, Store } from "../store.ts";
import { truncate } from "../agents/types.ts";
import { runShell } from "./exec.ts";
import { roughDuration, utcMinute } from "../core/when.ts";

export interface SchedulerOptions {
  runTimeoutMinutes: number;
  teamId?: string;
  /** What to do about a firing missed while the bridge was down. */
  catchUp?: "run" | "notify" | "off";
  catchUpHours?: number;
}

export type NewSchedule = Omit<NewScheduleRow, "created_by"> & { createdBy: string };

/** When a firing was due, and how many of its times passed (more than 1 only for a catch-up). */
export interface Due {
  at: number;
  times: number;
}

/** A firing that starts this long after its time is late, and is told so. */
const LATE_AFTER_MS = 2 * 60_000;

export const isLate = (due: Due | undefined, now = Date.now()) => Boolean(due && (due.times > 1 || now - due.at > LATE_AFTER_MS));

/** Prepended to an agent schedule's prompt when the run is late. */
export function lateNote(due: Due, now = Date.now()): string {
  const missed = due.times > 1 ? `; ${due.times} of its times passed while the bridge was down, and this one run stands for all of them` : "";
  return (
    `[Late: this scheduled run was due ${utcMinute(due.at)}, ${roughDuration(now - due.at)} ago${missed}. ` +
    "Decide whether it is still worth doing now; if it is not, say so in one line.]"
  );
}

/** Environment for a schedule's commands (exec and gate): when the run was due. */
export const dueEnv = (row: ScheduleRow, due: Due | undefined): Record<string, string> => ({
  BRIDGE_SCHEDULE_ID: String(row.id),
  BRIDGE_DUE: new Date(due?.at ?? Date.now()).toISOString(),
  BRIDGE_DUE_TIMES: String(due?.times ?? 1),
});

/** How many firings of `expr` fall in (after, upTo], counting at most `cap`. */
function firingsBetween(expr: string, tz: string | null, after: number, upTo: number, cap = 1000): number {
  const probe = new Cron(expr, { paused: true, ...(tz ? { timezone: tz } : {}) });
  let n = 0;
  let at: Date | null = new Date(after);
  while (n < cap && (at = probe.nextRun(at)) && at.getTime() <= upTo) n++;
  probe.stop();
  return n;
}

const signature = (row: ScheduleRow) => `${row.cron}\u0000${row.tz ?? ""}`;

export const scheduleLabel = (row: ScheduleRow) => row.name || truncate(row.prompt.replace(/\s+/g, " "), 60);

/**
 * In-process cron. A firing runs one of three ways:
 * - agent, default: a header message, then the answer streams into its thread
 *   (`fresh`: a new thread every time; `continue`: one thread, resumed session);
 * - agent, silent: nothing while it works, then only the final answer, as a new message
 *   whose thread continues the session (cc-connect's `silent`);
 * - exec: `sh -c` the command and post its output (cc-connect's `--exec`).
 * A firing is skipped while the previous one is still running. Missed firings are handled by
 * the catch-up policy at start. Edits to the schedules table are picked up within 30 s.
 */
export abstract class ScheduleTimer {
  private jobs = new Map<number, Cron>();
  /** What each armed job was armed with; reload() re-arms a schedule whose row changed. */
  private armedAs = new Map<number, string>();
  private reloader: NodeJS.Timeout | undefined;
  private running = new Set<number>();
  protected readonly store: Store;
  protected readonly api: Pick<SlackApi, "postMessage" | "openDm">;
  protected readonly options: SchedulerOptions;

  constructor(store: Store, api: Pick<SlackApi, "postMessage" | "openDm">, options: SchedulerOptions) {
    this.store = store;
    this.api = api;
    this.options = options;
  }

  /** Arms enabled schedules and returns the catch-up of missed firings (already started). */
  start(now = new Date()): Promise<void> {
    const missed: { row: ScheduleRow; at: Date; times: number }[] = [];
    const policy = this.options.catchUp ?? "off";
    const windowMs = (this.options.catchUpHours ?? 12) * 3_600_000;
    this.reloader = setInterval(() => this.reload(), 30_000);
    this.reloader.unref();
    for (const row of this.store.listSchedules()) {
      if (!row.enabled) continue;
      try {
        this.arm(row);
      } catch (err) {
        // A row edited in the database by hand must not keep the bridge (or the other schedules) from starting.
        this.armedAs.set(row.id, signature(row));
        console.error(`schedule ${row.id}: invalid cron ${row.cron}`, err);
        continue;
      }
      if (policy === "off") continue;
      const probe = new Cron(row.cron, { paused: true, ...(row.tz ? { timezone: row.tz } : {}) });
      const previous = probe.previousRuns(1, now)[0];
      probe.stop();
      const baseline = row.last_run_at ?? row.created_at;
      if (previous && previous.getTime() > baseline && now.getTime() - previous.getTime() <= windowMs) {
        missed.push({ row, at: previous, times: Math.max(1, firingsBetween(row.cron, row.tz, baseline, now.getTime())) });
      }
    }
    return this.catchUp(missed, policy);
  }

  /** Runs missed firings one at a time, telling each schedule's owner first. */
  private async catchUp(missed: { row: ScheduleRow; at: Date; times: number }[], policy: "run" | "notify" | "off"): Promise<void> {
    for (const { row, at, times } of missed) {
      const when = at.toISOString().replace("T", " ").slice(0, 16) + " UTC";
      const action = policy === "run" ? "running it now" : `run it with \`!cron run ${row.id}\``;
      await this.notifyOwner(row, `⏰ schedule #${row.id} *${scheduleLabel(row)}* missed its ${when} run while the bridge was down; ${action}.`);
      if (policy === "run") await this.fire(row.id, { at: at.getTime(), times }).catch((err) => this.reportFailure(row.id, err));
    }
  }

  /** False when the DM could not be sent. */
  protected async notifyOwner(row: ScheduleRow, text: string): Promise<boolean> {
    try {
      const dm = await this.api.openDm(row.created_by);
      await this.api.postMessage({ channel: dm, text });
      return true;
    } catch (err) {
      console.error(`schedule ${row.id}: could not notify the owner`, err);
      return false;
    }
  }

  private async reportFailure(id: number, err: unknown): Promise<void> {
    console.error(`schedule ${id} failed`, err);
    if (this.startFailing(id)) {
      const row = this.store.getSchedule(id)!;
      const told = await this.notifyOwner(row, `❌ schedule #${id} *${scheduleLabel(row)}* failed to run: ${(err as Error)?.message ?? String(err)}\nLater failures stay quiet until a run succeeds.`);
      // Nobody heard of this failure: the next one is reported again.
      if (!told) this.store.setScheduleFailing(id, null);
    }
  }

  /** Records a failure; true only for the first of a streak, which is the one people are told about. */
  protected startFailing(id: number): boolean {
    const row = this.store.getSchedule(id);
    if (!row || row.failing_since !== null) return false;
    this.store.setScheduleFailing(id, Date.now());
    return true;
  }

  /** A run succeeded: ends a failure streak, and tells the owner it works again. */
  protected async succeeded(id: number): Promise<void> {
    const row = this.store.getSchedule(id);
    if (!row || row.failing_since === null) return;
    this.store.setScheduleFailing(id, null);
    await this.notifyOwner(row, `✅ schedule #${id} *${scheduleLabel(row)}* ran successfully again (failing since ${utcMinute(row.failing_since)}).`);
  }

  stop(): void {
    if (this.reloader) clearInterval(this.reloader);
    for (const job of this.jobs.values()) job.stop();
    this.jobs.clear();
    this.armedAs.clear();
  }

  /**
   * Matches the armed jobs to the schedules table, so a schedule added, removed, paused or
   * re-timed by editing the database takes effect without a restart. Runs every 30 s.
   */
  reload(): void {
    const rows = this.store.listSchedules();
    const wanted = new Set<number>();
    for (const row of rows) {
      if (!row.enabled) continue;
      wanted.add(row.id);
      if (this.armedAs.get(row.id) === signature(row)) continue;
      try {
        this.arm(row);
        console.log(`schedule ${row.id}: armed \`${row.cron}\`${row.tz ? ` (${row.tz})` : ""} from the database`);
      } catch (err) {
        // Recorded as armed so an invalid row is reported once, not every 30 s.
        this.disarm(row.id);
        this.armedAs.set(row.id, signature(row));
        console.error(`schedule ${row.id}: invalid cron ${row.cron}`, err);
      }
    }
    for (const id of [...this.jobs.keys()]) if (!wanted.has(id)) this.disarm(id);
  }

  /** Throws when the expression or timezone is invalid. */
  static validate(expr: string, tz?: string | null): Date | null {
    const probe = new Cron(expr, { paused: true, ...(tz ? { timezone: tz } : {}) });
    const next = probe.nextRun();
    probe.stop();
    return next;
  }

  add(spec: NewSchedule): ScheduleRow {
    Scheduler.validate(spec.cron, spec.tz);
    const { createdBy, ...rest } = spec;
    const row = this.store.addSchedule({ ...rest, created_by: createdBy });
    if (row.enabled) this.arm(row);
    return row;
  }

  remove(id: number): boolean {
    this.disarm(id);
    return this.store.deleteSchedule(id);
  }

  setEnabled(id: number, enabled: boolean): boolean {
    if (!this.store.setScheduleEnabled(id, enabled)) return false;
    if (enabled) this.arm(this.store.getSchedule(id)!);
    else this.disarm(id);
    return true;
  }

  nextRun(id: number): Date | null {
    return this.jobs.get(id)?.nextRun() ?? null;
  }

  isRunning(id: number): boolean {
    return this.running.has(id);
  }

  private arm(row: ScheduleRow): void {
    this.disarm(row.id);
    const job = new Cron(row.cron, { ...(row.tz ? { timezone: row.tz } : {}) }, () => {
      void this.fire(row.id).catch((err) => this.reportFailure(row.id, err));
    });
    this.jobs.set(row.id, job);
    this.armedAs.set(row.id, signature(row));
  }

  private disarm(id: number): void {
    this.jobs.get(id)?.stop();
    this.jobs.delete(id);
    this.armedAs.delete(id);
  }

  /**
   * Runs a schedule now. Returns false when it was skipped because a run is in progress (the skip
   * is recorded). `due`: when it was due, for a catch-up; a regular firing is on time.
   */
  async fire(id: number, due?: Due): Promise<boolean> {
    const row = this.store.getSchedule(id);
    if (!row) return false;
    if (this.running.has(id)) {
      console.warn(`schedule ${id}: previous run still in progress, skipping`);
      this.store.finishRun(this.store.startRun(id, row.channel, "", row.exec ? "exec" : row.agent), "skipped", "the previous run was still running");
      return false;
    }
    this.running.add(id);
    try {
      this.store.markScheduleRun(id);
      const timeout = row.timeout_min ?? this.options.runTimeoutMinutes;
      await this.execute(row, timeout, due);
      return true;
    } finally {
      this.running.delete(id);
    }
  }

  protected abstract execute(row: ScheduleRow, timeout: number, due?: Due): Promise<void>;
}

/** Gate stdout handed to the agent, at most. */
const GATE_OUTPUT_MAX = 20_000;
/** A gate runs at most this long, or the schedule's timeout when that is shorter. */
const GATE_TIMEOUT_MIN = 10;

const tail = (text: string, max = 2000) => (text.length <= max ? text : `…${text.slice(-max)}`);

export class Scheduler extends ScheduleTimer {
  private readonly runner: Runner;
  private readonly manager: SessionManager;

  constructor(store: Store, runner: Runner, manager: SessionManager, api: SlackApi, options: SchedulerOptions) {
    super(store, api, options);
    this.runner = runner;
    this.manager = manager;
  }

  protected async execute(row: ScheduleRow, timeout: number, due?: Due): Promise<void> {
    if (row.exec) return this.fireExec(row, timeout, due);
    let prompt = row.prompt;
    if (row.gate) {
      const found = await this.runGate(row, timeout, due);
      if (found === undefined) return;
      prompt += `\n\nThe schedule's gate command (\`${row.gate}\`) found the following; work from it:\n<gate-output>\n${found}\n</gate-output>`;
    }
    if (isLate(due)) prompt = `${lateNote(due!)}\n\n${prompt}`;
    if (row.silent) await this.fireSilent(row, prompt, timeout);
    else await this.fireStreamed(row, prompt, timeout);
  }

  /** Posts a failure where the schedule posts, only for the first failure of a streak. */
  private async failed(row: ScheduleRow, text: string): Promise<{ ts: string } | undefined> {
    if (!this.startFailing(row.id)) {
      console.warn(`schedule ${row.id} failed again (failing since ${row.failing_since ? utcMinute(row.failing_since) : "now"}); not posted`);
      return undefined;
    }
    try {
      return await this.api.postMessage({ channel: row.channel, text: `${text}\n\n_Later failures of this schedule stay quiet until a run succeeds._` });
    } catch (err) {
      // Nobody saw this failure: the next one is reported again.
      this.store.setScheduleFailing(row.id, null);
      throw err;
    }
  }

  /**
   * Runs the gate command. Returns its stdout when the agent should run; undefined when there is
   * nothing to do (empty stdout) or the gate failed (reported).
   */
  private async runGate(row: ScheduleRow, timeout: number, due?: Due): Promise<string | undefined> {
    const runId = this.store.startRun(row.id, row.channel, "", "gate");
    const result = await runShell(row.gate!, row.cwd, Math.min(timeout, GATE_TIMEOUT_MIN), dueEnv(row, due));
    if (result.timedOut || result.code !== 0) {
      const why = result.timedOut ? "timed out" : `exit code ${result.code}`;
      this.store.finishRun(runId, "failed", `gate ${why}`, tail(result.output));
      const output = truncate(result.output.trim(), 3500);
      await this.failed(row, `⏰ ❌ *${scheduleLabel(row)}* gate \`${truncate(row.gate!, 60)}\` ${why}${output ? `\n\n${output}` : ""}`);
      return undefined;
    }
    const found = result.stdout.trim();
    if (!found) {
      this.store.finishRun(runId, "nothing", undefined, tail(result.output));
      await this.succeeded(row.id);
      return undefined;
    }
    this.store.finishRun(runId, "completed", undefined, tail(result.output));
    return truncate(found, GATE_OUTPUT_MAX);
  }

  private async fireExec(row: ScheduleRow, timeout: number, due?: Due): Promise<void> {
    const runId = this.store.startRun(row.id, row.channel, "", "exec");
    const result = await runShell(row.prompt, row.cwd, timeout, dueEnv(row, due));
    const output = truncate(result.output.trim(), 3500);
    const head = `*${scheduleLabel(row)}* · \`${truncate(row.prompt, 60)}\``;
    const outcome = result.timedOut ? "aborted" : result.code === 0 ? "completed" : "failed";
    let posted: { ts: string } | undefined;
    if (outcome === "completed") {
      posted = await this.api.postMessage({ channel: row.channel, text: `⏰ ✅ ${head}\n\n${output || "(no output)"}` });
      await this.succeeded(row.id);
    } else if (result.timedOut) posted = await this.failed(row, `⏰ ⚠️ ${head} timed out after ${timeout} min${output ? `\n\n${output}` : ""}`);
    else posted = await this.failed(row, `⏰ ❌ ${head}${output ? `\n\n${output}` : ""}\n\nerror: exit code ${result.code}`);
    if (posted) this.store.setRunThread(runId, posted.ts);
    this.store.finishRun(runId, outcome, outcome === "completed" ? undefined : `exit ${result.code}`, tail(result.output));
  }

  private async fireSilent(row: ScheduleRow, prompt: string, timeout: number): Promise<void> {
    const spec = { agent: row.agent, cwd: row.cwd, model: row.model ?? undefined, kind: "cron" as const };
    const runId = this.store.startRun(row.id, row.channel, "", row.agent);
    const result = await runHeadless(this.manager, spec, prompt, timeout, { channel: row.channel, runId });
    if (result.sessionId) this.store.setRunSession(runId, result.sessionId);
    const answer = result.answer === "NO_REPLY" ? "" : result.answer;
    let posted: { ts: string } | undefined;
    if (result.outcome !== "completed") {
      posted = await this.failed(row, `⏰ ❌ *${scheduleLabel(row)}* ${result.outcome}${result.error ? `: ${result.error}` : ""}${answer ? `\n\n${answer}` : ""}`);
    } else {
      if (answer) posted = await this.api.postMessage({ channel: row.channel, text: truncate(answer, 39_000) });
      await this.succeeded(row.id);
    }
    if (posted) {
      this.store.setRunThread(runId, posted.ts);
      // Replying in the answer's thread continues the run's session.
      // A wake set during the run (`bridge wake`) finds this thread through the run.
      if (result.sessionId) {
        this.store.upsertThread({ channel: row.channel, thread_ts: posted.ts, agent: row.agent, session_id: result.sessionId, cwd: row.cwd, model: row.model, kind: "cron" });
      }
    }
    this.store.finishRun(runId, result.outcome, result.error);
  }

  private async fireStreamed(row: ScheduleRow, prompt: string, timeout: number): Promise<void> {
    const header = `⏰ *${scheduleLabel(row)}* · #${row.id} · ${row.agent} · \`${row.cron}\`${row.tz ? ` (${row.tz})` : ""}`;
    let threadTs: string;
    if (row.mode === "continue" && row.thread_ts) {
      threadTs = row.thread_ts;
      await this.api.postMessage({ channel: row.channel, thread_ts: threadTs, text: `⏰ run at ${new Date().toISOString()}` });
    } else {
      threadTs = (await this.api.postMessage({ channel: row.channel, text: header })).ts;
      if (row.mode === "continue") this.store.setScheduleThread(row.id, threadTs);
    }
    const isDm = row.channel.startsWith("D");
    const result = await this.runner.runOnce({
      target: { channel: row.channel, threadTs, ...(isDm ? {} : { recipientUserId: row.created_by, teamId: this.options.teamId }) },
      spec: { agent: row.agent, cwd: row.cwd, model: row.model ?? undefined, kind: "cron" },
      prompt,
      timeoutMinutes: timeout,
      scheduleId: row.id,
    });
    // The thread shows each run's outcome; only the streak is tracked here.
    if (result.outcome === "completed") await this.succeeded(row.id);
    else this.startFailing(row.id);
  }
}
