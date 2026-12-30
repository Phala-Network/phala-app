# Chat service

The design of the chat service. API: [openapi.yaml](openapi.yaml). To run it: [README.md](README.md).

Clients seal requests to an attested instance. It calls the verified gateway with the user's key and stores only ciphertext.

## 1. Runs

- `PUT /v1/runs/{id}` starts a run. The id is a client-made UUIDv7. One transaction inserts it (unique per vault) with the sealed user message, before the model is called.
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

Limits: 30 min per run, 1 active run of each kind per chat, 4 per vault, 20 starts per minute, 32 MiB request, 10,000 messages, JSON 64 levels deep, 16 followers per run. A start needs room for its reply: 1 MiB of free storage, and 64 KiB in the record it continues. Memory is counted: finished runs leave early, the oldest first, beyond 16 MiB per vault or 2 GiB per instance; if active runs fill an instance it refuses new ones for a moment. Memory is taken before anything is built from a request, and the reply a run continues may hold 16 MiB of it. Bodies from the gateway and issuers have limits too. A sealed request is counted as it arrives, before anyone is known: at most 32 MiB, within 5 min, never silent for 20 s. Beyond its first 64 KiB it takes from a separate 512 MiB, so slow large uploads keep only other large uploads waiting. Only runs and blobs may exceed 4 MiB; that shows once a request is open.

## 2. Encryption

**Channel.** The gateway's OHTTP E2EE v3 and ACI report, unchanged: `createOhttpFetch` on web, the `ohttp` crate on desktop. Credential, path and body are sealed; there is no fallback.

**One deliberate difference: each instance creates its sealing key in memory at boot, never from KMS.** KMS gives the gateway's keys to every release its policy later admits, which could open recorded traffic. Ours die with the instance. So each instance has its own address, which also routes follow and cancel.

**Proof.** An instance serves nobody before its machine has given it a quote. For a client's nonce it returns an ACI report whose quote binds the sealing key. The report lists no TLS key, as nothing private is served outside the seal, and no receipt key, as receipts are the gateway's.

**Keys.**

- Account key: 32 random bytes made on the device. *It never reaches the service.*
- Access secret: HKDF-SHA256 of the account key, bound by its label to the vault and key version. Every request carries it, sealed; the service stores its SHA-256. It proves that a device holds the account key and reveals nothing of it. A sign-in key alone may only list models, list the vaults, make another one, and ask for a deletion that any use cancels.
- Chat key: random per chat, wrapped with AES-256-GCM under a key derived from the account key (openapi.yaml, `WrappedKey`). Only this key travels, sealed. A run exposes one chat, not the vault.
- Records: XChaCha20-Poly1305 with a random nonce, as in desktop history. Associated data binds version, vault (`account`), chat, record and revision.

The service holds chat key, credential and text in memory until the reply and receipt are saved, then zeroizes its buffers; library copies may linger. No swap or core dumps.

**Unlock.** A passkey wraps the account key: HKDF-SHA256 of its WebAuthn PRF output gives an AES-256-GCM key. openapi.yaml (`KeyWrap`) has the exact record. The recovery code is 128 random bits, through HKDF-SHA256 to AES-256-GCM; setup requires saving it.

| Client | New device |
| --- | --- |
| Chrome, Edge, Safari | Passkey, tested by a real PRF result |
| macOS 15+ app | Passkey; needs the associated-domain entitlement |
| Windows and Linux apps | Recovery code only at launch |
| Firefox, older systems | Recovery code; passkey once tested |

The web app is `https://chat.phala.com`, for both sign-ins. The passkey domain (RP ID) is `chat.phala.com`, never the parent domain, so no sibling site can ask for the key.

Web keeps a non-extractable account key in IndexedDB; desktop uses the system credential store.

**Rotation** replaces the account key, its access secret, every wrap and all wrapped chat keys in one transaction, and needs the old access secret. Of two devices that make a first vault at once, one wins: a request to make one names the vaults the device has seen, and gets `conflict` if there is another. Runs started before a rotation can no longer be followed or cancelled; their replies are saved as usual. A rotation cannot protect data already copied.

**Vaults.** An account key and all it opens are a vault. A person, `(issuer, user id)`, may have several side by side; the access secret of a request says which one it means. No vault hides, replaces or limits another. "Start fresh", after a lost key, just makes one more.

