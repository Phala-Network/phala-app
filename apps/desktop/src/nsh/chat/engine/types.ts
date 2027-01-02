// The conversation model and the seam between the engine and a network channel.
// Messages, events and error kinds are those of services/chat/openapi.yaml.
import type { ChatRecord } from "./storage";
import type { StoredDocument } from "./stored";

interface TextPart {
  type: "text";
  text: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text: string;
  /** How long the model has reasoned. */
  ms: number;
}

export interface Source {
  /** Counts on through all searches of a reply. The text names a source as `[n]`. */
  n: number;
  url: string;
  title: string;
}

/** A web search the model asked for. With neither `sources` nor `error` it is under way, or was when the run ended. */
export interface SearchPart {
  type: "search";
  /** Exactly what left for the search provider. */
  query: string;
  /** Something was taken out of the query before it left. */
  shortened?: boolean;
  sources?: readonly Source[];
  /** What a research found. None of it is a source until it is read. */
  results?: readonly { url: string; title: string }[];
  /** `limit`: no searches are left today. `empty`: nothing was left of the query. In both cases nothing left. */
  error?: "limit" | "empty" | "unreachable";
}

/** A step of a research. The searches and pages after it belong to it. */
export interface StepPart {
  type: "step";
  /** Its place in the plan, from 0. */
  index: number;
  title: string;
  /** What the model noted for itself. Absent until the step is over. */
  notes?: string;
}

/** How far a research came, before its report. */
export interface OutcomePart {
  type: "outcome";
  /** So many steps have notes, */
  done: number;
  of: number;
  /** and why not all: `room`, `time`, `limit`, `user`, `empty`, or what a later service says. */
  reason?: string;
}

/** What the user added while a research went on. */
export interface SteerPart {
  type: "steer";
  text: string;
}

/** Words of a page, and where they begin in its text. */
export interface Passage {
  start: number;
  text: string;
}

/** A page that the user linked. With neither `read` nor `error` it is being read, or was when the run ended. */
export interface PagePart {
  type: "page";
  /** Exactly what left for the provider, if it did. */
  address: string;
  read?: {
    /** Counts on with the sources of searches. The text names the page as `[n]`. */
    n: number;
    /** Where the address led. */
    url: string;
    title: string;
    /** All that the model got. */
    text: string;
    /** The page goes on. */
    more?: boolean;
    /** A copy that the provider had, which may be out of date. */
    stored?: boolean;
  };
  /** Why there is no text: `PageError` in services/chat/openapi.yaml. */
  error?: string;
  /** Words of `text` that the reply rests on, by the model's own word. */
  passages?: readonly Passage[];
}

export interface ImagePart {
  type: "image";
  id: string;
  name: string;
  /** A `data:` URL: what the model receives and what the page shows. Empty for one that the service has no more, as when it had to go before its message was brought back. */
  dataUrl: string;
}

/** A document. Its text is read on this device, and only the text is sent. */
export interface FilePart {
  type: "file";
  id: string;
  name: string;
  mediaType: string;
  /** Bytes of the original file. */
  size: number;
  text: string;
  /** How much of the document `text` holds: always when it has pages or was read elsewhere, otherwise only when it was too long. */
  extent?: Extent;
}

export interface Extent {
  unit: "page" | "slide" | "sheet" | "percent";
  /** The first so many of them. */
  read: number;
  of: number;
}

export type Attachment = ImagePart | FilePart;

/** A file that a model gives the user. */
export interface GivenFile {
  /** The blob of the chat with its bytes. Absent in a copy of the chat, which does not have them. */
  blob?: string;
  /** The model chose it. */
  name: string;
  size: number;
}

/** What came of a step. */
export interface StepOutput {
  /** The beginning of what the command wrote, or why the step was refused. */
  text?: string;
  /** The command's own word for how it went: 0 when all went well. */
  exit?: number;
  /** Why the command was ended before it was done: `time`, `memory`, `processes` or `output`. */
  killed?: string;
  /** All that the command wrote, in bytes, if `text` has less. */
  length?: number;
  /** In how many places a file was changed. */
  places?: number;
  file?: GivenFile;
}

