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
  the features it may contain. `npm run check:features` builds each and fails
  when a bundle has a module of another feature. The released desktop app
  (`src/nsh/App.tsx`) and the web UI it serves contain the proxy pages alone.
  `AppWithChat.tsx` adds Chat, for development only (`npm run dev:chat`):
  `src/nsh/home` puts the proxy's pages beside the list of chats. Chat knows of them
  only through `chat/surround.ts`. Three apps have Chat and no proxy code: the web app
  (`src/nsh/chat/app`), the phone app (`phone`) and the page for shared chats
  (`src/nsh/chat/share/page`), which has no sign-in, keys or stored chats either.
  `scripts/stage-*.mjs` put each of them into a folder of its own; `stage-home.mjs`
  makes a web app of the desktop's with sample data, for previews and tests.
- The staged `web`, `phone`, `phone-service` and `desktop-service` targets can omit
  `documents` and `computer` independently. Remove the name from that target in
  `scripts/features.json`. Staging selects static imports under `chat/package`.
  The development entry `AppWithChat.tsx` uses the full sources. The source map
  check also builds every combination for the web and reads a saved chat with
  both features omitted.
  - Without `documents`, the editor, draft writer and rewrite requests stay out.
    Every Chat app still understands, syncs, imports and backs up those records,
    including drafts left by an earlier package on the device.
  - Without `computer`, settings and run preparation including uploads stay out.
    Old tool steps, files given by replies and removal of stored data still work.
- Only the `desktop-folder-read`, `desktop-folder-create`, `desktop-folder-edit` and `desktop-folder-move` test variants include `folder-read`. Staging
  selects both the renderer and the matching Cargo feature of `chat-host`.
  The service must separately advertise `folder-read`. All clients can render
  the ordinary tool steps. The native picker, grants, open directories and
  per-run keys stay on the desktop. Reads are limited to 10 MiB per document.
  Lists and searches examine up to 2,000 entries and return up to 128 paths.
  A run has 32 folder steps, counted separately from web lookups. Reads use
  one-based extracted lines within a file, PDF page or Excel sheet. A long
  line continues by Unicode character. Text search shows matching excerpts
  and their read positions. The app checks fresh bytes before reusing parsed
  text in a bounded memory cache. Reads keep digests and step results in
  the local sealed journal. The service waits two minutes per read.
- `desktop-folder-create`, `desktop-folder-edit` and `desktop-folder-move` also include `folder-create`, which requires
  both batches on the service and in the package. It creates up to eight
  documents per reply in existing directories, at most 64 KiB each. Plain
  XLSX integers and decimals with an optional minus and up to 15 significant
  digits are numeric. Padded identifiers, explicit plus signs and other
  formatted values stay text. The writer never creates formulas. CSV guards
  formula signs after alternate separators, line breaks and opening quotes.
  Manual and cards show the resulting cells and numeric XLSX columns.
  Hidden character offsets use UTF-16 in text (`invisible`) and in each
  displayed cell (`cellInvisible[row][column]`). Picked roots can contain
  emoji joiners. Model-supplied names must remain visible. Hidden paths,
  app bundles, automatic instructions, reserved names and Windows network
  destinations are refused. Windows checks the long names of opened folders
  before staging and publishing. Failed attempts count toward the 32-step limit.
  The staged file is flushed, read back and published exclusively. Sealed
  receipts record its grant, relative path, identity and SHA-256 digest.
  On opening the journal, discard a chat’s receipts after 30 days without
  a creation or edit attempt. Pending edits and copies awaiting a decision survive
  expiry and folder removal. Removing a folder drops other affected receipts. For
  an interrupted reply only its status can survive for another 31 minutes.
  Permanent chat deletion drops that chat’s access and settings. If an edit
  or undo was interrupted or uncertain, keep its original under Trusted folders.
  For repeated edits in that chat and folder, also offer the text before the
  first edit to the same file. Date each copy by the edit time and keep it
  until the person saves or discards it. A deleted chat cannot resume writing.
