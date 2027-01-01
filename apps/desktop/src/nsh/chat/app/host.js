// The page around the web app. The app runs in a frame without an address of its
// own, and knows its files by `asset:/` addresses, which only NSH resolves.
export const createHost = (player) => {
  const microphone = createMicrophone(player);
  const voices = createVoices(player);
  const push = createPush();
  keepFieldInView();
  return {
    call(name, value) {
      if (name === "asset.url" && typeof value === "string" && value.startsWith("asset:/")) return new URL(player.asset(value), location.href).href;
      if (name === "page.address") return location.href;
      if (name === "page.reload") return location.reload();
      if (name === "page.go" && typeof value === "string" && /^https?:/.test(value)) return location.assign(value);
      // Takes a sign-in's code out of the address and the history.
      if (name === "page.dropQuery") return history.replaceState(null, "", location.pathname + location.hash);
      if (name === "page.canShare") return Boolean(navigator.share);
      // Whoever closes the menu has changed their mind.
      if (name === "page.share" && typeof value === "string") return navigator.share({ url: value }).catch((error) => { if (error.name !== "AbortError") throw error; });
      if (name === "preview.canRun" && typeof value === "string") return canRun(value);
      if (name === "microphone.start") return microphone.start();
      if (name === "microphone.stop") return microphone.stop();
      if (name === "microphone.cancel") return microphone.cancel();
      if (name === "voices.languages") return voices.languages();
      if (name === "voices.speed") return voices.setSpeed(value);
      if (name === "voices.speak") return voices.speak(value);
      if (name === "voices.stop") return voices.stop();
      if (name === "push.offered") return push.offered();
      if (name === "push.start") return push.start(value);
      if (name === "push.current") return push.current(value);
      if (name === "push.end") return push.end();
      throw new Error(`No host function ${name}`);
    },
    // Starts the mail program, and the page stays. The browser opens the rest in a new tab.
    openUrl(url) {
      if (!/^mailto:/i.test(url)) return false;
      location.assign(url);
      return true;
    },
  };
};

/**
 * The app lays itself out above a keyboard. A phone's browser also moves the page to where the
 * field was before that, and leaves it there: the head of a sheet is out of sight then. So the
 * page goes back, and the field scrolls into the room that is left. React Aria does so for
 * Safari in `usePreventScroll`.
 */
function keepFieldInView() {
  const view = window.visualViewport;
  if (!view) return;
  let settled;
  let touched = false;
  /** Something changed while a finger was moving the page. */
  let waits = false;
  /** Where the page stands after this moved it. */
  let left = 0;
  const settle = () => {
    clearTimeout(settled);
    settled = setTimeout(() => {
      waits = touched;
      const field = document.activeElement;
      // Without a keyboard nothing is covered: only `innerHeight` is a whole number, so a zoomed page may differ a little. Whoever has zoomed in with two fingers moves the page alone.
      if (touched || innerHeight - view.height < 2 || view.scale > 1.01 || !field?.matches("input, textarea, [contenteditable]")) return;
      if (view.offsetTop) document.getElementById("app").scrollIntoView();
      // The app hears of it first, and has the new room a frame later.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        field.scrollIntoView({ block: "nearest" });
        left = view.offsetTop;
      }));
    }, 150);
  };
  view.addEventListener("resize", settle);
  // Chrome moves the page up to half a second after the keyboard has come.
  view.addEventListener("scroll", () => { if (view.offsetTop && view.offsetTop !== left) settle(); });
  document.addEventListener("focusin", settle);
  // The end of a touch is not told of a button that went away with the press, but `pointerup` is.
  for (const type of ["touchstart", "touchend", "touchcancel", "pointerup"]) {
    document.addEventListener(type, ({ touches }) => {
      touched = touches?.length > 0;
      if (waits && !touched) settle();
    }, { capture: true, passive: true });
  }
}

/**
 * Whether a model's page may run in the frame at this address without a way out. Of the
 * browsers only Chromium has the header for it, from version 152; the others ignore it.
 * And only on a computer does it run such a frame apart from this page, which a page that
 * never rests would stop otherwise.
 */
async function canRun(address) {
  const { brands = [], mobile = true } = navigator.userAgentData ?? {};
  if (mobile || !brands.some(({ brand, version }) => brand === "Chromium" && Number(version) >= 152)) return false;
  const { ok, headers } = await fetch(address, { method: "HEAD", cache: "no-store" });
  return ok && headers.get("connection-allowlist") === "();webrtc=block";
}

/** Records in memory, one recording at a time. Its errors are the app's `MicrophoneTrouble`. */
function createMicrophone(player) {
  let current;
  const cancel = () => {
    current?.end();
    current = undefined;
  };
  return {
    cancel,
    async start() {
      cancel();
      if (!navigator.mediaDevices) throw new Error("unavailable");
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(({ name }) => {
        throw new Error({ NotAllowedError: "denied", NotFoundError: "unavailable" }[name] ?? "failed");
      });
      const sound = new AudioContext();
      const analyser = sound.createAnalyser();
      sound.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const timer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        const volume = Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
        // From -60 dB, a quiet room, to 0 dB.
        player.hostEvent("microphone.level", Math.min(1, Math.max(0, 1 + Math.log10(volume || 1e-9) / 3)));
      }, 100);
      const pieces = [];
      // Plenty for speech, and five minutes are far below what the service takes.
      const recorder = new MediaRecorder(stream, { audioBitsPerSecond: 64_000 });
      recorder.ondataavailable = ({ data }) => pieces.push(data);
      stream.getAudioTracks()[0].onended = () => player.hostEvent("microphone.ended", null);
      recorder.start();
      current = {
        recorder, pieces,
        end() {
          clearInterval(timer);
          stream.getTracks().forEach((track) => track.stop());
          void sound.close();
        },
      };
    },
    async stop() {
      if (!current) throw new Error("failed");
      const { recorder, pieces } = current;
      // The recorder ends by itself with the last track.
      if (recorder.state !== "inactive") {
        await new Promise((resolve) => {
          recorder.onstop = resolve;
          recorder.stop();
        });
      }
      cancel();
      const address = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error("failed"));
        reader.readAsDataURL(new Blob(pieces));
      });
      // Firefox names the type only on what it recorded.
      return { type: pieces[0]?.type || recorder.mimeType, data: address.slice(address.indexOf(",") + 1) };
    },
  };
}

