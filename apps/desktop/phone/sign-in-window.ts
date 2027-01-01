// The provider's page in the system's own window for signing in: a sheet of Safari's on iPhone, a browser tab over the app on Android.
import { OAuth2 } from "nsh-oauth2";
import { PhoneBrowser } from "phone-host";

/** The page sends nobody back yet, as the app asks the provider meanwhile. The window wants a scheme all the same. */
const SCHEME = "com.phala.app.signin";

export const signInWindow = {
  /** Shows the page until the user leaves it or `close` is called, which says nothing of whether they signed in. */
  async open(url: string): Promise<void> {
    await OAuth2.openAuthSession({ url, callbackScheme: SCHEME });
  },
  async close(): Promise<void> {
    await OAuth2.closeAuthSession();
    await PhoneBrowser.leave();
  },
};
