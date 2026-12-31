import { expect, test } from "nsh/test";
import type { SealedValues } from "./device-native";
import { nativeSignIn } from "./sign-in-native";

test("the sign-in ends also when the device cannot delete what it kept of it, and that is told", async () => {
  let ended = 0;
  const files = { clear: async () => { throw new Error("The file is in use."); } } as Partial<SealedValues> as SealedValues;
  const api = { signOut: async () => void ended++ } as Partial<Parameters<typeof nativeSignIn>[0]> as Parameters<typeof nativeSignIn>[0];
  await expect(nativeSignIn(api, files).signOut()).rejects.toThrow("in use");
  expect(ended).toBe(1);
});
