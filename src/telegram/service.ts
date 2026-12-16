import { fileURLToPath } from "node:url";
import { providerReply, type Selection } from "./providers.ts";
import { cronSelection, selectionFor, threadKey } from "./preferences.ts";
import { expandHome, type Config } from "../config.ts";
import { runShell } from "../sched/exec.ts";
import { ScheduleTimer } from "../sched/scheduler.ts";
import { Store, type ScheduleRow } from "../store.ts";
import { type Format, Telegram, type Target } from "./api.ts";

function deliveryEnv(target: Target) {
  const bin = fileURLToPath(new URL("../../deploy/telegram-bin", import.meta.url));
  return {
    PATH: bin + ":" + process.env.PATH,
    BRIDGE_CHAT_ID: target.chat_id,
    BRIDGE_TOPIC: String(target.message_thread_id ?? ""),
  };
}

export class TelegramService extends ScheduleTimer {
  private config: Config;
  private bot: Pick<Telegram, "send">;
  constructor(config: Config, store: Store, bot: Pick<Telegram, "send">) {
    super(store, {
      openDm: async id => id,
      postMessage: async ({ channel, text }) => ({ ts: String((await bot.send({ chat_id: channel }, text)).message_id) }),
    }, { runTimeoutMinutes: config.runTimeoutMinutes, catchUp: config.cronCatchUp, catchUpHours: config.cronCatchUpHours });
    this.config = config;
    this.bot = bot;
  }

  async turn(target: Target, thread: string, prompt: string, opts: {
    cwd?: string; timeout: number; resume: boolean; signal?: AbortSignal; schedule?: number; format?: Format; selection?: Selection;
  }) {
    const cfg = this.config.telegram!;
    const cwd = expandHome(opts.cwd ?? this.config.defaultCwd);
    const selected = opts.selection ?? selectionFor(this.store, cfg, target.chat_id, thread);
    const key = threadKey(thread, selected.provider);
    const id = this.store.startRun(opts.schedule ?? null, target.chat_id, key, selected.provider);
    const signals = opts.signal ? [opts.signal] : [];
    if (opts.timeout > 0) signals.push(AbortSignal.timeout(opts.timeout * 60_000));
    try {
      const previous = this.store.getThread(target.chat_id, key) ?? this.store.getThread(target.chat_id, thread);
      const resume = opts.resume && previous && (previous.agent === selected.provider ||
        (previous.agent === "agy" && selected.provider === "antigravity")) ? previous.session_id : undefined;
      const result = await providerReply(selected, prompt, { cwd, resume, env: deliveryEnv(target),
        fullAccess: cfg.fullAccess, signal: AbortSignal.any(signals) });
      this.store.upsertThread({ channel: target.chat_id, thread_ts: key, agent: selected.provider,
        session_id: result.sessionId, cwd, model: result.model, kind: opts.schedule ? "cron" : "chat" });
      await this.bot.send(target, result.answer, opts.format);
      this.store.finishRun(id, "completed");
    } catch (err) {
      this.store.finishRun(id, signals.some(signal => signal.aborted) ? "aborted" : "failed", (err as Error).message);
      throw err;
    }
  }

  protected async execute(row: ScheduleRow, timeout: number) {
    // A schedule added from a forum topic keeps that topic in thread_ts.
    const target: Target = { chat_id: row.channel, ...(row.thread_ts ? { message_thread_id: Number(row.thread_ts) } : {}) };
    if (!row.exec) {
      const selection = cronSelection(this.store, this.config.telegram!);
      if (!row.silent) await this.bot.send(target, `⏰ ${row.name ?? row.id}`);
      await this.turn(target, "cron:" + row.id, row.prompt, { cwd: row.cwd, timeout, resume: row.mode === "continue", schedule: row.id, selection });
      return this.succeeded(row.id);
    }
    const run = this.store.startRun(row.id, row.channel, "", "exec");
    try {
      const result = await runShell(row.prompt, row.cwd, timeout, deliveryEnv(target));
      if (result.timedOut || result.code !== 0) throw new Error(`exit ${result.code}: ${result.output.slice(-2000)}`);
      await this.bot.send(target, result.output.trim() || "Done (no output).");
      this.store.finishRun(run, "completed");
      await this.succeeded(row.id);
    } catch (err) {
      this.store.finishRun(run, "failed", (err as Error).message);
      throw err;
    }
  }
}