/**
 * A step on the user's computer that the model asked for. The states are those
 * of a tool part in the AI SDK (Vercel, Apache-2.0). In the first one it is
 * under way, or was when the run ended. Models and programs wrote what is in it.
 */
export interface ToolPart {
  type: "tool";
  callId: string;
  /** `run_command`, `write_file`, `edit_file`, `give_file`, or what else the model wrote. */
  name: string;
  state: "input-available" | "output-available" | "output-error";
  input: Readonly<Record<string, unknown>>;
  /** `input` has only the beginning. */
  shortened?: boolean;
  output?: StepOutput;
  /** Why it failed: `ToolError` in services/chat/openapi.yaml. */
  error?: string;
  /** Only on this device and never stored: its folder was taken off, and whether its file was made is not known yet. */
  checking?: boolean;
}

/** One piece of a message, in the order it was written. A later version may add kinds: they are kept as they are, and whoever reads parts skips them. */
export type MessagePart = TextPart | ReasoningPart | SearchPart | PagePart | StepPart | SteerPart | OutcomePart | ToolPart | Attachment;

export interface ChatModel {
  id: string;
  /** Without its maker, and without the release number where nothing else on offer has the same name. */
  name: string;
  fullName: string;
  maker?: string;
  description?: string;
  /** A variant made to refuse less. */
  uncensored: boolean;
  /** US dollars for a million tokens. */
  price?: { input: number; output: number };
  acceptsImages: boolean;
  /** It can ask for tools, such as a web search. */
  takesTools: boolean;
  /** How long it can be told to think, when that can be chosen: the catalog's efforts, or `on` and `off`. `usual` is what it does untold, if known. */
  thinking?: { levels: readonly string[]; usual?: string };
  /** Tokens that a chat and its reply may have together, when the catalog says so. */
  contextLength?: number;
  /** Tokens one reply may have, when the catalog says so. */
  maxOutput?: number;
}

/** What the model counted for one run, in tokens. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

/** The gateway's signed receipt, unchanged. */
export type Receipt = Readonly<Record<string, unknown>>;

/** One call of the model for a reply; a run with searches has several. Without a receipt nothing is proven, as when the run was stopped. */
export interface ReplyResponse {
  runId: string;
  model: string;
  receipt?: Receipt;
  usage?: Usage;
}

/** Any kind that is not here counts as `service`. */
export type ChatErrorKind =
  /** The account's credit or plan allowance is used up: retrying cannot help. */
  | "quota"
  | "rateLimit"
  /** The person's steps of research for today are used up. */
  | "researchLimit"
  /** A research read no page, so there is no report. */
  | "nothingFound"
  | "unauthorized"
  | "deviceDisabled"
  | "renewal"
  | "forbidden"
  /** The provider does not tell the service which user this is. Signing in again changes nothing. */
  | "accountUnsupported"
  /** Only invited people may use the service for now, and this account has not used a code yet. */
  | "notInvited"
  | "folderUnavailable"
  | "folderKeyLost"
  | "folderNoKeyStore"
  | "invalidRequest"
  /** The service has too many runs of this chat or account, or writes this reply itself right now. */
  | "busy"
  /** Another device changed what the request builds on. */
  | "conflict"
  /** The chat is in the bin, and takes nothing new. */
  | "binned"
  | "tooLarge"
  | "storageFull"
  | "timeout"
  /** The service does not offer this model, or not any more. */
  | "modelUnavailable"
  /** The model does not think in the way that was asked for, or not any more. */
  | "reasoningUnsupported"
  /** The chat has more tokens than the model reads. */
  | "contextTooLong"
  /** The channel could not prove the service's identity. Nothing was sent. */
  | "verification"
  /** The date and time of this device do not fit: the service refuses them, or the certificates of its hardware do not hold then. */
  | "clock"
  /** The service could not be reached. */
  | "network"
  /** The stream was lost. What it carried may go on at the service. */
  | "interrupted"
  /** The service does not know it, such as a run it never started. */
  | "notFound"
  /** A part of the web app did not load: there is no connection, or an update replaced it. */
  | "unloaded"
  | "service";

