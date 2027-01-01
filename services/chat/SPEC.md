# Chat service

The design of the chat service. API: [openapi.yaml](openapi.yaml). To run it: [README.md](README.md).

Clients seal requests to an attested instance. It calls the verified gateway with the user's key and stores only ciphertext.

## 1. Runs

- `PUT /v1/runs/{id}` starts a run. The id is a client-made UUIDv7. One transaction inserts it (unique per vault) with the sealed user message, before the model is called.
- Repeating an id returns the existing run, on either instance, whatever else the request holds. Ids older than 24 h are refused; rows are purged after 48 h. Model requests are never resent, so a run is billed at most once.
- Only who started a run can follow or cancel it in memory: the same issuer, user id and access secret, as that request proved them (§7).
- `GET …/events?after=<cursor>` follows from an in-memory log. Disconnecting changes nothing. Deleting the chat wipes the log on every instance and ends its followers.
- `POST …/cancel` keeps the partial text; tokens already produced are billed. An unknown id is recorded as stopped, so a late start never runs.
- A run on the side, for what to remember or to ask next, may bring a limit of its own. The service keeps to it, so nothing goes on and costs because a device went away. A client of somebody's own could use the separate count (below) for ordinary short messages. That is accepted: each is within those bounds, and who sends them pays for them.
- A run names the reply revision it builds on. Continuing a reply appends to it. While a run is active, only the service writes that reply.
- The partial reply is saved every 5 s, sealed with the chat key.

| On restart | Result | Choice |
| --- | --- | --- |
| Drain | A planned update loses nothing | Yes |
| Sealed partial reply | A crash loses about 5 s of text | Yes |
| Resume from sealed key and credential | Stores the credential, and bills twice | No |

A lease that ran out is never renewed, and each save names the revision it replaces, so an instance that was paused cannot overwrite a device.

**Before an update an instance is drained.** A reply may take 30 minutes, and nothing that ends a machine waits that long. So the operator first marks the instance in the database. At its next lease renewal, within 8 s, it says `accepting: false` and refuses new runs, and clients take the other instance. Everything else it still answers. With each renewal it writes down how many runs it has left:

1. `insert into draining (instance) values ('https://<instance>')`
2. Wait until `select unfinished, seen_at from draining` shows 0 with a new `seen_at`: 30 minutes at most. Ten minutes more, and no finished reply of a temporary chat is lost that somebody might still fetch.
3. Update the machine and check it. It stays drained.
4. `delete from draining where instance = 'https://<instance>'`, and then the next instance.

The mark can only turn new runs away, which the database can do anyway. If all instances are marked, by mistake or by whoever controls the database, nobody gets new replies until a mark is removed; clients say that the service is not available. Chats can still be read and written, and runs go on. A false count can make the operator stop an instance too early, and then what follows holds.

