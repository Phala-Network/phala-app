import { expect, test } from "nsh/test";
import { createDictation, type Speech, type SpeechEvents, type Take } from "./dictation";
import { ChatError, type Recording, type Transcript } from "./engine/types";

const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { offered?: boolean; local?: "ready" | "missing" | "unavailable"; record?: () => Promise<Take<Recording>>; answers?: (Transcript | Error)[] } = {}) {
  let events: SpeechEvents | undefined;
  let time = 0;
  const log: string[] = [];
  const take = <T>(kind: string, value: T): Take<T> => ({ stop: async () => { log.push(`stop ${kind}`); return value; }, cancel: () => { log.push(`cancel ${kind}`); } });
  const speech: Speech = {
    record: async (on) => { events = on; return options.record ? options.record() : take("recording", { type: "audio/webm", data: new Uint8Array(1) }); },
    local: options.local && {
      state: async () => options.local!, prepare: async () => { log.push("prepare"); },
      transcribe: async (_language, on) => { events = on; return take("local", "said here"); },
    },
  };
  const answers = options.answers ?? [{ text: " said there ", receipt: {} }];
  const landed: [string, boolean][] = [];
  const dictation = createDictation({
    speech, language: () => "en", model: () => options.offered ?? true ? "speech" : undefined, now: () => time,
    transcribe: async () => { log.push("send"); const answer = answers.shift()!; if (answer instanceof Error) throw answer; return answer; },
    check: async () => ({ state: "verified" }),
  });
  return { dictation, log, landed, start: () => dictation.start((...spoken) => landed.push(spoken)), pass: (ms: number) => { time += ms; events!.level(0.5); }, events: () => events! };
}

test("a recording becomes text by the service, with its proof", async () => {
  const { dictation, landed, start, pass } = setup();
  await start();
  pass(65_000);
  expect(dictation.state()).toEqual({ step: "recording", seconds: 65, levels: [0.5] });
  expect(dictation.local()).toBe(false);
  await dictation.stop();
  expect(landed).toEqual([["said there", true]]);
  expect(dictation.state()).toBeUndefined();
});

test("where the device can do it, nothing is sent", async () => {
  const { dictation, landed, log, start } = setup({ local: "ready" });
  await start();
  expect(dictation.local()).toBe(true);
  await dictation.stop();
  expect(landed).toEqual([["said here", true]]);
  expect(log).not.toContain("send");
});

test("a language the device lacks is fetched, and the service helps meanwhile if it can", async () => {
  const helped = setup({ local: "missing" });
  await helped.start();
  expect([helped.dictation.local(), helped.log]).toEqual([false, ["prepare"]]);
  const alone = setup({ local: "missing", offered: false });
  await alone.start();
  expect([alone.dictation.local(), alone.log]).toEqual([true, ["prepare"]]);
});

test("a cancelled recording is forgotten, also one that only starts after that", async () => {
  let begin = (_take: Take<Recording>) => {};
  const { dictation, landed, log, start } = setup({ record: () => new Promise((resolve) => { begin = resolve; }) });
  const started = start();
  await turn();
  dictation.cancel();
  begin({ stop: async () => { throw new Error("stopped"); }, cancel: () => { log.push("cancelled late"); } });
  await started;
  expect([dictation.state(), landed, log]).toEqual([undefined, [], ["cancelled late"]]);
});

test("after an error the recording is still there to send again", async () => {
  const { dictation, landed, log, start } = setup({ answers: [new ChatError("network", "Gone."), { text: "at last" }] });
  await start();
  await dictation.stop();
  const failed = dictation.state();
  expect(failed).toMatchObject({ step: "failed", reason: "network" });
  if (failed?.step === "failed") failed.again!();
  await turn();
  // Nothing proves this one.
  expect(landed).toEqual([["at last", false]]);
  expect(log.filter((entry) => entry === "stop recording").length).toBe(1);
});

test("it ends by itself after five minutes, and when the microphone goes, with what was said", async () => {
  const long = setup();
  await long.start();
  long.pass(300_000);
  await turn();
  const cut = setup();
  await cut.start();
  cut.events().ended();
  await turn();
  expect([long.landed, cut.landed]).toEqual([[["said there", true]], [["said there", true]]]);
});

test("says why there is no recording", async () => {
  const { dictation, start } = setup({ record: async () => { throw Object.assign(new Error("No."), { code: "denied" }); } });
  await start();
  expect(dictation.state()).toMatchObject({ step: "failed", reason: "denied" });
});
