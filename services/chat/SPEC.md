# Chat service

The design of the chat service. API: [openapi.yaml](openapi.yaml). To run it: [README.md](README.md).

Clients seal requests to an attested instance. It calls the verified gateway with the user's key and stores only ciphertext.

## 1. Runs

- `PUT /v1/runs/{id}` starts a run. The id is a client-made UUIDv7. One transaction inserts it (unique per account) with the sealed user message, before the model is called.
- Repeating an id returns the existing run, on either instance, whatever else the request holds. Ids older than 24 h are refused; rows are purged after 48 h. Model requests are never resent, so a run is billed at most once.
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

Limits: 30 min per run, 1 active run per chat, 4 per account, 20 starts per minute, 32 MiB request, 10,000 messages, JSON 64 levels deep, 16 followers per run. A start needs room for its reply: 1 MiB of free storage, and 64 KiB in the record it continues. Memory is counted: finished runs leave early, the oldest first, beyond 16 MiB per account or 2 GiB per instance; if active runs fill an instance it refuses new ones for a moment. Bodies from the gateway and issuers have limits too.

## 2. Encryption

**Channel.** The gateway's OHTTP E2EE v3 and ACI report, unchanged: `createOhttpFetch` on web, the `ohttp` crate on desktop. Credential, path and body are sealed; there is no fallback.

**One deliberate difference: each instance creates its sealing key in memory at boot, never from KMS.** KMS gives the gateway's keys to every release its policy later admits, which could open recorded traffic. Ours die with the instance. So each instance has its own address, which also routes follow and cancel.

**Keys.**

- Account key: 32 random bytes made on the device. *It never reaches the service.*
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

**Rotation** replaces the account key, every wrap and all wrapped chat keys in one transaction. It cannot protect data already copied.

**Lost key.** Without device, passkey or code, chats are unrecoverable. "Start fresh" deletes them, never silently.

## 3. Models and accounts

- The gateway connection is TLS pinned to its attested key, using our Rust client plus the release list (§6). Requests send `aci_verified: true`; models come from TEE-only hostnames, for both brands.
- The issuer says who owns a credential: RedPill `/api/oauth/account`, Phala `/private_ai/self`, cached five minutes. The credential goes only to issuer and gateway, and is never stored.
- An account is `(issuer, user id)`. The two brands are not merged. Only sign-in keys work, as pasted keys may be shared.
- An issuer must return a stable user id and the client that issued the key.
- Gateway receipts live one hour in one replica's memory, so the service fetches each at once and checks body hashes. The client checks signature, keyset and verified upstream, but cannot tell that a receipt belongs to this text (§7).

## 4. Storage

Everything visible in the database, besides ciphertext sizes:

```sql
accounts (id, issuer, subject, seq, purged_seq, key_version, stored_bytes, created_at)
key_wraps(account_id, id, key_version, kind, wrapped, removal_verifier, created_at)
chats    (account_id, id, wrapped_key, key_version, seq, created_at, updated_at, deleted_at)
records  (account_id, chat_id, id, revision, seq, ciphertext, updated_at)
blobs    (account_id, chat_id, id, ciphertext, created_at)
runs     (account_id, id, chat_id, record_id, instance, state, error, lease_until, created_at, ended_at)
```

Titles, models, receipts and settings are ciphertext. openapi.yaml defines the content of each record (`StoredRecord`); [fixtures](fixtures/README.md) hold examples that client and service both replay. Temporary runs store only the run row, without chat or record.

- **Sync:** writes take the next `accounts.seq` under a row lock; clients read changes after a cursor.
- **Conflicts:** writes name the revision they replace; a stale one gets 409 and the client merges. Messages form a tree, so concurrent sends become versions.
- **Deletion** removes content rows, cancels the run and leaves an id-only marker for 90 days. Backups expire after 7 days.
- **Limits:** record 1 MiB, image 10 MiB, account 2 GiB, wrapped keys included; 64 key wraps. Documents store extracted text only.

The database is a managed Postgres near the instances, with verified TLS and 7-day recovery.

## 5. Behaviour

