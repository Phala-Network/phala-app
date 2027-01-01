// Sign-in on a phone: `ext/phone-host/src/sign_in.rs` asks the providers and has the keys.
import { openUrl } from "nsh";
import { PhoneSignIn } from "phone-host";
import { API_KEY_PAGES, type ServiceProvider } from "../shared/contracts";
import type { SealedValues } from "../nsh/chat/device-native";
import { nativeSignIn } from "../nsh/chat/sign-in-native";
import { signInWindow } from "./sign-in-window";

async function open(url: string) {
  if (!await openUrl(url)) throw new Error("The page could not be opened.");
}

/** The billing of the workspace or organization with this name in the provider's addresses. */
const billingPage = (provider: ServiceProvider, slug?: string) => {
  const of = slug && encodeURIComponent(slug);
  return provider === "phala" ? `https://cloud.phala.com/${of ? `${of}/billing` : ""}` : `https://redpill.ai/${of ? `orgs/${of}/credits` : ""}`;
};

export const phoneSignIn = (values: SealedValues) => nativeSignIn({
  beginAccountLogin: async (profile, adding) => JSON.parse(await PhoneSignIn.begin(JSON.stringify(profile), JSON.stringify(adding ?? null))),
  resume: async () => {
    const login = JSON.parse(await PhoneSignIn.resume());
    return login && { ...login, adding: login.note ?? undefined };
  },
  page: signInWindow,
  pollAccountLogin: async (id) => JSON.parse(await PhoneSignIn.poll(id)),
  getAccountBalance: async (target) => {
    if (target.kind !== "login") throw new Error("A phone has no profiles.");
    return JSON.parse(await PhoneSignIn.balanceOfLogin(target.id));
  },
  finish: (login) => PhoneSignIn.finish(JSON.stringify(login)),
  cancel: PhoneSignIn.cancel,
  payers: PhoneSignIn.payers,
  usePayer: PhoneSignIn.usePayer,
  removePayer: PhoneSignIn.removePayer,
  balance: async (payer) => JSON.parse(await PhoneSignIn.balance(payer)),
  endKeys: async () => JSON.parse(await PhoneSignIn.endKeys()),
  signOut: async () => JSON.parse(await PhoneSignIn.signOut()),
  answerLost: (error) => error instanceof Error && "code" in error && error.code === "answerLost",
  openTopUp: (provider, slug) => open(billingPage(provider, slug)),
  openApiKeyPage: async (provider) => { const page = API_KEY_PAGES[provider]; if (page) await open(page); },
}, values);