- `desktop-folder-edit` and `desktop-folder-move` include `folder-edit`. Require all three batches.
  `folder_edit` changes one unique passage in .md, .txt or .csv after a fresh
  read in the same run. Use LF in the request. The desktop keeps UTF-8, BOM
  and line endings and refuses unsupported encodings, mixed line endings
  and possible formulas in new or altered CSV cells. Manual and successful
  cards give the first changed line and up to three surrounding lines per side.
  Each permission records read, create, change or move. Older grants start at read.
  Extending access requires explicit consent, even in Auto. That permission
  applies in every chat using the folder. The prompt must say so and explain
  that Auto can make later changes without asking.
  The native host flushes the former and intended versions as separate sealed
  values before naming them in the journal. Both count toward a 64 MiB limit
  per chat. Earlier apps cannot open the upgraded journal. Only entries marked
  as creations can go to the trash.
  Windows excludes competing writers. On Unix another program can still
  save between comparison and verification. A disconnected drive leaves the
  file reserved until recovery can read it again. Unexplained bytes leave
  the original available to save separately or discard. Recovery and Rewind
  stay available when editing is switched off. Rewind checks identity and chain
  on the selected branch, restores edits newest first and sends unchanged
  creations to system trash. It reports conflicts, keeps earlier messages
  as another version and restores the question above the unsent draft.
  The empty child ID ends a branch, even under the empty root ID.
  The sealed journal resumes files, chat and draft in order after restart.
  Retry a failed scan on folder refresh or when the app returns to the foreground.
  If the folder opens and a file is missing or replaced, keep its former text
  and name the omission. Unavailable files wait while other files go back.
  A paused Rewind allows sending and offers Try again or End here. End here
  names the remaining files and completes the chat and draft. If the last
  message changed during a pause or its saved ID is unavailable, wait for an
  explicit choice even after restart. The original list of runs stays fixed.
  Newer messages remain in the previous branch when the person continues.
  A drive that hangs during an OS call can delay all recovery results. The
  ten-second timeout limits how long the caller waits for the whole operation.
  It cannot interrupt a pending file read or write. Repeated attempts can
  occupy all sixteen workers until those calls return.
  Opening a card checks the grant, identity and bytes.
  A repeated step reconciles the receipt and never repeats the write.
  If a folder is taken off during a reply, the app refuses its open and later
  steps at the service at once, or reports a file that was made just before.
  Until the journal was asked, the reply says that the file is being checked.
  Auto is initially selected. Manual waits for a decision on the complete
  document and polls every 30 seconds until the run deadline. A finished
  write can be reconciled into the existing tool part even after Stop.
  `package/folder-create-ui.ts` selects its screens: Auto or Manual in the line
  under the message box, the question above the box, and the cards below the
  reply. `StepQuestion` in `FolderQuestion.tsx` is the frame of a question, and
  takes what is written as its children. Allow works only while all of it is
  drawn and its folder is known, and after half a second. A key held on a
  button answers once it is released. Every client can show the steps themselves.
  `package/folder-edit-ui.ts` selects the screens of changes: what goes and what
  comes in the question, the same above an opened file, "Rewind to here" in the
  menu of a message of one’s own, and the former text of a file whose change
  could not be verified, until it is saved or given up. Rewind undoes only the
  steps and files its sheet listed. For each step, `approved` names the folder
  grant, current path and action (`back` for changes and moves, `trash` for new
  files). All steps of a file must be approved. The sheet asks again if another
  file or step can now go back. Rewind names the files it left alone. Allow works only while the text is in the window.
  Rewind stays when the
  service switches changes off. A folder allowed for less is asked about once
  more at the first step that needs more, also in Auto.
  Stop revokes access locally before confirmation. Revocation or expiry
  discards cached text. Sign-out and account changes forget all permissions.
  A missing key requires explicit recovery. A sealed marker for each attached
  chat prevents silently dropping a folder even if the key is missing.
  No directory stays open after its last run. Reads queue per file and
  recheck permission on return. A stalled drive can occupy a bounded worker
  after the caller times out, but cannot hold the permissions lock.
  See `services/chat/openapi.yaml`.
  A reply works either in the cloud computer or in folders, so choosing one in
  the line under the message box takes the other off. The folders in that line
  and the list of trusted folders in the settings are staged like the engine,
  by `package/folder-ui.ts`. A saved chat keeps its folders with the
  permissions, a chat not begun with its draft. Send writes their ids into the
  message, and its run gets exactly these. If one cannot be given any more, the
  message waits in the queue and says so.
  Where the last reply read a folder that this device does not have, a line
  above the message box says that the question goes without it.
