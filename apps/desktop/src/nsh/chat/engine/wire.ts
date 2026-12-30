// What the service passes on unchanged: the context a model reads, in Chat
// Completions form, and the gateway's model list.
import { attachmentsOf, textOf } from "./tree";
import type { ChatModel, FilePart, Message, Turn } from "./types";

const RESUME = "Your last reply was cut off. Go on exactly where it ended, without repeating anything or commenting on it.";

/** What a reply can be asked for with one press. */
export const WISHES = {
  shorter: "Make it clearly shorter. Keep what matters most.",
  longer: "Go into more detail, with explanations and examples where they help.",
};
const rewrite = (wish: string) => `Write your last answer again, with this change: ${wish}\n\nKeep the language of that answer unless the change asks for another one. Give only the new answer, and do not comment on the change.`;

/** The whole context of a turn, instructions first. */
export const contextOf = ({ messages, instructions, resume, wish }: Pick<Turn, "messages" | "instructions" | "resume" | "wish">) => [
  ...(instructions ? [{ role: "system" as const, content: instructions }] : []),
  ...messages.flatMap(wireMessage),
  ...(resume ? [{ role: "user" as const, content: RESUME }] : []),
  ...(wish ? [{ role: "user" as const, content: rewrite(wish) }] : []),
];

type WirePart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

/** A failed or empty reply is not part of what the model said, and neither is its reasoning. */
function wireMessage(message: Message): { role: Message["role"]; content: string | WirePart[] }[] {
  if (message.erased) return [];
  const text = textOf(message);
  if (message.role === "assistant") return text ? [{ role: "assistant", content: text }] : [];
  const attachments = attachmentsOf(message);
  if (!attachments.length) return [{ role: "user", content: text }];
  return [{
    role: "user",
    content: [
      ...attachments.map((part): WirePart => part.type === "image"
        ? { type: "image_url", image_url: { url: part.dataUrl } }
        : { type: "text", text: `File: ${part.name}${leftOut(part)}\n\n${part.text}` }),
      ...(text ? [{ type: "text" as const, text }] : []),
    ],
  }];
}

/** What the model must know of a document it cannot read to the end. */
const leftOut = ({ extent }: FilePart) => !extent || extent.read >= extent.of ? ""
  : extent.unit === "percent" ? ` (only the first ${extent.read}%, the rest was left out)`
    : ` (only the first ${extent.read} of ${extent.of} ${extent.unit}s, the rest was left out)`;

/** The models of the catalog that chat. */
export const chatModels = (body: unknown): ChatModel[] => isRecord(body) && Array.isArray(body.data) ? body.data.flatMap(chatModel) : [];

function chatModel(value: unknown): ChatModel[] {
  if (!isRecord(value) || typeof value.id !== "string") return [];
  const endpoints = value.supported_endpoints;
  if (Array.isArray(endpoints) && !endpoints.includes("/v1/chat/completions")) return [];
  const inputs = Array.isArray(value.input_modalities) ? value.input_modalities : ["text"];
  if (!inputs.includes("text")) return [];
  return [{
    id: value.id,
    name: typeof value.name === "string" ? value.name : value.id,
    description: typeof value.description === "string" ? value.description : undefined,
    acceptsImages: inputs.includes("image"),
    takesTools: Array.isArray(value.supported_features) && value.supported_features.includes("tools"),
    contextLength: positive(value.context_length),
    maxOutput: positive(value.max_output_length),
  }];
}

const positive = (value: unknown) => typeof value === "number" && value > 0 ? value : undefined;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
