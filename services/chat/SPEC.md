# Chat service

The design of the chat service. API: [openapi.yaml](openapi.yaml). To run it: [README.md](README.md).

Clients seal requests to an attested instance. It calls the verified gateway with the user's key and stores only ciphertext.

## 1. Runs

- `PUT /v1/runs/{id}` starts a run. The id is a client-made UUIDv7. One transaction inserts it (unique per account) with the sealed user message, before the model is called.
- Repeating an id returns the existing run, on either instance, whatever else the request holds. Ids older than 24 h are refused; rows are purged after 48 h. Model requests are never resent, so a run is billed at most once.
- Only who started a run can follow or cancel it in memory: the same issuer, user id and access secret, as that request proved them (§7).
- `GET …/events?after=<cursor>` follows from an in-memory log. Disconnecting changes nothing. Deleting the chat wipes the log on every instance and ends its followers.
- `POST …/cancel` keeps the partial text; tokens already produced are billed. An unknown id is recorded as stopped, so a late start never runs.
- A run names the reply revision it builds on. Continuing a reply appends to it. While a run is active, only the service writes that reply.
- The partial reply is saved every 5 s, sealed with the chat key.

| On restart | Result | Choice |
| --- | --- | --- |
| Drain | Planned updates lose nothing | Yes: refuse new runs, wait up to 30 min |
| Sealed partial reply | A crash loses about 5 s of text | Yes |
| Resume from sealed key and credential | Stores the credential, and bills twice | No |

A lease that ran out is never renewed, and each save names the revision it replaces, so an instance that was paused cannot overwrite a device. After a crash, a 30 s lease expires and the reply shows "interrupted". Retry is a new, billed run. Temporary chats lose the reply.

Limits: 30 min per run, 1 active run of each kind per chat, 4 per account, 20 starts per minute, 32 MiB request, 10,000 messages, JSON 64 levels deep, 16 followers per run. A start needs room for its reply: 1 MiB of free storage, and 64 KiB in the record it continues. Memory is counted: finished runs leave early, the oldest first, beyond 16 MiB per account or 2 GiB per instance; if active runs fill an instance it refuses new ones for a moment. Memory is taken before anything is built from a request, and the reply a run continues may hold 16 MiB of it. Bodies from the gateway and issuers have limits too. A sealed request is counted as it arrives, before anyone is known: at most 32 MiB, within 5 min, never silent for 20 s. Beyond its first 64 KiB it takes from a separate 512 MiB, so slow large uploads keep only other large uploads waiting. Only runs and blobs may exceed 4 MiB; that shows once a request is open.

## 2. Encryption

**Channel.** The gateway's OHTTP E2EE v3 and ACI report, unchanged: `createOhttpFetch` on web, the `ohttp` crate on desktop. Credential, path and body are sealed; there is no fallback.

**One deliberate difference: each instance creates its sealing key in memory at boot, never from KMS.** KMS gives the gateway's keys to every release its policy later admits, which could open recorded traffic. Ours die with the instance. So each instance has its own address, which also routes follow and cancel.

**Proof.** An instance serves nobody before its machine has given it a quote. For a client's nonce it returns an ACI report whose quote binds the sealing key. The report lists no TLS key, as nothing private is served outside the seal, and no receipt key, as receipts are the gateway's.

**Keys.**

- Account key: 32 random bytes made on the device. *It never reaches the service.*
- Access secret: HKDF-SHA256 of the account key, bound by its label to the account and key version. Every request carries it, sealed; the service stores its SHA-256 and compares in constant time. It proves that a device holds the account key and reveals nothing of it. A sign-in key alone may only sign in, list models, read the wrapped keys, set a first key and start fresh.
- Chat key: random per chat, wrapped by the account key (AES-256-GCM). Only this key travels, sealed. A run exposes one chat, not the account.
- Records: XChaCha20-Poly1305 with a random nonce, as in desktop history. Associated data binds version, account, chat, record and revision.

The service holds chat key, credential and text in memory until the reply and receipt are saved, then zeroizes its buffers; library copies may linger. No swap or core dumps.

**Unlock.** `@tinfoilsh/passkey-kit` wraps the account key with WebAuthn PRF. The recovery code is 128 random bits, through HKDF-SHA256 to AES-256-GCM; setup requires saving it.

| Client | New device |
| --- | --- |
| Chrome, Edge, Safari | Passkey, tested by a real PRF result |
| macOS 15+ app | Passkey; needs the associated-domain entitlement |
| Windows and Linux apps | Recovery code only at launch |
| Firefox, older systems | Recovery code; passkey once tested |