- Only `desktop-folder-move` adds `folder-move`, after all three earlier batches.
  Ask once for the broader permission with `folder.noticeMove`, even in Auto.
  This covers every chat that uses the folder. Use the same notice for
  `question.upgrade === "move"` on a narrower grant.
  Manual presents all `question.moves` pairs as plain paths, from and to,
  for one decision. Allow also needs the last pair to have been in view once.
  Report the result in words, with the pairs by name in the opened step: no
  cards for moved files. `movedOf` in `reply-parts.ts` reads what came of each
  pair from the fixed words for the model. See `#sample-sort`.
  `shownPath` in `engine/hidden.ts` marks hidden characters in a path and
  isolates each name of it for text direction. Before Rewind each file shows
  its current and former name. A name that a file only had in between is not
  told as a file. One that cannot be looked at now is told as not checked yet.
  The native host records file identities, sizes and modification
  times before review and checks again before renaming. An exclusive rename
  cannot replace a name. A locked file can prevent it. Unix applications with
  the file open keep their handle and may later save to the old name.
  A crash leaves the verified subset available for Rewind. `restore` gives
  the former name. Only empty subfolders with matching records are removed.
  A pure move checks metadata without opening the file contents. A change
  that preserves size and modification time can escape this check. Rewind
  also verifies the bytes for a chain containing a document write.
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

## Chat

What the service does, stores and sees, and which claims hold, is in its
[SPEC](../../../services/chat/SPEC.md). Of the app (`src/nsh/chat`):

- **Hardware proofs.** `hardware-check` decides whether one holds: `dcap-qvl` with a
  stricter comparison of dates and issuer. `aci-client` uses it for the installed apps,
  the CLI and the chat service, and `hardware-check/web.sh` builds it as WebAssembly
  for the web app, where a worker runs it (`chat-web/report-thread.ts`). Only builds for
  tests, with the feature `test-root`, can trust another root certificate than the
  vendor's; `chat-web/build.mjs` stops when a build to be shipped could. If it cannot be
  loaded or breaks, nothing is proven and nothing is sent.
- **Instances.** The settings name them in `addresses`. The app uses any that answers
  (`service/service.ts`), and each proves itself before anything is sent to it. The web
  app can reach no others, so publish it with a new address before that is used.
- **What stays on the device.** Drafts, queued messages and the account key are sealed:
  in the browser with a key in IndexedDB that cannot be extracted (`device-web.ts`),
  elsewhere by Rust with one in the system's key store (`device-native.ts`,
  `ext/chat-host/src/sealed_values.rs`). Without such a store they stay in memory and
  the app says so; nothing is written unsealed. The copy of the chats is the service's
  ciphertext. It may fail or be deleted, and is then read again.
- **The service decides, the copy is compared.** With each read the service says what there
  is (`sum`), and the device compares that with what it really holds whenever it matters
  (`service/chats.ts`), online or not. Nothing remembers that a copy was whole once. A chat
  that is not whole is read again, and if that does not help it shows what is there, says
  so (`Conversation.behind`), takes no new message and is marked in an export.
- **Nothing goes that the person was not shown.** Every change in a chat raises its number at the
  service (`Conversation.state`). It changes here only once all that came with it is on the screen. A
  question about a deletion takes it when it is put (`engine.asked`, `askedMessage`), and the
  deletion names it, also when it waited for a connection, and never a later one but for
  what this device wrote itself. If the chat is in another state by then, it is back in the
  list and the app says so. Deleting messages never deletes a chat: one with nothing left
  goes into the bin.
- **A mistake can be repaired.** What is deleted, erased or replaced stays at the service for 7
  days (SPEC, section 4), and Settings > Privacy and security > "Recently deleted" brings it back (`RemovedSheet.tsx`).
  Texts say "deleted", how long it can be brought back, and how long backups have it, and
  never that something is gone at once.