- **Title:** a short second model call in the first run, billed to the user, saved in the reply record. A user's title wins.
- **Context:** the client sends it. Version one reports "too long"; compaction comes later as a run kind.
- **Temporary:** no content is written. The reply stays in memory 10 minutes after it ends.
- **Notice:** open pages and the running desktop app watch the change feed and show a content-free "Your reply is ready". Web Push and phones follow.

## 6. Deployment and release list

- One static Rust binary in a digest-pinned image, built in CI with provenance and independently rebuilt to the same digest.
- Two dstack instances, updated one at a time after draining. KMS protects only the disk, which the service never writes.
- Trust settings are literals in the measured compose. Environment and `user_config` are treated as hostile; the only secrets are database and metrics credentials.
- The compose has no pre-launch script and no SSH access, and runs on the production OS.
- Logs are an allow-list: time, route, status, duration, random request id. Metrics are totals only.

**Release list (launch requirement).** A TUF repository, for standard expiry, rollback protection and key rotation. Clients use `tough` (Rust) and `tuf-browser` (web). Entries reuse the gateway's `measurements.json` fields: compose hash, OS image, boot registers, VM shape.

- It covers chat *and gateway* releases. The service enforces the gateway entries.
- Clients refresh daily and refuse unlisted releases or an expired list.
- Gateway releases, Rapid included, must be listed before rollout or chat stops.

Two of three people sign with hardware keys, never the release author alone. CI signs only the daily timestamp. We review `tuf-browser` ourselves before launch.

## 7. Threat model

| Party | Sees |
| --- | --- |
| Operator, database | §4 columns, sizes, times; can delete, withhold or roll back |
| Cloud host, network | Addresses, timing, sizes |
| Phala or RedPill account service | Credential, account, sign-in checks |
| Gateway and model hardware | Text of the current request |
| Gateway control plane | Key hash, model, token counts, price, prompt-cache key |

Remaining risks:

- **Web:** we serve the page, so a malicious one could steal keys. Attestation does not cover it; the desktop app is stronger.
- Whoever controls the gateway's key policy could admit a bad gateway release holding the same keys.
- **Per-reply proof:** only the service compares a receipt's body hashes with the text. That a receipt belongs to a reply therefore rests on the service's own attestation, not on the receipt alone.
- Hardware attacks, bugs in reviewed code, compromised devices, undetected rollback on a new device.

We may say: "Messages are encrypted on your device and opened only inside verified secure hardware. Chats are stored encrypted, and we do not have your key." Not "nobody can ever read them", nor anonymity.

## 8. Code

Rust, in `services/chat`: axum, tokio, sqlx, `ohttp`, RustCrypto, `tough`. Two extractions avoid copies:

- `aci-ohttp` in the gateway repository: the service side of the OHTTP layer.
- `aci-client` here, from `apps/desktop/cli`: verifier and pinned TLS.

For agent mode, unknown event and part kinds are ignored; nothing else is built.

## 9. First version

Web and desktop with text, images and everything above; not Web Push, compaction, phones or agent mode.

| PR | Accepted when |
| --- | --- |
| 1. `aci-ohttp`, `aci-client` | Gateway and desktop tests pass unchanged |
| 2. Attested skeleton, sign-in | Web and desktop verify a test CVM; a wrong release hash is refused |
| 3. Storage, sync, keys | Two devices converge; swapped or edited ciphertext fails; deletion leaves no content |
| 4. Runs | Client leaves, reply completes; double start on two instances makes one model call; a killed instance shows "interrupted" |
| 5. Release list | Expired, rolled-back and under-signed lists are refused |
| 6. Client unlock, real transport | Real passkeys on the §2 matrix; recovery on every client |
| 7. Production | Update during an active reply loses nothing; log scan finds no planted text; image rebuild matches |

Needed from outside:

- DNS for `chat.phala.com`. It is one configuration value; changing it later invalidates every passkey.
- OAuth client, redirect address and allowed origin at RedPill and Phala.
- A stable user id from each issuer (§3).
- npm release of the verifier with `/ohttp`; OS-image check in both verifiers.
- Database, two instances, signers with hardware keys.
- Production backups set up, and their 7 days checked. Only then may the bin in the app say after "Then the service deletes them for good": "Its backups of them expire 7 days later."
- Privacy and terms text.