export class ChatError extends Error {
  readonly kind: ChatErrorKind;
  /** How many milliseconds the service asks to wait. */
  readonly retryAfter?: number;

  constructor(kind: ChatErrorKind, message: string, retryAfter?: number) {
    super(message);
    this.name = "ChatError";
    this.kind = kind;
    this.retryAfter = retryAfter;
  }
}

/**
 * Whether the secure hardware behind the channel, or behind one reply, was
 * proven. Only `verified` lets anything be sent: there is no plaintext fallback.
 */
export interface Verification {
  /** `unreachable`: there was no answer to check, so nothing is proven or disproven. `unproven`: a reply without a receipt, for good. `stopped`: the same, as the user stopped it before its receipt came. `imported`: a reply from a file, for good. */
  state: "verifying" | "verified" | "failed" | "unreachable" | "unproven" | "stopped" | "imported";
  /** Why it failed, in words for the user. */
  detail?: string;
  /** Only the date and time of this device speak against it, so another check may pass. */
  clock?: boolean;
}

/** What this device checks before it sends anything, in this order. */
export const CHANNEL_CHECKS = ["hardware", "release", "key"] as const;
export type ChannelCheckId =
  /** The report is signed by a genuine processor, for a protected machine. */
  | "hardware"
  /** The software in the report is on the signed list of releases. */
  | "release"
  /** The key messages are encrypted to is the one in the report. */
  | "key";

/** What this device itself found out about the service. Nothing here is taken on the service's word. */
export interface ChannelProof {
  /** When the last of these checks ended. */
  at: number;
  checks: readonly { id: ChannelCheckId; passed: boolean; /** For experts. */ detail?: string }[];
  /** Hashes and names from the report, for experts. */
  facts: readonly { name: string; value: string }[];
  /** All that was checked, as it was received: anyone can check it again. */
  evidence: Readonly<Record<string, unknown>>;
}

interface Channel extends Verification {
  proof?: ChannelProof;
}

interface MessageBase {
  id: string;
  /** The message this one follows; `null` for the first. Messages with one parent are versions of each other. */
  parentId: string | null;
  createdAt: number;
  /** It came from a file that does not say when it was written: `createdAt` only gives it a place. */
  undated?: true;
  parts: readonly MessagePart[];
  /** It was deleted. Only its place is left, for the messages after it. */
  erased?: boolean;
  /** Its place among the versions beside it, in a chat from another app: times do not tell that. */
  order?: number;
}

export interface UserMessage extends MessageBase {
  role: "user";
  /** The addresses in it that models may have opened, as the user decided when they sent it. */
  links?: readonly string[];
  /** It asks for a research: for a plan, or with these steps for the research itself. */
  research?: { steps?: readonly string[]; /** This message answers the model's clarification before its plan. */ answered?: true };
}

/** `stopped` is the user's own choice; `interrupted` means that the service lost the run. */
export type ReplyStatus = "streaming" | "done" | "stopped" | "interrupted" | "error";

/** How much of a run a reply already holds. It is saved with the text it stands for. */
interface RunProgress {
  id: string;
  /** The last event applied; 0 before the first. */
  cursor: number;
  /** When it happened, by the service's clock. */
  at: number;
  /**
   * Until it is `over`, only the service writes the stored reply.
   * `cancelling`: the user stopped the reply here, and the service has not confirmed it yet. Never stored with the reply.
   */
  state: "open" | "cancelling" | "over";
  /** The model is composing a document step. Nothing can be applied yet. */
  writingDocument?: boolean;
}