- **Few ways to delete.** `engine/trial.ts` has those that are not offered yet: by date, all chats,
  the whole bin, a message with all that follow. Each comes back after a review of its own.
  Whoever changes any of this runs more seeds of `service/no-loss.test.ts` than the tests do by
  themselves: it lets three devices do what people do while everything goes wrong that can.
- **Queue** (`unsent.ts`). A message written during a reply goes once that reply is whole,
  or once it was stopped before the message was written. Otherwise it waits for the user. One sent while the connection is being proven goes
  by itself after the proof. That permission belongs to the one message, is never
  stored, and ends with a failed proof, a stopped reply or a reload.
- **One record for each unsent message** (`engine/drafts.ts`, written by `unsent.ts`). From the
  first letter until the chat has it, a message is one sealed record on the device, in one of
  three states: `draft`, `waiting`, `sending`. Its id is the id of the message in the chat. Every
  step writes one record, so closing the app between two steps loses and doubles nothing.
  - *One owner.* Each record names its window, which holds the browser lock `window/<id>`
    while it lives. Only that window shows, writes, sends and removes it. When it ends, one
    other window gets the lock, goes on with its records, writes each with its own name, and
    then frees the lock. A draft goes into the field if that is empty, otherwise into the
    queue for the user. Windows tell each other when they open, so each waits for the end of
    every other. Phones and the desktop app have one window; who opens an account again there
    waits in the same way for the last words of the one before. No record is written without
    an owner, and a window that is closed takes no lock any more.
  - *On its way.* The record says `sending` before the request leaves. A Send shows at once;
    only the request waits for that note. If the device fails, or does not answer for 2
    seconds, the page says so, and the message goes all the same. It stays and waits for the
    user only if something else could come back: what it took in, or the old words of a
    waiting message that was changed. After a restart the chat is asked for the id of every message, also of
    drafts. What it has is removed here; what it does not have is shown as not sent, and
    never goes by itself.
  - *A lock that was lost.* Each write and removal names the revision that it follows, in one
    storage transaction, so a page that another one went on from changes nothing. A record that is
    written again after its removal does not count from 1 again. Each time a
    page shows again it asks who holds its lock. If that is not itself, it begins anew as
    another window and keeps only words that were never written, as a message of their own.
  - *Nothing is removed on a hint.* Words leave the device only because the chat has them, or
    because a person sent, moved or deleted them. Once a message may have been sent, another
    wording gets another id, so what arrives late takes only its own words away. An old record
    is removed only if it still says what was read, whatever its revision. That a chat is
    absent says nothing. A window that deletes a chat removes what it wrote itself. The others
    do the same once they hear of it. Only deleting all with its key clears the device whole.
  - *A picture that is missing* is kept as missing. The message waits and says so; it never
    goes without the picture unless the user removes it.
  - *Words taken into another message* ("Add to draft", a new wording). The new record names
    those that it `replaces`. From then on they do not count, and only afterwards are they removed. While a picture of
    theirs cannot be read, the new record is not written and the old ones stay.
  - *Several edits of one message that came back* wait one behind the other, at the version that
    the page shows. Cancel and Send act on the one whose words are in the field.
  - Records that cannot be read stay as they are. What versions before kept in one record for
    each place is turned into these at the start, each message by itself and the old record
    last, so it goes on after a cut. Those versions do not show the new records, but leave them alone.
  - What was not sent for a chat that is deleted while the app runs stays on the device,
    sealed, as long as the chat can be brought back, and waits for the user then. After that
    it is removed. If the app only finds at its start that the service has no such chat, it
    cannot tell a deleted one from one that never came to be: the words then wait on the page
    for a new chat.
- **New chat.** By design, the new chat page shows the greeting and message box without suggested prompts.
- **Notices on a closed device** (`push.ts`, `push-web.ts`, `app/host.js`, `app/notice.js`).
  Where the service offers it, a press on the switch for notices makes an address at the
  browser's push service and gives it to the service, which hears it again at every start.
  The note `chat.push` says whose it is, account and vault, and is there from before the
  address until it is certain that there is none: for that long a hidden page tells of
  nothing by itself. Whatever ends the address ends it in the browser first; `Chat.tsx` does
  so for a page that is locked, or has another account. The worker `notice.js` shows the one
  sentence; it answers no requests, so the page loads without it. An iPhone offers this only
  to a page on its home screen.
