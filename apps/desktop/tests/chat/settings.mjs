// Writes what the apps are built with, from the settings that `chat-stand-in` made:
// node tests/chat/settings.mjs .nsh/run
//   hardware.json  the stand-in for Intel
//   service.json   the service, with its releases named one by one
//   web.json       the service, with a signed list of releases
//   share.json     the page that shows shared chats
//   list           that list, and newer ones without the running release: `withdrawn` has another
//                  one of the service, and `none` has none
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { signedList } from "./signed-list.mjs";

const folder = process.argv[2];
const { service, hardware } = JSON.parse(await readFile(path.join(folder, "settings.json"), "utf8"));
const write = (name, value) => writeFile(path.join(folder, name), JSON.stringify(value));
await write("hardware.json", hardware);
await write("service.json", service);
await write("share.json", { services: [service.address], report: "reports@example.com" });

const { files, root, publish } = signedList();
const entries = (prefix, releases) => Object.fromEntries(releases.map((release) => [`${prefix}-${release.release}.json`, release]));
const gateways = entries("gateway", service.releases.gateway);
const [running] = service.releases.service;
await rm(path.join(folder, "list"), { recursive: true, force: true });
const save = async (to) => {
  for (const [name, content] of files) {
    const file = path.join(folder, "list", to, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
};
publish(1, { ...gateways, ...entries("chat", service.releases.service) });
await save(".");
publish(2, { ...gateways, "chat-other.json": { ...running, release: "other", app: { ...running.app, compose_hash: "00".repeat(32) } } });
await save("withdrawn");
publish(3, gateways);
await save("none");
await write("web.json", { ...service, releases: { url: "http://localhost:8123/list", root: JSON.parse(root(1)) } });
