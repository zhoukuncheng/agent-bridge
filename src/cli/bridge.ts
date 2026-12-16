// `bridge`: commands an agent (or a script it started) runs from its shell. The bridge sets
// BRIDGE_DB, BRIDGE_CHANNEL and BRIDGE_THREAD_TS (or BRIDGE_RUN_ID) in the session's environment.
import { Store, wakeScope, type WakeRow } from "../store.ts";
import { parseAt, parseDuration, utcMinute } from "../core/when.ts";

const MAX_AHEAD_MS = 30 * 86_400_000;
const MAX_PENDING = 20;
const MAX_NOTE = 8_000;

const usage = `usage:
  bridge wake [--in 30m | --at 15:30 | --at 2026-12-17T09:00+08:00] [--id KEY] [--from NAME] <note...>
      Wake this session in its Slack thread with <note> (now, without --in/--at). "-" reads the note from stdin.
      --id KEY    while a wake with KEY is pending, another with the same KEY returns it instead
      --from NAME the wake comes from a script (NAME), not from this session; say so when the note quotes outside text
  bridge wake list
  bridge wake cancel <id>`;

function fail(message: string): never {
  console.error(`bridge: ${message}`);
  process.exit(2);
}

function describe(w: WakeRow): string {
  return `#${w.id} due ${utcMinute(w.due_at)}${w.wake_key ? ` id=${w.wake_key}` : ""}${w.origin ? ` from=${w.origin}` : ""}: ${w.note.replace(/\s+/g, " ").slice(0, 120)}`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  if (command !== "wake") {
    console.log(usage);
    if (command && command !== "help" && command !== "--help" && command !== "-h") process.exit(2);
    return;
  }
  const { BRIDGE_DB: db, BRIDGE_CHANNEL: channel, BRIDGE_THREAD_TS: threadTs, BRIDGE_RUN_ID: runIdText } = process.env;
  if (!db || !channel || (!threadTs && !runIdText)) fail("not inside an agent-bridge session (BRIDGE_DB, BRIDGE_CHANNEL and BRIDGE_THREAD_TS or BRIDGE_RUN_ID are unset)");
  const runId = runIdText ? Number(runIdText) : null;
  const scope = wakeScope(channel, threadTs, runId);
  const store = new Store(db);
  try {
    // Only the exact forms: `bridge wake list the open PRs` is a note.
    if (rest[0] === "list" && rest.length === 1) {
      const pending = store.pendingWakes(scope);
      console.log(pending.length ? pending.map(describe).join("\n") : "no pending wakes");
      return;
    }
    if (rest[0] === "cancel" && rest.length === 2 && /^#?\d+$/.test(rest[1]!)) {
      const id = Number(rest[1]?.replace(/^#/, ""));
      if (!Number.isInteger(id)) fail("usage: bridge wake cancel <id>");
      if (!store.cancelWake(id, scope)) fail(`no pending wake #${id} for this session`);
      console.log(`cancelled wake #${id}`);
      return;
    }

    let dueAt = Date.now();
    let key: string | undefined;
    let origin: string | undefined;
    const words: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      const value = () => rest[++i] ?? fail(`${arg} needs a value`);
      if (arg === "--in") {
        const ms = parseDuration(value());
        if (ms === undefined) fail("--in takes a duration such as 90s, 30m, 2h or 1d");
        dueAt = Date.now() + ms;
      } else if (arg === "--at") {
        const at = parseAt(value());
        if (at === undefined) fail("--at takes HH:MM (the next such local time) or an ISO 8601 date-time");
        dueAt = at;
      } else if (arg === "--id") key = value();
      else if (arg === "--from") {
        origin = value();
        if (!/^[\w.-]{1,64}$/.test(origin)) fail("--from takes letters, digits, '.', '_' and '-'");
      } else if (arg === "--") {
        words.push(...rest.slice(i + 1));
        break;
      } else words.push(arg);
    }
    let note = words.join(" ");
    if (note === "-") note = await readStdin();
    note = note.trim();
    if (!note) fail(`a wake needs a note\n${usage}`);
    if (note.length > MAX_NOTE) fail(`the note is over ${MAX_NOTE} characters; write it to a file and give the path`);
    if (dueAt - Date.now() > MAX_AHEAD_MS) fail("a wake can be at most 30 days ahead");
    if (!key && store.pendingWakes(scope).length >= MAX_PENDING) fail(`this session already has ${MAX_PENDING} pending wakes; cancel some first`);
    const { row, existing } = store.addWake({ channel, threadTs, runId, dueAt, note, origin, key });
    console.log(`${existing ? "already set" : "set"}: wake ${describe(row)}`);
  } finally {
    store.close();
  }
}

await main(process.argv.slice(2));