/** The service writes it while its run goes on, and this device afterwards, to add the verification. */
export interface AssistantMessage extends MessageBase {
  role: "assistant";
  model: string;
  status: ReplyStatus;
  /** The model reached its output limit. */
  truncated?: boolean;
  /** The model's own word for any other end but the usual one, such as `content_filter`. */
  finishReason?: string;
  error?: { kind: ChatErrorKind; message: string };
  /** What the last run changed on the user's computer is not saved, and why. */
  unsavedFiles?: string;
  /** The service's suggestion for the chat's title. */
  title?: string;
  /** It came from a file, at least its beginning: whatever receipts it gets later do not prove it. */
  imported?: true;
  /** One for each call of the model for this reply, oldest first. */
  responses: readonly ReplyResponse[];
  /** What this device found when it checked the receipts of all of them. */
  verification?: Verification;
  /** The run that writes this reply, or the last one that did. */
  run: RunProgress;
  /** It is no reply but a summary of the messages down to `parentId`, and stands in `Conversation.compactions`. */
  compaction?: true;
}

export type Message = UserMessage | AssistantMessage;

/** `Phala`: the file that "Export all chats" saves. `RedPill`: the package of the old RedPill Chat. */
export type ImportSource = "ChatGPT" | "Claude" | "Phala" | "RedPill";

export interface Conversation {
  id: string;
  title: string;
  /** The user wrote the title, so no automatic one replaces it. */
  renamed?: boolean;
  pinned?: boolean;
  /** Out of the list until something is sent in it. */
  archived?: boolean;
  /** The user turned web search on for this chat. */
  search?: boolean;
  /** `false`: the user turned the computer off for this chat. An earlier version noted `true` here, which means nothing more. */
  computer?: false;
  /** How long each of its models thinks: one of `ChatModel.thinking.levels`, or empty for as usual. */
  thinking?: Readonly<Record<string, string>>;
  /** What its models were called when they answered: one that is taken out of the catalog has no name there any more. */
  names?: Readonly<Record<string, string>>;
  /** The project it is in. One that is gone counts as none. */
  project?: string;
  /** Where it came from, its id there, and when. A chat is taken over once, and kept from then on as if just written in. */
  imported?: { from: ImportSource; /** The account it is from there, where two may have a chat of the same id. */ account?: string; digest?: string; id: string; at: number };
  /** Kept in memory only, and gone once the user leaves it. */
  temporary?: boolean;
  /** It is in the bin, and deleted for good at this time. */
  binnedUntil?: number;
  /** Which state of the chat this is, as the service counts: what a deletion names. Absent until the service told of the chat. */
  state?: number;
  /** The service deletes the chat for good at this time, as the user's setting asks. */
  deleteAt?: number;
  /** A reply ended here while another conversation was open. */
  unread?: boolean;
  createdAt: number;
  /** When the last message was sent: what the list sorts and groups by. */
  updatedAt: number;
  /** Every version of every message, oldest first. `tree.ts` reads the path shown. */
  messages: readonly Message[];
  /** Summaries that models read in place of earlier messages. Written by a run, like a reply. */
  compactions?: readonly AssistantMessage[];
  /** Why `messages` is empty: they are read once the chat is opened, could not be, or a newer version of the app saved some of them. */
  body?: "absent" | "failed" | "newer";
  /**
   * The messages are not all there are, or not as they are now, and nothing is sent on top of them: the rest
   * is being read; or `stopped`, as that failed too often; or something of it is `damaged`, or from a `newer` version.
   */
  behind?: true | "stopped" | "damaged" | "newer";
  /** Those beside the chat, on their way from or to a backup alone. */
  documents?: readonly StoredDocument[];
  /** The version shown under each parent, by parent id (`""` for the first message). The newest when unset. */
  chosen: Readonly<Record<string, string>>;
}

/** A document of a project. Its text is kept apart and read when a chat needs it. */
export type ProjectFile = Omit<FilePart, "type" | "text"> & {
  /** Bytes of the text that models read. */
  textSize: number;
};

/** Chats with a purpose in common, and what every reply in them is to know. */
export interface Project {
  id: string;
  name: string;
  instructions: string;
  files: readonly ProjectFile[];
  createdAt: number;
  /** The folder it was made from, if that may be taken over again. */
  imported?: { from: "RedPill"; account: string; digest: string; id: string };
}

/** A project with the texts of its files, as an export has it. */
export type WholeProject = Omit<Project, "files"> & { files: readonly (ProjectFile & { text: string })[] };

/** The longest instructions, for every chat or for a project. */
export const MAX_INSTRUCTIONS = 4000;

