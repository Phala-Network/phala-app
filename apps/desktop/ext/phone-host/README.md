# Phone host

What Phala Chat needs of iPhone and Android beyond its shared UI and
`../chat-host`, as one Native Shell module (`import { … } from "phone-host"`).
It has no proxy code.

| Part | Does | Built on |
| --- | --- | --- |
| `key_store.rs` | Tells `chat-host` where the phone keeps the chat's sealed values, and opens the key store for their keys | the native stores of `keyring-core`: the iOS Keychain, and the Android Keystore |
| `files.rs`, `files.ts` | Offer an export in the phone's share sheet, and take what other apps share | `nsh-extra` (`share`) |
| `shared.rs` | Opens what the iPhone's share extension (`../../phone/share`) sealed for the app | HPKE (RFC 9180): `hpke` here, CryptoKit there |
| `clipboard.rs` | Copies a secret so that no clipboard history or other device keeps it | iOS `UIPasteboard` options; Android's mark for sensitive content |
| `browser.rs` | Puts the app in front of the browser again after signing in (`../../phone/sign-in-window.ts`) | Android's launch intent; `nsh-oauth2` shows the page |
| `lock.rs` | Asks the phone who holds it, and keeps the app out of the app switcher's picture | iOS `LAContext`; Android's own screen for it, as `BiometricPrompt` needs Java |

Rules:

- A key is made only for an account that has no values yet. A locked, lost or
  damaged key is reported and never replaced without the user.
- An app deleted and installed again starts without keys. The iPhone keychain
  outlives a deleted app, so the first start after an install empties it.
- No backup has the chats: they would come without their key.
- On Android, a Keystore that lost its own key leaves the app without a key
  store. It then keeps nothing, says so, and works again once it is reinstalled.
- An export is written to the app's private cache and deleted when the sheet
  closes. Android does not say when the chosen app has read the file, so there it
  is deleted at the next start. Our errors and logs never name it.
- The iPhone's share sheet writes an export's name to the system's log, so the
  name is "Phala chat" and the date. Known limit: the sheet also makes a small
  picture of the file, which stays in the system's own cache. Apple's
  `activityViewControllerLinkMetadata` could replace it, but NSH's share call
  has no such option.
- What other apps share to Phala on an iPhone lies sealed until the app takes it.
  On Android the system hands over a readable copy, in the app's private cache,
  which is deleted as soon as it is read, or at the next start if the app was
  killed before.

The app's id is `com.phala.app` on both phones, in `../../phone/nsh.json`. Test
builds add `.test` and `.probe`. The names under which keys are stored do not
depend on it.

An app that uses the module needs `"share": true` if it declares capabilities.

The `mock-service` feature adds the test helpers and trust in test hardware. A
release build with it does not compile; the probe allows it for itself in
`probe/.cargo/config.toml`.

```sh
cargo test --features mock-service
cargo run --example mock-service -- 8790 8791
```

`probe/` is a small app that uses this module and `chat-host` on a phone, staged by
`../../scripts/stage-phone.mjs`; `probe/drive.mjs`
starts, kills, damages and reinstalls it on an Android emulator and an iPhone
simulator, in the *Phone host* and *Phone iOS*
workflows. `../../phone/` is the app itself; its `drive.mjs` uses Chat and takes
pictures.