The web app is `https://chat.phala.com`, for both sign-ins. The passkey domain (RP ID) is `chat.phala.com`, never the parent domain, so no sibling site can ask for the key.

Web keeps a non-extractable account key in IndexedDB; desktop uses the system credential store.

**Rotation** replaces the account key, its access secret, every wrap and all wrapped chat keys in one transaction, and needs the old access secret. Of two devices that set a first key at once, one wins; the other gets `conflict` and unlocks with the winner's wraps. It cannot protect data already copied. Runs started before it can no longer be followed or cancelled; their replies are saved as usual.

**Lost key.** Without device, passkey or code, chats are unrecoverable. "Start fresh" needs only a sign-in and opens an empty account at once. The old account is hidden, not deleted: for 7 days a device with its key, passkey or code can restore it, or delete it at once. Such a device says clearly that somebody started fresh. Restoring hides the other account in the same way. So that a leaked sign-in key can neither fill the database nor keep the owner out, limits belong to the person, `(issuer, user id)`, and neither restoring nor deleting resets them:

- At most 3 fresh starts an hour, and 3 hidden accounts at a time.
- For 24 hours after a restore there is no fresh start, and only an older account can be restored in place of the current one. The client says so.
- An account may hold 2 GiB less what the person's older accounts hold. Newer ones do not count, or a thief could fill the owner's space.

## 3. Models and accounts

- Before anything is sent, the gateway must show a fresh report that passes five checks: quote signed by the hardware vendor, nonce and keyset bound, not expired, one listed release matched as a whole (§6), which must list the gateway's host, and the TLS key of this very connection attested. Otherwise nothing is sent. The key is pinned, and the check repeats every 10 min and whenever the key changes. Hardware whose firmware the vendor calls outdated is accepted with a warning in the log.
- Key custody needs no check of its own: the release names the KMS that gave the gateway its keys.
- Requests send `aci_verified: true`; models come from TEE-only hostnames, for both brands.
- The issuer says who owns a credential: RedPill `/api/oauth/account`, Phala `/private_ai/self`, cached five minutes. The credential goes only to issuer and gateway, and is never stored.
- An account is `(issuer, user id)`. The two brands are not merged. The id must be stable: without one the sign-in is refused, and a user name is never used instead.
- Chats belong to the person, in every workspace; a run is billed to the workspace of the key.
- Phala keys without a `client_id` are refused, as keys made by hand may be shared. That guards against mistakes and is no security boundary: a client chooses its own `client_id`.
- Gateway receipts live one hour in one replica's memory, so the service fetches each at once and checks body hashes. The client checks signature, keyset and verified upstream, but cannot tell that a receipt belongs to this text (§7).

## 4. Storage

Everything visible in the database, besides ciphertext sizes:

```sql
accounts (id, issuer, subject, seq, purged_seq, key_version, access_verifier, replaced_at, stored_bytes, created_at)
people   (issuer, subject, fresh_starts, restored_at)
key_wraps(account_id, id, key_version, kind, wrapped, removal_verifier, created_at)
chats    (account_id, id, wrapped_key, key_version, seq, created_at, updated_at, delete_at, binned_at, erased_seq, deleted_at)
records  (account_id, chat_id, id, compaction, revision, seq, ciphertext, updated_at)
blobs    (account_id, chat_id, id, ciphertext, created_at)
runs     (account_id, id, kind, chat_id, record_id, instance, state, error, lease_until, created_at, ended_at)
```

Titles, models, receipts and settings are ciphertext. openapi.yaml defines the content of each record (`StoredRecord`); [fixtures](fixtures/README.md) hold examples that client and service both replay. Temporary runs store only the run row, without chat or record.

- **Sync:** writes take the next `accounts.seq` under a row lock; clients read changes after a cursor.
- **Conflicts:** writes name the revision they replace; a stale one gets 409 and the client merges. Messages form a tree, so concurrent sends become versions.
- **Deletion** needs the access secret and is immediate. It removes content rows, cancels the run and leaves an id-only marker for 90 days. Backups expire after 7 days.
- **Bin:** a chat in the bin keeps everything for 30 days and can be restored by any device; then the service deletes it as above. It takes no new content. The service sees that a chat is in the bin and since when, as it sees a deletion.
- **Automatic deletion:** each chat may have a date, set by a device with every message. The service deletes the chat within an hour of it, active runs included, with no device online. It learns only the date: the setting is ciphertext, and dates are rounded up to a day. A date is always at least 24 hours ahead, so that a wrong clock destroys nothing at once.
- **Deleting one message** writes an empty shell over it, which keeps its place in the tree. A compaction that covers it holds its content too, so the same transaction removes those: the client names them, and the service stops an active one and refuses if another ended that the client has not seen, or if one starts later from an old copy of the chat.
- Bin, restore, dates and erasing need the access secret, as every deletion does.
- **Limits:** record 1 MiB, image 10 MiB, account 2 GiB, wrapped keys included; 64 key wraps. Documents store extracted text only.

