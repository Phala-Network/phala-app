import { expect, test } from "nsh/test";
import { createDictations, type Dictated, type Speech, type SpeechEvents, type Take } from "./dictation";
import { ChatError, type Recording, type Transcript } from "./engine/types";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { offered?: boolean; local?: "ready" | "missing" | "unavailable"; prepare?: () => void; record?: () => Promise<Take<Recording>>; answers?: (Transcript | Error)[] } = {}) {
  let events: SpeechEvents | undefined;
  let time = 0;
  const log: string[] = [];
  const take = <T>(kind: string, value: T): Take<T> => ({ stop: async () => { log.push(`stop ${kind}`); return value; }, cancel: () => { log.push(`cancel ${kind}`); } });
  const speech: Speech = {
    record: async (on) => { events = on; return options.record ? options.record() : take("recording", { type: "audio/webm", data: new Uint8Array(1) }); },
    local: options.local && {
      state: async () => options.local!, prepare: async () => { log.push("prepare"); options.prepare?.(); },
      transcribe: async (_language, on) => { events = on; return take("local", "said here"); },
    },
  };
  const answers = options.answers ?? [{ text: " said there ", receipt: {} }];
  const landed: Dictated[] = [];
  const dictations = createDictations({
    speech, language: () => "en", model: () => options.offered ?? true ? "speech" : undefined, now: () => time,
    transcribe: async () => { log.push("send"); const answer = answers.shift()!; if (answer instanceof Error) throw answer; return answer; },
    check: async () => ({ state: "verified" }),
  });
  const dictation = () => dictations.of((field) => field === "chat");
  return { dictations, dictation, log, landed, start: (field = "chat") => dictations.start(field, (spoken) => landed.push(spoken)), pass: (ms: number) => { time += ms; events!.level(0.5); }, events: () => events! };
}

const said = (text: string, send = false, proven = true, full = false): Dictated => ({ text, proven, send, full });

test("a recording becomes text by the service, with its proof, and says whether it is to be sent", async () => {
  for (const send of [false, true]) {
    const { dictations, dictation, landed, start, pass } = setup();
    await start();
    pass(250);
    // One level for each tenth of a second, also where none came.
    expect(dictation()!.state()).toEqual({ step: "recording", began: 0, levels: [0.5, 0.5, 0.5] });
    expect(dictations.local()).toBe(false);
    dictation()!.finish(send);
    // A second press does nothing.
    dictation()!.finish(!send);
    await turn();
    expect(landed).toEqual([said("said there", send)]);
    expect(dictation()).toBeUndefined();
  }
});

test("where the device can do it, nothing is sent to the service", async () => {
  const { dictations, dictation, landed, log, start } = setup({ local: "ready" });
  await start();
  expect(dictations.local()).toBe(true);
  dictation()!.finish(false);
  await turn();
  expect(landed).toEqual([said("said here")]);
  expect(log).not.toContain("send");
});

test("a language the device lacks is fetched, and the service helps meanwhile if it can", async () => {
  const helped = setup({ local: "missing" });
  await helped.start();
  expect([helped.dictations.local(), helped.log]).toEqual([false, ["prepare"]]);
  const alone = setup({ local: "missing", offered: false });
  await alone.start();
  expect([alone.dictations.local(), alone.log]).toEqual([true, ["prepare"]]);
  // It stays on the device, as was said before it began.
  const options = { local: "missing" as const, offered: false, prepare: () => { options.offered = true; } };
  const late = setup(options);
  await late.start();
  late.dictation()!.finish(false);
  await turn();
  expect(late.landed).toEqual([said("said here")]);
  expect(late.log).not.toContain("send");
});

test("a recording that is cancelled, or left before it started, is forgotten, also one that only starts after that", async () => {
  for (const end of ["cancel", "leave"] as const) {
    let begin = (_take: Take<Recording>) => {};
    const { dictation, landed, log, start } = setup({ record: () => new Promise((resolve) => { begin = resolve; }) });
    const started = start();
    await turn();
    dictation()![end]();
    begin({ stop: async () => { throw new Error("stopped"); }, cancel: () => { log.push("cancelled late"); } });
    await started;
    expect([dictation(), landed, log]).toEqual([undefined, [], ["cancelled late"]]);
  }
});

test("while the text is made it can still be discarded", async () => {
  const { dictation, landed, start } = setup();
  await start();
  dictation()!.finish(true);
  dictation()!.cancel();
  await turn();
  expect([dictation(), landed]).toEqual([undefined, []]);
});

test("after an error the recording is still there, beside another one, and is not sent any more", async () => {
  const { dictations, dictation, landed, log, start } = setup({ answers: [new ChatError("network", "Gone."), { text: "at last" }] });
  await start();
  dictation()!.finish(true);
  await turn();
  const failed = dictation()!.state();
  expect(failed).toMatchObject({ step: "failed", reason: "network" });
  await start("other");
  expect(dictations.busy()).toBe(true);
  if (failed.step === "failed") failed.again!();
  await turn();
  // Nothing proves this one.
  expect(landed).toEqual([said("at last", false, false)]);
  expect(log.filter((entry) => entry === "stop recording").length).toBe(1);
});

test("it ends by itself after five minutes, when the microphone goes and when its field does, with what was said", async () => {
  const ends = [({ pass }: ReturnType<typeof setup>) => pass(300_000), ({ events }: ReturnType<typeof setup>) => events().ended(), ({ dictation }: ReturnType<typeof setup>) => dictation()!.leave()];
  for (const [at, end] of ends.entries()) {
    const recording = setup();
    await recording.start();
    end(recording);
    await turn();
    expect(recording.landed).toEqual([said("said there", false, true, at === 0)]);
  }
});

test("says why there is no recording", async () => {
  const { dictation, start } = setup({ record: async () => { throw Object.assign(new Error("No."), { code: "denied" }); } });
  await start();
  expect(dictation()!.state()).toMatchObject({ step: "failed", reason: "denied" });
});
