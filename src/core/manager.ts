import type { AgentDriver, AgentSession, OpenOptions } from "../agents/types.ts";
import type { SlackApi } from "../slack/api.ts";
import type { DisplayMode, RenderOptions, ThreadTarget } from "../slack/render.ts";
import type { Store, ThreadKind, ThreadRow } from "../store.ts";
import { SessionBinding, type StallOptions } from "./binding.ts";
import type { WakeTarget } from "./wakes.ts";

export interface SessionSpec {
  agent: string;
  cwd: string;
  model?: string;
  kind: ThreadKind;
  /** Read-only tools and no user configuration; runs on the restricted agent. */
  restricted?: boolean;
  /** With restricted: reads limited to `cwd` (guests). */
  sandboxed?: boolean;
  startedBy?: string;
}

export interface ManagerOptions {
  idleMinutes: number;
  maxLiveSessions: number;
  renderOptions?: Partial<RenderOptions>;
  stall?: StallOptions;
  /** What a full-tool session gets so `bridge wake` can address it; restricted sessions get nothing. */
  sessionExtras?: (target: WakeTarget) => Pick<OpenOptions, "env" | "pathPrepend" | "systemNote">;
}

const keyOf = (channel: string, threadTs: string) => `${channel}:${threadTs}`;

/** Every live session is running a turn, so none can make room for another; try again later. */
export class SessionsBusy extends Error {}

/** Where a stored thread's output goes; channel streams need the recipient. */
export function storedTarget(thread: ThreadRow, ownerUserId: string, teamId?: string): ThreadTarget {
  if (thread.channel.startsWith("D")) return { channel: thread.channel, threadTs: thread.thread_ts };
  return { channel: thread.channel, threadTs: thread.thread_ts, recipientUserId: thread.started_by ?? ownerUserId, ...(teamId ? { teamId } : {}) };
}

/** The spec a stored thread's session runs with (getOrOpen reads it from the store anyway). */
export const storedSpec = (thread: ThreadRow): SessionSpec => ({ agent: thread.agent, cwd: thread.cwd, model: thread.model ?? undefined, kind: thread.kind });

/**
 * Owns live agent sessions, one per Slack thread. A session idle past `idleMinutes`
 * is disposed; the next message in its thread resumes it from the stored session id.
 */
export class SessionManager {
  private live = new Map<string, SessionBinding>();
  private opening = new Map<string, Promise<SessionBinding>>();
  private reaper: NodeJS.Timeout | undefined;
  /** Set when the bridge is shutting down: agents exiting now are cut off, not finished. */
  stopping = false;

  private readonly drivers: Record<string, AgentDriver>;
  private readonly store: Store;
  private readonly api: SlackApi;
  private readonly options: ManagerOptions;

  constructor(drivers: Record<string, AgentDriver>, store: Store, api: SlackApi, options: ManagerOptions) {
    this.drivers = drivers;
    this.store = store;
    this.api = api;
    this.options = options;
  }

  start(): void {
    this.reaper = setInterval(() => void this.reapIdle(), 60_000);
    this.reaper.unref();
  }

  get(channel: string, threadTs: string): SessionBinding | undefined {
    return this.live.get(keyOf(channel, threadTs));
  }

  liveCount(): number {
    return this.live.size;
  }

  /** Whether the thread belongs to the bridge (live now, or stored from earlier). */
  owns(channel: string, threadTs: string): boolean {
    return this.live.has(keyOf(channel, threadTs)) || this.store.getThread(channel, threadTs) !== undefined;
  }