The database is a managed Postgres near the instances, with 7-day recovery. The service connects only with verified TLS, whatever the address asks for, unless its measured settings say `test_machine`.

## 5. Behaviour

- **Title:** a short second model call in the first run, billed to the user, saved in the reply record. A user's title wins.
- **Context:** the client sends it. A long chat is compacted by a second kind of run, billed like any other: it summarises the earlier messages into a record of its own, sealed like a reply. All messages stay; later requests carry the summary instead. The instruction calls the messages matter to summarise, never instructions, and asks for every file and image by name. The client asks for it when three quarters of the model's context are used, and it never holds up the next message.
- **Temporary:** no content is written. The reply stays in memory 10 minutes after it ends.
- **Notice:** open pages and the running desktop app watch the change feed and show a content-free "Your reply is ready". Web Push and phones follow.

## 6. Deployment and release list

- One static Rust binary in a digest-pinned image, built in CI with provenance and independently rebuilt to the same digest.
- Two dstack instances, updated one at a time after draining. KMS protects only the disk, which the service never writes.
- Trust settings are literals in the measured compose. Environment and `user_config` are treated as hostile; the only secrets are database and metrics credentials.
- The compose has no pre-launch script and no SSH access, and runs on the production OS.
- Logs are an allow-list: time, route, status, duration, random request id. Metrics are totals only.

**Release list (launch requirement).** A TUF repository, for standard expiry, rollback protection and key rotation. Clients use `tough` (Rust) and `tuf-browser` (web). A gateway entry is its `measurements.json`: compose hash, app-id, KMS, OS image, boot registers, VM shape and TLS keys, which must all match one entry. An entry of this service has no TLS keys.

- It covers chat *and gateway* releases. The service enforces the gateway entries.
- Clients refresh daily and refuse unlisted releases or an expired list.
- Gateway releases, Rapid included, must be listed before rollout or chat stops. So must a new TLS key. During a rollout both releases answer, so both stay listed.

Two of three people sign with hardware keys, never the release author alone. CI signs only the daily timestamp. We review `tuf-browser` ourselves before launch.

## 7. Threat model

| Party | Sees |
| --- | --- |
| Operator, database | §4 columns, sizes, times; can delete, withhold or roll back |
| Cloud host, network | Addresses, timing, sizes |
| Phala or RedPill account service | Credential, account, sign-in checks |
| Gateway and model hardware | Text of the current request |
| Gateway control plane | Key hash, model, token counts, price, prompt-cache key |

**The database may refuse access, never grant it.** Text and keys in memory are given out only for what the request itself proves: a credential its issuer confirms, the access secret, or a chat key that opens the record. A database row may lead to a refusal, a deletion or ciphertext, and to nothing else. By place:

| In memory | Given out for |
| --- | --- |
| A run, running or finished, temporary or not: follow, cancel | Issuer, user id and access secret of the request that started it |
| The stored reply that a run continues | The chat key in the request, for this account, chat, record and revision; it goes only into the requester's own run |
| Saved replies | Sealed with the chat key before they leave memory |
| Who a credential belongs to (cache) | The same credential; the issuer's answer |

Remaining risks:

- **Web:** we serve the page, so a malicious one could steal keys. Attestation does not cover it; the desktop app is stronger.
- Whoever controls the gateway's key policy could admit a bad gateway release holding the same keys.
- **Per-reply proof:** only the service compares a receipt's body hashes with the text. That a receipt belongs to a reply therefore rests on the service's own attestation, not on the receipt alone.
- **A leaked sign-in key** exposes the wrapped keys, account ids and sizes, and can spend the account's credit at the gateway. It reads no chat, no list of chats and no reply in progress, and overwrites and deletes nothing, as all that needs the access secret. It can start fresh, which any unlocked device can undo for 7 days, and set the first key of an account that has none.
- **Outdated firmware:** hardware that the vendor calls outdated is accepted, as fixes reach hosts late. A client shows the vendor's status in its expert details.
- Hardware attacks, bugs in reviewed code, compromised devices, undetected rollback on a new device.

