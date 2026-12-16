import type { Config } from "../config.ts";
import type { ReplyMessage, SlackApi } from "../slack/api.ts";
import type { Store } from "../store.ts";
import type { InboundMessage, Router } from "./router.ts";

const handledSubtypes = new Set([undefined, "file_share", "thread_broadcast"]);

/** A live event lands well under a second after the message; one still unclaimed after this was never pushed. */
const MISSED_AFTER_MS = 10_000;
/** At most one "no live events" notice to the owner per this interval. */
const NOTICE_EVERY_MS = 6 * 3_600_000;

/**
 * Socket Mode can drop events (across reconnects, or while the bridge is down). This looks
 * back over the owner's DM and the bridge's recently active threads and routes any message
 * that was never handled. The router's persistent claim keeps everything handled once.
 * Mentions in channel messages outside the bridge's threads are not covered.
 *
 * It also notices when Slack stops pushing events while the socket stays connected (the app's
 * event subscriptions changed, say): an owner DM it finds unclaimed long after it was sent
 * marks the live path `degraded` until the next live event arrives.
 */
export class Backfill {
  private dm: string | undefined;
  private running = false;
  private noticeAt = 0;
  /** Set when DMs arrive only through backfill; cleared by the next live event. */
  degraded = false;
  private readonly startedAt: number;
  private readonly deps: { api: SlackApi; store: Store; router: Router; config: Config; botUserId: string };

  constructor(deps: { api: SlackApi; store: Store; router: Router; config: Config; botUserId: string }, startedAt = Date.now()) {
    this.deps = deps;
    this.startedAt = startedAt;
  }

  /** Called for every event Socket Mode delivers: the live path works. */
  noteLiveEvent(): void {
    if (!this.degraded) return;
    this.degraded = false;
    console.log("live Slack events are arriving again; back to the normal backfill interval");
  }

  private toInbound(m: ReplyMessage, channel: string, channelType: string): InboundMessage | undefined {
    if (m.bot_id || !m.user || !handledSubtypes.has(m.subtype)) return undefined;
    if (!this.deps.config.allowUsers.includes(m.user)) return undefined;
    return { channel, channelType, user: m.user, text: m.text, ts: m.ts, ...(m.thread_ts ? { threadTs: m.thread_ts } : {}), ...(m.files?.length ? { files: m.files } : {}) };
  }

  /**
   * Routes unhandled messages newer than `sinceMs`; returns how many were looked at.
   * `dmOnly` skips the thread scan (the cheap check run often while degraded).
   */
  async run(sinceMs: number, opts: { dmOnly?: boolean } = {}): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    const { api, store, router, config } = this.deps;
    const oldest = (sinceMs / 1000).toFixed(6);
    const found: InboundMessage[] = [];
    try {
      this.dm ??= await api.openDm(config.ownerUserId);
      let missed = 0;
      const now = Date.now();
      for (const m of await api.history(this.dm, oldest)) {
        const msg = this.toInbound(m, this.dm, "im");
        if (!msg) continue;
        found.push(msg);
        // Only DMs: the router claims every owner DM, while thread replies can be skipped on purpose (mention_only).
        const sentAt = Number(msg.ts) * 1000;
        if (sentAt > this.startedAt && now - sentAt > MISSED_AFTER_MS && !store.isClaimed(msg.channel, msg.ts)) missed++;
      }
      if (!opts.dmOnly) {
        // Replies only show up in their threads; check the threads the bridge used lately.
        for (const thread of store.recentThreads(Math.min(sinceMs, Date.now() - 24 * 3_600_000))) {
          const replies = await api.replies(thread.channel, thread.thread_ts).catch(() => []);
          for (const m of replies) {
            if (m.ts === thread.thread_ts || Number(m.ts) <= Number(oldest)) continue;
            const msg = this.toInbound(m, thread.channel, thread.channel.startsWith("D") ? "im" : "channel");
            if (msg) found.push({ ...msg, threadTs: thread.thread_ts });
          }
        }
      }
      if (missed && !this.degraded) await this.markDegraded(missed);
      found.sort((a, b) => Number(a.ts) - Number(b.ts));
      for (const msg of found) await router.handle(msg);
      return found.length;
    } catch (err) {
      console.warn("backfill failed", err);
      return found.length;
    } finally {
      this.running = false;
    }
  }

  private async markDegraded(missed: number): Promise<void> {
    this.degraded = true;
    console.warn(
      `${missed} DM(s) reached the bridge only through backfill: Slack is not pushing live events ` +
        "(check the app's Event Subscriptions and Socket Mode); polling the owner DM more often until events return",
    );
    if (Date.now() - this.noticeAt < NOTICE_EVERY_MS) return;
    this.noticeAt = Date.now();
    await this.deps.api
      .postMessage({
        channel: this.dm!,
        text: "⚠️ Slack is not delivering live events to the bridge, so messages are picked up by polling: DMs within ~15 s, thread replies within ~2 min. Check the Slack app's Event Subscriptions.",
      })
      .catch((err) => console.warn("degraded notice failed", err));
  }
}
