# Phala architecture

Status: implemented.

## Responsibilities

| Component | Responsibility | Implementation |
| --- | --- | --- |
| Private AI Gateway | Remote attested inference service and signed receipts | `src/aggregator`, `src/middleware` |
| Phala | Desktop app, `phala-ai` CLI and backend service: profiles, agent connections, verification and usage | `apps/desktop` |
| Local backend | Sessions, configuration transactions, local API and verifier task ownership | `apps/desktop/runtime`, `apps/desktop/agent-bridge` |
| `private-ai-proxy` | The `phala-ai` CLI: management and ACI protocol commands | `apps/desktop/cli` |
| `private-ai-proxy-service` | Per-user backend entry point | `apps/desktop/cli/service.rs` |

## Project boundary

`private-ai-proxy` composes the managed CLI's Clap command tree with its ACI
commands. The `cli` crate is the only command-line surface: management
arguments, execution, output and completions live in
`apps/desktop/cli/manage`. The ACI commands and the verifying proxy
(`cli/serve.rs`, which the backend also runs in managed mode) form the crate's
library, built once for both executables. The backend crates contain no
argument parsing or terminal prompting.
There is one user-facing executable, whose commands and aliases are in
[CLI](cli.md), and one relying-party verifier. Managed mode adds lifecycle
events for process integration and post-delivery receipt auditing.
The Phala package owns the user-facing CLI, its managed service binary,
and its relying-party ACI modules in the `aci-client` crate
(`apps/desktop/aci-client`), which the chat service uses too; shared protocol
encoding lives in `aci-protocol` and shared policy-neutral verification
mechanisms in `aci-verify`, both used from
[Private AI Gateway](https://github.com/Dstack-TEE/private-ai-gateway) at a pinned commit. The CLI always includes its managed
runtime because every supported build and package ships both executable targets.

Private AI Gateway and Phala are independent projects. Gateway owns
its service-side ACI implementation; Phala owns its relying-party verification,
audit, and local-proxy implementation. Neither Rust package imports the other;
both depend on the neutral `aci-protocol` crate for wire types and deterministic
encoding, and on the neutral `aci-verify` crate for policy-neutral verification
mechanisms (report binding, dstack event-log replay and KMS custody chain,
declared TLS selection). Each project keeps its own appraisal, trust anchors,
and DCAP quote verification, and retains its own workspace and lockfile.

`phala-ai start/stop` retain managed profiles, user-session continuity and reversible
agent configuration. The backend runs the same verifier implementation as
`phala-ai serve` as an owned Tokio task (see [Verifier execution](#verifier-execution)).
[CLI distribution](cli-distribution.md) lists the executables each package
ships.

## Crate boundaries

| Crate | Package | Responsibility |
| --- | --- | --- |
| `cli` | `private-ai-proxy` | Every command-line surface, the ACI verifier, `phala-ai serve`, and the `private-ai-proxy-service` entry point that injects the verifier into the backend |
| `core` | `private-ai-proxy-core` | Client side shared by every process: renderer contracts, the management API (command table, typed errors) and its HTTP client, the local endpoint, backend launch, shared UI API, release-channel update checks, the `config.toml` model, its validation and JSON Schema, app paths, locks and owner-only file primitives |
| `runtime` | `private-ai-proxy-runtime` | The backend: controller, the settings files (`config.toml`, `credentials.toml`: in-place edits and live reload), device-local secrets (`local_state`), the management API server and command dispatch, verifier session state machine (`verifier_session`), usage store, account login, web UI, wake monitoring |
| `account-login` | `account-login` | Sign-in to Phala and RedPill (RFC 8628), their keys and balances. It says why something failed as a `Reason`; each app has its own texts. Nothing of the proxy, so that the phone apps can use it |
| `account-types` | `account-types` | What `core` and `account-login` both say about accounts. `core` exports it under the old names |
| `agent-bridge` | `private-ai-proxy-agent-bridge` | Loopback Local API proxy, agent tokens, verified catalog, reversible agent configuration, and `private-ai-proxy-helper` |
| `ext/pap-host` | `pap-host` | Native Shell module for service access, notifications, updates and platform commands |
| [`ext/phone-host`](../ext/phone-host/README.md) | `phone-host` | Native Shell module of the [phone app](../phone/README.md) |

Dependencies point one way: `ext/pap-host` → `core`; `agent-bridge` → `core`;
`account-login`, `core` → `account-types`; `runtime` → `account-login`, `agent-bridge`, `core`; `cli` → all three. The desktop shell only
talks to the backend over its management API, so it links neither the backend nor the agent
bridge (no HTTP server, SQLite, keyring, agent config editors or CLI parser). The
backend binary lives in `cli` because it injects the in-process verifier, which
`cli` owns, into `runtime` through `VerifierLauncher`.

"Gateway" names the remote Private AI Gateway. The renderer, desktop shell,
web UI and backend ship together, so their internal contract,
command and event names can change in one release. Only persisted data keeps
older names: the `gateway` notification preference, which covers local
protection problems, is stored under that key.

Clients require a matching `BUILD_VERSION`. Web UI sessions outlast an upgrade,
so an open page compares its own build with `/api/bootstrap` after signing in
and whenever its event stream reconnects, and reloads when they differ, at most
once per backend version.

## Module boundaries

- Each build target has its own entry file, and `scripts/features.json` lists
  the features it may contain. The released desktop app (`src/nsh/App.tsx`) and
  the web UI it serves contain the proxy pages. `AppWithChat.tsx` adds Chat and
  is for development only (`npm run dev:chat`). There a new chat is the home:
  `src/nsh/home` puts the proxy's pages beside the one sidebar, the list of chats
  (`Home.tsx`). Its entry "Protection" (`ProtectionPage.tsx`) holds all that the proxy does
  now, and marks that something needs the user (`state.ts`); Usage opens from the
  account menu. The app opens with the page that was open last (`lastPage`). Chat knows
  of them only through `chat/surround.ts`, which the web and phone apps leave
  empty. `scripts/stage-home.mjs` makes a web app of it with sample data, for
  previews and `tests/ui/home.spec.mjs`; `?scene=` in its address chooses the state. The web
  app (`src/nsh/chat/app/App.tsx`, staged by `scripts/stage-chat.mjs`) contains
  Chat and no proxy code, and so does the phone app (`phone/App.tsx`, staged by
  `scripts/stage-phone.mjs`). The page for shared chats
  (`src/nsh/chat/share/page`, staged by `scripts/stage-share.mjs`) is a build of
  its own without sign-in, keys or stored chats. `npm run check:features` builds
  all five and fails when a bundle contains a module of a feature it does not list.
- Chat reads the text of documents on the device (`src/nsh/chat/documents`) and
  sends only the text. PDFs are parsed apart from the chat, by pdf.js in
  a worker of the browser and by `ext/pdf-reader` elsewhere: on the desktop a
  program of its own with limits on memory and time, on phones a thread that
  refuses files over 20 MB or 500 pages. On Linux the program also gives up
  files and network before it reads the PDF. On macOS it asks the system for the
  same, which no test has confirmed yet. On Windows nothing keeps it from the
  user's files or the network. Do not claim a sandbox for macOS or Windows. `npm run dev:chat` builds the program;
  releases do not contain it. Word, PowerPoint and Excel files are zipped XML, read by
  `office.ts` in the app itself, with limits on their entries, unpacked size and
  time.
- A picture for a chat goes out with at most 2048 pixels on its longer side,
  upright and without its metadata, however it was added (`chat/attachments.ts`).
  A smaller one keeps its pixels. A larger one is made smaller before it is sealed:
  by the browser on the web (`picture-web.ts`), by the program or thread that reads
  PDFs elsewhere, and by the system for a phone's photo picker and camera. What is
  transparent stays PNG, the rest becomes JPEG, and of a large animation the
  first picture is left. The limits are 50 MB and 200 megapixels (60 on phones)
  before, and 10 MB after. A progressive JPEG takes two to three times the memory,
  so it may have only a half to a third of these megapixels. One that came another
  way, such as with an imported or a shared chat, is not shown when it says it has
  more megapixels than that.
- In a browser a worker finds the colors of code (`code-colors-web.ts`), with the
  parser of NSH as WebAssembly (`chat-colors`) and NSH's own rules. NSH would do it
  on the page's thread. Code stays plain if the worker gets no line of it done for
  8 seconds, and once all code of the page has taken 60, of which 2 come back each
  minute. Elsewhere NSH does it itself, off the window's thread. A new version of NSH
  needs `chat-colors` and the names in `code-language.ts` to follow;
  `chat-web/build.mjs` stops until they do.
- `hardware-check` decides whether a machine's hardware proof holds: `dcap-qvl` with
  a stricter comparison of dates and issuer. `aci-client` uses it for the installed apps, the
  CLI and the chat service. For the web app `hardware-check/web.sh` builds it as WebAssembly, and it
  runs in the worker that checks a report (`chat-web/report-thread.ts`). It is one version of one
  library everywhere, for now a commit, as said in its `Cargo.toml`. Only builds
  for tests, with the feature `test-root`, can trust another root certificate than the
  vendor's; `chat-web/build.mjs` stops when a build to be shipped could. If its program cannot be
  loaded or breaks, nothing is proven and nothing is sent.
- Chat keeps drafts on the device only (`engine/drafts.ts`), sealed by
  `engine/sealed.ts` with a key the platform gives through `ChatHost.openDevice`.
  A sent message stays a draft until its chat has stored it. In the browser the
  key is not extractable and lives in IndexedDB (`device-web.ts`). On the
  desktop and on phones Rust seals each value with a key in the system's key store
  (`device-native.ts`, `ext/chat-host/src/sealed_values.rs`). Where a platform has
  no such store, or it is locked, drafts stay in memory and the app says so:
  nothing is written unsealed. When its key is gone while files remain, the
  settings offer to delete them and start over (`KeyLost`).
- In the browser the copy of the chats may fail, and the chats go on (`device-web.ts`,
  `roomy` in `engine/storage.ts`). Without room, changes to the copy stay in memory until the
  page closes, and the app says so once. A damaged part is read from the service
  again. When the browser deletes the databases of an open page, the page goes back to the
  sign-in. A version that changes the form of the databases raises their number: a tab with an
  older version lets them go and asks for a reload.
- What the user sets of a chat in the list (name, pin, archive, project, web search, thinking)
  is noted on the device at once, sealed, and sent again after a reload (`HeadNote` in
  `engine/stored.ts`). The note has only the fields that changed and when, never when the chat
  was used or is to be deleted. Of two changes to one field in tabs of one browser the later
  one counts. Between devices the one that reaches the service last counts: a change made
  offline, possibly days ago, replaces a newer one of another device when it is sent.
  Fields that only the other device changed stay.
  The instructions for all chats, "use memory" and each memory that was added or deleted are noted
  the same way (`SettingsNote`). Memories are joined by id. A deletion leaves the id in
  the sealed settings for a year (`forgotten`), so a deleted memory does not come back,
  whichever answer was lost and however many tabs send. An edited memory, and one that "Undo"
  brings back, is a new one with a new id. Versions before `forgotten` keep the field but
  add no ids to it.
- Signing out of Chat deletes the account key, the encrypted copy of the chats,
  drafts, queued messages and their key from the device, and other tabs notice
  (`VaultDevice.forget`). The desktop and phone apps delete the copies of all
  accounts then; the others keep their keys and read their chats again. The browser
  leaves other accounts as they are, and offers to delete them all (`AccountDevice.otherAccounts`). An expired
  sign-in deletes nothing. A chat key goes by itself only when the service says that
  its vault was deleted (`vaultDeleted`), not when the vault is missing from the list.
  While chats are locked, a device that has their key can still read its copy, as if
  the service could not be reached.
- "Paid by" is the list of ways to pay that the user approved: a workspace with its
  plan or its balance (`account-store.ts`, `Payers.tsx`). Each has a key of its own,
  and a switch counts from the next request; a running reply finishes on the key it
  began with. In the browser `sign-in-web.ts` keeps the keys sealed; on the desktop
  they stay in Rust (`ext/chat-host/src/sign_in.rs`), which also says which one pays.
  Phala's page asks what pays, for RedPill the app does (`payer-choice.ts`). Another
  person who comes back is a change of account. The app never pays from the balance
  by itself. A key that is given up ends at the provider at once, or 31 minutes after
  it last paid, when no reply can be using it, and on signing out always at once.
  On the desktop a key of Phala has ended when its account request refuses it, and one
  of RedPill when the request to end it succeeds. Where that fails the app
  says so once, with a button to the provider's keys page, and tries again.
  RedPill gives the same key again for the same person, workspace, payment and
  installation, as long as it works. So a key that any way to pay or a profile has is
  never ended, no key ends while one is made, and the chat is an installation of its
  own beside the profiles. A cancelled sign-in changes nothing, and a key that still
  comes for it ends. The desktop signs in with the code of the profiles
  (`account-login`), so it asks again after a broken connection too, and
  says so when a key of Phala was made but its answer was lost. A sign-in that is given
  up after a lost answer asks once more for that, five seconds at most.
  Browser tabs tell each other of every change (`BroadcastChannel`).
- The settings of the chat service name all its instances in `addresses`. The first that
  answers says which instances there are; the app then uses any that answers, and passes
  over one that did not for a minute (`service/service.ts`). Whichever it is proves itself
  before anything is sent to it. The web app can reach no others, so publish it with a new
  instance's address before that instance is used.
- `scripts/stage-chat.mjs --service` and `scripts/stage-share.mjs` write `_headers` and
  `404.html` beside their app: what its server has to send. Both go into the served folder
  after `nsh package`. The tests' server (`tests/chat/serve.mjs`) sends the same. A browser
  keeps the files that NSH names after their content for good. It asks again for the page,
  the manifest and the release list, and keeps neither the preview's frames nor the
  answer for a missing file.
- What a reply made (a page, a drawing, a Mermaid diagram or a document) opens beside
  the chat (`src/nsh/chat/preview`). It is derived from the messages, so nothing more is
  stored or sent. Its source is hostile: `frame.html` shows it in a web view without an
  origin, takes out scripts and everything that could load or link, and its policy
  refuses the rest. This holds in every app and browser. Scripts run only in `run.html`,
  after the user asks, and only where the browser also blocks WebRTC and name lookups by
  the `Connection-Allowlist` header: the web app in Chromium 152 or newer on a computer,
  if its server sends that header. A policy alone does not stop these, so do not offer
  scripts anywhere else. Neither frame is cached. What is too large to draw is shown as
  source. `find.ts` reads every reply as it is drawn, so it only scans forward: its time
  grows with the length of the text and no faster. After a change to the script in `frame.html` run
  `node src/nsh/chat/preview/hash.mjs --write`. `tests/preview/run.sh` tries to get out
  in three browsers.
- Messages written during a reply wait in a queue (`unsent.ts`), kept like
  drafts. One goes when the reply before it is whole. After a reply that was
  stopped, failed or cut off, or that ended while the app was closed, the queue
  waits for the user, unless its first message was written after Stop. What is sent while the connection is being proven waits in the
  same queue: it goes by itself once the proof has passed and the models are known, to the
  model shown by then. Until that nothing of it leaves the device. This permission belongs to
  the single message and is never stored. It ends when a proof fails, when a reply is stopped,
  at a reload, when its chat goes into the bin, or when the user leaves the new chat it was
  written in. Then the message waits for the user, or for the end of a reply that is still
  being written. Before a message goes, the device notes that it is on its way, so that it does
  not go twice when the app closes in that moment. One written while a reply runs is different:
  if a proof fails and a later one passes before that reply ends, it goes after the reply
  without being asked for again, but never without a proof that passed.
- Deleting a chat puts it into the bin (`ChatStorage.bin`), which any device can
  undo for 30 days. The service deletes it then, not the client. A chat in the
  bin can be read, and saves nothing until it is restored.
- What is done to all chats (`toAll` in `store.ts`) begins with the service's own
  list, as a device may not know every chat. Without a connection nothing is done.
  It counts as done only once the service has done it for each chat.
- Deleting a message (`ChatStorage.erase`) is final. Only its place in the tree
  stays, for the messages after it. Images that no other message has and every
  summary that covers it go in the same step.
- What was written for a chat and not sent goes before the chat is deleted for good
  (`clear` in `unsent.ts`). Where the device cannot remove it, nothing is deleted, and the app says so.
- `src/nsh/shell.tsx` composes the desktop window. `session.ts` owns the shared
  state, browser session and navigation. The browser uses same-origin RPC
  and server-sent events. The desktop app calls the Rust module through
  `native.ts`. Both transports implement the generated UI contract.
- Screens share the manifest theme and NSH Base controls. Settings and
  the tray serialize confirmations using `AlertDialog`. The tray and macOS
  menu bar dispatch actions from `menus.tsx`. Errors appear on the page
  or in the affected form.
- The desktop host opens approved external links in the system browser.
  Copying the Local API token,
  from the tray or from a copy the renderer marks secret (`copy_text` with
  `secret`), keeps it out of clipboard history: Windows' history, cloud and
  monitoring exclusion formats, macOS's `org.nspasteboard.ConcealedType`, and
  on Linux, which has no standard, KDE's `x-kde-passwordManagerHint`, which
  other clipboard managers may ignore.
- Runtime `controller.rs` owns shared state and launch; its private modules group
  lifecycle, profiles, account login, credentials, agents and local endpoints.
  The same locks and transaction guards span these implementation modules.
- Agent registry, provider data, projection, discovery and validation are separate
  modules. Apply, disconnect, recovery and rollback stay together in transactions.
- OAuth provider/HTTP/billing helpers and verifier events are separate from their
  session owners.
- `core/src/ui_methods.rs` defines the renderer methods. The native
  module checks distribution permissions before dispatching commands.
  Event names and payload types, the supported
  agents, project links and web UI defaults come from Rust as generated
  constants and types in `src/shared/contracts.generated.ts`.
  A method is either the management command of the same name or composed by a
  `Host` (tray state, Open at login, notifications) from commands. Its
  parameters and result are the command's `rpc` request or the host method's
  `ui_api::requests` one; they generate `UiRequests` and `UiResponses`, which
  type the transports' `call`, so a renderer that disagrees with Rust fails
  typechecking. The names
  are the native command names and the web RPC paths, so the renderer, the CLI
  and both transports use one name per command. The desktop shell runs methods with its own host
  and sends commands to the service; the service answers browsers' methods with
  its own. The renderer builds one `DesktopApi` from a transport and platform
  primitives. The backend numbers the states it publishes (`sequence`), so the
  window keeps the newest state whether a read, an event or a command result
  brings it.
- Core tests are grouped by behavior. Layout, color and asset-name assertions are
  excluded; authorization, recovery, ownership, accounting and cache isolation
  remain covered. Self-spawned tests retain explicit, checked test selectors.

## Texts and languages

Every text on a screen comes from a locale file: `src/nsh/locales/` for the
proxy pages, `src/nsh/chat/locales/` for Chat, which phones carry alone. Names
such as Phala and GitHub are the only exception.

To add a text:

1. Look for a text that already says it. If there is none, add the key to
   `en.json` and `zh.json` of that part, at the same place.
2. Write whole sentences with places for values, `"Resets %{date}"`. Never join
   translated pieces: other languages order and space them differently. A part
   in the foreground color is marked `**so**` and shown with `LeadText`.
3. Give a text with a count the keys `name.one` and `name.other`, and show it
   with `countText("name", count)`.
4. Write dates, figures, money and lists with `src/shared/lib/intl.ts`, which
   follows the shown language.

`npm run check` fails for a text written into the code
(`scripts/screen-texts.test.mjs`), and the locale tests for a key or a value
that one language lacks. `tests/ui/languages.spec.mjs` opens the main pages in a
made-up language with longer texts; the preview shows it with `?lang=en-XA`.

To add a language:

1. Copy both `en.json` files to the language's tag, such as `pl.json`, and
   translate them. Besides `one` and `other`, a count may have the forms the
   language needs, such as `name.few` and `name.many`.
2. Add the file to `addTranslations` and to the test in both `i18n.ts` and
   `i18n.test.ts`; the test then has to allow the extra count forms.
3. Add the language to `src/nsh/language.ts`, under its own name, and to
   `locales` in every `nsh.json`, so that the native app carries its dates.

The native app's engine has no `Intl.PluralRules` (NSH 0.10) and knows only
`one` and `other` there, which is enough for English and Chinese. A language
with more forms needs them added in `pluralForm` first; the web has them all.

## Lifecycle

- `status`, `doctor`, and help/version do not launch the backend. `service start`
  and `start` explicitly launch it without opening a window.
- Closing or quitting the UI leaves the backend and protection running. The tray's
  Stop Background Service and Quit action requests confirmation, then shuts down the backend.
- Closing the window hides it to the tray (and, on macOS, removes the Dock
  icon) only while the tray can bring it back: its icon exists and, on Linux,
  a StatusNotifier host is registered (stock GNOME has none). Otherwise the
  window minimizes, so the taskbar or the Dock reopens it. A launch at login
  starts in the tray the same way, waiting up to 10 s for a panel that starts
  alongside it; otherwise it shows the window minimized (unless the user
  already opened it).
- Notifications follow the saved preferences from startup. The failed verifications
  a background service reports when it first answers are history; only later ones alert.
  The system permission is requested the first time the app sees protection
  running, however it started (the window, the tray, Protect on launch, a
  resumed session or `phala-ai start`), not at launch. Desktop notifications cannot
  open a page when clicked (the notification plugin ignores actions on
  desktop), so a protection alert says its cause and the others name where to look.
- The desktop shell starts the backend in the background; until it answers,
  the window shows it as starting. When a detached backend crashes, the open
  app attempts up to four restarts per minute. The startup gate prevents
  restarts during updates. The UI also offers Start Background Service.
- On supported Linux and direct macOS installs, the user service manager
  starts the backend at login and restarts it after a crash. Use **Start
  background service at login** in Settings to change that. **Open at login** opens
  the app in the tray and defaults on once on Windows.
- Protect on launch (`connect-on-launch`) applies at backend startup. With
  the login service enabled, it starts protection when the backend starts
  at login, even if the app stays closed.
- Native wake monitoring also belongs to the backend: IOKit on macOS, power
  callbacks on Windows, and login1 on Linux. Recovery does not need an open UI.
- The service acquires its instance lock before loading state; a second
  backend exits, and a client that started it waits for the one that won.
- `startup.lock` is the installer gate, a reader-writer file lock: clients
  starting the backend hold it shared, so they never wait for each other;
  an installer or updater holds it exclusively while it stops the backend and
  replaces files, and clients report it after 5 s instead of waiting.
- Shutdown enters draining before taking the exclusive operation gate, waits
  for existing mutations, restores managed agent configuration (an update
  restart keeps it for the updated backend to resume), stops listeners,
  and awaits process exit. Before sending shutdown, a client opens its process
  observer (Linux pidfd, macOS kqueue registration or Windows process handle),
  so a reused PID cannot redirect the wait. Linux kernels without usable
  pidfds retain signal-zero polling. When a client requested it, failure to restore
  leaves management available for recovery instead of closing the inference
  listener halfway through shutdown; a signal or the owning app's exit stops
  regardless.
- An owned verifier task performs attestation, TLS pinning and receipt audits in
  the backend process. Task failure publishes the error/reconnect state;
  explicit stop cancels the task after first revoking the published forwarding
  session.

## Verifier execution

Managed inference has one local HTTP listener. Model discovery, usage and
inference recheck the agent token after waiting for verification. The Local API
allows 64 concurrent inference requests. A slow catalog refresh releases its
slot temporarily. A streaming response holds its slot until the body finishes
or the connection closes. When all slots are occupied, the Local API rejects
new inference requests locally with HTTP 429 and `Retry-After: 1`.

After authenticating the agent, the Local API proxy swaps in the provider
credential and calls the verified service directly with the request body and
typed attribution context. The verifier makes the sole remote HTTP hop over its
attestation-bound TLS client. Lifecycle events
use a direct callback, and request delivery, usage and receipt-audit updates all
flow through `ProxyEvent`. Before sending a request the proxy reserves space
in the bounded queue for both its final usage and its audit result. Intermediate
notifications and local refusals are best effort. If it cannot reserve both slots,
the Local API responds with a retryable 503 before contacting the service.

The backend commits up to 32 ready events together on a blocking worker.
Each write merges the receipt and usage in one row. The old and returned rows
update the running totals by difference, including corrections outside the
activity preview. After a stop or profile switch, late events still count toward
their original session in SQLite. Only the current verifier updates the live
preview. Graceful shutdown closes the queue and waits for reserved slots and
pending writes within the Local API drain deadline. An interrupted audit may
leave a request without a verdict. A resumed session rebuilds its totals from
SQLite. Clearing history advances a separate usage epoch so late results
cannot recreate records.
On disk, a read-only WAL connection serves pages and streams exports while
recording continues.

The verifier runs as a task owned by the backend, so it shares the backend's
lifetime and has no separately reachable port; stopping or losing the backend
drops its only request path. Standalone `phala-ai serve` runs the same verifier
behind its own listeners, described in
[Local verifying proxy](cli.md#local-verifying-proxy).

## Security and Protocol

Local management is one HTTP API (`core/src/protocol.rs`) the service serves on
its private endpoint and, for the web UI, on TCP, as Docker Engine serves one
API on `unix://` and `tcp://`: `GET /api/version` (local endpoint only: it
names the process and its executable), `POST /api/rpc/{command}` with the
command's parameters as a JSON object, and `GET /api/events`, a server-sent
event stream that starts with a state snapshot. Errors are
`{"error": {"code", "message"}}` with a stable code and the HTTP status of its
Docker `errdefs` class. `--json` reports the same code. It is separate from the local inference HTTP API. An
inference key never authorizes administration.

The local endpoint is a Unix socket or a Windows named pipe; peers are
authenticated by their OS user, as Tailscale's LocalAPI authenticates its Unix
socket peers. Unix endpoints live in a validated private per-user directory,
are `0600`, and check the peer UID in both directions (`SO_PEERCRED` or
`getpeereid`). Endpoint paths are shortened for Unix socket limits. Only an
instance-lock owner may reclaim a stale socket, and only the socket inode
owned by a listener is removed when it closes. The listener checks its socket
identity every second while accepting and rebinds the same endpoint if the
socket or its runtime directory was removed. If logind removes all of
`/run/user/$UID`, recovery resumes once logind recreates that directory; the
backend cannot recreate it under the root-owned `/run/user`. It repairs an
existing directory's permissions to `0700` only when the directory is real and owned by the user;
connecting clients reject insecure directories without changing them. A runtime
directory owned by another user is reported explicitly.

The MAS service keeps its management socket in the short `pap-ipc` directory at
the root of its own App Container. It does not fall back to `/private/tmp`, which
is outside the sandbox's writable container boundary.

The service also resolves the persisted Home bookmark before Agent work and holds
the resulting security-scoped access for that work; a status check never grants
only a temporary scope that is dropped before the scan.

Windows uses a protected current-user DACL, rejects remote clients, protects the
first pipe instance, and verifies both peer process token SIDs.
Same-user malicious code and OS administrators are outside this isolation boundary.

Clients check `GET /api/version` on each connection before calling and refuse
another build. Shutdown names the expected instance ID. Update validation also
checks that the running executable belongs to the current installation. A
browser session may run only the renderer's methods other than the web UI
password's; the shutdown, export and maintenance commands and the password are
the local owner's. Authorization follows the command decoded from the path,
never the path's spelling: no spelling of `set_web_ui_password` reaches it from
a browser. The
local endpoint runs at most 64 requests at once and bounds response and
event sizes and exports; accept errors such as `EMFILE` back off for a second
instead of stopping the service, and malformed or disconnected clients close
only their own connection. axum's server sets no header read timeout; the
endpoint's peers are the same OS user.

The optional web UI is a second, browser-facing transport owned by the service.
Its listener settings share `ListenConfig` and `listen::resolve` with the Local
API, so non-loopback addresses fail closed without confirmation. Setting
changes apply live and bind failures are reported in state. Requests that pass
the web UI's sign-in, `Host` and `Origin` checks run through the same router,
admission and dispatch as the local endpoint, and its state stream is fed from
the controller's state channel. Mac App Store builds omit it.
Browsers may also start an update where the notice allows it
(`core/src/updates/install.rs`). As Tailscale's daemon does, the service runs
its own CLI's `phala-ai update` in a transient systemd user unit, or in its own session
without systemd, so the updater survives the service it stops. The request
carries no parameters, and it is answered only while the service keeps running;
otherwise the page compares the version and instance that come back.
[Web UI](cli.md#web-ui) describes its password, sessions and security model.

Agent changes retain preview/revision/apply validation. CSV exports are streamed
one row at a time into a newly created private file; existing targets and symlinks
are not overwritten. Cells a spreadsheet would read as a formula get a leading
`'` (OWASP CSV injection). The usage database is versioned by
`PRAGMA user_version` through `rusqlite_migration`; a database written by a newer
release is refused, not rewritten, and usage stays in memory for that run. Provider credentials persist only in the owner-only
`credentials.toml` ([Settings files](configuration.md)), so UI-free operation
on an unattended machine needs no unlocked OS keychain.

## Application identity

The app is shown as Phala, with the tagline Private AI. Installers and
packages still identify the installation as Private AI Proxy (see "Branding" in
the [README](../README.md#branding)).
The application identifier is `org.dstack.private-ai-proxy`; storage and
credential services use the new identity. The local client key is `sk-pap-`
followed by 64 lowercase hexadecimal characters; it authenticates local
inference, not backend administration. Old beta configuration is not migrated.

Updating a macOS app installed as `Private AI Proxy.app` renames it to
`Phala.app` in place. The new version then moves its command links and login
item to the new path.

Windows uses the official Tauri NSIS template with branded artwork. Its hooks
rename the shortcuts and the Installed apps entry of earlier versions. Linux
packages keep the `private-ai-proxy` name.

## Sources

Repository: https://github.com/Phala-Network/phala-app
Primary contracts: `apps/desktop/cli/args.rs`, `apps/desktop/cli/manage/args.rs`,
`apps/desktop/core/src/protocol.rs`, `apps/desktop/cli/serve.rs`,
`apps/desktop/runtime/src/verifier_session.rs`,
`apps/desktop/scripts/package-cli.mjs`.

Official contracts: [Rust file locks](https://doc.rust-lang.org/1.89.0/std/fs/struct.File.html#method.try_lock),
[Tauri NSIS hooks](https://v2.tauri.app/distribute/windows-installer/),
[Windows pipe security](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights),
[XDG runtime directories](https://specifications.freedesktop.org/basedir/latest/),
[Secret Service](https://specifications.freedesktop.org/secret-service/latest/ch01.html),
[Apple power notifications](https://developer.apple.com/library/archive/qa/qa1340/_index.html),
[CoreFoundation run-loop sources](https://github.com/apple-oss-distributions/CF/blob/main/CFRunLoop.h),
[Windows power callbacks](https://learn.microsoft.com/en-us/windows/win32/api/powerbase/nf-powerbase-powerregistersuspendresumenotification),
[login1 signals](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html).