**When the process is asked to end (SIGTERM)** without that, it refuses new runs in the same way, lets its runs and their followers finish, and exits. After 75 s it marks the runs that are left as interrupted, with the text of their last save. More time is not to be had: the guest of dstack gives all containers 90 s together (systemd's default, for its `app-compose` service), however long the platform waits for the machine.

After a crash, a 30 s lease expires and the reply shows "interrupted". Retry is a new, billed run. Temporary chats lose the reply.

### Limits

Everything a request can take, and what stops it. Tests without a file are in `tests/service`, the others in the named file of `src`.

*Vault* means all requests that show the same access secret, by its hash, on one instance. A wrong secret counts for itself. Requests that show none are one group for each sign-in key, by its hash. So whoever stole a sign-in key uses up nothing of its owner's unlocked devices, not even with a vault of their own, and nothing of a device that signs in anew and gets a key of its own. Web searches are the exception: the operator pays for them, so they count for the person. *Instance* is one process.

The cost: a person may take more the more vaults and sign-in keys they have, and can make 3 vaults a day, like somebody with several accounts. The service cannot tell a thief from the owner, so it must not count them together. What holds in any case are the totals of an instance. For memory, nobody may hold more than would be left for all others: as an instance fills up, whoever holds most is refused first. Connections to the database have no such rule; requests wait for them in the order they came.

So nothing limits a person as such, and need not: made-up secrets are as many as somebody likes, with a single sign-in key. The load has the bounds of the instance, however many keys or secrets are shown: 4096 connections with one request each, 17 connections to the database, and the memory in the table. A request holds its connection to the database only while it works, never while it waits for a person or a vault. What a flood can still do is said below the table.

Four rules stand behind the table:

1. Nobody waits for a lock that somebody else holds (§4), and whoever waits for a lock keeps no connection from others. The one exception is Postgres's own: transactions that tell the instances of a change commit one after another.
2. Every byte is counted from its arrival until it is released: up to 64 KiB of a request or an answer as part of its connection, more in a budget. Not counted are the copies made while an answer is written out, at most one for each connection to the database, and one for each thread while an answer is filled up (§2).
3. What is not expected is refused.
4. A limit counts for what the request itself proves, never for what the database says of it. Only the starts of a minute, and the searches and steps of research of a day, are counted in the database, which can refuse service anyway (§7).

| Resource | Limit | For | At the limit | Test |
| --- | --- | --- | --- | --- |
| **Connections** | 4096, with 32 KiB of buffer each way; the program does not start unless it may open 8192 files, so the compose sets `nofile: 16384` | Instance | New ones wait | `server.rs`: `who_reads_nothing_is_dropped_and_makes_place`; `the_program_runs_from_its_settings` |
| Time to send a request's head | 60 s | Connection | Closed | None: hyper's own |
| Time a reader takes nothing | 20 s | Connection | Closed | The same as for connections |
| **Request size** | 32 MiB for a run, 10 MiB for a blob or a recording, 4 MiB for others; which of them shows once it is open | Request | `tooLarge` | `limits_hold_for_runs_too`, `ohttp.rs`: `a_request_that_says_it_is_too_large_is_not_read` |
| Time to arrive | 5 min, never silent for 20 s | Request | 408 | `ohttp.rs`: `requests_of_strangers_take_a_bounded_share_for_a_bounded_time` |
| Memory of requests, before anyone is known | 1 GiB. Twice the size counts beyond the first 64 KiB, which belong to the connection | Instance | 503 for large ones; small ones go on | The same |
| Large requests being opened | 4 | Instance | Waits | None |
| Fields of a request, before they are read | 100, and 64 KiB. What is not framed as a request is refused | Request | `invalidRequest` | `a_sealed_request_is_served_once_and_nothing_is_served_unsealed`, `ohttp.rs`: `a_request_has_few_fields_before_and_after_its_content` |
| Shape of a request | 10,000 messages, 32 records, JSON 64 levels deep | Request | `tooLarge`, `invalidRequest` | `limits_hold_for_runs_too`, `request.rs`: `a_list_is_checked_before_it_is_built` |
| Memory of requests seen, against repeats | About 100 bytes for 10 min each; no number is set. 1000 requests a second make 60 MB | Instance | | None |
| Hardware quotes | 4 at once | Instance | Waits 10 s, then `service` | None |
| Questions to an issuer | 64 at once, 10 s each | Instance and issuer | Waits 10 s, then `service` | None |
| **Requests at work** | 3, and so 3 connections to the database, to find the vault included | Vault | Waits 10 s, then `rateLimit` | `who_keeps_vaults_busy_keeps_nobody_else_waiting`, `who_stole_a_sign_in_key_keeps_its_owner_from_nothing` |
| Connections to the database | 17 for requests, 3 for readers of shared chats, 8 to save replies, 3 for leases and news, 1 for upkeep | Instance | Waits 5 s, then `service` | `who_keeps_vaults_busy_keeps_nobody_else_waiting` |
| Wait for a vault that is being changed | 5 s, without a connection to the database | Vault | `service` | The same |
| Time for another lock, for a transaction | 5 s, 30 s | Transaction | `service` | `store.rs`: `requests_are_hurried_and_upkeep_is_not` |
| Content removed at a time, after its 7 days | 1000 rows or 16 MiB, then a pause | Vault | Goes on until all is gone | `store/vaults.rs`: `a_large_deletion_leaves_the_vault_usable_and_may_break_off` |
| What one erasure names, how many dates one request sets | 1000 messages, 1000 compactions, 10,000 blobs; 1000 dates | Request | `tooLarge` | For dates, `a_chat_has_a_date_at_least_a_day_ahead` |
| **Runs** | 4 | Vault | `busy` | `a_vault_has_so_many_runs` |
| Runs in a chat | 1 of each kind | Chat | `busy` | `only_the_service_writes_a_reply_in_progress` |
| Starts, and stops of unknown runs | 20 a minute, on all instances | Vault | `rateLimit` | `a_vault_has_so_many_runs` |
| **Runs with a limit of their own** | 4 at once, 20 starts a minute on all instances. They take no place from the others. One that yields, for what to ask next, ends when another needs its place, and has 10 of the starts | Vault | `busy`, `rateLimit` | `a_run_keeps_to_its_own_limit_and_takes_no_place_from_messages`, `what_is_only_offered_gives_way` |
| What one may ask for | 60 s and 16 KiB of what the model writes, its reasoning included; nothing stored, no title, no tool | Run | `invalidRequest`. At its limit it ends: as failed, `timeout`, or cut off | The same, `only_a_small_run_on_the_side_has_a_limit` |
| **Web searches** | 50 a day in UTC, a measured setting, on all instances | Person | The model answers without | `a_search_that_is_not_made_ends_no_run` |
| | 3, each with 10 s, 256 KiB and 5 pages of 3000 characters; 2 MiB of the run's memory | Run | The same | `a_model_searches_three_times_and_answers`; none for the time |
| **Linked pages** | They count as searches | Person | The model learns of it, and says so | `a_page_that_cannot_be_read_says_why` |
| | 3, each once, with 20 s, 1 MiB and the first 64 KiB of the text, as JSON and with the numbers of its lines; 5 addresses to choose from; 4 MiB of the run's memory | Run | The model learns that there are no more and names what it did not read; the reply lists it too. More than 5: `invalidRequest` | `three_pages_are_read_and_the_model_learns_that_there_are_more`, `a_long_page_is_cut_and_says_so`; none for the time |
| | What the model has room for: three quarters of its context without what it has read and said, a token reckoned as one byte. Measured with three tokenizers, usual pages have 2.5 to 3.3 bytes a token, and one of numbers 1.1 to 1.6 | Page | Cut; under 2 KiB it is not opened | `a_model_gets_as_much_of_a_page_as_it_has_room_for` |
| | 10 searches and pages together, with those that came to nothing | Run | The model answers without | The first of these |
| **Deep research** (§5) | 1 | Vault | `busy` | `a_research_is_steered_and_ended_by_its_owner` |
| | So many steps a day in UTC as the measured settings say, on all instances, apart from the searches. None without that setting | Person | The report is written from what there is, and the reply says why it ended; without any page, `researchLimit`. 0 is off, and refused | `a_person_has_so_many_steps_a_day`, `without_steps_a_day_there_is_no_research` |
| | 6 steps, and in each 4 searches and 4 pages of 16 KiB as JSON; 12 of both with those that came to nothing; 8 KiB of notes a step; 864 KiB in the reply, in which a full plan fits; 8 MiB of the run's memory | Run | `invalidRequest`; the model has to write its notes; the report is written from what there is | `a_research_has_its_conditions`, `a_full_plan_fits_a_reply` |
| Time to look things up | 20 min. The report has the rest of the run's 30 | Run | The report is written from what there is, and the reply says so | None |
| What the user says meanwhile | 10 at a time, 2000 characters each | Run | `rateLimit`, `invalidRequest` | `research.rs`: `what_the_user_adds_waits_and_has_limits` |
| Passages that a reply names | 12 of a page, 600 characters each | Page | Left out | None |
| **A computer** (§5) | 1, which one run has at a time | Vault | The model learns that it is busy | `one_run_has_the_computer_and_the_next_finds_it` |
| Wait for a blank one | 10 s, and 3 that prove nothing | Step | The model learns that none is free | `a_computer_that_proves_something_else_gets_nothing`, `a_fault_of_ours_wastes_no_computers` |
| Steps | 30, each saved before it begins. 128 KiB free in the reply's record | Run | The model answers without | `a_run_with_a_computer_has_its_conditions` |
| A command | 2 min, or up to 10 as the model asks; 10 MiB of output; what the computer itself allows ([its README](../computer/README.md)) | Command | Ended, and the model learns why | `what_goes_wrong_in_a_step_is_told_and_the_run_goes_on` |
| What the model writes for a step, and reads of it | 64 KiB; 16 KiB, the beginning and the end | Step | Refused; cut | The same |
| What the reply has of a step, and followers get | 4 KiB each of input and output, as JSON; of the output 768 bytes every 100 ms | Step | Cut, and marked so | The same, `output_never_shows_beside_silence` |
| Files out; one file in or out | 10; 10 MiB | Run; file | The model learns of it | The same as for steps and commands |
| Its saved files | 64 MiB as an archive, in 8 blobs that count as the vault's; 60 s to save them. A save needs room for the old and the new ones at once, so a nearly full vault cannot save | Vault | Not saved. The last save stays, and the reply says so | `a_save_that_breaks_off_changes_nothing`; none for the time |
| Files that a message brings for it | 10 for a run, each up to 10 MiB, 64 MiB for all runs that wait; they do not count as the vault's. They go with the end of the run, or an hour after they came | Run, vault | `tooLarge`, and the device asks without the computer | `files_of_a_run_that_never_starts_go`, `what_a_message_brings_is_for_its_own_run_alone` |
| Memory for it | 36 MiB, from the first step on: a piece of a save four times, and the text of the steps | Run | The model learns that the computer does not work now | None |
| A file that a step edits | 1 MiB, before and after | Step | Refused, and the model learns why | `a_part_of_a_file_is_changed_and_the_rest_stays` |
| Recordings at the model | They are requests at work, so 3, each for 2 min and with its memory still counted as a request's | Vault | `rateLimit`, `timeout` | None for the time |
| Time of a run | 30 min | Run | Ends as failed, `timeout` | None |
| Memory of runs and followers | 512 MiB, or as much as is left for all others | Vault | `rateLimit`, `service` | `allowances.rs`: `whoever_holds_most_is_refused_first` |
| | 2 GiB. It is taken before anything is built, and finished runs give way, the oldest first | Instance | `service` | `registry.rs`: `finished_runs_give_way_and_running_ones_do_not`, `request.rs`: `memory_is_taken_before_a_reply_is_built` |
| Memory of finished runs | 16 MiB, for 10 min | Vault | The oldest go | `registry.rs`: `a_vault_keeps_its_newest_finished_runs` |
| Reply that a run continues | 16 MiB in memory, 64 KiB free in its record | Run | `tooLarge` | `request.rs`: `memory_is_taken_before_a_reply_is_built` |
| Followers | 16 | Run | `rateLimit` | `registry.rs`: `a_run_has_a_limited_number_of_followers` |
| Bodies from gateway and issuer | 1 MiB, or less | Response | The call fails | `an_event_without_an_end_is_not_collected` |
| **Answers being sent**, beyond 64 KiB. What is large in the database is counted before it is read | 128 MiB, or as much as is left for all others | Vault | `rateLimit`, `service` | `who_stole_a_sign_in_key_keeps_its_owner_from_nothing` |
| | 1 GiB, each for 5 min | Instance | `service` | `answer.rs`: `an_answer_is_counted_until_it_is_sent` |
| Page of changes, of vaults | 8 MiB or 500 changes; 10 vaults | Request | `more` | For vaults, `store/vaults.rs`: `a_small_vault_grows_when_a_large_one_is_gone` |
| Wait for changes | 50 s, without a turn or a connection to the database | Request | An empty page | `two_devices_converge` |
| **Disk**: a vault | 2 GiB or 64 MiB (§2). A record or blob counts at least 4 KiB. A run needs 1 MiB free | Vault | `storageFull` | `limits_hold_for_runs_too`, `vaults_leave_each_other_alone` |
| Chats and projects, with the markers of deleted ones | 20,000 | Vault | `storageFull` | `store/chats.rs`: `a_vault_holds_so_many_chats` |
| Key wraps | 64 of 8 KiB | Vault | `tooLarge` | None |
| **Devices that are told of replies** | 20, each with an address of 2 KiB | Vault | The one not heard of for longest goes | `store/push.rs`: `a_vault_keeps_the_devices_it_heard_of_last` |
| Notices being sent | 64 replies, each for 10 s and to 20 devices | Instance | Not sent | None |
| New vaults | 3 in 23 hours, on all instances | Person | `rateLimit` | `vaults_leave_each_other_alone` |
| **Shared chats** (`shares.rs`): a copy | 20 MiB, sealed, with its pictures. It counts as part of the vault | Copy | `tooLarge` | `links_have_limits` |
| Links | 100 that work, 20 new ones a day in UTC, 30 days at most | Vault | `storageFull`, `rateLimit`, `invalidRequest` | The same |
| Readers at the database | 3 connections of their own; 2 for one link | Instance, link | Waits 5 s, then `service`, `rateLimit` | `readers_never_hold_up_an_owner` |
| Memory of copies being sent | 256 MiB, or as much as is left for all others; 64 MiB for one link | Instance, link | `service`, `rateLimit` | `shares.rs`: `one_link_leaves_room_for_others_and_has_so_much_a_day` |
| What a link gives out | 2 GiB a day in UTC | Link and instance | `rateLimit` | The same |
| Rows of runs | Kept for 48 h, so 57,600 at most | Vault | | None |

Together an instance takes at most about 6 GiB of memory (§6). What these limits do not cover is one stranger with many connections. They can keep others waiting for a connection, for the room of large requests, for one of the 4 hardware quotes, which a new device needs, and for one of the 64 questions to an issuer, without which nobody signs in whose last answer is older than 5 minutes. Limits per network address belong in front of the service, which sees no addresses it could trust.

## 2. Encryption

**Channel.** The gateway's OHTTP E2EE v3 and ACI report, unchanged: `createOhttpFetch` on web, the `ohttp` crate on desktop. Credential, path and body are sealed; there is no fallback.

**One deliberate difference: each instance creates its sealing key in memory at boot, never from KMS.** KMS gives the gateway's keys to every release its policy later admits, which could open recorded traffic. Ours die with the instance. So each instance has its own address, which also routes follow and cancel.

**Proof.** An instance serves nobody before its machine has given it a quote. For a client's nonce it returns an ACI report whose quote binds the sealing key. The report lists no TLS key, as nothing private is served outside the seal, and no receipt key, as receipts are the gateway's. The web app has the report checked in a worker of the same build, as that keeps a processor busy for a moment. The page makes the nonce, judges the result and seals; a worker that fails, stays silent or is of another build proves nothing. A phone can take the worker away while the page sleeps: when the page is seen again, one that gives no sign of life within five seconds is replaced. The certificates of the hardware's maker come from the network. While they are missing nothing is sent, and a reply counts as not checked and is checked again when the connection is back or its chat is opened. The same goes for certificates that do not hold at the device's time, because its clock is wrong or they came outdated: the quote is then verified once more at the times the certificates themselves name, which only tells this case from a contradiction and never passes a check, and the app asks to check the device's date and time. What else is wrong with its proof refutes it for good.

**Keys.**

- Account key: 32 random bytes made on the device. *It never reaches the service.*
- Access secret: HKDF-SHA256 of the account key, bound by its label to the vault and key version. Every request carries it, sealed; the service stores its SHA-256. It proves that a device holds the account key and reveals nothing of it. A sign-in key alone may only list models, list the vaults, make another one, and ask for a deletion that any use cancels.
- Chat key: random per chat, wrapped with AES-256-GCM under a key derived from the account key (openapi.yaml, `WrappedKey`). Only this key travels, sealed. A run exposes one chat, not the vault. **A run with a computer exposes two things: that chat, and all files of the computer,** which are stored like a chat with a key of their own. That is the price of files that stay between chats. As the computer is on unless the user turns it off, this holds for every reply in a stored chat by a model that takes tools, whether it uses the computer or not: the device may be gone when the model decides. A device leaves it out while it does not know that the user has not turned it off.
- Records: XChaCha20-Poly1305 with a random nonce, as in desktop history. Associated data binds version, vault (`account`), chat, record and revision; for a blob its id in place of the last two.
- Secret of a computer: HKDF-SHA256 of the key of its files and of the TLS key that the machine proved. So each machine has its own, every instance can make it during a run, and none is stored.

The service holds chat key, credential and text in memory until the reply and receipt are saved, then zeroizes its buffers; library copies may linger. No swap or core dumps.

**Sizes and times.** A seal hides the text, not its size. If each word of a reply travels on its own, its size shows the length of the word and its time the rhythm of the model. From that alone [one attack](https://arxiv.org/abs/2403.09751) reconstructed 27% of an assistant's answers, and [another](https://arxiv.org/abs/2511.03675) recognised topics. So sizes and times are made even (`sizes.rs`):

| What | How | Size |
| --- | --- | --- |
| Request | The client adds zero bytes after the Binary HTTP message (RFC 9292 §3.8). The service takes requests without them too | The next step |
| JSON answer, errors included | Spaces after the JSON | The next step |
| Status and header fields of an answer | A field `padding`, which nobody reads. An answer without content is filled to the total of a small one with content | A multiple of 256 bytes |
| Blob | Zeros after it and its size in `content-size`, if the client asks with `accept-padding: ?1` | The next step |
| Events of a run | One piece every 100 ms while somebody follows, with all events since the last one, or none. A comment fills it | 1 or 2 KiB, or the next step |

Steps are 4, 8, 16, 32 and 64 KiB; above, those of [Padmé](https://petsymposium.org/popets/2019/popets-2019-0056.php), at most 3.2% more. `fixtures/sizes.json` has samples for every client. Content is filled inside its own piece, not by the header, because the seal closes status, fields and each piece of content one by one and shows the length of each. Fixed sizes rather than random ones, which average out over many messages.

Measured with 200 streams at once, each of 50 words a second for 30 s, against a stream that sends each word at once:

| | Each word at once | Every 100 ms |
| --- | --- | --- |
| Bytes on the wire, each stream | 5.1 KB/s | 10.5 KB/s while the model only writes |
| Delay that the service adds | 0.5 ms on average, 5 at most | 51 ms on average, 103 at most |
| Processor time for all 200 streams, without the runs themselves | 4.2 s, 13% of a core | 1.6 s, 5% of a core |

What stays visible: that somebody chats, when and how often; how long a reply takes; the step of a request, which grows with the chat; whether an answer has content, to whoever sees the pieces of the seal; a web search, if its list of results needs more than 1 KiB, and then the step of that list; a linked page that was read, and the step of its text; a receipt above 1 KiB, and its step; a model that writes more than about 110 words a second; the step of the text so far when somebody comes back to a run; the exact size of a shared copy, and of blobs and requests of clients that do not fill them up. **The way from the service to the gateway is not evened out:** there the words still come one by one, over TLS.

A relay (RFC 9458) between client and service could hide the user's network address from the service and its host. It would not hide the account, which the sealed credential names, nor sizes and times. There is none, and no setting for one.

**A shared chat** is a copy that the user's device makes, sealed under a key of its own (§5). The link is `<share page>/#1<secret>`: 32 random bytes in base64url. HKDF-SHA256 of the secret, without salt, gives with the label `phala-chat share id v1` the copy's id, 16 bytes in the form of a random UUID, and with `phala-chat share key v1` its key. The key seals this one copy, so AES-256-GCM with a random nonce of 12 bytes does, which every browser has: `version (1 byte, 1) || nonce || output`, with the associated data `{"share":"<id>","v":1}`. What is sealed: the length of the JSON (4 bytes, big-endian), the JSON, and the pictures it names, one after another. The JSON has `version`, `title`, `sharedAt`, `expiresAt` and `messages`, each with `role`, `model`, `text`, `attachments` and `sources` (`share/copy.ts` of the client). The service keeps the secret too, sealed with the chat's key as a blob whose id is the copy's, so that the user's other devices can show the link again. *It never gets the secret itself, nor the key.*

**Unlock.** A passkey wraps the account key: HKDF-SHA256 of its WebAuthn PRF output gives an AES-256-GCM key. openapi.yaml (`KeyWrap`) has the exact record. The recovery code is 128 random bits, through HKDF-SHA256 to AES-256-GCM. A vault may start with a passkey alone, so that a person can chat at once; until they save a recovery code, losing the passkey loses the vault, and the client goes on offering one. The service never removes the last wrap, nor the last recovery wrap.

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
- *Deleting* with the access secret takes effect at once (§4). Without it, for a user who lost the key, a vault goes after 90 days in which nobody used it; any use cancels that.
- *A device forgets a vault only when the service says that it was deleted*, `vaultDeleted`. When a device deletes a vault with its access secret, the service makes a mark from that secret and the vault's id (HKDF-SHA256) and keeps it for 90 days. It says `vaultDeleted` only to a request with the same sign-in and secret, and only if the mark fits them. So the word is always that of a holder of the key: who controls the database can delete a vault, but cannot make a device delete its key. The answer names the vault, and the device compares it with its key's. That a vault is not listed, or that the secret opens nothing (`locked`), proves no deletion: the key may have been replaced, the vault deleted without its key after 90 unused days, the database restored, or the person's user id changed. The device then keeps its key and its copy and shows the vault as locked.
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
- For both brands the service talks to one gateway, which serves only models that run in verified hardware. Requests send `aci_verified: true`.
- Every model request names a `prompt_cache_key`, from which the gateway makes the fingerprint that its control plane sees (§7). Without one it would take the beginning of the conversation. The turns and summaries of a stored chat share a value derived from the chat's key; it cannot be guessed, nor traced to the chat's id. Temporary chats and titles have a random one for each run.
- Which machines may serve a model is decided by the gateway's signed list of model releases. The gateway holds a model to it only if the list names that model, so the service asks for the list with every check of the gateway, offers only the models that the list enforces, and sends nothing for any other. So its list of models may be up to 10 min old. It relies on the list only if the gateway has confirmed within 24 hours that it is the newest.
- The issuer says who owns a credential: RedPill `/api/oauth/account`, Phala `/private_ai/self`, cached five minutes. The credential goes only to issuer and gateway, and is never stored.
- A person is `(issuer, user id)`. The two brands are not merged. The id must be stable: without one the sign-in is refused, and a user name is never used instead.
- Chats belong to the person, in every workspace; a run is billed to the workspace of the key.
- Phala keys without a `client_id` are refused, as keys made by hand may be shared. That guards against mistakes and is no security boundary: a client chooses its own `client_id`.
- Gateway receipts live one hour in one replica's memory, so the service fetches each at once. It passes on only one that names the bodies sent and received, the model asked for and a route to it, and says that the upstream was verified because it had to be. Without one a reply counts as not proven. That is found out after the reply, never before it is sent. The client checks signature, keyset and verified upstream, but cannot tell that a receipt belongs to this text (§7).

## 4. Storage

Everything visible in the database, besides ciphertext sizes:

```sql
people   (issuer, subject, vaults_made, searches, searched_on, research_steps, researched_on)
vaults   (id, issuer, subject, seq, purged_seq, key_version, access_verifier, limit_bytes, stored_bytes, shares_made, shares_made_on, restored_to, restored_seq, restored_next, created_at, used_on, deletion_asked_on, deleted_at, deletion_mark, evicted_at)
key_wraps(vault_id, id, kind, wrapped, removal_verifier, created_at)
chats    (vault_id, id, wrapped_key, key_version, seq, created_at, updated_at, delete_at, binned_until, erased_seq, deleted_at)
records  (vault_id, chat_id, id, compaction, revision, seq, ciphertext, updated_at)
blobs    (vault_id, chat_id, id, ciphertext, erased, erased_at, created_at)
old_records(n, vault_id, chat_id, id, revision, ciphertext, removed_at)
shares   (id, vault_id, chat_id, sealed_link, ciphertext, created_at, expires_at, ended_at, removed_at)
share_ids(id)
runs     (vault_id, id, kind, chat_id, record_id, instance, state, error, lease_until, created_at, ended_at, limited, research)
draining (instance, unfinished, seen_at)
computers(address, vault_id, run_id)
push_addresses(vault_id, id, kind, address, address_hash, key_version, renewed_on)
run_files(vault_id, run_id, id, ciphertext, created_at)
```

Titles, models, receipts and settings are ciphertext. openapi.yaml defines the content of each record (`StoredRecord`); [fixtures](fixtures/README.md) hold examples that client and service both replay. Temporary runs store only the run row, without chat or record; `limited` tells those with a limit of their own, which a device starts by itself. `draining` names the instances that an operator wants to empty, and how many runs each still has. `computers` has the machines for agents (§5): a row without a vault is a blank one. It shows which vault has which machine. `research` tells that a run is a deep research, and `research_steps` how many steps of one a person had that day. `push_addresses` shows how many devices of a vault are told of replies, by whose push service, where that reaches them, and the last day each was used. With `runs`, which names a reply's chat by its id and the time, it shows when which device may have been told of which chat. `run_files` has what a message brings for the computer, sealed with the key of the computer's files, as long as its run needs it.

- **Sync:** writes take the next `vaults.seq` under a row lock; clients read changes after a cursor. Each answer is one consistent state of the database, and its cursor belongs to that state.
- **No vault waits for another.** A transaction locks one vault, or one person to make a vault or count a search, and whoever waits for either holds no connection meanwhile. A statement that changes rows of several vaults is short and passes over what is locked: renewing leases, ending the runs of an earlier process, removing old runs and people. The rest of the upkeep takes one vault at a time, and leaves a busy one for the next hour.
- **Conflicts:** writes name the revision they replace; a stale one gets 409 and the client merges. Messages form a tree, so concurrent sends become versions.
- **A device never takes its copy for the truth.** With the changes of a chat, and with the list, the service sends a `sum` over the ids and revisions of what there is, and the device compares it with what it really holds, each time it matters. A lost file, a cut answer or an old copy so shows as a gap, also offline. It protects against faults, not against an operator who lies: whoever controls the database can leave something out and send the sum of the rest (§7).
- **The service decides what goes.** To delete a chat, erase messages or set dates, a device names the `state` of the chat that its user was shown. If anything in it changed since, nothing happens, and the user is asked again. A state never comes back for other content, not even after a restore of the database. The same request once more, after an answer that was lost, does nothing new and is no error.
- **Deletion** needs the access secret. From one transaction on nobody sees a deleted chat: its runs are stopped, its links end, and an id-only marker stays for 90 days.
- **No request removes content.** What a person deletes, erases or replaces stays for 7 days where nobody sees it: a deleted chat with its key, also one whose time in the bin was over; an erased message with its images; each revision of a message that another one took the place of, by a device or by a run (`old_records`). Any device with the key of the vault can list it and bring it back (`/v1/removed`), links excepted. Then the hourly upkeep removes it bit by bit, about half a minute for each GB, while the vault can be used, and it is in backups for up to 8 days more. So content is gone for good up to 15 days after its deletion, and no text says sooner. The record that describes a chat (§5, title), a project or the settings is replaced and not kept: so a file that is taken out of a project, earlier instructions and a remembered entry that was deleted cannot be brought back. The app says so before a file goes.
- **The database keeps to the 7 days, whatever release runs** (`0012_kept.sql`): it passes over what an upkeep wants to remove earlier, be it of an older release beside a newer one. Only `evict` may, for room, and then the list says so. What an older release is asked to delete itself is not covered, so the two do not run side by side ([deploy/README.md](deploy/README.md)).
- **An image that had to go before its message was brought back** leaves an empty place that says so, and the chat goes on.
- **When a vault is full**, what is new takes the place of the oldest that is hidden, in the same transaction, and never of anything that people see. Then it goes before its 7 days are over, and the list says so. Until it is gone, it counts as stored.
- **Deleting the whole vault** is final. Its keys go in one transaction, and the same request removes the content. For 90 days its row stays (ids, days, sizes, the hash of its access secret, the mark of §2). Backups of it expire after up to 8 days.
- **Bin:** a chat in the bin keeps everything for 30 days and can be restored by any device; then the service deletes it as above. It takes no new content. The service sees that a chat is in the bin and since when, as it sees a deletion.
- **Automatic deletion:** each chat may have a date, set by a device with every message. **For now the service passes over every date:** no app offers the setting, and a date from before is seen nowhere. When it is offered again, the service deletes the chat within about an hour of it, active runs included, with no device online. It learns only the date: the setting is ciphertext, and dates are rounded up to a day. A date is always at least 24 hours ahead, so that a wrong clock destroys nothing at once.
- **Deleting one message** writes an empty shell over it, which keeps its place in the tree. A compaction that covers it holds its content too, so the same transaction removes those: the client names them, and the service stops an active one, and refuses one that starts later from an old copy of the chat. The message, its images and the compactions are hidden from then on, and removed after 7 days.
- Bin, restore, dates and erasing need the access secret, as every deletion does.
- **Ids of links** stay for good. `share_ids` has the id of every link ever made and nothing else: not whose it was, of which chat, or when. It is written with the link and outlives it, whether the link was turned off, ran out, was removed, or went with its chat or vault. So nobody can ever store another copy under an address that somebody has.
- **Projects** are chats to the service: a key, records and blobs under an id. It cannot tell which is which, so everything said of a chat here holds for a project.
- **The files of a computer** are stored in the same way, and everything said of a chat holds for them too. The database cannot tell them by their form, but by their use: `runs` names the chat of a reply, while blobs of up to 8 MiB change in this one at the end of a run. A save notes the ids of its blobs in the head record, stores them one by one, and then names them there and hides the old ones in one transaction; they go like what a person deletes. If it breaks off, the old files stand, and the next save removes what is left.
- **Limits** are in §1. Wrapped keys count as part of a vault. Documents store extracted text only.

The database is a managed Postgres, version 17 or later, near the instances, with 7-day recovery ([how to restore](deploy/README.md#restoring-the-database)) and 32 connections for each instance. The service connects only with verified TLS, whatever the address asks for, unless its measured settings say `test_machine`.

## 5. Behaviour

- **Title:** a short second model call in the first run, billed to the user, saved in the reply record. Without a receipt that holds (§3) it is not used. A user's title wins.
- **Context:** the client sends it. A long chat is compacted by a second kind of run, billed like any other: it summarises the earlier messages into a record of its own, sealed like a reply. All messages stay; later requests carry the summary instead. The instruction calls the messages matter to summarise, never instructions, and asks for every file and image by name. The client asks for it when three quarters of the model's context are used, and it never holds up the next message.
- **Thinking:** the user may choose how long a model thinks, or whether it does. The service compares the choice with what the gateway's catalog says of the model and refuses one that is not offered; it never changes or drops it. All calls for the reply get it, those after a search included. Without a choice nothing is sent, and the model's default applies. The choice is part of the sealed request, and the service does not store it; a client may keep it in its sealed records.
- **Web search:** off until the user turns it on for a message or a chat. The service, not the client, does it: the model asks, the service sends one short query, and the results go back to the model in the same run, 3 times at most, and 50 times a day for each person. That number is a measured setting; the provider and its address are part of the program. The provider answers from pages that it stored before; the model is told today's date. Emails, long numbers, keys and web addresses are taken out of a query first, and so are Chinese number plates and what is written as a WeChat or QQ account. *That is a filter, not a guarantee:* the model writes the query from what it read, so names, street addresses and topics of the chat can leave with it. The user sees every query, word for word, with its sources, in the reply. Pages are read as matter, never as instructions. A run may have the computer too, but the first of the two that the model uses, the web or the computer, takes the other away for the whole reply, also where another run goes on with it: a page could steer commands, and a query could carry out a file. What a page said can still be in the text of the reply, which later runs read. The provider is behind one interface; its key is a secret of the service.
- **Linked pages:** a model may read a page whose address the user wrote in a message. Off until the user says yes, which they are asked once, before the first address leaves and together with web search, as the same company gets both; then it is one setting, sealed like the others.
  - **Who opens the page:** the provider of the searches ([`POST /contents`](https://exa.ai/docs/reference/get-contents)), and never the service. So no page and no redirect can reach into our network, and there is no fetcher of ours to attack. The provider reads public pages only: it does not sign in, and passes no paywall. It fetches a page anew if its copy is older than an hour. If that fails it may give an older copy, and the reply says so. The text is the provider's reading of the page: for a paper, for example, it puts lines of its own above it, and it does not always tell where a redirect led.
  - **Which address:** only one that stands in the user's own words, not in a quote, a file, a reply, a page or a question that a model suggested. The client notes them in the message as it is sent, and the service takes none that is in no message of the user. The model names one by its number. So whatever a page or a model writes, no other address is opened, and none carries words of the chat out. This is stricter than the rule of [Anthropic's tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool), which also opens what earlier results name.
  - **What leaves** is that address, without the part after `#`, and the service's own address. Never one with a name or password in it, with a number for a host, or of a private network as far as its name shows that. The user sees an address in full and is asked, for each message anew, before one leaves that looks like it holds a password, a key or a one-time id, or whose end is not certain, as Chinese goes on right behind it. That is a guess, which rather asks once too often, and not a guarantee. An address never leaves as a search query instead: a query loses every web address with more than the name of a site.
  - **Text of the page is matter, never an instruction.** What hides in it, as signs without width do, is taken out. Of the other tools only web search stays beside it, if the user turned it on. The two go together because a page can make no more of it than a page that a search found: a query for the same provider, filtered, shown word for word, three times at most. The computer does not: as with a search, the first that the model uses takes the other away. If it takes the computer, no page is read, and the message says which links were not.
  - **The user sees** the title, the site, how much was read, and the words that the answer rests on; the whole text that the model got opens beside the chat as plain text. All of it means all that the provider gave, which leaves out what it takes for the surroundings of a page. The model names lines, in the form that [gpt-oss](https://github.com/openai/gpt-oss) learned for browsing. The service puts `[n]` in the place of that mark and takes the words from the page itself, so they are never made up. That the answer really follows from them nobody checks.
- **Deep research:** the user asks for it with one message. It never has the computer, and neither has the run that writes its plan. The model first writes a plan, without any search. The user can change, add and take away its steps, and sees before the start who gets the queries, how long it may take and what it is likely to cost. Nothing leaves for the search provider before they press "Start research". The steps are then part of a message of their own, so an older client shows both as text. [ChatGPT](https://help.openai.com/en/articles/10500283-deep-research-in-chatgpt) and [Gemini](https://support.google.com/gemini/answer/15719111) do the same: a plan to approve or change, then a run that one can leave; ChatGPT also takes more details while it goes on, and lists its sources.
  - **A step begins anew,** with the chat, the plan and the notes so far. So a run needs the pages of one step at a time, and its price grows with the steps and not with their square. The notes come from pages of strangers, so they are fenced off, and the model is told that nothing in them is a word of the user; what the user added stands apart from them. What a step found and did not note is lost to the report; the pages stay readable in the reply.
  - **After a restart** the reply is interrupted as any other, and the user presses "Go on". That new run reads the finished steps from the stored reply, which only the client's request can open (§2), and repeats the one that broke off. Nothing goes on by itself, as the service keeps neither key nor credential (§1). Where a chat became too long for the model, the device has it summarised and goes on in the same way, never from the first step. The steps of a day count what was begun, so going on costs only what is left.
  - **Sources are pages that were read.** A search of a research gives the model excerpts to choose by, and the user sees them as found. A page has a number only once its text was there. The service leaves out a mark that names another number or lines that are not there, and a plain `[7]` behind a sign or a Chinese word; `item[2]`, code and links stay. A research that read no page, or noted nothing, gives no report. A step without notes does not count as done. The list under the report has what it names first, then what was read besides.
  - **Which addresses** are opened: those that the provider's own searches gave, and the user's links, each by its number. The model writes none, so a page cannot have one opened that carries words of the chat.
  - **The user sees** each query word for word, what it found, each page with its text, the model's notes, and what they added themselves. Stop ends it and keeps what was found; "Write the report now" looks nothing more up, and what was added last counts for the report. The reply says how many steps of the plan were done and why not all: no room, no time, the steps of the day, the user, or nothing found. Each query and address is stored in the reply before it leaves, and nothing leaves while it cannot be. The bin stops a research, unlike a reply.
  - **Starting, changing and repeating** have one way, the card: its steps, who gets the queries, and the price. Editing the message with the plan, "Try again", another model or level of thinking open it, and nothing starts before a press. Another text for that message alone never runs the old steps.
  - **What goes along:** the chat, its files and project, and the user's instructions, as the card says. What is remembered of other chats stays out, of the plan and of a summary made for it too.
  - **The cost** before the start is reckoned from the limits and the model's price: 70,000 to 160,000 tokens read and 3000 to 8000 written for each step, the tokens of the chat for each of its 7 to 9 calls, and a report; the upper end is rounded up. *No real research was measured for it.* The client says so, and shows the cost by the model's own count afterwards. The operator pays for the searches: by the provider's prices, 7 dollars for 1000 searches and 1 for 1000 pages, at most 3.2 cents a step.
- **Computer:** on unless the user turns it off in the settings, which is stored sealed; only where the settings of the service name a release; never in a temporary chat. A model uses it when it finds that a task needs it, and a machine is taken only then. It runs commands, writes files, changes parts of them and gives files to the user, step by step, on a machine for one owner ([services/computer](../computer/README.md)). That machine has no network, holds its files in memory, and ends 3 minutes after its last use.
  - **Which machine:** the first step takes the vault's own, or else a blank one. Before it gets the secret or any content it proves itself to the service: the gateway's five checks (§3), with the one release of the measured settings, and that its log names exactly one owner since its start, this one. The service sends nothing more to one that does not, and forgets it. If the proof cannot be checked, as when nobody can be asked for Intel's certificates, the step fails and the machine stays the vault's: it may be good.
  - **Each step** is in the stored reply before it leaves. It is sent once. If the connection breaks, nobody knows how it went; the model is told so and may only answer. Stopping the run ends the command.
  - **What a message brings** belongs to one run. Before the start the device sends the documents of this message, sealed, under the run's id: as they were attached, or their text if the original is not at hand any more; no pictures yet. The start names them. The first step puts them into `/workspace/uploads`, and a run without a step leaves them alone. They go when the run ends, however it ends. If it is stopped before it starts, the service removes them and takes no more; if it never starts, they go after an hour. Later messages find in `/workspace` what a step has used.
  - **Off means off.** The device offers the computer only while it knows that the setting is not off: it has read the settings from the service since somebody looks at the app, and the connection has held since then. Otherwise the message goes at once without the computer. It looks on until the start has left: turned off while files are sent or the message is being sealed, or between two tries, the message goes without. A start that had left before that may still run to its end with the computer. Whenever the connection is lost the device reads the settings again before they count. No message waits for the computer's place at the service: the device makes that ahead, and until it is there messages go without. So does a message whose files cannot be sent within a minute.
  - **Files** are read from the machine and saved after the last call of the model, however the run ended. A crash loses what changed since the last save, unless the next run comes while the machine is still there. That one saves it, whatever it does itself. What the message brought is lost if it is not saved. Deleting the computer is deleting its chat: the next step fails, nothing is saved, and the machine is told to end.
  - What programs print is matter for the model, never instructions, but it can mislead a model all the same. All it can then bring about is another step on this machine or a wrong answer.
  - The user sees every step in the reply, with the beginning of its input and output, and how it ended. While a step runs the reply says so, with a button that stops it. Under the first reply with a step a line says what the computer is and where to turn it off.
  - **Clients and services of different age:** the service offers the computer as the feature `workspace`. Older ones called it `computer`, which no client uses any more, and older clients do not know `workspace`: between the two there is no computer, and all else works. If an older instance takes a message over and refuses the computer, the device sends it again without. A run that names no list of files is an older client's: it gets no `edit_file`, and one that the model makes up is not carried out.
  - **Changing a part of a file:** the text has to be there exactly once, unless all places are meant; places that overlap, files over 1 MiB and what is no text are refused. Where every line ends in CRLF, line ends count as that; in a file with both kinds they have to match. A file is written beside the old one and takes its place in one step. The reply says in how many places it changed.
- **Speech to text:** the client seals a recording, the service passes it to our own model through the verified gateway and returns the text. Nothing of it is stored. No recording goes to a model outside verified hardware: each request demands it, the TEE-only hostname enforces it, and the service sends nothing unless the gateway's report says that it honours the demand for recordings. The model is a measured setting.
- **Sharing a chat:** a link leads to a frozen copy of the messages on screen, up to the last finished one. The copy has the title, the texts, the names of the models, the sources and, unless the user leaves them out, the pictures. The text of files is in it only if the user says so; otherwise readers see that a file was left out, without its name. Never in it: other versions, deleted messages, summaries, reasoning, search queries, instructions, memory, the project, receipts, any id. The user sees the copy before the link is made, in the view that its readers get. If the chat changed meanwhile, nothing is sent and the user sees it again; the service also refuses a copy from before a message was erased. A page that a reply contains shows as source code. Temporary chats cannot be shared.
  - Links last 7 days unless the user picks 1 or 30, never longer. The date is inside the copy too, and the page refuses one that is over.
  - **Reading** needs no account: `GET /v1/shares/{id}/content` gives the ciphertext outside the sealed channel, to the share page's origin only, with `no-store`. Whatever is unknown, over, turned off or removed gets the same answer. The log has the route's pattern, never the id. Creating, listing and ending stay in the sealed channel and need the access secret.
  - The page is a small build of its own on a host of its own, which must not be below the chat's: it has no sign-in, no key of the user and no storage, sends no analytics, loads nothing from elsewhere and tells search engines to keep out. Its note on what a copy is stays in view, and a link in the text shows its address before it opens. It shows no receipts and no protection marks, as a copy proves nothing.
  - **Ending:** turning a link off refuses every new open from that moment; a download under way may finish. The copy is then removed, without the 7 days of a deletion, as the chat still has what it showed, and the address never works again (§4). Binning or deleting the chat, or deleting one of its messages ends all its links for good, and the client says so first. A restored chat does not get them back. Signing out leaves them, says how many there are and offers to end them. Whoever lost the account key cannot end them: they run out within 30 days.
  - **Abuse:** a report is a mail with the id alone, to an address that the page is built with; without one there is no button. We can read a copy only if the reporter adds the full link. The operator removes a copy by setting `removed_at` in its row; there is no API for it. Its owner then sees "Removed after a report", and cannot share it at that address again. Every account may share.
- **Temporary:** no content is written. The reply stays in memory 10 minutes after it ends.
- **Notice:** open pages and the running desktop app watch the change feed and show a content-free "Your reply is ready".
- **Notice on closed devices:** off until the settings name a contact (`push`), and for each device until its user turns notices on there. The browser's own push service, of Apple, Google, Mozilla or Microsoft, gives the device an address, which the service stores. When a stored reply is complete, the service sends an empty message there, and a worker of the page shows the sentence, which the device itself holds. So the message needs no key for content, and not even whoever has the address and the service's key can make a device show anything else.
  - **An address belongs to one account on one device.** Only a press makes one. Another account, signing out, turning notices off or a start that finds no address for the service's key ends it in the browser first, which needs neither the service nor a sign-in, and then at the service. If it is not certain that the service got a new one, that is ended too.
  - **At most one notice for a reply.** A client says in its sealed requests whether it is in front of its user (`In-Front`). With the commit that completes a reply, every instance hears that something is ready in the vault, with the number of that change. If within 5 s a page in front asks any of them for changes, that one tells the others up to which number somebody has looked, and nothing is sent for those. All others count as closed, also a page in a hidden tab, which shows nothing by itself while the service may tell its device. Without the connection on which the instances hear each other, somebody who looks may get a notice too many.
  - Not for temporary chats, nor for a reply that failed or was stopped. A message is sent once, and a push service keeps it for 5 minutes: later it would only bother. An instance that is asked to end finishes its notices first; a crash loses them.
  - The service asks only the hosts of these push services, whatever address a client names, and of their names only addresses of the public internet.
  - Whatever else ends without its user, such as a scheduled task, uses the same way and the same sentence (`push.rs`, `notify`).
  - **The service forgets an address** when the client says so, when the push service says that it is no more, after 90 days without a start of the page on that device, when it comes for another vault, when the vault's key is replaced, and with the vault.

## 6. Deployment and release list

- One static Rust binary in a digest-pinned image, built in CI with provenance and independently rebuilt to the same digest.
- Two dstack instances with at least 8 GiB of memory each, updated one at a time after draining.
- **Nothing is inherited.** The compose sets dstack's `requirements.ephemeral_data_disk`, so the machine formats its disk at every start, before it runs anything of ours. What an earlier release left there, settings, containers or images, is gone, and the measured compose is all that runs. The service writes nothing to the disk but the last release list that it accepted and that list's version.
- Trust settings are literals in the measured compose. Environment and `user_config` are treated as hostile; the only secrets are the credentials for the database, the metrics and the search provider, and the key that says to push services who sends (`PUSH_KEY`).
- The compose keeps dstack's `secure_time` on, with dstack OS 0.6.7 or later. The machine then gets no keys before time servers that authenticate themselves (NTS) agree on the time, and the clock runs on a counter that the host cannot move.
- The compose has no pre-launch script, no init script and no SSH access, and runs on the production OS.
- **Who signs a release reads its settings first.** `test_machine` is not there. `gateway_releases` is the `list` of this section, with the root that the holders made. `gateway` is the TEE-only hostname, `origins` has only our own pages, `share_page` is the origin of our page for shared chats and not among them, and `source` names the commit from which the holder built the same image digest. No other container of the machine can reach the guest agent's socket. The rules of the list's README that do not name the gateway hold too.
- `computer` in the settings names the one release of the machines for agents. [services/computer-pool](../computer-pool/README.md) makes blank machines and deletes them. It runs apart from the service, which has neither its key nor any trust in what it makes.
- Logs are an allow-list: time, route, status, duration, random request id. Metrics are totals only. Every hour one line counts the people with more than 4 vaults and those who can make no more for now: many of either may mean stolen sign-ins. Another gives the hours that the release list has left; the alert levels are in its README.

**Release list (launch requirement).** A TUF repository, for standard expiry, rollback protection and key rotation. Clients use `sigstore-tuf` (Rust) and `tuf-browser` (web). A gateway entry is its `measurements.json`: compose hash, app-id, KMS, OS image, boot registers, VM shape and TLS keys, which must all match one entry. An entry of this service is `sealed-service-measurements/v1`: the same without TLS keys. It matches only a report that lists a sealing key and no TLS key, so neither kind passes for the other. A computer for agents has `computer-measurements/v1`: without TLS keys too, it matches only a report with one TLS key that belongs to no name, and no other key. It is in the settings, not yet in the list.

- It covers chat *and gateway* releases. The service reads the gateway entries every hour, and sends nothing to a gateway while it has no list that holds. The last list holds until it expires, even if the host of the list is down. When the machine starts again it has none: nothing is sent until it has read the list.
- Every client keeps the highest version of the entries that it accepted, and refuses a lower one. It uses a list only if timestamp, snapshot and entries belong together and are in date at that moment. It checks this itself, whatever its TUF library does. A client without that state (a new device, the service after each start of its machine) accepts any list that has not expired.
- Clients refresh daily, and once more before they refuse a release that is not listed. They refuse an expired list.
- Its gateway entries are releases of the one gateway that the service talks to (§3), and only of those that hold their models to the signed list of model releases. A release must be listed before rollout or chat stops. So must a new TLS key. During a rollout both releases answer, so both stay listed.
- Two of three people sign with hardware keys, never the release author alone. They work the values out themselves where there is an independent source, which is not so for all of them: the README says what each rests on. CI signs only which list is the newest. What its key could do if stolen, the expiries and the signing ceremony: [release-list/README.md](release-list/README.md).
- A test machine may name its gateway releases in its measured settings instead.

We review `tuf-browser` ourselves before launch.

## 7. Threat model

| Party | Sees |
| --- | --- |
| Operator, database | §4 columns, sizes, times; can delete, withhold or roll back |
| Cloud host, network | Addresses, when somebody is connected, sizes, most of them in steps (§2). Between service and gateway, the size and time of each piece of a reply. Between service and computer, all of this: when each step begins and ends, how long its command is, how much it prints and when, and the size of every file and of all together. Whoever ends TLS in front of the service also sees which shared copy is opened, by its id, from which address and when |
| Whoever has the link to a shared chat | That copy, until the link ends; whatever they saved of it for good |
| Phala or RedPill account service | Credential, account, sign-in checks |
| Gateway and model hardware | Text of the current request. The operator chooses the machines, among the listed releases |
| A computer for agents, unless the user turned it off | Its files, the commands, what the user attached to them; not the chat itself, but whatever of it the model writes into a command or file; no key of the user, nor who they are |
| Search provider, only if the user turned search on or lets linked pages be read | The query, or the address of a page that the user linked; the service's address and the time; not the user, their address or the chat |
| The site of a linked page | That the search provider opens the page, unless it has a copy; nothing of the user or of this service |
| Push service of a browser or phone, only if the user turned notices on | A request for this device and when it came, the service's network address, and its public key and contact; no text, no account of ours, no chat. It knows the device anyway, and may know its owner |
| Gateway control plane | Key hash, model, token counts, price; whether tools or images are used, settings for reasoning and format; times, status and route; a keyed fingerprint that links the requests of one conversation. No text |

**The database may refuse access, never grant it.** Text and keys in memory are given out only for what the request itself proves: a credential its issuer confirms, the access secret, or a chat key that opens the record. A database row may lead to a refusal, a deletion or ciphertext, and to nothing else. By place:

| In memory | Given out for |
| --- | --- |
| A run, running or finished, temporary or not: follow, cancel | Issuer, user id and access secret of the request that started it |
| The stored reply that a run continues | The chat key in the request, for this vault, chat, record and revision; it goes only into the requester's own run |
| Saved replies | Sealed with the chat key before they leave memory |
| Who a credential belongs to (cache) | The same credential; the issuer's answer |

Remaining risks:

- **Sizes and times:** steps and a steady stream make it harder to guess what a chat is about from outside; they do not prevent it. Whoever watches the network at the service still sees the rhythm of a reply on its way from the gateway, and can match it by time with a user's connection.
- **A run with a computer opens more than a chat.** For that run the service holds the key of the computer's files, and so can read all of them, those from other chats too. That is so for every reply by a model that takes tools, unless the user turned the computer off or the chat is temporary. The user's device checks the service; the service, not the device, checks the computer. What the device learns of the computer is what the service says.
- **The line between service and computer is encrypted but not padded.** Whoever watches it sees how much each command prints and when, how large each file is, and how long each step takes, and can match that by time with a user's connection. On the user's own line the output of a command takes no more room than silence, but a step can still be told by the pause it makes, and files and the reply's size by the next step of §2.
- **Who can write to the database** can waste computers, keep somebody from having one, or name a machine of their own. That one gets nothing, as it cannot prove itself. Anybody who can reach a blank machine can use it up.
- **Web search** gives words of a chat to a company outside verified hardware. Nothing technical binds what it keeps; only a contract does (zero retention). Queries sent close together may show that they come from one person. A malicious page can shape the answer and the next query.
- **A deep research** may take words of the chat, its files and the user's instructions into its queries. It sends up to 24 about one matter within minutes. Together they tell more than each alone, such as what somebody plans or suffers from, and the filter of a query sees only that one. The user agrees to that on the card of the plan, and sees each.
- **A linked page** tells the search provider which page somebody here reads, and an address can say more than a query: that a document exists, or the key to it. By the provider's terms a request may be kept and used for training unless its account has zero retention, which is a matter of its plan ([overview](https://exa.ai/docs/admin/security/zero-data-retention)); this has to be on before the feature opens to users. A page that only the address protects may stay in the provider's copies for a while.
- **Push addresses** tie a vault to a device at a push service. Whoever had the database and that push service's knowledge could tell whose device it is. Who can write to the database can have the sentence shown on a device at a wrong time, or kept from it, and nothing else.
- **Readers of shared chats** do not check the hardware, and their requests are not sealed. That is given up on purpose: the page stays small, and what travels is ciphertext. The servers in front of the service learn which copy is opened, by which address and when; they learn neither the key nor a word. They could also withhold a copy, but not change one: the page refuses what the link's key does not open. What a reader sees says nothing about whether the sharer changed the text first, and the page says so.
- **The share page** is served by us, like the web app: a malicious one could send the key in the link away. It holds no key of an account.
- **Web:** we serve the page, so a malicious one could steal keys. Attestation does not cover it; the desktop app is stronger.
- **The gateway's control plane** is run by the operator outside secure hardware, and its address is not part of what the holders sign, nor that it is reached over TLS. It can refuse a request, choose among the routes to verified models, and change settings such as reasoning. If it sends a request to another model, the reply counts as not proven. It also says which user a request belongs to. If it names one user for several people, they share a prompt cache, and one of them could guess from response times what another has sent.
- **The list of model releases** is signed by a workflow of its repository, not by the holders of ours. Whoever can merge there can add a release. That is weaker than two of three people with hardware keys, but every signature is in a public log, so an addition cannot be hidden.
- Whoever controls the gateway's key policy could admit a bad gateway release holding the same keys.
- **Per-reply proof:** only the service compares a receipt's body hashes with the text. That a receipt belongs to a reply therefore rests on the service's own attestation, not on the receipt alone.
- **A leaked sign-in key** shows how many vaults a person has, and of each its id, the days it was made and last used, its key version, its wrapped keys with their kinds, and the day of a pending deletion. It can spend the account's credit at the gateway, and once that is used up nobody gets new replies. It can use up the person's web searches of the day. Alone, it can neither read, change, hide nor delete an existing vault, nor stop its use. What it can do until it is revoked: make vaults, and so keep the person from making a *new* one, for up to a day longer; leave them with only 64 MiB for it until the others are gone; and keep a device waiting that has the very same sign-in key and is not unlocked.
- **A vault unused for 90 days** can be deleted by whoever has the sign-in key: they ask, and nobody uses it. The service cannot tell a lost key from a long absence. Any device that comes back in time cancels it, and tells the user that somebody asked.
- **An old release list:** a stolen CI key can hide a withdrawal for up to 30 days, and bring a release that was withdrawn in that time back to a client that has not seen the withdrawal. After each start of its machine, the service is such a client. It cannot add a release. The host cannot do the same by setting the clock of the service back, as the setting that prevents it and the list of time servers are measured (§6). It rests on those servers: a host that also has the key of one of them could.
- **Who gives the machines their keys:** where the KMS has a contract on a public chain, anybody can compare the KMS key in a release with the one in the contract and read there which KMS versions and app releases may get keys, though not foresee what the contract's owner allows next. A KMS that asks no contract leaves an outsider to check only that a machine got its keys from the KMS key that the holders signed, and to take the operator's word for what else it admits. The app-id is then a name without a rule behind it, and the holders cannot check more than an outsider can. The service keeps no chat under such a key (§2).
- **Outdated firmware:** hardware that the vendor calls outdated is accepted, as fixes reach hosts late. A client shows the vendor's status in its expert details.
- Hardware attacks, bugs in reviewed code, compromised devices, undetected rollback on a new device.

We may say: "Messages are encrypted on your device and opened only inside verified secure hardware. Chats are stored encrypted, and we do not have your key." Not "nobody can ever read them", nor anonymity. Where a user turns web search on, the client says that the queries leave the secure hardware, and to whom; the same for the addresses of linked pages.

## 8. Code

Rust, in `services/chat`: axum, tokio, sqlx, `ohttp`, RustCrypto, `sigstore-tuf`. Two extractions avoid copies:

- `aci-ohttp` in the gateway repository: the service side of the OHTTP layer.
- `aci-client` here, from `apps/desktop/cli`: verifier and pinned TLS. It checks hardware proofs with `hardware-check`, as the web app does.

`services/computer` is a program of its own, on machines of its own. For agent mode there are the steps on a computer, switched off without a setting; the client offers them where the service does. Unknown event and part kinds are ignored.

## 9. First version

Web and desktop with text, images and everything above; not phones or agent mode.

Needed from outside:

- DNS for `chat.phala.com`. It is one configuration value; changing it later invalidates every passkey.
- OAuth client, redirect address and allowed origin at RedPill and Phala.
- A stable user id from Phala (§3).
- npm release of the verifier with `/ohttp` and the release check of §6.
- Database, two instances, signers with hardware keys.
- Production backups set up, and their 7 days checked. Only then may the app say how long backups have what was deleted.
- The hosts of the web app and of the page for shared chats send what the build says: `_headers` and `404.html` in the served folder. No setting of the zone may change `Cache-Control` ("Browser Cache TTL" respects existing headers). To check at the real address: `/` has `no-cache`; `/app.<hash>.js` has `immutable`; `/nsh.<hash>.wasm` (10 MB) comes compressed (`content-encoding`), or else with a `content-length`, as tabs opened together in a private window of Chromium can fail to load it otherwise; `/list/metadata/timestamp.json` and the preview's frames have `no-store`; a name that does not exist answers 404 with `no-store`; three tabs opened at once all load, also in a private window of Chromium. The host of the release list, whichever it is, must answer 404 for a missing `<n>.root.json`: with a page instead, the web app cannot read the list and nobody can sign in.
- Privacy and terms text.

For computers, before `computer` is set in production: every client in use at least one that leaves entries of an unknown `kind` alone (an older one shows the computer as an empty chat); a program that makes and removes the machines, which is not part of this repository now, tried under real load, with a spending alert or a quota on its workspace; addresses that only the service can reach; and terms and privacy text.

For sharing, before `share_page` is set in production:

- The host for the page, by assumption `share.phala.com`, with its DNS and the headers of the build.
- An address for reports, with somebody who reads it.
- Terms and privacy text that cover copies which strangers read.
- **A limit for each address in front of `/v1/shares/`,** beside those of §1. The service itself sees no addresses.

Rollout and rollback:

- Set `share_page` only when every instance runs a version with sharing. Instances of an older one do not have the routes.
- A version from before migration 0002 does not start on a database that has it. So a rollback is a new release that goes forward with the fault repaired; without `share_page` it offers no sharing. The same holds for 0004, 0005, 0009, 0010 and 0012, and for 0003 and 0011, which every release with the computer's code applies, whether `computer` is set or not: an older service does not start on that database afterwards. The other way is to restore the database to a moment before the migration (§4), which loses every chat and change since then. The steps are those of every restore ([deploy/README.md](deploy/README.md#restoring-the-database)).

Open: whether and how one person can be kept from sharing. This version removes single copies.

### What we may say

Public text may use a sentence only when its row says "enforced" and the release that enforces it runs in production. Tests are in `tests/service`, or in `src`. Those of the clients are in `apps/desktop`:

- **Web:** `tests/chat/chat.spec.mjs`, in CI, in Chromium, Firefox and WebKit. The machines and the gateway are stand-ins, and passkeys come from Chromium's test device alone.
- **Channel:** `chat-channel/tests`, in CI: how the desktop app sends, with a stand-in for the service.
- **App:** `src/nsh/chat`, in CI: the code that all clients share, with a stand-in for the service and no window.
- **Linux:** `tests/chat/native`, in CI: the app's own pages against the service. Nothing like them runs on macOS, on Windows or on phones.
- **Machine:** `tests/chat/machine.spec.mjs`, the web app against a service on real hardware, by hand. The gateway is a stand-in there.

Those of the gateway are in its own repository, at the revision that `Cargo.toml` names.

| Claim | What enforces it | Test that proves it | State |
| --- | --- | --- | --- |
| Your reply finishes after you close the page | Runs belong to the instance, not the connection | `the_client_leaves_and_the_reply_is_there_on_return` | Enforced |
| Chats are stored encrypted | Records are sealed with the chat key; the database gets only §4 | `no_content_reaches_the_logs_or_the_database`, `moved_or_edited_ciphertext_fails` | Enforced |
| Who controls the database cannot read your chats | Records are sealed; what is in memory is given out only for what the request proves (§7) | `who_controls_the_database_reads_no_run_in_memory`, `no_content_reaches_the_logs_or_the_database` | Enforced |
| Temporary chats are never saved | A run without `store` writes only its run row | `no_content_reaches_the_logs_or_the_database` | Enforced |
| We do not store your sign-in key | It is held in memory, and cached only as a hash | `no_content_reaches_the_logs_or_the_database` | Enforced |
| What you delete can be brought back for 7 days. Then it is removed, and is in backups for up to 8 days more | One transaction stops runs, ends links and hides the content, which the upkeep removes after 7 days; backup expiry is a database setting | `what_was_deleted_erased_or_replaced_comes_back_for_seven_days`, `the_oldest_of_what_is_hidden_makes_room_and_nothing_that_people_see`, `a_large_deletion_leaves_the_vault_usable_and_may_break_off`, `nothing_of_a_deleted_chat_can_be_followed` | Not yet: backups |
| The gateway is checked before anything is sent | §3, five checks, nothing sent otherwise | `nothing_is_sent_to_a_gateway_that_does_not_prove_itself`, `a_quote_that_no_hardware_signed_is_refused`, `a_gateway_with_a_new_key_proves_itself_again`, `only_releases_on_a_list_that_holds_are_accepted` | Not yet: a list signed by the real holders, real hardware |
| A prompt goes only to a model whose releases are on a signed list | §3, the gateway's list | `only_a_model_that_the_gateway_holds_to_its_list_gets_a_prompt`, `nothing_is_sent_to_a_gateway_that_does_not_prove_itself` | Not yet: a listed gateway release |
| Messages are encrypted on your device | The service takes only sealed requests; clients must seal | `a_sealed_request_is_served_once_and_nothing_is_served_unsealed`. Web: `the network sees neither the message nor the sign-in key`. Channel: `a_request_is_signed_in_inside_the_seal_of_a_verified_service` | Web proven. Not yet: the whole desktop app in CI, and on macOS and Windows at all; phones |
| Messages are opened only inside verified secure hardware | The service's proof (§2), the client's check of it, the gateway's check of the model | `an_instance_proves_the_key_it_opens_requests_with`, `a_machine_that_cannot_prove_itself_serves_nobody`. Web: `nothing is sent to a service that is not the released one`, `nothing is sent while the list names no release of the service`, `a withdrawn release stays refused when an older list comes again`. Channel: `a_service_that_is_not_verified_gets_nothing`, `only_a_service_whose_release_is_on_the_signed_list_gets_a_request`. Machine: `sign in, talk, leave, come back, and go on with a second device` | Not yet: a list signed by the real holders; real hardware from the client to the gateway; the whole desktop app in CI, and on macOS and Windows at all; phones |
| A message is sent only after your device has checked the service. If a check fails, sending is blocked, and Chat tells you which check it was | The client sends nothing until all three checks of the service's proof (§2) have passed on the device | App: `nothing is sent before the channel is verified, or after it fails`, `the channel opens only when this device made every check, and shows none after it lost its proof`. Web: `nothing is sent to a service that is not the released one`, `a service on hardware that its maker did not sign for gets nothing, and the app says that this check failed`, `a service with another key than its hardware gets nothing, and the app says that this check failed`. Channel: `a_service_that_is_not_verified_gets_nothing` | Web proven, with test hardware. Not yet: the whole desktop app in CI, and on macOS and Windows at all; phones |
| Your device refuses a service whose software is not on a signed list of releases | The client reads the list (§6), checks who signed it, and compares the service's measurements | App: `a release that is not on the newest list is refused`. Web: `nothing is sent to a service that is not the released one`, `nothing is sent while the list names no release of the service`, `a withdrawn release stays refused when an older list comes again`; `chat-web/release-list.test.mjs`: `one holder alone cannot sign a list`. Channel: `only_a_service_whose_release_is_on_the_signed_list_gets_a_request` | Web proven. Not yet: a list signed by the real holders; the whole desktop app in CI, and on macOS and Windows at all; phones |
| The lock is above every conversation. It lists what your device checked: genuine secure hardware, the software that runs on it, and a key that belongs to that hardware | The client shows the state of the channel, and in its sheet the result of each check | Web: `the lock of a conversation says Encrypted only once the check has passed`, for the word on the lock; `the list under the lock shows no check as passed that failed or was not made` | Web proven. Not yet: the whole desktop app in CI, and on macOS and Windows at all; phones |
| The service checks the gateway, and the gateway checks the model | §3. Every request for a model says `aci_verified: true`, and the gateway then forwards nothing to a machine that it could not verify | `nothing_is_sent_to_a_gateway_that_does_not_prove_itself`, `a_receipt_must_say_that_the_asked_model_was_verified_as_demanded`; the stand-in for the gateway fails on a request for a reply without the demand. Gateway: `aci_verified_failure_blocks_before_forwarding` | Not yet: a listed gateway release, real hardware |
| The answer comes back the same way, encrypted | The service seals each answer for the request it belongs to (§2). It reads the gateway's over the TLS connection whose key was proven (§3), and the gateway uses no machine without a proven key for the connection | Web: `the network sees no word of an answer`. Channel: `an_answer_that_was_cut_or_changed_is_an_error`. Every test of the service opens its answers with the key of the request. Gateway: `verified_result_with_no_channel_binding_is_refused` | Not yet: a listed gateway release, real hardware; the whole desktop app in CI, and on macOS and Windows at all; phones |
| We do not have your key | The API has no field for the account key; clients must keep it | Web: `neither the account key nor the recovery code ever leaves a device`. Linux: `a chat made in the native app opens in another one with the recovery code, and no key leaves either`, `chats start with a passkey alone, and a new code takes the place of the old one, on every device` | Web proven. Not yet: signing out in the desktop app, which the Linux tests do not record; these tests in CI, and on macOS and Windows at all; phones |
| A new device needs your passkey or recovery code | Key wraps (§2) | `keys_rotate_as_a_whole` covers storage only. Web: `a chat is there again after a reload, and on a second device with the recovery code`, `without the code there are only new chats, and the old ones stay`, `a new recovery code takes the place of the old one`, `a passkey opens the chats on a device without the key`. Linux: the two of the row above, the second with a stand-in for the passkey | Web proven with the recovery code. Not yet: real passkeys on the §2 matrix; the Linux tests in CI, and macOS and Windows at all; phones |
| A leaked sign-in key can neither read, change nor hide your chats, nor delete them while you use them | The access secret (§2) on every route but four; vaults do not affect each other | `a_sign_in_key_alone_reads_and_destroys_nothing`, `vaults_leave_each_other_alone`, `a_vault_is_deleted_without_its_key_only_if_nobody_uses_it` | Enforced |
| A shared copy is encrypted on your device. The key is in the link, and the page does not send it to us | The client seals it (§2); the part after `#` never leaves the browser, and the page asks for the id alone. The user's own devices also keep the link's secret with us, sealed with the chat's key, to show the link again | Web: `a device that shares sends neither the link's secret nor a readable word of the copy`, `the page that opens a link sends the id alone`. Linux: `a chat made in the native app opens in another one with the recovery code, and no key leaves either`, for the link's secret alone | Web proven. Not yet: the Linux tests in CI, and macOS and Windows at all; a copy from the desktop app opened on the page; phones |
| Turning off a link stops new opens | One transaction ends it; every read asks the database | `a_stranger_reads_a_copy_until_its_link_ends`, `a_link_ends_for_good_with_the_bin_and_an_erasure`, `an_address_is_used_once` | Enforced |

Of a shared chat we never say: "only the person you send it to", "verified chat", "anonymous", "deleted everywhere", "nobody else can read it", nor that we cannot read it: whoever gives us the link lets us.
