import { expect, test } from "nsh/test";
import { toBase64 } from "./bytes";
import { holdKey, newAccountKey, unwrapChatKey, wrapChatKey } from "./keys";
import { hasCodeForm, newRecoveryCode, openWithCode, readRecoveryCode, wrapWithCode } from "./recovery";

const VAULT = "01941a00-0000-7000-8000-000000000001";
const OTHER = "01941a00-0000-7000-8000-000000000002";

test("a chat key opens for its chat, vault and key version only", async () => {
  const raw = newAccountKey();
  const account = await holdKey(raw, { vault: VAULT, version: 1 });
  const chatKey = newAccountKey();
  const wrapped = await wrapChatKey(account, OTHER, chatKey);
  expect(toBase64(await unwrapChatKey(account, OTHER, wrapped))).toBe(toBase64(chatKey));
  const refused = async (task: Promise<unknown>) => task.then(() => false, () => true);
  expect(await refused(unwrapChatKey(account, VAULT, wrapped))).toBe(true);
  expect(await refused(unwrapChatKey(await holdKey(raw, { vault: OTHER, version: 1 }), OTHER, wrapped))).toBe(true);
  expect(await refused(unwrapChatKey(await holdKey(raw, { vault: VAULT, version: 2 }), OTHER, wrapped))).toBe(true);
});

test("a recovery code opens the account key, however it was written down", async () => {
  const code = newRecoveryCode();
  expect(code).toMatch(/^([0-9A-HJKMNP-TV-Z]{5}-){4}[0-9A-HJKMNP-TV-Z]{6}$/);
  const raw = newAccountKey();
  const wrap = await wrapWithCode(code, VAULT, raw);
  const typed = readRecoveryCode(` ${code.toLowerCase().replaceAll("-", " ").replaceAll("0", "o").replaceAll("1", "l")} `)!;
  expect(toBase64((await openWithCode(typed, VAULT, [wrap]))!)).toBe(toBase64(raw));
});

test("a recovery code opens nothing with a typo, or in a vault its wrap was copied to", async () => {
  const code = newRecoveryCode();
  const wrap = await wrapWithCode(code, VAULT, newAccountKey());
  const typo = `${code[0] === "7" ? "8" : "7"}${code.slice(1)}`;
  expect(await openWithCode(readRecoveryCode(typo)!, VAULT, [wrap])).toBe(undefined);
  expect(await openWithCode(readRecoveryCode(code)!, OTHER, [wrap])).toBe(undefined);
  expect(await openWithCode(readRecoveryCode(code)!, VAULT, [{ ...wrap, wrapped: "not JSON" }])).toBe(undefined);
  expect(readRecoveryCode(code.slice(1))).toBe(undefined);
  expect(readRecoveryCode(`${code.slice(0, -1)}U`)).toBe(undefined);
  // Only the length and the letters are told apart. The last letter of a code is never a Z.
  const never = `${code.slice(0, -1)}Z`;
  expect([readRecoveryCode(never), ...[code, `${code}\n`, typo, never, code.slice(1), `${code.slice(0, -1)}U`].map(hasCodeForm)]).toEqual([undefined, true, true, true, true, false, false]);
});