- *Before unlocking*, a signed-in device gets a list of the person's vaults: id, day made, day last used, key version, wrapped keys and a date of deletion if one was asked for. It tries the user's passkey or recovery code on them.
- *Nobody can slip in a vault of theirs.* A device uses a vault only if the user's own passkey or code opens a wrap and the service then accepts the access secret made from that key for that very id. A wrap copied into a vault of somebody else fails the second test. A device makes a vault only with a key it has just made itself, never because the service offers one, and asks the user first if there are vaults it cannot open.
- *Only for its operator* is there a way to mislead a device: who controls the database can let the owner's secret lead to another row. The service then names another vault id than the one the secret was made for, so the device stops. Nothing leaks even if it does not look: what the owner's keys sealed opens for nobody else, and the service refuses records that were sealed for another vault. A device keeps to the vault it used before and never changes to another by itself.
- *The client shows every vault* of the person, with both dates and a way to delete it, so that an owner sees one they did not make. It then says to sign out all other sign-ins.
- *Deleting* is immediate with the access secret. Without it, for a user who lost the key, a vault goes after 90 days in which nobody used it; any use cancels that.
- *Limits* bind only the making of vaults, so that nobody can use up what an existing one needs:

| Limit | Why |
| --- | --- |
| 3 new vaults per person in 23 hours; deleting one does not reset it | Once a stolen sign-in is revoked, its owner can make a vault within 24 hours |
| 2 GiB for each of a person's first 4 vaults, 64 MiB for each further one, never less later | One vault's content takes nothing from another. A small one grows when a large one is gone |
| A vault without chats that nobody used after the day it was made goes a day later | Leaves no litter |

Worst case: somebody who holds a sign-in key for `d` days makes a person hold 8 GiB + about 200 MiB × `d`. There is no fixed limit in total, because it would be a lock-out: full vaults of a thief would forbid the owner a new one, and the service cannot tell the two apart.

## 3. Models and accounts

- Before anything is sent, the gateway must show a fresh report that passes five checks: quote signed by the hardware vendor, nonce and keyset bound, not expired, one listed release matched as a whole (§6), which must list the gateway's host, and the TLS key of this very connection attested. Otherwise nothing is sent. The key is pinned, and the check repeats every 10 min and whenever the key changes. Hardware whose firmware the vendor calls outdated is accepted with a warning in the log.
- Key custody needs no check of its own: the release names the KMS that gave the gateway its keys.
- Requests send `aci_verified: true`; models come from TEE-only hostnames, for both brands.
- The issuer says who owns a credential: RedPill `/api/oauth/account`, Phala `/private_ai/self`, cached five minutes. The credential goes only to issuer and gateway, and is never stored.
- A person is `(issuer, user id)`. The two brands are not merged. The id must be stable: without one the sign-in is refused, and a user name is never used instead.
- Chats belong to the person, in every workspace; a run is billed to the workspace of the key.
- Phala keys without a `client_id` are refused, as keys made by hand may be shared. That guards against mistakes and is no security boundary: a client chooses its own `client_id`.
- Gateway receipts live one hour in one replica's memory, so the service fetches each at once and checks body hashes. The client checks signature, keyset and verified upstream, but cannot tell that a receipt belongs to this text (§7).

## 4. Storage

Everything visible in the database, besides ciphertext sizes:

```sql
people   (issuer, subject, vaults_made, searches, searched_on)
vaults   (id, issuer, subject, seq, purged_seq, key_version, access_verifier, limit_bytes, stored_bytes, created_at, used_on, deletion_asked_on)
key_wraps(vault_id, id, key_version, kind, wrapped, removal_verifier, created_at)
chats    (vault_id, id, wrapped_key, key_version, seq, created_at, updated_at, delete_at, binned_at, erased_seq, deleted_at)
records  (vault_id, chat_id, id, compaction, revision, seq, ciphertext, updated_at)
blobs    (vault_id, chat_id, id, ciphertext, created_at)
runs     (vault_id, id, kind, chat_id, record_id, instance, state, error, lease_until, created_at, ended_at)
```

Titles, models, receipts and settings are ciphertext. openapi.yaml defines the content of each record (`StoredRecord`); [fixtures](fixtures/README.md) hold examples that client and service both replay. Temporary runs store only the run row, without chat or record.

