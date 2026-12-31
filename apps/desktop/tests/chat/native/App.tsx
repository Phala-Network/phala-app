// The chat's own pages on the native module, as in the desktop and phone apps. Only
// the account and the key store are the test's, and a button that looks for keys in what was sent.
import { ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases } from "chat-host";
import { signal, Text } from "nsh";
import { Chat } from "./src/nsh/chat/Chat";
import { nativeVaultDevice, type SealedValues } from "./src/nsh/chat/device-native";
import { nativePlatform, nativeReleases } from "./src/nsh/chat/service/platform-native";
import { start } from "./src/nsh/chat/app/start";
import { problemsSoFar, recorded } from "./Sent";
import service from "./service.json";

const host = recorded({ ChatChannel, ChatCopies, ChatCopy, ChatReceipts, ChatRecords, ChatReleases });
const kept = new Map<string, Map<string, string>>();
const files: SealedValues = {
  open: async (account) => ({ state: "ready", items: [...kept.get(account) ?? []] }),
  set: async (account, key, data) => void kept.set(account, (kept.get(account) ?? new Map()).set(key, data)),
  remove: async (account, key) => kept.get(account)?.delete(key),
  clear: async (account) => kept.delete(account),
};
const account = { id: "phala-test", provider: "phala" as const, name: "Test", payers: [{ id: "test", workspace: "Test" }], paying: "test" };
const refuse = async () => { throw new Error("Not in this test."); };

const found = signal("Look for keys");
await start((appearance) => (<>
  <Text role="button" class="absolute top-0 z-50" onPress={() => found.set(problemsSoFar().join("\n") || "No key left")}>{found()}</Text>
  <Chat appearance={appearance} setup={{
    addresses: service.addresses, platform: nativePlatform(host, nativeReleases(host, service.releases)), device: nativeVaultDevice(files, host), host: {},
    accounts: { restore: async () => account, signIn: refuse, signOut: async () => [], openBilling: refuse, openKeys: refuse },
  }} />
</>));