/** One thing remembered about the user. It is never changed, only replaced. */
export interface Memory {
  id: string;
  text: string;
  createdAt: number;
  /** The message it was kept from, unless the user wrote it into the list. */
  from?: string;
}

export interface ChatSettings {
  /** What the user wants every reply to know or follow. */
  instructions: string;
  /** Later chats may know what the user said in this one. Off when absent. */
  remember?: true;
  memories?: readonly Memory[];
  /** Whether models may read the pages that the user links. Absent until they were asked. */
  links?: boolean;
  /** The ids of deleted memories, and when: one of them in `memories` was sent late, and does not count. */
  forgotten?: Readonly<Record<string, number>>;
  /** Delete a chat for good this many days after its last message. Never when absent. */
  autoDeleteDays?: number;
  /** `false`: no model may use the user's computer. */
  computer?: false;
}

/** How long a deletion waits for the service: until it is done, or only as long as this page is open, for want of room to note it. */
export type RemovalWaits = "kept" | "page";

/** What is saved of the user's computer between runs. */
export interface SavedComputer {
  /** Bytes of the last save, and when that was. Absent before the first. */
  files?: { size: number; savedAt: number };
}

export interface ChatState {
  conversations: readonly Conversation[];
  projects: readonly Project[];
  /** Absent while nothing is saved of it. */
  computer?: SavedComputer;
  /** It has its place at the service, so runs can use it. */
  computerReady?: boolean;
  /** That place could not be made. The next question tries again. */
  computerFailed?: boolean;
  /** One was deleted here, and the service has not confirmed it. */
  computerWaits?: RemovalWaits;
  selectedId: string;
  /** A new chat was asked for since the app opened. */
  created?: true;
  /** The channel every message of this session is encrypted to. */
  channel: Channel;
  settings: ChatSettings;
  /** Replies whose stream is lost for now, or whose stop has not reached the service. Their runs go on there. */
  reconnecting: readonly string[];
  history: {
    state: "loading" | "ready" | "failed";
    /** Saved chats that this version cannot read. They are left as they are. */
    unreadable: number;
    /** The service has confirmed the settings since somebody looks here. Without it another device may have changed them. */
    settingsHeard?: true;
    /** So are the settings, and what is shown of them is not what is stored. */
    settingsUnreadable?: boolean;
    /** So many changes that were made here could not be read again, and are not in what is shown. */
    notesAside?: number;
    /** The list is the one this device had, and the service was not heard yet: a chat that is not in it may be there. */
    behind?: boolean;
    /** The service could not be asked the last time: a chat of another device may be missing. */
    unheard?: boolean;
    /** The last change could not be saved. */
    unsaved?: boolean;
  };
}

/** Where the service writes a reply, and what it stores together with the start. */
export interface TurnStore {
  chat: string;
  reply: {
    id: string;
    parentId: string;
    createdAt: number;
    /** The stored revision this run builds on; 0 for a new reply. */
    baseRevision: number;
  };
  /** The user's message and the chat's summary, as far as they are not stored yet. */
  records: readonly ChatRecord[];
  /** When the service deletes the chat by itself; `null` for never. Absent for a compaction, which leaves it as it is. */
  deleteAt?: number | null;
  /** For a compaction: `ChatStorage.readTo` from before its messages were read. */
  readTo?: number;
}

export interface FolderResult {
  step: string;
  text: string;
  error?: "refused" | "invalid" | "tooLarge" | "unavailable";
}

export interface FolderStep {
  step: string;
  remaining_ms: number;
  name: string;
  input: Record<string, unknown>;
}

