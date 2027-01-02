# Deployment

## Operating an instance

- **Memory:** at least 8 GiB for each machine. The limits of one instance add up to about 6 GiB ([SPEC](../SPEC.md) §1). Phala Cloud's smallest type with that much has 4 CPUs (`tdx.large`). Name the type (`phala deploy -t`): asked for a size that does not exist, the platform picks another without a word. Read the size of every new machine back before going on.
- **Open files:** the compose must set `nofile: 16384`. The usual default of 1024 is reached by 500 replies with a reader each; below 8192 the service refuses to start.
- **An empty disk at every start:** the machine is made with `requirements.ephemeral_data_disk` and `manifest_version` `"3"` in its `app-compose.json` (`phala deploy --ephemeral-data-disk`), so that an update inherits nothing from an earlier one. dstack describes both in [cvm-boundaries.md](https://github.com/Dstack-TEE/dstack/blob/v0.6.7/docs/security/cvm-boundaries.md). Two things follow:
  - The database is elsewhere, **never on this machine's disk**: the next start would delete every chat.
  - Each start pulls the images again. If their registry cannot be reached then, the service does not start, so restart one machine at a time. The host of the release list must be reachable too: until the service has read the list, it sends nothing.
- **No connection pooler in front of Postgres.** The database's address must lead straight to it. One that shares connections between transactions, like PgBouncer in its transaction mode, breaks `LISTEN`, with which the instances tell each other of changes. The service has pools of its own (SPEC §1).
- **What a release must hold to** is in SPEC §6, and [check-compose.sh](../release-list/check-compose.sh) refuses one that does not: among others no scripts and every image by its digest. So the image has to be public, and Phala Cloud must be asked not to add scripts of its own: `phala deploy --no-pre-launch-script`, and `init_scripts: []` in a request to its API.
- **Planned update:** drain the instance first (SPEC §1), then update, check it, remove the mark, and only then turn to the next one. No reply is lost, however long it is. While old and new instances run side by side, a client may learn of a new feature from a new one (`GET /v1/features`) and use it at an old one, which refuses what it does not know with `invalidRequest`, before anything is started or stored. The same start works once all are new.
- **The update to the release with "Recently deleted" (migration 0005), and every later one that changes what the upkeep removes: not side by side.** Stop all old instances before the first new one starts, and publish the clients only after that. An older instance deletes at once what it is asked to delete, also where the chat changed since the user was asked, and writes over messages without keeping them. What the newer release has hidden is safe from it also if somebody forgets this: the database itself lets nothing of it be removed before its 7 days (migration 0012), except for room in a full vault. The platform's list of machines tells whether an old one is left.
- **Runs with a limit of their own** (`limited_runs`, SPEC §1): an instance from before them refuses such a run, and counts those of other instances as messages. So first update every instance without the setting, and only then set `"limited_runs": true` on each, as a second planned update. Until the first has it, no client asks for what to ask next. Going back: take the setting away everywhere first.
- **Another instance, or a new address:** publish the clients with it first. Their settings name every instance (`addresses`, a list), and the web app can reach no others. Clients pass over an instance that does not answer as long as another one does, so a restart of one is not noticed by a page that is opened meanwhile.
- **Stopping:** only by the platform's graceful shutdown or by an update. Both ask the service to end, and it has 75 s for the replies under way; a longer one is kept up to its last save and marked as interrupted. A hard stop cuts the power: every reply under way breaks off, and what came after its last save is lost.

Measured on dstack 0.6.7 with 4 CPUs and 8 GB, as a guide for planning. The machines kept their disks. With an empty one, 2 CPUs and 4 GB, a start took 73 s and a restart 85 s, with the images pulled:

| | |
|---|---|
| New machine until it runs | about 70 s |
| Update until the service answers again, with nothing to finish | 75 to 100 s |
| The same with replies under way | about 155 s |
| Start after a shutdown until the service answers | about 55 s |
| 507 replies at once with a reader each, the most that one instance took | 275 MiB of memory, 2 CPUs |

## Chat features

- `folder` lists enabled desktop folder batches. Omit for none. Use `["folder-read"]` for reading, or `["folder-read","folder-create"]` to permit new documents too. Enable only after all clients can display folder steps. Opened text reaches the model and can enter search queries if web search is on.
- `document_writes` defaults to false and needs `documents`. Enables creating and editing a document from chat on supporting clients. Update all apps first, then every service instance, then enable document steps.
- `documents` defaults to false. The app enforces document editing because sealed records hide saves and erasures from the service. Existing documents still sync, export, import and accept deletion. Enable editing only after clients can read document records.
- `computer` enables both the workspace and uploads for a run. Without it, normal chat attachments still work.
- `search.links` defaults to true when search is configured, preserving deployments that predate this setting. To refuse user-supplied pages in replies and research, set it to false (`links: false` in the input to `make-compose.sh`). Search and research can still use their own results. Older service binaries reject unknown settings, so omit the new key when running one.

## Making a release

1. Somebody other than its author approves the commit: in the repository's environment `chat-image` they set `APPROVED_COMMIT` to it. That environment lets in tags `chat-service-v*` alone and asks for a reviewer, a rule of the repository lets nobody change or delete such a tag, and only this workflow may write these packages: the look whether a name is taken comes before the push, and another writer could come between.
2. Tag the commit `chat-service-v<number>`. The workflow [Chat image](../../../.github/workflows/chat-image.yml) builds the service and the [agent computer](../../computer/README.md) twice on separate runners and compares both pairs of digests. It runs real boxes in the compared computer image and rehearses database failures with the [pool manager](../../computer-pool/README.md). Only after approval does it publish and attest those four archives. Whoever signs the release rebuilds the service and computer with [build-image.sh](build-image.sh) and compares the digests.
3. Write the compose of each instance with [make-compose.sh](make-compose.sh). The address of an instance is known only after its machine exists, so a new machine first runs any small image, made with the same options as below.
   Set the optional `research_steps` setting when the release should offer deep research. Leave it out to keep deep research off.
4. Ask the platform what it would run. `phala deploy --help` explains the options; three of them undo a default of the platform:

   ```sh
   phala --profile <workspace> deploy --cvm-id <machine> --compose compose.json --env DATABASE_PASSWORD=… --env SEARCH_KEY=… --env PUSH_KEY=… \
     --no-pre-launch-script --clear-init-scripts --secure-time --ephemeral-data-disk \
     --no-public-logs --no-public-sysinfo --no-public-tcbinfo --no-listed --prepare-only
   ```

   Nothing changes yet. Before anybody signs, [check-compose.sh](../release-list/check-compose.sh) has to pass the `app-compose.json` that this prepares.
5. The release goes on the [list](../release-list/README.md). Then the same command without `--prepare-only`.
6. Compare the machine's own `app-compose.json` with the one that was signed, byte for byte, before the instance gets any traffic.

**To shut the service off at once**, stop its machines. Taking a release off the list is not enough: a device that has read the list today may go by it until tomorrow, or until it expires if it cannot read a newer one.

## Restoring the database

A restore takes every vault back to an earlier moment: also its dates, and the numbers by which clients know what they have read. [after-restore.sql](after-restore.sql) puts that right.

**Before the first restore** the clients in use must know `vaultDeleted` and `whole` ([openapi.yaml](../openapi.yaml)). Release them first.

1. Stop all instances. Nothing may write to the old database, or read the new one yet: the upkeep of an instance begins as soon as it starts, and deletes what is due.
2. Make a new database from the archive, at the moment you choose, and its two standbys: [database/README.md](../database/README.md#commands). The restore runs [after-restore.sql](after-restore.sql) once, before anybody reaches the database. There is nothing to run by hand.

   It makes every client read everything again and tells it to which state the database went back, counts every vault as used today, withdraws the wishes to delete one without its key, lets no chat go in the next 7 days by its date or from the bin, and ends every link to a copy of a chat. The addresses for notices go: each device says its own again when it starts.
3. Where there are computers for agents: stop [the program that makes them](../../computer-pool/README.md), and delete all machines of their app but the template by hand. The database knows nothing of those made since that moment, and may call one blank that somebody has used. Such a one proves that it has an owner and gets nothing, but the program stops at a machine that nobody noted. What people had on them since the last save is lost. Then start the program with the settings of the new database. If the moment is before `operate.sh pool`, call that again first.
4. Where sharing is on, and the old database can still be read, take over its `share_ids`, so that no address is ever used again. If it cannot, these addresses are free again. An id is made from the secret in its link, so only somebody who has that link can put another copy there, and whoever opens the link then sees that copy. Tell people that links made since that moment are void.
5. Start the instances with the settings of the new database.

What people see afterwards:

| | |
|---|---|
| Chats and replies from after that moment | Gone from the service. A device drops its copy of them when it reads everything again |
| Chats, messages and vaults deleted after it | There again, with their content. Whoever deleted them has to do it again: tell them |
| A wish from before it to delete a vault whose key is lost | Withdrawn. It has to be made again |
| A vault made after it | Not listed, and `locked`. Its devices keep key and copy and show it as locked. It does not come back |
| A key replaced after it | The old key, codes and passkeys open the vault again, the new ones do not. Devices with the new key are `locked` and keep it |
| A vault deleted after it | It opens only with its passkey or recovery code: its devices were told, and dropped the key |
| Links to copies of chats | All ended, for good. People share again |
| Addresses of devices that are told of replies | All gone. Each device that still has one says it again when Phala starts there |
| Replies under way at that moment | Marked as interrupted |
| Guests who gave the invitation code after it | They are asked for it again, and it works again |

A client that was in the middle of reading everything gets no answer while the instances are down. It then starts from its last cursor, without `whole`, and is told to read everything again. One that kept `whole` would miss what the restore changed in the part it had read.

No device drops a key because of a restore: it does so only on `vaultDeleted` (SPEC §2).

## Notices on closed devices

Without `push` in the settings nothing of this exists. With `"push": {"contact": "mailto:…"}` browsers are offered it. The contact is an address of ours to which a push service may write if something is wrong; it is public. No account is needed with any of them.

- **`PUSH_KEY`**, a secret of the environment and the same on all instances: 32 random bytes as base64url, the private key of a P-256 pair. Make it once: `openssl rand 32 | basenc --base64url | tr -d '='`. The public half comes from it. In the compose it stands like the other secrets, `PUSH_KEY: ${PUSH_KEY}`, and in `allowed_envs`.
- **Order.** First update every instance to a release with migration 0008, without `push`. Then set `push` and the key on each, as a second planned update. An instance from before does not tell the others that somebody looks, and keeps addresses when it deletes a vault or replaces its key; the newer ones pass over those. Between the first instance and the last, a hidden page that started at one without `push` tells of a reply by itself, and the service may do so too.
- **No way back before 0008.** A release from before it does not start on a database that has the migration, with or without `push`: sqlx refuses one that it does not know. To be rid of the notices, take `push` out of the settings and stay on the release. The addresses go by themselves within 90 days; `delete from push_addresses` removes them at once.
- **Another key:** browsers bind their addresses to it. Take `push` out on every instance first, run `delete from push_addresses`, then set it again with the new key. Each device then has to be switched on again by its user.
- The service reaches `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.push.apple.com` and `*.notify.windows.com` over HTTPS, and needs a name server that gives their public addresses.
- The web app needs `notice.js` beside the page, which `finish-web.mjs` puts there.

## Computers for agents

Without `computer` in the settings nothing of this exists. With it, `"computer": {"release": …}` holds the release that every computer ([services/computer](../../computer/README.md)) must match: a `measurements.json` with the schema `computer-measurements/v1`, which is that of a sealed service under another name, without `tls`. A new release of the computer needs new settings, and so a new release of the chat service.

**The service and the computers change their release together**, with no computer left between the two, in both directions: an instance refuses every computer of another release than its own, and with it whatever changed there since the last save. The steps are in [services/computer-pool](../../computer-pool/README.md#another-release).

The service makes no machines. [services/computer-pool](../../computer-pool/README.md) does, on another machine and with its own key: it adds each blank one, and deletes it when it is used up or no good. **A quota, or a workspace of its own with little credit, is a condition for switching it on:** its own limit does not stop somebody who has its key ([why](../../computer-pool/README.md#limits)).

For a test, add a machine by its address:

```sql
insert into computers (address) values ('<host>:<port>');
```

The addresses must reach only the machine itself: its TLS has to end in it. Nobody but the chat service should be able to reach them, as a stranger can use up a blank machine.

## A test on real hardware

For a throwaway machine that is deleted afterwards. No production secret, no real chat and no published image is involved. It keeps its disk, because its image is loaded by hand, so nothing it proves counts for a release.

1. Build the image as an archive, from the repository's root.

   ```sh
   docker buildx build -f services/chat/deploy/Dockerfile \
     --output type=docker,dest=chat-service.tar -t phala-chat-service:test .
   ```

2. In `test-compose.yaml`, replace `INSTANCE` (twice, with the machine's public host for port 8080), `COMMIT`, and `GATEWAY_RELEASE` with the `measurements.json` of the release that the gateway runs. If the host is known only after the machine exists, update its compose once. The settings must be in the compose itself, so that they are measured.
3. Create the machine with TDX, 4 CPUs, 8 GB of memory, dstack OS 0.6.7 or later, `secure_time` on and that compose, plus whatever gives you a shell. Open port 8080; if the machine limits ports with a `port_policy`, keep 8090 in it, which the platform's command line needs. The chat service does not start at boot, because its image is not there yet; the database does.
4. Load the image and start the service on the machine:

   ```sh
   docker load -i chat-service.tar
   docker compose -p dstack -f <compose file> --profile chat up -d chat
   ```

5. Run the check from outside, in `services/chat`. The compose hash is the SHA-256 of the machine's `app-compose.json`, worked out before the start and not read from the machine.

   ```sh
   cargo run --example check -- https://<host> <compose hash> sealing-key
   docker restart <chat container>      # on the machine
   cargo run --example check -- https://<host> <compose hash> sealing-key --restarted
   ```

   It verifies the report up to Intel's root, sees that a wrong nonce and a wrong release are refused, and after the restart sees a new sealing key and the old one refused. The report is kept as `sealing-key.report.json`.
6. Optionally, let one real reply be made. Pipe the key of a sign-in to a RedPill test account into the same command: `… sealing-key < key.txt`. It must come from the app's own sign-in: the service answers 401 to a plain API key, which may not read its account. It spends that account's credit, and the gateway must run a release from the settings.
7. Delete the machine.