- **Sync:** writes take the next `vaults.seq` under a row lock; clients read changes after a cursor.
- **Conflicts:** writes name the revision they replace; a stale one gets 409 and the client merges. Messages form a tree, so concurrent sends become versions.
- **Deletion** needs the access secret and is immediate. It removes content rows, cancels the run and leaves an id-only marker for 90 days. Backups expire after 7 days.
- **Bin:** a chat in the bin keeps everything for 30 days and can be restored by any device; then the service deletes it as above. It takes no new content. The service sees that a chat is in the bin and since when, as it sees a deletion.
- **Automatic deletion:** each chat may have a date, set by a device with every message. The service deletes the chat within an hour of it, active runs included, with no device online. It learns only the date: the setting is ciphertext, and dates are rounded up to a day. A date is always at least 24 hours ahead, so that a wrong clock destroys nothing at once.
- **Deleting one message** writes an empty shell over it, which keeps its place in the tree. A compaction that covers it holds its content too, so the same transaction removes those: the client names them, and the service stops an active one and refuses if another ended that the client has not seen, or if one starts later from an old copy of the chat.
- Bin, restore, dates and erasing need the access secret, as every deletion does.
- **Limits:** record 1 MiB, image 10 MiB, vault 2 GiB or 64 MiB (§2), wrapped keys included; 64 key wraps. Documents store extracted text only.

The database is a managed Postgres near the instances, with 7-day recovery. The service connects only with verified TLS, whatever the address asks for, unless its measured settings say `test_machine`.

## 5. Behaviour

- **Title:** a short second model call in the first run, billed to the user, saved in the reply record. A user's title wins.
- **Context:** the client sends it. A long chat is compacted by a second kind of run, billed like any other: it summarises the earlier messages into a record of its own, sealed like a reply. All messages stay; later requests carry the summary instead. The instruction calls the messages matter to summarise, never instructions, and asks for every file and image by name. The client asks for it when three quarters of the model's context are used, and it never holds up the next message.
- **Web search:** off until the user turns it on for a message or a chat. The service, not the client, does it: the model asks, the service sends one short query, and the results go back to the model in the same run, 3 times at most. Emails, long numbers and keys are taken out of a query first. *That is a filter, not a guarantee:* the model writes the query from what it read, so names and topics of the chat can leave with it. The user sees every query, word for word, with its sources, in the reply. Pages are read as matter, never as instructions, and the model gets no other tool while it reads them. The provider is behind one interface and named in the measured settings; its key is a secret of the service.
- **Speech to text:** the client seals a recording, the service passes it to our own model through the verified gateway and returns the text. Nothing of it is stored. No recording goes to a model outside verified hardware: each request demands it, the TEE-only hostname enforces it, and the service sends nothing unless the gateway's report says that it honours the demand for recordings.
- **Temporary:** no content is written. The reply stays in memory 10 minutes after it ends.
- **Notice:** open pages and the running desktop app watch the change feed and show a content-free "Your reply is ready". Web Push and phones follow.

## 6. Deployment and release list

- One static Rust binary in a digest-pinned image, built in CI with provenance and independently rebuilt to the same digest.
- Two dstack instances, updated one at a time after draining. KMS protects only the disk, where the service writes nothing but the newest release list it has seen.
- Trust settings are literals in the measured compose. Environment and `user_config` are treated as hostile; the only secrets are the credentials for the database, the metrics and the search provider.
- The compose keeps dstack's `secure_time` on, with dstack OS 0.6.7 or later. The machine then gets no keys before time servers that authenticate themselves (NTS) agree on the time, and the clock runs on a counter that the host cannot move.
- The compose has no pre-launch script and no SSH access, and runs on the production OS.
- Logs are an allow-list: time, route, status, duration, random request id. Metrics are totals only. Every hour one line counts the people with more than 4 vaults and those who can make no more for now: many of either may mean stolen sign-ins. Another gives the hours that the release list has left; the alert levels are in its README.

**Release list (launch requirement).** A TUF repository, for standard expiry, rollback protection and key rotation. Clients use `sigstore-tuf` (Rust) and `tuf-browser` (web). A gateway entry is its `measurements.json`: compose hash, app-id, KMS, OS image, boot registers, VM shape and TLS keys, which must all match one entry. An entry of this service is `sealed-service-measurements/v1`: the same without TLS keys. It matches only a report that lists a sealing key and no TLS key, so neither kind passes for the other.

- It covers chat *and gateway* releases. The service reads the gateway entries every hour, and sends nothing to a gateway while it has no list that holds. The last list holds until it expires. The service keeps what it has seen in a directory that outlives it.
- Clients refresh daily, and once more before they refuse a release that is not listed. They refuse an expired list.
- Gateway releases, Rapid included, must be listed before rollout or chat stops. So must a new TLS key. During a rollout both releases answer, so both stay listed.
- Two of three people sign with hardware keys, never the release author alone. CI signs only which list is the newest. What its key could do if stolen, the expiries and the signing ceremony: [release-list/README.md](release-list/README.md).
- A test machine may name its gateway releases in its measured settings instead.

We review `tuf-browser` ourselves before launch.

## 7. Threat model

