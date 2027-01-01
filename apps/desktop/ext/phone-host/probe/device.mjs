// One phone for the tests, the same for both systems: an Android emulator
// through adb, or a booted iPhone simulator through simctl and AXe.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const run = (command, args, options) =>
  execFileSync(command, args, { encoding: "utf8", timeout: 90_000, maxBuffer: 1 << 28, ...options });

/** Calls `onLine` for each line a command prints. */
function follow(command, args, onLine) {
  const child = spawn(command, args, { stdio: ["ignore", "pipe", "inherit"] });
  let rest = "";
  child.stdout.setEncoding("utf8").on("data", (text) => {
    const lines = (rest + text).split("\n");
    rest = lines.pop();
    lines.forEach(onLine);
  });
  return child;
}

function android(app) {
  const adb = (...args) => run("adb", args);
  const shell = (command) => adb("shell", command);
  const focus = () => shell("dumpsys window | grep mCurrentFocus || true");
  return {
    name: "android", app, shell,
    async prepare(ports = []) {
      // Restarts adb on the device, which ends whatever used it. A device that
      // has just started may refuse it.
      await until(() => { try { return adb("root") || "done"; } catch { return undefined; } }, "adb has no root");
      adb("wait-for-device");
      // On a slow machine the system reports its own apps, over the one that is tested.
      shell("settings put global hide_error_dialogs 1");
      // The shared storage comes later than the rest of the system.
      await until(() => { try { return shell("mkdir -p /sdcard/Download /sdcard/Pictures && echo ready"); } catch { return undefined; } }, "no shared storage");
      for (const port of ports) adb("reverse", `tcp:${port}`, `tcp:${port}`);
    },
    log: (onLine) => follow("adb", ["logcat", "-T", "1", "-v", "raw", "-s", "nsh"], onLine),
    logged: (pattern) => adb("logcat", "-d", "-b", "all").split("\n").filter((line) => pattern.test(line)),
    /** Each crash and each freeze of the app that the system noted. */
    crashes: () => adb("logcat", "-d", "-b", "events", "-s", "am_crash", "am_anr").split("\n").filter((line) => line.includes(app)),
    crash: () => adb("logcat", "-d", "-b", "crash,main", "-t", "150", "*:W"),
    install: (file) => adb("install", "-r", file),
    uninstall: () => adb("uninstall", app),
    launch: () => shell(`monkey -p ${app} -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1`),
    kill: () => shell(`am force-stop ${app}`),
    background: () => shell("input keyevent KEYCODE_HOME"),
    appSwitcher: () => shell("input keyevent KEYCODE_APP_SWITCH"),
    setUpLock: () => shell("locksettings set-pin 1234"),
    removeLock: () => shell("locksettings clear --old 1234"),
    async authenticate() {
      shell("input text 1234");
      shell("input keyevent KEYCODE_ENTER");
    },
    async refuse() {
      await until(() => focus().includes("BiometricPrompt"), "the phone does not ask");
      // The first may close only the keyboard. One too many would leave the app.
      await until(async () => {
        shell("input keyevent KEYCODE_BACK");
        return until(() => !focus().includes("BiometricPrompt"), "", 5).catch(() => false);
      }, "the lock's screen stays");
    },
    /** Shows the notifications that came. */
    async openNotification(text) {
      shell("cmd statusbar expand-notifications");
      await this.press(text);
    },
    addPhoto(file) {
      adb("push", file, "/sdcard/Pictures/sample.png");
      shell("content call --uri content://media --method scan_volume --arg external_primary");
    },
    /** Pictures in the system's photo picker. */
    async choosePhoto(shot) {
      await this.see(/^Photo taken/);
      await shot();
      await this.press(/^Photo taken/);
      await this.press(/^(Add|Done|Add \(1\))$/);
    },
    addFile(file) {
      adb("push", file, "/sdcard/Download/");
      shell("content call --uri content://media --method scan_volume --arg external_primary");
    },
    /** The system's answer that lets the app use the microphone. */
    allow: "While using the app",
    /** Takes a photo in the system's camera app, and keeps it. */
    async takePhoto() {
      const button = (id) => this.nodes().find((node) => node.id.endsWith(`:id/${id}`));
      const tap = ({ x, y, width, height }) => this.tapAt(x + width / 2, y + height / 2);
      const shutter = await until(() => {
        // The camera app has questions of its own when it first starts.
        const question = this.find(/^(While using the app|Allow|Next|OK|Got it)$/i);
        if (question) tap(question);
        return button("shutter_button");
      }, () => `no camera in ${JSON.stringify(this.nodes().map(({ id, label }) => id || label).filter(Boolean))}`, 60);
      await sleep(3000);
      tap(shutter);
      tap(await until(() => button("done_button"), "no photo"));
    },
    /** Chooses a file in the system's file picker. */
    chooseFile(name) { return this.press(name); },
    exports: () => shell(`cd /data/data/${app}/cache && find . -path '*/exports/*' -type f 2>/dev/null || true`).split("\n").filter(Boolean),
    /** The app's files that have this text. */
    readable: (text) => shell(`grep -rl '${text}' /data/data/${app} || true`).split("\n").filter(Boolean),
    nodes() {
      const dump = () => shell("uiautomator dump /data/local/tmp/screen.xml > /dev/null && cat /data/local/tmp/screen.xml");
      let tree;
      try {
        tree = dump();
      } catch (error) {
        // An app that is just starting has no window to read yet.
        if (error.message.includes("null root node")) return [];
        // The emulator may end the tool itself, as seen when the app's first web view starts.
        if (!/^Killed/m.test(error.message)) throw error;
        console.log("  uiautomator was killed, and is asked once more");
        tree = dump();
      }
      const value = (node, name) => new RegExp(` ${name}="([^"]*)"`).exec(node)?.[1] ?? "";
      return [...tree.matchAll(/<node [^>]*>/g)].map(([node]) => {
        const [left, top, right, bottom] = value(node, "bounds").match(/-?\d+/g).map(Number);
        return { label: value(node, "content-desc") || value(node, "text"), value: value(node, "text"), id: value(node, "resource-id"), x: left, y: top, width: right - left, height: bottom - top };
      });
    },
    tapAt: (x, y) => shell(`input tap ${Math.round(x)} ${Math.round(y)}`),
    tapTwiceAt: (x, y) => shell(`input tap ${Math.round(x)} ${Math.round(y)}; input tap ${Math.round(x)} ${Math.round(y)}`),
    holdAt: (x, y) => shell(`input swipe ${Math.round(x)} ${Math.round(y)} ${Math.round(x)} ${Math.round(y)} 1200`),
    drag: (x, from, to) => shell(`input swipe ${[x, from, x, to].map(Math.round).join(" ")} 500`),
    type: (text) => shell(`input text '${text.replaceAll(" ", "%s")}'`),
    back: () => shell("input keyevent KEYCODE_BACK"),
    screenshot: (file) => run("sh", ["-c", 'adb exec-out screencap -p > "$1"', "sh", file]),
    dark: (on) => shell(`cmd uimode night ${on ? "yes" : "no"}`),
    largeText: (on) => shell(`settings put system font_scale ${on ? 1.8 : 1.0}`),
    landscape: (on) => shell(`settings put system accelerometer_rotation 0; settings put system user_rotation ${on ? 1 : 0}`),
    /** The top of the keyboard, while it shows. */
    keyboardTop() {
      const frame = /type=ime[^\n]*frame=\[\d+,(\d+)\]\[\d+,(\d+)\][^\n]*visible=true/.exec(shell("dumpsys window | grep 'type=ime' || true"));
      return frame && Number(frame[2]) > Number(frame[1]) ? Number(frame[1]) : undefined;
    },
    sharing: () => /Chooser|Resolver/.test(focus()),
    /** Another app shares this text to the app. */
    shareText: (text) => shell(`am start -a android.intent.action.SEND -t text/plain -p ${app} --es android.intent.extra.TEXT '${text}'`),
    /** The system's file app shares all it has, `one` among them, to the app called `name`. */
    async shareFiles(one, name) {
      shell("am start -a android.intent.action.VIEW_DOWNLOADS");
      await this.hold(one);
      await this.press("More options");
      await this.press("Select all");
      await this.press("Share");
      await this.press(name);
    },
    /** What the system copied for the app. */
    shared: () => shell(`cd /data/data/${app}/cache && find . -path '*/nsh-shared-files/*' -type f`).split("\n").filter(Boolean),
    /** A copy that the system made a moment ago, for a run that ended before it read it. */
    leaveShared() {
      const copies = `/data/data/${app}/cache/nsh-shared-files`;
      shell(`mkdir -p ${copies}/left && echo private > ${copies}/left/note.txt && chown -R $(stat -c %u:%g ${path.dirname(copies)}) ${copies} && chcon -R $(stat -c %C ${path.dirname(copies)}) ${copies}`);
    },
    closeShare: () => shell("input keyevent KEYCODE_BACK"),
    /** Shares with the first app of the sheet. */
    async share() {
      const apps = this.nodes().filter((node) => node.id.endsWith(":id/text1"));
      console.log(`  offered to: ${apps.map(({ label }) => label).join(", ")}`);
      const [{ x, y, width, height }] = apps;
      this.tapAt(x + width / 2, y + height / 2);
    },
  };
}

