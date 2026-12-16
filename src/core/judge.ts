// Decides whether a reply in a shared thread is meant for the agent, with a small classifier
// model. Without it, every reply the owner writes in a bridge thread goes to the agent, also
// the ones written to colleagues in the same thread.

export interface JudgeConfig {
  /**
   * "decisions": a decision model through a `POST <baseUrl>/systemone` endpoint
   * ({ model, state, questions } in, a probability per question out), such as Jev.
   * "chat": any chat model through `POST <baseUrl>/chat/completions`, asked for a probability.
   */
  kind: "decisions" | "chat";
  /** OpenAI-style base URL, e.g. https://gateway.example.com/v1. The key is read from JUDGE_API_KEY. */
  baseUrl: string;
  model: string;
  /** The agent gets the reply when the probability is at least this. Default 0.5. */
  threshold?: number;
  /** A judgment that takes longer counts as yes. Default 8000. */
  timeoutMs?: number;
  /** "chat" only: merged into the request body, e.g. { "reasoning_effort": "minimal" }. */
  chatOptions?: Record<string, unknown>;
}

export interface JudgedMessage {
  author: string;
  /** owner: the person the agent works for; me: the agent's own messages; person or bot: anyone else. */
  authorIs: "owner" | "me" | "person" | "bot";
  /** UTC, to the minute. */
  time: string;
  text: string;
  /** The message being judged. */
  new?: true;
}

export interface JudgeInput {
  /** Who the agent is and who it works for, in a few words. */
  assistant: string;
  /** The thread, oldest first, ending with (or containing) the new message. */
  thread: JudgedMessage[];
}

/** The probability that the new message is for the agent. */
export interface ReplyJudge {
  readonly threshold: number;
  forAgent(input: JudgeInput): Promise<number>;
}

const QUESTION = {
  instructions:
    "Is the newest message (marked new) addressed to the assistant, or asking it to do something? " +
    "A message that answers or speaks to another person in the thread is for that person, unless it also asks the assistant.",
  yes: "The message asks or tells the assistant something, or continues the owner's work with the assistant",
  no: "The message is for another person in the thread, or needs nothing from the assistant",
};

const CHAT_SYSTEM =
  'You decide whether a new message in a chat thread is meant for an AI assistant. The user message is JSON: "state" holds the thread, ' +
  'oldest first, with the new message marked "new": true; "question" is a yes-or-no question about it. Give the probability from 0 to 1 ' +
  'that the answer is yes. Answer with only this JSON: {"probability": <number>}';

const state = (input: JudgeInput) => ({
  assistant: input.assistant,
  thread: input.thread.map((m, i) => ({ id: `m${i + 1}`, ...(m.new ? { new: true } : {}), time: m.time, author: m.author, author_is: m.authorIs, text: m.text })),
});

function probability(value: unknown, what: string): number {
  if (typeof value !== "number" || !(value >= 0 && value <= 1)) throw new Error(`the judge gave no probability: ${JSON.stringify(what).slice(0, 200)}`);
  return value;
}

export class HttpJudge implements ReplyJudge {
  readonly threshold: number;
  private readonly config: JudgeConfig;
  private readonly apiKey: string | undefined;
  private readonly fetch: typeof fetch;

  constructor(config: JudgeConfig, apiKey: string | undefined, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.threshold = config.threshold ?? 0.5;
  }

  private async post(path: string, body: unknown): Promise<any> {
    const res = await this.fetch(`${this.config.baseUrl.replace(/\/+$/, "")}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 8000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`judge ${res.status}: ${text.slice(0, 300)}`);
    return JSON.parse(text);
  }

  async forAgent(input: JudgeInput): Promise<number> {
    if (this.config.kind === "decisions") {
      const reply = await this.post("systemone", {
        model: this.config.model,
        state: state(input),
        questions: { for_agent: { type: "noul", instructions: QUESTION.instructions, criteria: { true: QUESTION.yes, false: QUESTION.no } } },
      });
      return probability(reply?.answers?.for_agent?.noul, JSON.stringify(reply));
    }
    const question = `${QUESTION.instructions} Yes: ${QUESTION.yes}. No: ${QUESTION.no}.`;
    const reply = await this.post("chat/completions", {
      model: this.config.model,
      temperature: 0,
      max_tokens: 400,
      ...this.config.chatOptions,
      messages: [
        { role: "system", content: CHAT_SYSTEM },
        { role: "user", content: JSON.stringify({ state: state(input), question }) },
      ],
    });
    const content = String(reply?.choices?.[0]?.message?.content ?? "");
    const json = /\{[\s\S]*\}/.exec(content)?.[0];
    return probability(json ? (JSON.parse(json) as { probability?: unknown }).probability : undefined, content);
  }
}