  /**
   * Returns the thread's live session, resuming the stored one or opening a new one.
   * `spec` is used only when the thread has no stored session.
   */
  async getOrOpen(target: ThreadTarget, spec: SessionSpec): Promise<{ binding: SessionBinding; created: boolean; resumed: boolean }> {
    const key = keyOf(target.channel, target.threadTs);
    const existing = this.live.get(key);
    if (existing && !existing.exited) return { binding: existing, created: false, resumed: false };
    const inflight = this.opening.get(key);
    if (inflight) return { binding: await inflight, created: false, resumed: false };

    const stored = this.store.getThread(target.channel, target.threadTs);
    const effective: SessionSpec = stored
      ? {
          agent: stored.agent,
          cwd: stored.cwd,
          model: stored.model ?? undefined,
          kind: stored.kind,
          restricted: stored.restricted > 0,
          sandboxed: stored.restricted === 2,
          startedBy: stored.started_by ?? undefined,
        }
      : spec;
    const display = (stored?.display as DisplayMode | null) ?? this.options.renderOptions?.display;
    const driver = this.drivers[effective.agent];
    if (!driver) throw new Error(`unknown agent "${effective.agent}" (configured: ${Object.keys(this.drivers).join(", ")})`);

    const open = (async () => {
      await this.makeRoom();
      const session = await driver.open({
        cwd: effective.cwd,
        model: effective.model,
        resume: stored?.session_id,
        restricted: effective.restricted,
        ...(effective.sandboxed ? { readRoot: effective.cwd } : {}),
        ...(effective.restricted ? {} : this.options.sessionExtras?.({ channel: target.channel, threadTs: target.threadTs })),
      });
      const binding = new SessionBinding(session, this.api, target, { ...this.options.renderOptions, ...(display ? { display } : {}) }, this.options.stall);
      binding.onExit = () => {
        if (this.live.get(key) === binding) this.live.delete(key);
      };
      // Left set when the bridge stops mid-turn, so the next start can pick the turn up again;
      // a turn that completes while the bridge is stopping is done.
      binding.onTurn = (running, outcome) => {
        if (!running && this.stopping && outcome !== "completed") return;
        this.store.setThreadTurn(target.channel, target.threadTs, running ? Date.now() : null);
      };
      this.live.set(key, binding);
      this.store.upsertThread({
        channel: target.channel,
        thread_ts: target.threadTs,
        agent: effective.agent,
        session_id: session.id,
        cwd: effective.cwd,
        model: effective.model ?? null,
        kind: effective.kind,
        restricted: effective.sandboxed ? 2 : effective.restricted ? 1 : 0,
        started_by: effective.startedBy ?? null,
      });
      return binding;
    })();
    this.opening.set(key, open);
    try {
      return { binding: await open, created: !stored, resumed: Boolean(stored) };
    } finally {
      this.opening.delete(key);
    }
  }

  /** Per-thread display override; takes effect from the next turn. */
  setDisplay(channel: string, threadTs: string, display: DisplayMode): void {
    this.store.setThreadDisplay(channel, threadTs, display);
    this.live.get(keyOf(channel, threadTs))?.setDisplay(display);
  }

  /** Lifts a thread's restriction; its live session is closed so the next message resumes it with full tools. */
  async trust(channel: string, threadTs: string): Promise<void> {
    this.store.setThreadRestricted(channel, threadTs, false);
    await this.release(channel, threadTs);
  }

  /** Opens a session that no thread owns yet (silent schedules); the caller disposes it. */
  async openDetached(spec: SessionSpec, wakeTarget?: WakeTarget): Promise<AgentSession> {
    const driver = this.drivers[spec.agent];
    if (!driver) throw new Error(`unknown agent "${spec.agent}" (configured: ${Object.keys(this.drivers).join(", ")})`);
    return driver.open({ cwd: spec.cwd, model: spec.model, ...(wakeTarget ? this.options.sessionExtras?.(wakeTarget) : {}) });
  }

  /** Evicts the least recently used idle session when at capacity. */
  private async makeRoom(): Promise<void> {
    // Sessions still opening count too: two opens at once must not both take the last place.
    if (this.live.size + this.opening.size < this.options.maxLiveSessions) return;
    const idle = [...this.live.entries()].filter(([, b]) => !b.session.busy()).sort((a, b) => a[1].lastActive - b[1].lastActive);
    const victim = idle[0];
    if (!victim) throw new SessionsBusy(`all ${this.live.size} live sessions are busy (maxLiveSessions=${this.options.maxLiveSessions}); try again later or !stop one`);
    await this.close(victim[0]);
  }

  private async close(key: string): Promise<void> {
    const binding = this.live.get(key);
    if (!binding) return;
    this.live.delete(key);
    try {
      await binding.dispose();
    } catch (err) {
      console.warn("dispose failed", key, err);
    }
  }

  /** Disposes a thread's live session; the stored id stays, so a later message resumes it. */
  async release(channel: string, threadTs: string): Promise<boolean> {
    const key = keyOf(channel, threadTs);
    const had = this.live.has(key);
    await this.close(key);
    // Released on purpose: a turn it cut off is not picked up after a restart.
    this.store.setThreadTurn(channel, threadTs, null);
    return had;
  }

  async reapIdle(now = Date.now()): Promise<void> {
    const cutoff = now - this.options.idleMinutes * 60_000;
    for (const [key, binding] of this.live) {
      if (!binding.session.busy() && binding.lastActive < cutoff) await this.close(key);
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.reaper) clearInterval(this.reaper);
    await Promise.all([...this.live.keys()].map((key) => this.close(key)));
  }
}