| Party | Sees |
| --- | --- |
| Operator, database | §4 columns, sizes, times; can delete, withhold or roll back |
| Cloud host, network | Addresses, timing, sizes |
| Phala or RedPill account service | Credential, account, sign-in checks |
| Gateway and model hardware | Text of the current request |
| Search provider, only if the user turned search on | The query, the service's address and the time; not the user, their address or the chat |
| Gateway control plane | Key hash, model, token counts, price, prompt-cache key |

**The database may refuse access, never grant it.** Text and keys in memory are given out only for what the request itself proves: a credential its issuer confirms, the access secret, or a chat key that opens the record. A database row may lead to a refusal, a deletion or ciphertext, and to nothing else. By place:

| In memory | Given out for |
| --- | --- |
| A run, running or finished, temporary or not: follow, cancel | Issuer, user id and access secret of the request that started it |
| The stored reply that a run continues | The chat key in the request, for this vault, chat, record and revision; it goes only into the requester's own run |
| Saved replies | Sealed with the chat key before they leave memory |
| Who a credential belongs to (cache) | The same credential; the issuer's answer |

Remaining risks:

- **Web search** gives words of a chat to a company outside verified hardware. Nothing technical binds what it keeps; only a contract does (zero retention). Queries sent close together may show that they come from one person. A malicious page can shape the answer and the next query.
- **Web:** we serve the page, so a malicious one could steal keys. Attestation does not cover it; the desktop app is stronger.
- Whoever controls the gateway's key policy could admit a bad gateway release holding the same keys.
- **Per-reply proof:** only the service compares a receipt's body hashes with the text. That a receipt belongs to a reply therefore rests on the service's own attestation, not on the receipt alone.
- **A leaked sign-in key** shows how many vaults a person has, the days they were made and last used, their wrapped keys, and which kinds of unlocking they have. It can spend the account's credit at the gateway, and once that is used up nobody gets new replies. Alone, it can neither read, change, hide nor delete an existing vault, nor stop its use. What it can do until it is revoked: make vaults, and so keep the person from making a *new* one, for up to a day longer; and leave them with only 64 MiB for it until the others are gone.
- **A vault unused for 90 days** can be deleted by whoever has the sign-in key: they ask, and nobody uses it. The service cannot tell a lost key from a long absence. Any device that comes back in time cancels it, and tells the user that somebody asked.
- **An old release list:** a stolen CI key can hide a withdrawal for up to 30 days. It cannot add a release. The host cannot do the same by setting the clock of the service back, as the setting that prevents it and the list of time servers are measured (§6). It rests on those servers: a host that also has the key of one of them could.
- **Outdated firmware:** hardware that the vendor calls outdated is accepted, as fixes reach hosts late. A client shows the vendor's status in its expert details.
- Hardware attacks, bugs in reviewed code, compromised devices, undetected rollback on a new device.

We may say: "Messages are encrypted on your device and opened only inside verified secure hardware. Chats are stored encrypted, and we do not have your key." Not "nobody can ever read them", nor anonymity. Where a user turns web search on, the client says that the queries leave the secure hardware, and to whom.

## 8. Code

Rust, in `services/chat`: axum, tokio, sqlx, `ohttp`, RustCrypto, `sigstore-tuf`. Two extractions avoid copies:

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
| The gateway is checked before anything is sent | §3, five checks, nothing sent otherwise | `nothing_is_sent_to_a_gateway_that_does_not_prove_itself`, `a_quote_that_no_hardware_signed_is_refused`, `a_gateway_with_a_new_key_proves_itself_again`, `only_releases_on_a_list_that_holds_are_accepted` | Not yet: a list signed by the real holders, real hardware |
| Messages are encrypted on your device | The service takes only sealed requests; clients must seal | `a_sealed_request_is_served_once_and_nothing_is_served_unsealed` | Not yet: clients |
| Messages are opened only inside verified secure hardware | The service's proof (§2), the client's check of it, the gateway's check of the model | `an_instance_proves_the_key_it_opens_requests_with`, `a_machine_that_cannot_prove_itself_serves_nobody` | Not yet: a list signed by the real holders, clients, real hardware |
| We do not have your key | The API has no field for the account key; clients must keep it | None | Not yet: clients |
| A new device needs your passkey or recovery code | Key wraps (§2) | `keys_rotate_as_a_whole` covers storage only | Not yet: clients |
| A leaked sign-in key can neither read, change nor hide your chats, nor delete them while you use them | The access secret (§2) on every route but four; vaults do not affect each other | `a_sign_in_key_alone_reads_and_destroys_nothing`, `vaults_leave_each_other_alone`, `a_vault_is_deleted_without_its_key_only_if_nobody_uses_it` | Enforced |
