# Phone host

What Phala Chat needs of iPhone and Android beyond its shared UI, as one Native
Shell module (`import { … } from "phone-host"`). It has no proxy code.

| Part | Does | Built on |
| --- | --- | --- |
| `secrets.rs` | Keeps keys and the sign-in in the iOS Keychain or wrapped by the Android Keystore | `keyring-core` and its native stores, as the desktop app |
| `channel.rs` | Seals each request to a verified service and opens the answer as it streams | `ohttp`, `bhttp`; behaves as private-ai-gateway's TypeScript client |
| `attest.rs` | The seam for the shared attestation verifier | — |
| `records.rs` | Seals records and images as `services/chat/openapi.yaml` says | `chacha20poly1305` |
| `files.rs` | Offers an export in the phone's share sheet | `nsh-extra` (`share`) |
| `files.ts` | Gives the share sheet the shape the shared UI expects (`SaveFile`) | — |
| `lock.rs` | Asks the phone who holds it, and keeps the app out of the app switcher's picture | iOS `LAContext`; Android's own screen for it, as `BiometricPrompt` needs Java |
| `store.rs`, `storage.ts` | Keep the chats encrypted on the phone, as the shared UI's `ChatStorage` | `records.rs`; one file for each record, as the desktop's history |
| `channel.ts` | Gives the channel the shape the shared UI expects (`SealedChannel`) | — |

Rules:

- A key is made only when the phone says that there is none. A locked, lost or
  damaged key is reported and never replaced or deleted.
- TypeScript sees the state of the key and opened answers, never a key or the
  sign-in token.
- Nothing private is sent before the service is verified. Without a verifier,
  every service is refused. The shared verifier is not linked yet.
- A request that may have run is not sent again. A lost answer is `incomplete`,
  and the UI follows the run from where it was.
- An app deleted and installed again starts without keys. The iPhone keychain
  outlives a deleted app, so the first start after an install empties it.
- An export is written to the app's private cache and deleted when the sheet
  closes. Android does not say when the chosen app has read the file, so there it
  is deleted at the next start. Errors and logs never name it.

The app's id is `com.phala.app` on both phones, in `../../phone/nsh.json`. Test
builds add `.test` and `.probe`. The names under which keys are stored do not
depend on it.

An app that uses the module needs `"share": true` if it declares capabilities.

The `mock-service` feature adds a stand-in service with test hardware. It must
never be in an app for users.

```sh
cargo test --features mock-service
cargo run --example mock-service --features mock-service -- 127.0.0.1:8790
```

`probe/` is a small app that uses the module on a phone; `probe/drive.mjs`
starts, kills, damages and reinstalls it on an Android emulator and an iPhone
simulator, in the *Phone host* and *Phone iOS*
workflows. `../../phone/` is the app itself; its `drive.mjs` uses Chat and takes
pictures.
