import { expect, test } from "nsh/test";
import { nativeVoices } from "./read-aloud-native";

test("a reading ends with the device's, fails with it, and is over at once when it is stopped", async () => {
  const calls: { utterances: string; end: () => void; fail: () => void }[] = [];
  let stops = 0;
  const { speak } = nativeVoices({
    languages: async () => [],
    setSpeed: () => {},
    speak: (utterances) => new Promise((resolve, reject) => calls.push({ utterances, end: resolve, fail: () => reject(new Error("a call")) })),
    stop: () => { stops++; },
  });
  const list = [{ text: "Hello", language: "en" }];
  const read = (signal = new AbortController().signal) => speak(list, signal).then(() => "read", () => "failed");

  const first = read();
  calls[0]!.end();
  expect([await first, calls[0]!.utterances, stops]).toEqual(["read", JSON.stringify(list), 0]);
  const second = read();
  calls[1]!.fail();
  expect(await second).toBe("failed");
  const stopper = new AbortController();
  const third = read(stopper.signal);
  stopper.abort();
  expect([await third, stops]).toEqual(["read", 1]);
  await read(stopper.signal);
  expect(calls.length).toBe(3);
});
