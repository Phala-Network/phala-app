// The page around the web app. The app runs in a frame without an address of its
// own, and knows its files by `asset:/` addresses, which only NSH resolves.
export const createHost = (player) => {
  const microphone = createMicrophone(player);
  return {
    call(name, value) {
      if (name === "asset.url" && typeof value === "string" && value.startsWith("asset:/")) return new URL(player.asset(value), location.href).href;
      if (name === "page.address") return location.href;
      if (name === "page.go" && typeof value === "string" && /^https?:/.test(value)) return location.assign(value);
      // In a task of its own: WebKit runs timers inside `window.open`, and NSH breaks when one enters it during a call.
      if (name === "page.open" && typeof value === "string" && /^https?:/i.test(value)) return void setTimeout(() => window.open(value, "_blank", "noopener"));
      // Takes a sign-in's code out of the address and the history.
      if (name === "page.dropQuery") return history.replaceState(null, "", location.pathname);
      if (name === "microphone.start") return microphone.start();
      if (name === "microphone.stop") return microphone.stop();
      if (name === "microphone.cancel") return microphone.cancel();
      throw new Error(`No host function ${name}`);
    },
  };
};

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