/** One question to a model. The service answers it in a run of its own. */
export interface Turn {
  document?: { token: string; open: boolean };
  folder?: { names: readonly string[]; batches: readonly string[]; token: string };
  /** The run's id, a UUIDv7 made on this device. */
  id: string;
  model: string;
  /** Write a summary of all this in place of a reply. */
  compaction?: boolean;
  messages: readonly Message[];
  /** The summary of what came before `messages`. */
  summary?: string;
  instructions?: string;
  /** The documents of the chat's project. */
  files?: readonly FilePart[];
  /** The last message is a reply that ended early: go on where it ends, and add to its parts. */
  resume?: boolean;
  /** The last message is a reply to write again: what should be different. */
  wish?: string;
  /** The model may search the web. */
  search?: boolean;
  /** The model may read the pages with these addresses, which the user wrote in `messages`. */
  links?: readonly string[];
  /** Write the plan of a research in place of an answer. */
  plan?: boolean;
  /** Work through these steps and write a report. */
  research?: readonly string[];
  /** The model may use the user's computer. `chat`: where its files are stored. `files`: what the message brings, which waits at the service for this run. */
  computer?: { chat: string; files: readonly { id: string; name: string }[] };
  /** One of the model's `thinking.levels`. Absent, the model does as usual. */
  thinking?: string;
  /** Also give the conversation a short title. */
  title?: boolean;
  /** The service ends the run when it has lasted or written so much. Only for one that is not stored and does nothing but write. */
  limit?: { seconds: number; bytes: number };
  /** Absent for a temporary chat, of which the service stores nothing. */
  store?: TurnStore;
}

export type ReplyEvent =
  /** The whole reply so far. At most one comes, before every other event. */
  /** `responses`: the calls of this run so far. The last one is the current call. */
  | { type: "snapshot"; parts: readonly MessagePart[]; responses: readonly ReplyResponse[] }
  | { type: "text"; text: string }
  | { type: "reasoning"; text: string }
  /** The current call of the model ended with a query, which leaves for the search provider. `usage` is that call's. */
  | { type: "search"; query: string; shortened?: boolean; usage?: Usage }
  /** That search is over. The model is called again. */
  | { type: "sources"; sources?: readonly Source[]; results?: SearchPart["results"]; error?: SearchPart["error"] }
  /** The current call of the model ended with a page to read, whose address leaves for the search provider. `usage` is that call's. */
  | { type: "page"; address: string; usage?: Usage }
  /** That page was read, or not. The model is called again. */
  | { type: "page_read"; read?: PagePart["read"]; error?: string }
  /** A research begins a step of its plan. */
  | { type: "step"; index: number; title: string }
  /** That step is over, with these notes. The model is called again. */
  | { type: "notes"; text: string; usage?: Usage }
  /** The research looks nothing more up, and writes its report. */
  | { type: "outcome"; done: number; of: number; reason?: string }
  /** The research took up what the user added. */
  | { type: "steer"; text: string }
  /** The text so far rests on these words of page `n`. */
  | { type: "passage"; n: number; start: number; text: string }
  | { type: "document_writing" }
  /** The current call of the model ended with a step for the computer. `usage` is that call's. */
  | { type: "tool"; call_id: string; name: string; input: ToolPart["input"]; shortened?: boolean; usage?: Usage }
  /** More of what the command writes. */
  | { type: "tool_output"; text: string }
  /** That step is over. The model is called again. */
  | { type: "tool_result"; error?: string } & Omit<StepOutput, "text">
  /** What changed on the computer in this run is not saved. */
  | { type: "unsaved"; reason: string }
  /** The model finished: no text follows, and a stop changes nothing any more. */
  | { type: "finish"; truncated: boolean; reason?: string }
  | { type: "receipt"; receipt: Receipt }
  | { type: "title"; title: string }
  /** The last event of every run, and the only one when the service kept no others: the reply is stored by then. */
  | { type: "end"; state: "done" | "stopped" | "failed" | "interrupted"; error?: { kind: ChatErrorKind; message: string }; usage?: Usage };

interface StartedRun {
  /** By the service's clock. */
  startedAt: number;
  /** Whether this call made the run and stored its records. */
  created: boolean;
  /** The service did not know the turn's level of thinking. The run has the model's default. */
  withoutThinking?: boolean;
}

export interface RunEvent {
  /** Counts up within a run. */
  cursor: number;
  /** When it happened, by the service's clock. */
  at: number;
  event: ReplyEvent;
}

/** A recording as the device made it, by its media type. */
export interface Recording {
  type: string;
  data: Uint8Array<ArrayBuffer>;
}