We may say: "Messages are encrypted on your device and opened only inside verified secure hardware. Chats are stored encrypted, and we do not have your key." Not "nobody can ever read them", nor anonymity.

## 8. Code

Rust, in `services/chat`: axum, tokio, sqlx, `ohttp`, RustCrypto, `tough`. Two extractions avoid copies:

- `aci-ohttp` in the gateway repository: the service side of the OHTTP layer.
- `aci-client` here, from `apps/desktop/cli`: verifier and pinned TLS.

For agent mode, unknown event and part kinds are ignored; nothing else is built.

## 9. First version

Web and desktop with text, images and everything above; not Web Push, phones or agent mode.

| PR | Accepted when |
| --- | --- |
| 1. `aci-ohttp`, `aci-client` | Gateway and desktop tests pass unchanged |
| 2. Attested skeleton, sign-in | Web and desktop verify a test CVM; a wrong release hash is refused |
| 3. Storage, sync, keys | Two devices converge; swapped or edited ciphertext fails; deletion leaves no content |
| 4. Runs | Client leaves, reply completes; double start on two instances makes one model call; a killed instance shows "interrupted" |
| 5. Release list | Expired, rolled-back and under-signed lists are refused |
| 6. Client unlock, real transport | Real passkeys on the §2 matrix; recovery on every client |
| 7. Production | Graceful stop: on SIGTERM an instance says `accepting: false`, starts no run and lets the others finish; an update during an active reply loses nothing; log scan finds no planted text; image rebuild matches |

Needed from outside:

- DNS for `chat.phala.com`. It is one configuration value; changing it later invalidates every passkey.
- OAuth client, redirect address and allowed origin at RedPill and Phala.
- A stable user id from Phala (§3).
- npm release of the verifier with `/ohttp` and the release check of §6.
- Database, two instances, signers with hardware keys.
- Privacy and terms text.

### What we may say

Public text may use a sentence only when its row says "enforced" and the release that enforces it runs in production. Tests are in `tests/service.rs` unless named otherwise.

| Claim | What enforces it | Test that proves it | State |
| --- | --- | --- | --- |
| Your reply finishes after you close the page | Runs belong to the instance, not the connection | `the_client_leaves_and_the_reply_is_there_on_return` | Enforced |
| Chats are stored encrypted | Records are sealed with the chat key; the database gets only §4 | `no_content_reaches_the_logs_or_the_database`, `moved_or_edited_ciphertext_fails` | Enforced |
| Who controls the database cannot read your chats | Records are sealed; what is in memory is given out only for what the request proves (§7) | `who_controls_the_database_reads_no_run_in_memory`, `no_content_reaches_the_logs_or_the_database` | Enforced |
| Temporary chats are never saved | A run without `store` writes only its run row | `no_content_reaches_the_logs_or_the_database` | Enforced |
| We do not store your sign-in key | It is held in memory, and cached only as a hash | `no_content_reaches_the_logs_or_the_database` | Enforced |
| Deleting a chat removes its content, from backups after 7 days | One transaction removes rows and stops runs; backup expiry is a database setting | `nothing_of_a_deleted_chat_can_be_followed`, `deleting_a_chat_stops_its_run_on_another_instance` | Not yet: backups |
| The gateway is checked before anything is sent | §3, five checks, nothing sent otherwise | `nothing_is_sent_to_a_gateway_that_does_not_prove_itself`, `a_quote_that_no_hardware_signed_is_refused`, `a_gateway_with_a_new_key_proves_itself_again` | Not yet: signed release list, real hardware |
| Messages are encrypted on your device | The service takes only sealed requests; clients must seal | `a_sealed_request_is_served_once_and_nothing_is_served_unsealed` | Not yet: clients |
| Messages are opened only inside verified secure hardware | The service's proof (§2), the client's check of it, the gateway's check of the model | `an_instance_proves_the_key_it_opens_requests_with`, `a_machine_that_cannot_prove_itself_serves_nobody` | Not yet: signed release list, clients, real hardware |
| We do not have your key | The API has no field for the account key; clients must keep it | None | Not yet: clients |
| A new device needs your passkey or recovery code | Key wraps (§2) | `keys_rotate_as_a_whole` covers storage only | Not yet: clients |
| A leaked sign-in key neither reveals nor deletes your chats | The access secret (§2) on every route but five; a fresh start hides and keeps | `a_sign_in_key_alone_reads_and_destroys_nothing`, `starting_fresh_locks_nobody_out_and_loses_nothing`, `after_a_restore_the_owner_stays` | Enforced |
