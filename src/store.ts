import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ThreadKind = "chat" | "oneshot" | "cron";

export interface ThreadRow {
  channel: string;
  thread_ts: string;
  agent: string;
  session_id: string;
  cwd: string;
  model: string | null;
  kind: ThreadKind;
  /** 0: full tools. 1: read-only, no user config (untrusted thread context). 2: as 1, and reads limited to `cwd` (a guest's session). */
  restricted: number;
  /** User who started the session. */
  started_by: string | null;
  /** Per-thread display override; null follows the config. */
  display: string | null;
  /** 1 after `!stop` in a channel thread: only messages that mention the bot (or `!` commands) reach the agent. */
  mention_only: number;
  /** When the running turn started; null when no turn runs. Still set at startup: a restart cut the turn off. */
  turn_started_at: number | null;
  created_at: number;
  last_active: number;
}

export type ScheduleMode = "fresh" | "continue";

export interface ScheduleRow {
  id: number;
  name: string | null;
  cron: string;
  tz: string | null;
  channel: string;
  agent: string;
  cwd: string;
  model: string | null;
  /** The agent prompt; for an exec schedule, the shell command. */
  prompt: string;
  /** 1: run `prompt` with `sh -c` instead of an agent and post its output. */
  exec: number;
  /** 1: no header or streaming; post only the final answer (cc-connect's silent). */
  silent: number;
  timeout_min: number | null;
  /**
   * Shell command run before an agent schedule: no stdout means nothing to do (no agent run);
   * stdout is handed to the agent with the prompt; a non-zero exit is a failed run.
   */
  gate: string | null;
  /** Set at the first failure of a streak (the owner was told then); cleared by a run that succeeds. */
  failing_since: number | null;
  /** Where an imported schedule came from, e.g. cc-connect:3625cb51; keeps imports idempotent. */
  origin: string | null;
  mode: ScheduleMode;
  thread_ts: string | null;
  enabled: number;
  created_by: string;
  created_at: number;
  last_run_at: number | null;
}

export interface NewScheduleRow {
  name?: string | null;
  cron: string;
  tz?: string | null;
  channel: string;
  agent: string;
  cwd: string;
  model?: string | null;
  prompt: string;
  exec?: boolean;
  silent?: boolean;
  timeout_min?: number | null;
  gate?: string | null;
  origin?: string | null;
  mode: ScheduleMode;
  enabled?: boolean;
  created_by: string;
}

export interface RunRow {
  id: number;
  schedule_id: number | null;
  channel: string;
  thread_ts: string;
  agent: string;
  started_at: number;
  ended_at: number | null;
  outcome: string | null;
  error: string | null;
  session_id: string | null;
  /** The last part of a command's output (exec schedules and gates). */
  output: string | null;
}

export type WakeState = "pending" | "delivered" | "cancelled" | "failed";

export interface WakeRow {
  id: number;
  /** `<channel>:<thread_ts>` for a thread's session, `<channel>:run-<id>` for a silent run's. */
  scope: string;
  /** Caller-chosen id: a second wake with the same key in the same scope returns the first. */
  wake_key: string | null;
  channel: string;
  thread_ts: string | null;
  run_id: number | null;
  due_at: number;
  note: string;
  /** Who set it, as the caller says (`--from`); null for the session itself. */
  origin: string | null;
  created_at: number;
  state: WakeState;
  delivered_at: number | null;
  error: string | null;
  /** Failed deliveries so far; a wake is retried a few times before it fails. */
  attempts: number;
}

export interface NewWake {
  channel: string;
  threadTs?: string | null;
  runId?: number | null;
  dueAt: number;
  note: string;
  origin?: string | null;
  key?: string | null;
}

export const wakeScope = (channel: string, threadTs?: string | null, runId?: number | null) =>
  threadTs ? `${channel}:${threadTs}` : `${channel}:run-${runId}`;