/** Standard ones. Among those of its languages Apple lists joke voices, by name. */
const STANDARD = /^(Samantha|Daniel|Karen|Ting-?[Tt]ing|婷婷)/;

/** Reads aloud, with voices on this device only: any other sends the text to a server. */
function createVoices(player) {
  const synthesis = window.speechSynthesis;
  // Chrome for Android says of every voice that it is local, whatever it is.
  const local = () => !synthesis || /Android/.test(navigator.userAgent) ? [] : synthesis.getVoices().filter((voice) => voice.localService === true);
  const languages = () => [...new Set(local().map(({ lang }) => lang))];
  if (synthesis) synthesis.onvoiceschanged = () => player.hostEvent("voices.changed", languages());
  const voiceFor = (language) => {
    const regions = [...navigator.languages, "en-US", "zh-CN"];
    const region = ({ lang }) => (regions.indexOf(lang) + 1) || regions.length + 1;
    return local().filter(({ lang }) => lang.toLowerCase().split(/[-_]/)[0] === language)
      .sort((a, b) => b.default - a.default || region(a) - region(b) || STANDARD.test(b.name) - STANDARD.test(a.name))[0];
  };
  // Safari makes 2 the fastest its voices can, which is four times their speed: https://bugs.webkit.org/show_bug.cgi?id=258587
  const rateOf = (speed) => speed > 1 && navigator.vendor.startsWith("Apple") ? 1 + (speed - 1) / 3 : speed;
  let rate = 1;
  let turn = 0;
  // Chrome tells the end of an utterance only while something holds it.
  let current;
  const stop = () => {
    turn++;
    current = undefined;
    synthesis?.cancel();
  };
  // Chrome goes on reading after the page is gone.
  addEventListener("pagehide", stop);
  const say = ({ text, language }) => new Promise((resolve, reject) => {
    // Looked up for each: without a voice of its own an utterance gets any, also a remote one.
    const voice = voiceFor(language);
    if (!voice) return reject(new Error("unavailable"));
    current = Object.assign(new SpeechSynthesisUtterance(text), {
      voice, lang: voice.lang, rate, onend: resolve, onerror: ({ error }) => reject(new Error(error)),
    });
    synthesis.speak(current);
  });
  return {
    languages, stop,
    setSpeed(speed) { rate = rateOf(speed); },
    async speak(utterances) {
      stop();
      const mine = turn;
      for (const utterance of utterances) {
        if (turn !== mine) return;
        await say(utterance);
      }
    },
  };
}

/** The browser's push service, which wakes the worker `notice.js` while nobody looks. */
function createPush() {
  const offered = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const registered = async () => offered() ? navigator.serviceWorker.getRegistration() : undefined;
  // Whoever has the page in front knows.
  const clear = async () => {
    if (document.visibilityState !== "visible") return;
    for (const notice of await (await registered())?.getNotifications({ tag: "ready" }) ?? []) notice.close();
  };
  document.addEventListener("visibilitychange", () => void clear().catch(() => {}));
  void clear().catch(() => {});
  /** One after another, in all tabs. Ending waits for nobody: what it overtakes finds that it `isOver`. */
  const inTurn = (task, options = {}) => {
    let over = false;
    return navigator.locks.request("push", options, () => task(() => over)).catch((error) => { over = true; throw error; });
  };
  /** The worker knows the words by its address. */
  const ready = async (words) => {
    await navigator.serviceWorker.register(`./notice.js?${new URLSearchParams({ words })}`);
    return (await navigator.serviceWorker.ready).pushManager;
  };
  const endSubscription = async (registration) => { await (await registration?.pushManager.getSubscription())?.unsubscribe(); };
  const isFor = (subscription, key) => btoa(String.fromCharCode(...new Uint8Array(subscription.options.applicationServerKey)))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") === key;
  return {
    offered,
    start: ({ key, words }) => inTurn(async (isOver) => {
      await endSubscription(await registered());
      const subscription = await (await ready(words)).subscribe({ userVisibleOnly: true, applicationServerKey: key });
      if (isOver()) await subscription.unsubscribe();
      return subscription.endpoint;
    }),
    current: ({ key, words }) => inTurn(async () => {
      const subscription = await (await registered())?.pushManager.getSubscription();
      if (!subscription || !isFor(subscription, key)) return null;
      await ready(words);
      return subscription.endpoint;
    }),
    end: () => inTurn(async () => {
      const registration = await registered();
      await endSubscription(registration);
      await registration?.unregister();
    }, { steal: true }),
  };
}