- **Changes to the list and to memory** are noted on the device, sealed, until the
  service has them (`HeadNote`, `SettingsNote` in `engine/stored.ts`). Only the fields
  that changed are sent, and of two changes the one that reaches the service last
  counts. A note that does not open is set aside, never replaced, and the settings say so. The id of a deleted memory stays for a year (`forgotten`), so that no other
  device brings it back. Unsaved edits in Memory stay in the open chat store when
  Settings closes. App lock closes that store, so Memory warns about losing edits
  when the lock is enabled.
- **Ways to pay** ("Paid by", `account-store.ts`, `Payers.tsx`). Each has a key of its
  own; a switch counts from the next request, and the app never pays from the balance
  by itself. On the desktop the keys stay in Rust (`ext/chat-host/src/sign_in.rs`), and
  the sign-in is that of the profiles (`account-login`). A key
  that is given up ends at the provider once no reply can be using it, on signing out at
  once; where that fails the app says so. RedPill gives the same key again for the same
  person, workspace, payment and installation, so one that is still used anywhere is
  never ended, and none ends while one is made.
- **Signing out** deletes the account's keys, drafts, queue and copy of the chats from the
  device; the installed apps delete the copies of all accounts. An expired sign-in deletes
  nothing, and a vault's key goes by itself only when the service says `vaultDeleted`.
- **Files and pictures.** Documents are read on the device, and models get only their text. Where a model may use the user's
  computer, the originals go to the service too, sealed, for that one reply (SPEC §5).
  PDFs are parsed apart from the chat: by pdf.js in a worker, on phones in a thread, and
  on the desktop by the program `ext/pdf-reader`, which gives up files and network on
  Linux. On macOS it asks for the same, which no test has confirmed yet, and on Windows
  nothing keeps it from either, so do not claim a sandbox for these two. Releases do not contain
  it. Pictures go out upright, without their metadata and with at most 2048 pixels on
  the longer side (`attachments.ts`).
- **Preview** (`preview`). What a reply made is hostile. `frame.html` shows it without an origin,
  scripts or anything that could load. Scripts run only in `run.html`, after the user
  asks, and only where the server sends `Connection-Allowlist` and the browser obeys it
  (Chromium 152 on a computer): a policy alone stops neither WebRTC nor name lookups, so
  do not offer scripts anywhere else. After a change to the script in `frame.html` run
  `node src/nsh/chat/preview/hash.mjs --write`.
- **Files beside the chat** (`preview/file.ts`, `FileView.tsx`). A file that a model gave, or that
  was attached, is as hostile as its page. It is judged by its bytes, every kind has a limit, and
  what can be framed goes into the same closed frame. In a browser pdf.js draws the pages of a PDF
  as pictures, in the worker that also reads its text (`documents/pdf-thread.js`); it gets the file
  and no address, runs nothing of it, and is ended when a page takes 20 seconds. The installed
  apps show a PDF's text alone. Of Word, PowerPoint and Excel files the text or the values show,
  and the view says so. Never show them as if that were their look. `tests/preview/pdf.spec.mjs`
  has the hostile PDFs. Where pdf.js leaves a part of a page out it only warns in the console;
  `pdf-warnings.js` stands before its worker and passes that on, so that the page says it. The
  reader of Excel files (`documents/office.ts`) is the same for the model and for the eye: a cell
  keeps its column or names it, and a formula without a saved result says so.
- **Colors of code** come from NSH, and in a browser from a worker with the same parser
  (`chat-colors`). A new version of NSH needs `chat-colors` and `code-language.ts` to
  follow; `chat-web/build.mjs` stops until they do.
- **Web server.** `stage-chat.mjs --service` and `stage-share.mjs` write `_headers` and
  `404.html`. After `nsh package`, `finish-web.mjs` puts them into the served folder and lets
  the browser load NSH's start files side by side, with a few words for who waits over a second.
  It also puts `notice.js` beside the page of the chats.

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

The native app's engine has no `Intl.PluralRules` (NSH 0.12) and knows only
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