export class Store {
  readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS threads (
        channel TEXT NOT NULL, thread_ts TEXT NOT NULL, agent TEXT NOT NULL, session_id TEXT NOT NULL,
        cwd TEXT NOT NULL, model TEXT, kind TEXT NOT NULL, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL,
        PRIMARY KEY (channel, thread_ts));
      CREATE TABLE IF NOT EXISTS schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT, cron TEXT NOT NULL, tz TEXT, channel TEXT NOT NULL, agent TEXT NOT NULL,
        cwd TEXT NOT NULL, model TEXT, prompt TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'fresh', thread_ts TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_run_at INTEGER);
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, schedule_id INTEGER, channel TEXT NOT NULL, thread_ts TEXT NOT NULL,
        agent TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, outcome TEXT, error TEXT);
    `);
    const columns = new Set((this.db.prepare("PRAGMA table_info(schedules)").all() as { name: string }[]).map((c) => c.name));
    const added: [string, string][] = [
      ["name", "TEXT"],
      ["exec", "INTEGER NOT NULL DEFAULT 0"],
      ["silent", "INTEGER NOT NULL DEFAULT 0"],
      ["timeout_min", "INTEGER"],
      ["origin", "TEXT"],
      ["gate", "TEXT"],
      ["failing_since", "INTEGER"],
    ];
    for (const [name, type] of added) if (!columns.has(name)) this.db.exec(`ALTER TABLE schedules ADD COLUMN ${name} ${type}`);
    const threadColumns = new Set((this.db.prepare("PRAGMA table_info(threads)").all() as { name: string }[]).map((c) => c.name));
    const threadAdded: [string, string][] = [
      ["restricted", "INTEGER NOT NULL DEFAULT 0"],
      ["started_by", "TEXT"],
      ["display", "TEXT"],
      ["mention_only", "INTEGER NOT NULL DEFAULT 0"],
      ["turn_started_at", "INTEGER"],
    ];
    for (const [name, type] of threadAdded) if (!threadColumns.has(name)) this.db.exec(`ALTER TABLE threads ADD COLUMN ${name} ${type}`);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS handled (channel TEXT NOT NULL, ts TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (channel, ts));
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS backfill_cursor (channel TEXT PRIMARY KEY, ts TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wakes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, wake_key TEXT, channel TEXT NOT NULL, thread_ts TEXT,
        run_id INTEGER, due_at INTEGER NOT NULL, note TEXT NOT NULL, origin TEXT, created_at INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', delivered_at INTEGER, error TEXT, attempts INTEGER NOT NULL DEFAULT 0);
      CREATE UNIQUE INDEX IF NOT EXISTS wakes_pending_key ON wakes (scope, wake_key) WHERE wake_key IS NOT NULL AND state = 'pending';
      CREATE INDEX IF NOT EXISTS wakes_due ON wakes (state, due_at);
    `);
    const runColumns = new Set((this.db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name));
    if (!runColumns.has("session_id")) this.db.exec("ALTER TABLE runs ADD COLUMN session_id TEXT");
    if (!runColumns.has("output")) this.db.exec("ALTER TABLE runs ADD COLUMN output TEXT");
    const handledColumns = new Set((this.db.prepare("PRAGMA table_info(handled)").all() as { name: string }[]).map((c) => c.name));
    for (const [name, type] of [["msg", "TEXT"], ["dispatched_at", "INTEGER"], ["redelivered", "INTEGER NOT NULL DEFAULT 0"]] as const) {
      if (!handledColumns.has(name)) this.db.exec(`ALTER TABLE handled ADD COLUMN ${name} ${type}`);
    }
  }

  /**
   * Claims a Slack message for handling; false when it was already handled (live event, backfill
   * or before a restart). With `msg`, the message is kept until markDispatched, so one that a
   * crash caught between the two can be handled again on the next start.
   */
  claimMessage(channel: string, ts: string, msg?: unknown): boolean {
    return this.db.prepare("INSERT OR IGNORE INTO handled (channel, ts, at, msg) VALUES (?, ?, ?, ?)").run(channel, ts, Date.now(), msg === undefined ? null : JSON.stringify(msg)).changes > 0;
  }

  /** The claimed message reached a session (or needed none); its text is no longer kept. */
  markDispatched(channel: string, ts: string): void {
    this.db.prepare("UPDATE handled SET dispatched_at = ?, msg = NULL WHERE channel = ? AND ts = ? AND dispatched_at IS NULL").run(Date.now(), channel, ts);
  }

  /**
   * Messages claimed since `since` that never reached a session, oldest first. Each is returned
   * once: a message that makes the bridge crash again is not retried on every start.
   */
  takeUndispatched<T>(since: number): T[] {
    const rows = this.db
      .prepare("SELECT channel, ts, msg FROM handled WHERE msg IS NOT NULL AND dispatched_at IS NULL AND redelivered = 0 AND at >= ? ORDER BY at")
      .all(since) as { channel: string; ts: string; msg: string }[];
    const mark = this.db.prepare("UPDATE handled SET redelivered = 1 WHERE channel = ? AND ts = ?");
    for (const r of rows) mark.run(r.channel, r.ts);
    return rows.map((r) => JSON.parse(r.msg) as T);
  }

  isClaimed(channel: string, ts: string): boolean {
    return this.db.prepare("SELECT 1 FROM handled WHERE channel = ? AND ts = ?").get(channel, ts) !== undefined;
  }

  pruneHandled(olderThanMs: number): void {
    this.db.prepare("DELETE FROM handled WHERE at < ?").run(Date.now() - olderThanMs);
  }

  /** The newest message ts a channel backfill has looked at; the next one starts after it. */
  getBackfillCursor(channel: string): string | undefined {
    return (this.db.prepare("SELECT ts FROM backfill_cursor WHERE channel = ?").get(channel) as { ts: string } | undefined)?.ts;
  }

  setBackfillCursor(channel: string, ts: string): void {
    this.db.prepare("INSERT INTO backfill_cursor (channel, ts) VALUES (?, ?) ON CONFLICT (channel) DO UPDATE SET ts = excluded.ts").run(channel, ts);
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  setThreadRestricted(channel: string, threadTs: string, restricted: boolean): void {
    this.db.prepare("UPDATE threads SET restricted = ? WHERE channel = ? AND thread_ts = ?").run(restricted ? 1 : 0, channel, threadTs);
  }

  setThreadDisplay(channel: string, threadTs: string, display: string | null): void {
    this.db.prepare("UPDATE threads SET display = ? WHERE channel = ? AND thread_ts = ?").run(display, channel, threadTs);
  }

  setThreadMentionOnly(channel: string, threadTs: string, mentionOnly: boolean): void {
    this.db.prepare("UPDATE threads SET mention_only = ? WHERE channel = ? AND thread_ts = ?").run(mentionOnly ? 1 : 0, channel, threadTs);
  }

  /** Threads with activity since `sinceMs`, newest first. */
  recentThreads(sinceMs: number): ThreadRow[] {
    return this.db.prepare("SELECT * FROM threads WHERE last_active >= ? ORDER BY last_active DESC").all(sinceMs) as unknown as ThreadRow[];
  }

  getThread(channel: string, threadTs: string): ThreadRow | undefined {
    return this.db.prepare("SELECT * FROM threads WHERE channel = ? AND thread_ts = ?").get(channel, threadTs) as ThreadRow | undefined;
  }

  setThreadTurn(channel: string, threadTs: string, startedAt: number | null): void {
    this.db.prepare("UPDATE threads SET turn_started_at = ? WHERE channel = ? AND thread_ts = ?").run(startedAt, channel, threadTs);
  }

  /** Threads whose turn was still running when the bridge last stopped. */
  interruptedThreads(): ThreadRow[] {
    return this.db.prepare("SELECT * FROM threads WHERE turn_started_at IS NOT NULL ORDER BY turn_started_at").all() as unknown as ThreadRow[];
  }

  /** Runs that never ended (the bridge stopped during them). */
  unfinishedRuns(): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE ended_at IS NULL ORDER BY id").all() as unknown as RunRow[];
  }

  upsertThread(row: Omit<ThreadRow, "created_at" | "last_active" | "restricted" | "started_by" | "display" | "mention_only" | "turn_started_at"> & { restricted?: number; started_by?: string | null }): void {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO threads (channel, thread_ts, agent, session_id, cwd, model, kind, restricted, started_by, created_at, last_active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (channel, thread_ts) DO UPDATE SET agent = excluded.agent, session_id = excluded.session_id,
          cwd = excluded.cwd, model = excluded.model, last_active = excluded.last_active`)
      .run(row.channel, row.thread_ts, row.agent, row.session_id, row.cwd, row.model, row.kind, row.restricted ?? 0, row.started_by ?? null, now, now);
  }

  touchThread(channel: string, threadTs: string): void {
    this.db.prepare("UPDATE threads SET last_active = ? WHERE channel = ? AND thread_ts = ?").run(Date.now(), channel, threadTs);
  }

  addSchedule(row: NewScheduleRow): ScheduleRow {
    const result = this.db
      .prepare(`INSERT INTO schedules (name, cron, tz, channel, agent, cwd, model, prompt, exec, silent, timeout_min, gate, origin, mode, enabled, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        row.name ?? null,
        row.cron,
        row.tz ?? null,
        row.channel,
        row.agent,
        row.cwd,
        row.model ?? null,
        row.prompt,
        row.exec ? 1 : 0,
        row.silent ? 1 : 0,
        row.timeout_min ?? null,
        row.gate ?? null,
        row.origin ?? null,
        row.mode,
        row.enabled === false ? 0 : 1,
        row.created_by,
        Date.now(),
      );
    return this.getSchedule(Number(result.lastInsertRowid))!;
  }

  findScheduleByOrigin(origin: string): ScheduleRow | undefined {
    return this.db.prepare("SELECT * FROM schedules WHERE origin = ?").get(origin) as ScheduleRow | undefined;
  }

  getSchedule(id: number): ScheduleRow | undefined {
    return this.db.prepare("SELECT * FROM schedules WHERE id = ?").get(id) as ScheduleRow | undefined;
  }

  listSchedules(): ScheduleRow[] {
    return this.db.prepare("SELECT * FROM schedules ORDER BY id").all() as unknown as ScheduleRow[];
  }

  setScheduleEnabled(id: number, enabled: boolean): boolean {
    return this.db.prepare("UPDATE schedules SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id).changes > 0;
  }

  setScheduleThread(id: number, threadTs: string): void {
    this.db.prepare("UPDATE schedules SET thread_ts = ? WHERE id = ?").run(threadTs, id);
  }

  markScheduleRun(id: number): void {
    this.db.prepare("UPDATE schedules SET last_run_at = ? WHERE id = ?").run(Date.now(), id);
  }

  deleteSchedule(id: number): boolean {
    return this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id).changes > 0;
  }

  startRun(scheduleId: number | null, channel: string, threadTs: string, agent: string): number {
    const result = this.db
      .prepare("INSERT INTO runs (schedule_id, channel, thread_ts, agent, started_at) VALUES (?, ?, ?, ?, ?)")
      .run(scheduleId, channel, threadTs, agent, Date.now());
    return Number(result.lastInsertRowid);
  }

  finishRun(id: number, outcome: string, error?: string, output?: string): void {
    this.db.prepare("UPDATE runs SET ended_at = ?, outcome = ?, error = ?, output = ? WHERE id = ?").run(Date.now(), outcome, error ?? null, output ?? null, id);
  }

  setScheduleFailing(id: number, since: number | null): void {
    this.db.prepare("UPDATE schedules SET failing_since = ? WHERE id = ?").run(since, id);
  }

  /** The last run that was not skipped, and how many firings were skipped after it. */
  runSummary(scheduleId: number): { last?: RunRow; skipped: number } {
    const last = this.db.prepare("SELECT * FROM runs WHERE schedule_id = ? AND outcome IS NOT 'skipped' ORDER BY id DESC LIMIT 1").get(scheduleId) as RunRow | undefined;
    const skipped = this.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE schedule_id = ? AND outcome = 'skipped' AND id > ?").get(scheduleId, last?.id ?? 0) as { n: number };
    return { ...(last ? { last } : {}), skipped: skipped.n };
  }

  pruneRuns(olderThanMs: number): void {
    this.db.prepare("DELETE FROM runs WHERE ended_at IS NOT NULL AND started_at < ?").run(Date.now() - olderThanMs);
  }

  setRunThread(id: number, threadTs: string): void {
    this.db.prepare("UPDATE runs SET thread_ts = ? WHERE id = ?").run(threadTs, id);
  }

  setRunSession(id: number, sessionId: string): void {
    this.db.prepare("UPDATE runs SET session_id = ? WHERE id = ?").run(sessionId, id);
  }

  getRun(id: number): RunRow | undefined {
    return this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
  }

  /** Adds a wake; with the key of a wake still pending in its scope, returns that wake instead (`existing`). */
  addWake(wake: NewWake): { row: WakeRow; existing: boolean } {
    const scope = wakeScope(wake.channel, wake.threadTs, wake.runId);
    if (wake.key) {
      const found = this.db.prepare("SELECT * FROM wakes WHERE scope = ? AND wake_key = ? AND state = 'pending'").get(scope, wake.key) as WakeRow | undefined;
      if (found) return { row: found, existing: true };
    }
    const result = this.db
      .prepare("INSERT INTO wakes (scope, wake_key, channel, thread_ts, run_id, due_at, note, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(scope, wake.key ?? null, wake.channel, wake.threadTs ?? null, wake.runId ?? null, wake.dueAt, wake.note, wake.origin ?? null, Date.now());
    return { row: this.getWake(Number(result.lastInsertRowid))!, existing: false };
  }

  getWake(id: number): WakeRow | undefined {
    return this.db.prepare("SELECT * FROM wakes WHERE id = ?").get(id) as WakeRow | undefined;
  }

  dueWakes(now = Date.now()): WakeRow[] {
    return this.db.prepare("SELECT * FROM wakes WHERE state = 'pending' AND due_at <= ? ORDER BY due_at, id").all(now) as unknown as WakeRow[];
  }

  pendingWakes(scope: string): WakeRow[] {
    return this.db.prepare("SELECT * FROM wakes WHERE scope = ? AND state = 'pending' ORDER BY due_at, id").all(scope) as unknown as WakeRow[];
  }

  finishWake(id: number, state: Exclude<WakeState, "pending">, error?: string): void {
    this.db.prepare("UPDATE wakes SET state = ?, delivered_at = ?, error = ? WHERE id = ?").run(state, Date.now(), error ?? null, id);
  }

  /** A delivery failed in a way that may pass: try again at `dueAt`. */
  retryWake(id: number, dueAt: number, error: string): void {
    this.db.prepare("UPDATE wakes SET attempts = attempts + 1, due_at = ?, error = ? WHERE id = ?").run(dueAt, error, id);
  }

  /** Cancels a pending wake of `scope`; false when there is none with that id. */
  cancelWake(id: number, scope: string): boolean {
    return this.db.prepare("UPDATE wakes SET state = 'cancelled', delivered_at = ? WHERE id = ? AND scope = ? AND state = 'pending'").run(Date.now(), id, scope).changes > 0;
  }

  pruneWakes(olderThanMs: number): void {
    this.db.prepare("DELETE FROM wakes WHERE state != 'pending' AND delivered_at < ?").run(Date.now() - olderThanMs);
  }

  lastRuns(scheduleId: number, limit = 1): RunRow[] {
    return this.db.prepare("SELECT * FROM runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?").all(scheduleId, limit) as unknown as RunRow[];
  }

  close(): void {
    this.db.close();
  }
}
