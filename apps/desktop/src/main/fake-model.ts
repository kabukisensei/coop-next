import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type CredentialStore,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { SessionModelChoice } from "@coop/daemon";
import { CONFIGURED_PROVIDER_ID, SIGN_IN_MESSAGE } from "@coop/runtime";

import { DEMO_CHANGES, DEMO_CHANGE_PROMPT } from "./change-set-demo.ts";

/** Typing this runs the scripted approval demo. */
export const DEMO_PROMPT = "demo";
/** Not on the read allowlist, so it needs an ordinary approval; harmless wherever it runs. */
export const DEMO_COMMAND = "node --version";
/** Typing this runs a request long enough that the card cuts it short until "Show all". */
export const DEMO_LONG_PROMPT = "demo long";
/** Harmless, but padded with blank lines so the end would sit below the fold (fix round 2, finding 4). */
export const DEMO_LONG_COMMAND = `echo checking status${"\n".repeat(20)}node --version`;
/**
 * Typing this starts a turn whose first answer waits (`hold`): time to steer it. The smoke run releases
 * it; an interactive `--fake-model` run waits a few seconds. A steer sent meanwhile is answered in the
 * same turn.
 */
export const DEMO_STEER_PROMPT = "demo steer";
/** Names production, so the kernel asks for a production go-ahead the daemon never gives. */
export const DEMO_PROD_COMMAND = "sqlsc deploy --target prod --project sql/Acme.sqlproj";

/** The fake catalog: the scripted replies are the same whichever model is picked. */
export const FAKE_MODELS = [
  { id: "faux-1", reasoning: false, contextWindow: 128_000 },
  { id: "faux-2", reasoning: true, contextWindow: 200_000 },
];

type Message = TranscriptContext["messages"][number];

function textOf(message: Message): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

const isNote = (message: Message) => message.role === "user" && textOf(message).startsWith("[coop]");

/** What the person typed: a message's first text part (attachments follow it as more parts). */
function typedText(message: Message): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const first = content[0] as { type?: string; text?: string } | undefined;
  return first?.type === "text" ? (first.text ?? "") : "";
}

/** The attachments a user message carries, as the model receives them (daemon attachments.ts). */
function attachedCounts(message: Message): { images: number; documents: number } {
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return { images: 0, documents: 0 };
  const blocks = content as Array<{ type?: string; text?: string }>;
  return {
    images: blocks.filter((b) => b.type === "image").length,
    documents: blocks.filter((b) => b.type === "text" && (b.text ?? "").startsWith("[coop] Attached document")).length,
  };
}

/** The bash command of the call a tool result answers. */
function commandOf(messages: Message[], result: Message): string | undefined {
  const callId = (result as { toolCallId?: string }).toolCallId;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const block of m.content) {
      if (block.type === "toolCall" && block.id === callId) return String((block.arguments as { command?: unknown }).command);
    }
  }
  return undefined;
}

/** The bash command of the turn's latest call: what an approval note asks to retry. */
function lastCommand(messages: Message[]): string | undefined {
  let command: string | undefined;
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const block of m.content) if (block.type === "toolCall") command = String((block.arguments as { command?: unknown }).command);
  }
  return command;
}

const call = (lead: string, command: string) =>
  fauxAssistantMessage([fauxText(lead), fauxToolCall("bash", { command })], { stopReason: "toolUse" });

