"""Temporary: drives the packaged chat pilot on an Android emulator with adb.

Types by tapping the keys of the real on-screen keyboard, so words are composed
as a user composes them, and reads frame times from the system.
"""
import re
import subprocess
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

PILOT = "org.dstack.phala_chat_pilot"
PROBE = "org.dstack.phala_chat_ime"
OUT = Path(sys.argv[1])
OUT.mkdir(parents=True, exist_ok=True)


def adb(*args, check=True):
    done = subprocess.run(["adb", *args], capture_output=True, timeout=90)
    if check and done.returncode:
        raise RuntimeError(f"adb {args}: {done.stderr.decode()}")
    return done.stdout


def shell(command, check=True):
    return adb("shell", command, check=check).decode(errors="replace")


def shot(name):
    (OUT / f"{name}.png").write_bytes(adb("exec-out", "screencap", "-p"))


def nodes():
    """Every visible node of every window, the keyboard's too."""
    for _ in range(4):
        shell("rm -f /sdcard/w.xml; uiautomator dump --windows /sdcard/w.xml", check=False)
        xml = shell("cat /sdcard/w.xml", check=False)
        if xml.startswith("<?xml"):
            break
        time.sleep(1)
    else:
        raise RuntimeError("no view tree")
    (OUT / "last-tree.xml").write_text(xml)
    found = []
    for node in ET.fromstring(xml).iter("node"):
        box = [int(n) for n in re.findall(r"-?\d+", node.get("bounds", ""))]
        if len(box) == 4 and box[2] > box[0] and box[3] > box[1]:
            found.append((node.get("package"), node.get("text") or "", node.get("content-desc") or "", box))
    return found


def find(pattern, tries=8, last=False):
    for _ in range(tries):
        hits = [n for n in nodes() if re.search(pattern, n[1]) or re.search(pattern, n[2])]
        if hits:
            return hits[-1 if last else 0]
        time.sleep(1)
    shot("not-found")
    raise RuntimeError(f"nothing matches {pattern}")


def tap(pattern, **options):
    x1, y1, x2, y2 = find(pattern, **options)[3]
    shell(f"input tap {(x1 + x2) // 2} {(y1 + y2) // 2}")


def keyboard():
    """The middle of each key, from the keyboard's own accessibility labels."""
    keys = {}
    for package, text, label, box in nodes():
        if "inputmethod" in (package or ""):
            name = (label or text).lower()
            if len(name) == 1 or name == "space":
                keys[name] = ((box[0] + box[2]) // 2, (box[1] + box[3]) // 2)
    print("keys", len(keys), "".join(sorted(k for k in keys if len(k) == 1)))
    return keys


def type_words(text):
    keys = keyboard()
    for letter in text:
        x, y = keys["space" if letter == " " else letter]
        shell(f"input tap {x} {y}")
        time.sleep(0.12)
    time.sleep(0.6)


def composing():
    state = shell("dumpsys input_method", check=False)
    return re.findall(r"(?:mCurId|mCurrentInputMethodId|composing\w*|candidatesStart|candidatesEnd)\s*=\s*\S+", state)[:8]


def start(package):
    activity = shell(f"cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER {package}").split()[-1]
    shell(f"am force-stop {package}")
    return shell(f"am start -W -n {activity}")


def frames(name, step):
    shell(f"dumpsys gfxinfo {PILOT} reset")
    step()
    text = shell(f"dumpsys gfxinfo {PILOT}")
    (OUT / f"gfxinfo-{name}.txt").write_text(text)
    wanted = ("Total frames", "Janky frames:", "50th percentile", "90th percentile", "95th percentile", "99th percentile")
    print("measure frames", name, [line.strip() for line in text.splitlines() if line.strip().startswith(wanted)][:6])


def step(name, action):
    print("==", name, flush=True)
    try:
        action()
    except Exception as error:  # Each step reports on its own.
        print("FAILED", name, repr(error))
        shot(f"failed-{name}")


def middle(pattern):
    x1, y1, x2, y2 = find(pattern)[3]
    return (x1 + x2) // 2, (y1 + y2) // 2


def probe():
    start(PROBE)
    # A focused rich field keeps redrawing, so its tree is read before and after.
    names = ("Rich field", "Send rich", "Input field", "Send input")
    at = {name: middle(f"^{name}$") for name in names if name.startswith("Send")}
    # The fields are 60 dp above their buttons; their labels are not in the tree.
    dp = int(shell("wm density").split()[-1]) / 160
    at |= {names[i]: (at[names[i + 1]][0], int(at[names[i + 1]][1] - 60 * dp)) for i in (0, 2)}
    shell("input tap {} {}".format(*at["Input field"]))
    time.sleep(2)
    keys = keyboard()
    for field, send in (names[:2], names[2:]):
        shell("input tap {} {}".format(*at[field]))
        time.sleep(1.5)
        for letter in "tesla price now":
            shell("input tap {} {}".format(*keys["space" if letter == " " else letter]))
            time.sleep(0.12)
        time.sleep(0.6)
        shot(f"ime-{field.split()[0].lower()}-typed")
        shell("input tap {} {}".format(*at[send]))
        time.sleep(1)
        shot(f"ime-{field.split()[0].lower()}-sent")
    print("RESULT", [n[1] for n in nodes() if re.search(" sent | holds ", n[1])])


def composer():
    for run in range(3):
        print("cold start", re.findall(r"TotalTime: \d+|LaunchState: \w+", start(PILOT)))
        find("^Encrypted\\. About this conversation")
    shot("pilot-new-chat")
    tap("^Message$")
    time.sleep(2)
    type_words("tesla price now")
    shot("pilot-typed")
    tap("^Send$")
    time.sleep(5)
    shot("pilot-sent")
    print("RESULT composer", [n[1] or n[2] for n in nodes() if re.search("(?i)tesla|^Message$|now$", n[1] + n[2])])


def stream():
    start(PILOT)
    find("^Encrypted\\. About this conversation")
    tap("^Write a long reply$")
    time.sleep(3)
    frames("stream", lambda: time.sleep(20))
    shot("pilot-streaming")
    print("measure memory", re.findall(r"TOTAL PSS:\s+\d+", shell(f"dumpsys meminfo {PILOT}")))


def scroll():
    start(PILOT)
    find("^Encrypted\\. About this conversation")
    tap("^Conversations$")
    tap("^200 messages$")
    time.sleep(2)

    def flings():
        for n in range(16):
            down = n < 12
            shell(f"input swipe 500 {700 if down else 1500} 500 {1500 if down else 700} 120")
            if n in (3, 7):
                shot(f"pilot-fling-{n}")
            time.sleep(0.5)
    frames("fling-200", flings)
    shot("pilot-200")
    print("measure memory", re.findall(r"TOTAL PSS:\s+\d+", shell(f"dumpsys meminfo {PILOT}")))


shell("settings put secure show_ime_with_hard_keyboard 1")
print("device", shell("getprop ro.build.version.release").strip(), shell("wm size").strip(), shell("wm density").strip())
print("installed", [line for line in shell("pm list packages").split() if "dstack" in line])
print("keyboard", shell("settings get secure default_input_method").strip())
for name, action in (("probe", probe),):
    step(name, action)