function ios(app) {
  const simctl = (...args) => run("xcrun", ["simctl", ...args]);
  const { udid } = Object.values(JSON.parse(simctl("list", "devices", "booted", "-j")).devices).flat()[0];
  const axe = (...args) => run("axe", [...args, "--udid", udid]);
  const logs = (action, ...args) => ["simctl", "spawn", udid, "log", action, "--style", "ndjson", ...args];
  const message = (line) => line.startsWith("{") ? JSON.parse(line).eventMessage ?? "" : "";
  const started = new Date();
  /**
   * Touches what has this label in one of these columns of the screen, or only
   * waits for it. The system's pickers and sheets run in processes of their own,
   * which the tree of the app in front leaves out: they answer only at a point.
   */
  async function reach(label, columns, { from = 0.1, to = 0.96, step = 36, touch = true, seconds = 90 } = {}) {
    const { width, height } = JSON.parse(axe("describe-ui"))[0].frame;
    const seen = new Set();
    return until(() => {
      for (let y = height * from; y <= height * to; y += step) {
        for (const x of columns.map((column) => width * column)) {
          let found;
          // There may be nothing at that point.
          try {
            const [node] = [JSON.parse(axe("describe-ui", "--point", `${Math.round(x)},${Math.round(y)}`))].flat();
            found = node?.AXLabel || node?.AXValue || "";
          } catch (error) { found = error.message; }
          seen.add(found);
          if (!label.test(found)) continue;
          if (touch) axe("tap", "-x", String(Math.round(x)), "-y", String(Math.round(y)));
          return found;
        }
      }
    }, () => `${label} at a point, among ${JSON.stringify([...seen])}`, seconds);
  }
  /** The middle of the app's lime icon in a share sheet, which tells nothing of its apps, even at a point. */
  function ownIcon() {
    const folder = mkdtempSync(path.join(tmpdir(), "screen-")), picture = path.join(folder, "screen.png"), plain = path.join(folder, "screen.bmp");
    simctl("io", udid, "screenshot", picture);
    run("sips", ["-s", "format", "bmp", picture, "--out", plain]);
    const bmp = readFileSync(plain);
    rmSync(folder, { recursive: true });
    const start = bmp.readUInt32LE(10), width = bmp.readInt32LE(18), rows = bmp.readInt32LE(22), height = Math.abs(rows), bytes = bmp.readUInt16LE(28) / 8;
    const stride = Math.ceil(width * bytes / 4) * 4;
    let count = 0, left = 0, top = 0;
    for (let y = Math.round(height * 0.4); y < height; y += 4) {
      for (let x = 0; x < width; x += 4) {
        const at = start + (rows > 0 ? height - 1 - y : y) * stride + x * bytes;
        if (bmp[at] < 110 && bmp[at + 1] > 240 && bmp[at + 2] > 180) { count++; left += x; top += y; }
      }
    }
    const { width: points } = JSON.parse(axe("describe-ui"))[0].frame;
    return count > 200 ? { x: left / count * points / width, y: top / count * points / width } : undefined;
  }
  /** The folder of an app group. */
  const groupFolder = (name) => {
    const groups = path.join(homedir(), "Library/Developer/CoreSimulator/Devices", udid, "data/Containers/Shared/AppGroup");
    return path.join(groups, readdirSync(groups).find((group) =>
      run("plutil", ["-extract", "MCMMetadataIdentifier", "raw", path.join(groups, group, ".com.apple.mobile_container_manager.metadata.plist")]).trim() === name));
  };
  return {
    name: "ios", app,
    async prepare() {},
    log: (onLine) => follow("xcrun", logs("stream", "--level", "info", "--predicate", `subsystem == "${app}"`), (line) => {
      const text = message(line);
      if (text) onLine(text);
    }),
    /** `own` leaves out the system's parts, which note the names of the files they are given. */
    logged(pattern, own = false) {
      const minutes = Math.ceil((Date.now() - started) / 60_000) + 1;
      return run("xcrun", logs("show", "--info", "--debug", "--last", `${minutes}m`, "--predicate", 'eventMessage CONTAINS "private"'), { timeout: 240_000 })
        .split("\n").filter((line) => !own || !/"subsystem":"com\.apple\./.test(line)).map(message).filter((line) => pattern.test(line));
    },
    /** Each crash of the app that the Mac noted. */
    crashes() {
      const reports = path.join(homedir(), "Library/Logs/DiagnosticReports");
      return existsSync(reports) ? readdirSync(reports).map((file) => path.join(reports, file))
        .filter((file) => file.endsWith(".ips") && statSync(file).mtime > started && readFileSync(file, "utf8").includes(app)) : [];
    },
    crash: () => run("xcrun", ["simctl", "spawn", udid, "log", "show", "--last", "2m", "--style", "compact", "--predicate", `processImagePath CONTAINS "${app}" OR subsystem == "${app}" OR eventMessage CONTAINS "${app}"`]).split("\n").slice(-150).join("\n"),
    install: (file) => simctl("install", udid, file),
    uninstall: () => simctl("uninstall", udid, app),
    launch: () => simctl("launch", udid, app),
    kill() {
      try { simctl("terminate", udid, app); } catch { /* It was not running. */ }
    },
    background: () => simctl("launch", udid, "com.apple.Preferences"),
    // Together: two calls are too far apart for a double press.
    appSwitcher: () => axe("batch", "--step", "button home", "--step", "button home"),
    setUpLock() {
      simctl("spawn", udid, "notifyutil", "-s", "com.apple.BiometricKit.enrollmentChanged", "1");
      simctl("spawn", udid, "notifyutil", "-p", "com.apple.BiometricKit.enrollmentChanged");
    },
    removeLock: () => simctl("spawn", udid, "notifyutil", "-s", "com.apple.BiometricKit.enrollmentChanged", "0"),
    authenticate: async () => simctl("spawn", udid, "notifyutil", "-p", "com.apple.BiometricKit_Sim.pearl.match"),
    /** The simulator does not tell of the sheet after a wrong face. Leaving the app ends the question too. */
    async refuse() {
      this.background();
      await sleep(2000);
      this.launch();
      await sleep(1000);
    },
    /** The banner shows by itself, for a few seconds. */
    openNotification: (text) => reach(text, [0.5], { from: 0.07, to: 0.16, step: 20, seconds: 30 }),
    /** The first use of the simulator's photo library can hang. */
    addPhoto: (file) => until(() => { try { simctl("addmedia", udid, file); return true; } catch { return false; } }, "no photo library", 300),
    /** By their places: the picker tells nothing of its photos, even at a point. */
    async choosePhoto(shot) {
      await sleep(5000);
      await shot();
      const { width, height } = this.nodes()[0];
      this.tapAt(width * 0.17, height * 0.48);
      await sleep(1500);
      this.tapAt(width * 0.9, height * 0.17);
    },
    allow: "Allow",
    /** Into the storage that the file picker calls On My iPhone. */
    addFile(file) {
      const folder = path.join(groupFolder("group.com.apple.FileProvider.LocalStorage"), "File Provider Storage");
      mkdirSync(folder, { recursive: true });
      copyFileSync(file, path.join(folder, path.basename(file)));
    },
    async chooseFile(name) {
      const file = `${path.parse(name).name}\\b`, columns = [0.175, 0.3, 0.5], area = { from: 0.2, to: 0.45, step: 14 };
      await reach(/^Browse$/, [0.71], { from: 0.92 });
      await sleep(1000);
      if (await reach(new RegExp(`^(${file}|On My iPhone)`), columns, area) === "On My iPhone") {
        await sleep(1000);
        await reach(new RegExp(`^${file}`), columns, area);
      }
      await sleep(2000);
      if (!this.find(`Remove ${name}`)) await reach(/^Open$/, [0.7, 0.9], { to: 0.25 });
    },
    exports() {
      const caches = path.join(simctl("get_app_container", udid, app, "data").trim(), "Library/Caches");
      return existsSync(caches) ? readdirSync(caches, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.parentPath.includes("/exports/"))
        .map((entry) => path.join(entry.parentPath, entry.name)) : [];
    },
    readable: (text) => run("sh", ["-c", 'grep -rl "$1" "$2" || true', "sh", text, simctl("get_app_container", udid, app, "data").trim()]).split("\n").filter(Boolean),
    /** Whether backups leave out the folder of this name. */
    excluded: (name) => run("sh", ["-c", 'find "$2/Library" -type d -name "$1" -exec xattr {} +', "sh", name, simctl("get_app_container", udid, app, "data").trim()]).includes("com_apple_backup_excludeItem"),
    nodes() {
      const nodes = [];
      const visit = (node) => {
        const { x, y, width, height } = node.frame ?? { x: 0, y: 0, width: 0, height: 0 };
        nodes.push({ label: node.AXLabel || node.AXValue || "", value: String(node.AXValue ?? ""), id: node.AXUniqueId ?? "", x, y, width, height });
        node.children?.forEach(visit);
      };
      try {
        [JSON.parse(axe("describe-ui"))].flat().forEach(visit);
      } catch (error) {
        // While an app starts there is no screen to tell of.
        if (!String(error.stderr).includes("No translation object")) throw error;
      }
      return nodes;
    },
    tapAt: (x, y) => axe("tap", "-x", String(Math.round(x)), "-y", String(Math.round(y))),
    /** In one call: a call for each takes longer than a side menu needs to go. */
    tapTwiceAt(x, y) {
      const step = `tap -x ${Math.round(x)} -y ${Math.round(y)}`;
      axe("batch", "--step", step, "--step", step);
    },
    holdAt: (x, y) => axe("touch", "-x", String(Math.round(x)), "-y", String(Math.round(y)), "--down", "--up", "--delay", "1.2"),
    drag: (x, from, to) => axe("swipe", "--start-x", String(Math.round(x)), "--start-y", String(Math.round(from)), "--end-x", String(Math.round(x)), "--end-y", String(Math.round(to)), "--duration", "0.5"),
    type: (text) => axe("type", text),
    /** The system's question before the window for signing in, which belongs to no app. */
    allowSignIn: () => reach(/^Continue$/, [0.7, 0.5, 0.3], { from: 0.4, to: 0.75, step: 20, seconds: 40 }),
    /** What the app copied. */
    pasted: () => simctl("pbpaste", udid),
    /** On the keys of the screen: those of a Mac's keyboard put them away for good. */
    tapKeys(text) {
      const nodes = this.nodes(), named = (name) => nodes.findLast(({ label }) => label.toLowerCase() === name);
      axe("batch", ...[...text].flatMap((letter) => {
        const { x, y, width, height } = named(letter);
        return ["--step", `tap -x ${Math.round(x + width / 2)} -y ${Math.round(y + height / 2)}`, "--step", "sleep 0.2"];
      }));
    },
    back: () => axe("gesture", "swipe-from-left-edge"),
    screenshot: (file) => simctl("io", udid, "screenshot", file),
    dark: (on) => simctl("ui", udid, "appearance", on ? "dark" : "light"),
    largeText: (on) => simctl("ui", udid, "content_size", on ? "accessibility-large" : "large"),
    landscape: (on) => run("axe-rotate", ["rotate", on ? "left" : "right", "--udid", udid]),
    keyboardTop() {
      const [screen, ...nodes] = this.nodes();
      const turned = screen.width > screen.height;
      // On its side the phone still tells the places of the keys as if it were upright. A hidden keyboard is below the screen.
      const tops = nodes.filter(({ label }) => /^([qQ]|Typing Predictions)$/.test(label))
        .map(({ x, y, width, height }) => turned ? { top: x, end: x + width } : { top: y, end: y + height })
        .filter(({ end }) => end <= screen.height);
      return tops.length ? Math.min(...tops.map(({ top }) => top)) : undefined;
    },
    sharing: () => reach(/^(Copy|Save to Files)$/i, [0.17, 0.5], { from: 0.4, touch: false }),
    /** Chooses an app in the share sheet, which may show it only behind "More". */
    async shareTo(name) {
      const { x, y } = await until(ownIcon, `no ${name} in the share sheet`);
      this.tapAt(x, y);
      await reach(/^Ready in Phala$/, [0.5], { touch: false });
    },
    /** Closes what the share extension says at the end. */
    endShare: () => reach(/^OK$/, [0.5, 0.9]),
    openPage: (url) => simctl("openurl", udid, url),
    /** Safari has its share button in the page's menu, or beside it. */
    async sharePage(shot) {
      await this.see(/^(Share|More)$/, 60);
      // The page is still loading, and Safari shows a tip about the menu at its first use, which takes a touch.
      await sleep(5000);
      if (this.find("Close")) await this.press("Close");
      const { label } = await this.see(/^(Share|More)$/);
      await this.press(label);
      await shot("page-menu");
      if (label === "More") await reach(/^Share\b/, [0.5, 0.65, 0.8], { from: 0.3, step: 22 });
    },
    /** What the share extension left for the app, and how much of it has `text`. */
    sharedSealed(text) {
      const folder = path.join(groupFolder("group.com.phala.app"), "Shared");
      const items = readdirSync(folder).filter((file) => file !== "key").map((file) => readFileSync(path.join(folder, file)));
      return { items: items.length, readable: items.filter((item) => item.includes(text)).length };
    },
    async closeShare() {
      const close = this.nodes().find(({ label }) => /^(Close|Done)$/.test(label));
      if (close) return this.tapAt(close.x + close.width / 2, close.y + close.height / 2);
      const { width, height } = this.nodes()[0];
      this.tapAt(width / 2, height * 0.08);
    },
    /** Copies the file, which needs no other app. */
    async share() {
      await reach(/^Copy$/i, [0.17, 0.5], { from: 0.4 });
    },
  };
}

const { id } = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../../phone/nsh.json"), "utf8"));

/** `build` is "test" for the app or "probe": each has an id of its own beside the real app. */
export function device(platform, build) {
  const phone = { android, ios }[platform](`${id}.${build}`);
  /** By the label or, as `{ id }`, by the `testID`. */
  const matches = (label) => typeof label === "string" ? (node) => node.label === label
    : label.id ? (node) => node.id === label.id : (node) => label.test(node.label);
  const visible = ({ width, height }) => width > 0 && height > 0;
  let known = 0;
  return Object.assign(phone, {
    find: (label) => phone.nodes().filter(visible).find(matches(label)),
    see: (label, seconds) => until(() => phone.find(label),
      () => `${label.id ?? label} in ${JSON.stringify(phone.nodes().map((node) => node.label).filter(Boolean))}`, seconds),
    async press(label, seconds) {
      const { x, y, width, height } = await phone.see(label, seconds);
      phone.tapAt(x + width / 2, y + height / 2);
      await sleep(400);
    },
    async pressTwice(label) {
      const { x, y, width, height } = await phone.see(label);
      phone.tapTwiceAt(x + width / 2, y + height / 2);
    },
    /** Fails if the app crashed or froze since the last call. The system's own dialog for it is hidden. */
    assertHealthy() {
      const all = phone.crashes(), fresh = all.slice(known);
      known = all.length;
      if (fresh.length) throw new Error(`the app crashed or froze: ${fresh.join("; ")}`);
    },
    /** Moves the page up by a fifth of the screen. */
    async scroll() {
      const { width, height } = phone.nodes()[0];
      phone.drag(width / 2, height * 0.75, height * 0.55);
      await sleep(1000);
    },
    async hold(label) {
      const { x, y, width, height } = await phone.see(label);
      phone.holdAt(x + width / 2, y + height / 2);
      await sleep(800);
    },
  });
}

/** Asks until `find` answers. `what` names it in the error. */
export async function until(find, what, seconds = 30) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(200)) {
    const found = await find();
    if (found) return found;
  }
  throw new Error(`timed out: ${typeof what === "function" ? what() : what}`);
}