export interface Transcript {
  /** Empty when nothing was said. */
  text: string;
  /** Without one nothing is proven. */
  receipt?: Receipt;
}

/** What the service offers besides models. What is absent is not shown. */
export interface Features {
  folder?: readonly string[];
  /** `provider`: who gets the queries, by the name to show. `links`: it also reads pages that the user links. Absent in an older service, which refuses them. */
  search?: { provider: string; perDay: number; links?: boolean };
  /** A computer that the user's models may use. `maxFileBytes`, `maxFiles`: what a message may bring for it. */
  workspace?: { maxFileBytes: number; maxFiles: number };
  /** A run may work through the plan of a research. */
  research?: { stepsPerDay: number; maxSteps: number };
  transcription?: { model: string; maxBytes: number; maxSeconds: number };
  /** Copies of chats for whoever has their link. `page`: the origin that shows them. */
  shares?: { page: string; maxBytes: number; maxDays: number };
  /** A run may say how long the model thinks. */
  reasoning?: object;
  /** Documents may be written beside a chat. */
  documents?: { write?: boolean };
  /** A run on the side may have a limit of its own, up to this. */
  limit?: { maxSeconds: number; maxBytes: number };
  /** It tells closed devices that a reply is ready. `web`: by the push services of browsers, which need its key. */
  push?: { web?: { key: string } };
}

/**
 * One end-to-end encrypted channel to the chat service. The service owns the
 * runs: closing a stream, a page or the app stops none of them, only `cancel`
 * does.
 *
 * Methods throw `ChatError`. `network` and `interrupted` leave the outcome open,
 * so the engine asks again. A run lives on one instance: when another answers
 * `wrongInstance`, the transport asks the one it names.
 *
 * Everything that carries conversation content uses it, a generated title
 * included. No other chat module may open a connection, and none may log
 * content or report analytics.
 */
export interface ChatTransport {
  document?: ChatTransport["folder"];
  folder?: (run: string, token: string, signal: AbortSignal, result?: FolderResult) => Promise<{ pending?: FolderStep }>;
  /**
   * Makes the checks before anything is encrypted to the service, and reports
   * after each one. Throws when one fails or could not be made. Unless `again`,
   * a proof counts that was just made for the same channel and still holds.
   */
  verify(signal: AbortSignal, report: (proof: ChannelProof) => void, again: boolean): Promise<void>;
  listModels(signal: AbortSignal): Promise<ChatModel[]>;
  features(signal: AbortSignal): Promise<Features>;
  /** Turns a recording into text in the verified hardware. The service keeps neither. */
  transcribe(recording: Recording, signal: AbortSignal): Promise<Transcript>;
  /** Has this device told of replies at the address of its push service. Aborted, it is not tried again. */
  keepPush(device: string, address: string, signal: AbortSignal): Promise<void>;
  /** Tells it of nothing any more. */
  forgetPush(device: string): Promise<void>;
  /** Starts the turn's run and stores its records with it. With an id the service already knows, cancelled ones included, it does nothing. Once `computerOff` aborts, nothing leaves any more with `turn.computer`: the turn goes without. */
  start(turn: Turn, signal: AbortSignal, computerOff?: AbortSignal): Promise<StartedRun>;
  /**
   * The run's events after this cursor, then new ones as they happen, up to its
   * `end`. `alive` passes on that the service wrote to say it is still there.
   * An event of a kind this version does not know is passed on too.
   */
  follow(runId: string, after: number, signal: AbortSignal): AsyncIterable<RunEvent | "alive">;
  /** Stops the run and resolves once its reply is stored. One that is over stays as it is, and one not started never starts. */
  cancel(runId: string): Promise<void>;
  /** Tells a research something more, or to write its report now. Rejects when it takes nothing any more. */
  steer(runId: string, said: { text?: string; finish?: boolean }): Promise<void>;
  /** Checks that a gateway on verified hardware signed the receipt, and that it says this model ran on verified hardware. Throws when there was no answer to check. */
  check(receipt: Receipt, model: string, signal: AbortSignal): Promise<Verification>;
}