/** The scripted reply to a transcript: an echo, or one step of the approval demo. */
export function fakeReply(context: TranscriptContext, changeSetDemo = false): AssistantMessage {
  const messages = context.messages;
  const last = messages[messages.length - 1];
  const turnStart = messages.findLastIndex((m) => m.role === "user" && !isNote(m));
  const said = turnStart >= 0 ? typedText(messages[turnStart]!) : "";
  if (changeSetDemo && said.trim().toLowerCase() === DEMO_CHANGE_PROMPT) {
    if (last && isNote(last)) return fauxAssistantMessage(fauxText("I received your review feedback."));
    const staged = messages.slice(turnStart).filter((message) => message.role === "toolResult").length;
    const file = DEMO_CHANGES[staged];
    if (!file) return fauxAssistantMessage(fauxText("The proposed changes are ready for review."));
    return fauxAssistantMessage([
      ...(staged === 0 ? [fauxText("I’ll stage a measure edit, a note, and a reporting view update in the demo folder.")] : []),
      fauxToolCall("write", { path: file.path, content: file.after }),
    ], { stopReason: "toolUse" });
  }
  if (last && isNote(last)) {
    return textOf(last).includes("approved")
      ? call("Running the approved command once.", lastCommand(messages.slice(turnStart)) ?? DEMO_COMMAND)
      : fauxAssistantMessage(fauxText("Understood. Nothing was run for that request."));
  }
  if (last?.role === "toolResult") {
    const command = commandOf(messages, last);
    if (command === DEMO_LONG_COMMAND) {
      const approved = messages.slice(turnStart).some((m) => isNote(m) && textOf(m).includes("approved"));
      return fauxAssistantMessage(fauxText(approved ? "Ran the long check once, as approved." : "A long check waits for you."));
    }
    if (command === DEMO_PROD_COMMAND) return call("That one needs a production go-ahead. Next, a local check:", DEMO_COMMAND);
    const approvedEarlier = messages.slice(turnStart).some((m) => isNote(m) && textOf(m).includes("approved"));
    const failed = (last as { isError?: boolean }).isError === true;
    return fauxAssistantMessage(
      fauxText(
        !approvedEarlier
          ? "Two calls wait for you: an ordinary approval, and a production deploy I cannot get a go-ahead for here."
          : failed
            ? "Tried `node --version` once, as approved; it did not succeed here."
            : "Ran `node --version` once, as approved.",
      ),
    );
  }
  if (said.trim().toLowerCase() === DEMO_PROMPT) return call("Checking the deploy path first.", DEMO_PROD_COMMAND);
  if (said.trim().toLowerCase() === DEMO_LONG_PROMPT) return call("A long check:", DEMO_LONG_COMMAND);
  if (said.trim().toLowerCase() === DEMO_STEER_PROMPT) return fauxAssistantMessage(fauxText("Taking my time on this one. A steer sent now is answered in this turn."));
  const { images, documents } = turnStart >= 0 ? attachedCounts(messages[turnStart]!) : { images: 0, documents: 0 };
  const seen = images + documents > 0 ? `\nAttachments seen: ${images} image${images === 1 ? "" : "s"}, ${documents} document${documents === 1 ? "" : "s"}.` : "";
  return fauxAssistantMessage(
    fauxText(`Fake model: nothing left this machine.\nYou said: ${said}${seen}\n\nType \`${DEMO_PROMPT}\` to see an ordinary approval and a production block.`),
  );
}

/**
 * `--fake-model`: a scripted faux provider in place of a real one (tests and the demo). With
 * `credentials` (`--fake-auth`), it behaves like the configured provider when nobody is signed in: the
 * request fails, and the turn ends `model_error` with the runtime's sign-in line.
 */
export function createFakeModel(opts: { credentials?: Pick<CredentialStore, "read">; hold?: () => Promise<void>; changeSetDemo?: boolean } = {}): SessionModelChoice {
  // Two models, so the picker has a choice: faux-1 (the default; it does not reason) and faux-2 (it does).
  const faux = fauxProvider({ provider: "coop-fake", models: FAKE_MODELS, tokensPerSecond: 250, tokenSize: { min: 4, max: 8 } });
  const credentials = opts.credentials;
  const signedIn = async () => (credentials ? (await credentials.read(CONFIGURED_PROVIDER_ID).catch(() => undefined)) !== undefined : true);
  // Each reply queues the next, so the script never runs dry.
  const step = async (context: TranscriptContext) => {
    faux.appendResponses([step]);
    if (!(await signedIn())) return fauxAssistantMessage([], { stopReason: "error", errorMessage: "fake model: not signed in" });
    // The steer demo's first answer waits, so a steer can be sent while the turn runs.
    const last = context.messages[context.messages.length - 1];
    if (opts.hold && last?.role === "user" && typedText(last).trim().toLowerCase() === DEMO_STEER_PROMPT) await opts.hold();
    return fakeReply(context, opts.changeSetDemo);
  };
  faux.setResponses([step]);
  const models = createModels();
  models.setProvider(faux.provider);
  const model = faux.getModel();
  return {
    models,
    model: { provider: model.provider, modelId: model.id },
    ...(credentials ? { signInProblem: async () => ((await signedIn()) ? undefined : SIGN_IN_MESSAGE) } : {}),
  };
}
