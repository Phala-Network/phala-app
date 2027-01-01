/** Voices of a browser, in place of those of the machine. `window.said` lists what each one said; nothing ends by itself. */
export const fakeVoices = (voices) => {
  window.said = [];
  let current;
  const synthesis = {
    getVoices: () => voices,
    speak(utterance) { current = utterance; window.said.push(`${utterance.voice?.name}: ${utterance.text}`); window.rate = utterance.rate; },
    cancel() { if (current) window.said.push("stopped"); current = undefined; },
  };
  window.endUtterance = () => { const ended = current; current = undefined; ended.onend({}); };
  window.setVoices = (next) => { voices = next; synthesis.onvoiceschanged(); };
  Object.defineProperty(window, "speechSynthesis", { value: synthesis });
  window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
};
export const LOCAL = { name: "Samantha", lang: "en-US", localService: true, default: false };
export const REMOTE = { name: "Online", lang: "en-US", localService: false, default: true };
