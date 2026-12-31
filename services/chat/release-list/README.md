# Release list

The signed list of releases that clients and the chat service accept. It is a [TUF](https://theupdateframework.io) repository, run with [tuf-on-ci](https://github.com/theupdateframework/tuf-on-ci) v0.22.0: Git holds the files, pull requests collect the signatures, and hardware keys make them. There is no real list yet. [rehearse.sh](rehearse.sh) plays everything below with test keys, and CI runs it.

## What is in it

One file for each accepted release, under `targets/`. A release is accepted while its file is there.

There are two kinds, each the release's `measurements.json`, unchanged:

- `gateway-<name>.json`, a release of the gateway. Clients need it to check a receipt, and the service to check its gateway.
- `chat-<name>.json`, a release of this service (SPEC §6), for clients. It has a sealing key in place of TLS keys, so it must have no `tls`, and an entry of the gateway must have it.

The `app_compose.json` of each, which clients do not need, lies beside the list under the same name in `composes/`, for the checks below.

A client reads the names it knows and refuses the whole list if it does not understand one of them. A new format therefore gets a new prefix, so that older clients go on.

| Role | Signed by | Expires | Signed again |
| --- | --- | --- | --- |
| root: who may sign | 2 of 3 holders | 365 days | from 60 days before |
| targets: the releases | 2 of 3 holders | 30 days | from 14 days before |
| snapshot: which version of targets | CI | 7 days | from 4 days before |
| timestamp: which snapshot is the newest | CI | 3 days | daily |

The holders sign at least every 16 days, even if nothing changes. That is the price of the 30 days, which limit what a stolen CI key can do.

## What a stolen CI key can do

It can add, change or sign no release: that takes two holders. It can decide which signed list is shown as the newest:

- **To a client that has seen the list before:** nothing older than that, as each client keeps the highest version of targets that it accepted. The key can hold back news, such as a withdrawal, until the list the client has expires: at most 30 days after the holders signed it.
- **To a client that has seen none** (a new device, or the service after each start of its machine): any earlier list that the holders signed and that has not expired. A release withdrawn in the last 30 days can so be accepted again.

The key signs snapshot and timestamp, because tuf-on-ci has one key for both. Without the key, whoever controls the network can only keep a client on what it has, for at most 3 days. The service has nothing after each start of its machine: whoever blocks the list then stops chat, and whoever controls the list's host can show it an earlier list as long as that one's timestamp is in date, up to 3 days.

Expiry is judged by the client's clock. The host cannot set the clock of the service back, as long as its compose keeps `secure_time` on (SPEC §6).

After a theft, one holder runs `tuf-on-ci-delegate sign/online-key timestamp` with the new key, and another signs. Clients that get the new root refuse the stolen key, and accept the new one even if the thief had raised the version numbers. Whoever can also keep the new root from a client is stopped only by the 30 days.

Two rules follow for the holders:

- **What two have signed counts as published.** A thief can show it even if it was never merged. So holders do not drop such a signing event. They merge it and correct it with the next one.
- **No version number is used twice.** tuf-on-ci counts from what is on `main`, so the event after a dropped one gets the same number for other entries, and clients cannot tell which is newer. If it did happen, nothing is signed until the dropped version has expired, or the next events raise the number above it at once.

A client whose file `accepted-version` is damaged reads no list: it no longer knows what it accepted. Nobody repairs the file by hand. The machine of the service is started again, which empties its disk, and the service is then a client that has seen no list, as above. So first compare the version of targets that is published with the one another instance or a holder has.

## Setting it up

Needed: a repository made from [tuf-on-ci-template](https://github.com/theupdateframework/tuf-on-ci-template), which brings all workflows but one: [check-entries.yml](check-entries.yml), with `COMMIT` filled in; a rule for `main` that requires a pull request and that check; one signing key in a cloud KMS that only its `online-sign` workflow may use; an address of our own that serves the published files; and three people with a YubiKey each. The three keep their keys in different places, and no two of them share a key, a PIN or a computer.

CI signs the timestamp on `main` every day without a pull request, which that rule forbids. So tuf-on-ci gets a GitHub App of its own after its [guide](https://github.com/theupdateframework/tuf-on-ci/blob/v0.22.0/docs/GITHUB-APP-SETUP.md), and this App is the only one on the rule's bypass list. No person is.

1. Each holder prepares the YubiKey (firmware 5.7 or later: older ones can leak such a key to whoever holds the device) after tuf-on-ci's [YubiKey guide](https://github.com/theupdateframework/tuf-on-ci/blob/v0.22.0/docs/YUBIKEY-PIV-SETUP.md): new PIN, PUK and management key, then a P-384 signature key **made on the device**. It cannot be copied; there is no backup, the other two holders are the backup.
2. Each installs `tuf-on-ci-sign` 0.22.0 and writes `.tuf-on-ci-sign.ini` after the [signer guide](https://github.com/theupdateframework/tuf-on-ci/blob/v0.22.0/docs/SIGNER-SETUP.md).
3. The three meet, in person or on video. Each reads the fingerprint of their public key aloud, and the others write it down: `openssl pkey -pubin -in <public key> -outform DER | sha256sum`.
4. The first holder runs `tuf-on-ci-delegate sign/init` and answers as `rehearse.sh` does: root and targets with all three as signers and a threshold of 2, expiries as in the table, the KMS key for snapshot and timestamp.
5. The two others run `tuf-on-ci-sign sign/init` to add their keys. Then the first holder signs again, now that all three keys are in it.
6. Everybody compares the keys in `metadata/root.json` with the fingerprints from step 3. Only then is the pull request merged. This prints them:

   ```sh
   jq -r '.signed.keys[] | select(.["x-tuf-on-ci-keyowner"]) | [.["x-tuf-on-ci-keyowner"], (.keyval.public | @base64)] | @tsv' metadata/root.json |
     while read -r who key; do echo "$who $(echo "$key" | base64 -d | openssl pkey -pubin -outform DER | sha256sum)"; done
   ```
7. `1.root.json` from the published list goes into the settings of the service and into the clients. Whoever puts it there compares its SHA-256 with a second holder.

## A release

1. Its author adds `targets/gateway-<name>.json` and `composes/gateway-<name>.json`, or both as `chat-<name>.json`, on a branch `sign/<name>` and pushes it. The author's own signature is never one of the two; the tool does not check that, so whoever merges does.
2. The check "Clients understand every entry" must have passed: one entry that a client cannot read stops chat everywhere. It also runs [check-compose.sh](check-compose.sh). Then two holders run `tuf-on-ci-sign sign/<name>`. Before the PIN, each works out the values of the entry themselves (below) and compares them.
3. The pull request is merged. CI signs and publishes. The service reads the list every hour, clients daily and when they meet a release they do not know.
4. The rollout may start, with one check before any traffic moves (below). Both the old and the new release stay listed while both answer.
5. After the rollout the old file is removed in the same way.

### Working out the values

These are all the values that clients compare. Some come from an independent source. The others rest on something that the last column names, and a holder's signature does not make them better than that.

| Value | Where a holder gets it | What it rests on |
| --- | --- | --- |
| `app.compose_hash` | SHA-256 of an `app_compose.json` made as below | The holder's own reading of what it runs |
| `app.app_id` | The holders agree on each once, as below | How they agreed. Without a contract: the operator's word |
| `kms.ca_public_key` | `kmsInfo()` of the KMS's contract, as below | Without a contract: the operator's word |
| `os.image_hash` | SHA-256 of `sha256sum.txt` in dstack's release, as below | The build of `Dstack-TEE/dstack` on GitHub |
| `os.image` | The name of that release, `dstack-<version>` | Nothing: the host states it. The image hash is the proof |
| `os.mrtd`, `os.rtmr0`, `os.rtmr1`, `os.rtmr2` | `dstack-mr` with that image, the entry's CPUs and memory, and the QEMU version, as below | The same build. The QEMU version is known only from the operator; with a wrong one `rtmr0` differs |
| `os.vcpus`, `os.memory_bytes` | Cannot be looked up. If `dstack-mr` gives the entry's `rtmr0` for them, they are right | `rtmr0`, which covers both |
| `tls`, for each hostname | The same as in a listed entry with the same `app_id` and KMS key. If not, a report of the machine, as below | The KMS, which derives the keys, or the machine's hardware |

**What it runs.** The hash covers the file `app_compose.json`, which a gateway release publishes with its `docker-compose.yml`. The file has to be made again from the one of a listed release, so that everything but the Docker compose is known already:

```sh
jq -cjS --rawfile compose docker-compose.yml '.docker_compose_file = $compose' \
  <listed release>/app_compose.json | sha256sum                             # app.compose_hash
diff <listed release>/docker-compose.yml docker-compose.yml
```

If the hash differs, something else changed too: compare the two files with `jq -S .` and read that as well. For the first entry there is no listed release, so all of it is read.

**A release that lets its operator read a chat is never signed.** A holder signs only if

- the gateway sends text only to models whose releases are on a signed list: its config has `accepted_releases`, with the workflow in `Phala-Network/confidential-models` as `signer_identity`;
- it accepts a machine only if KMS, app id and compose hash are together those of one release on that list. A compose hash alone does not say who else can get the machine's keys;
- a value that the operator sets stands only in `environment`, as `${…}`. In the text of a config, in a command or in an image name it could change what they do;
- every image has a digest, and `gh attestation verify oci://<image> --repo <its repository>` shows that the expected workflow built it. For an image without such a record the holder builds it or does not sign;
- the launcher builds the commit that the entry names as `app.repo_commit`. No digest covers that program, so the commit takes its place: it is on `main` of the gateway's repository, and the holder has read what changed since the listed release;
- no service got new rights: `privileged`, `cap_add`, devices, volumes of the host, or ports;
- `allowed_envs` names only secrets, and nothing that decides where text goes or what is logged. Their values are **not** measured: the operator can set them to anything;
- there is no `pre_launch_script` and no `init_script`, nothing gives a shell, and `local_key_provider_enabled` is false. Phala Cloud adds scripts of its own unless it is asked not to (`phala deploy --no-pre-launch-script`; `init_scripts: []` in a request to its API).

`check-compose.sh targets/gateway-<name>.json composes/gateway-<name>.json` tests the hash, the first rule, the third, that every image has a digest and none is built by Compose, that there is no script, and that the entry names the commit, which it prints. It also knows every setting, every key of a container and every name in `allowed_envs` that our releases use, and refuses any other by its name. A release that needs a new one adds it to the script first, in a pull request of its own. The values, and the other rules, need a reader.

The first two rules are for the gateway alone, and the script knows an entry of the chat service by its name. For that one, what its compose must hold to is in SPEC §6. Its Docker compose is written as JSON, which Compose reads too, so that the script judges exactly what is measured, before anything is included or filled in. It has one container, whose only volume is the socket of the guest agent.

**An update of the chat service must not inherit anything from an earlier one.** The disk of a machine outlives an update, and the hash covers only what the compose says now. So a holder signs a release of this service only if its `app_compose.json` has `requirements.ephemeral_data_disk` set to `true` and `manifest_version` `"3"`, without which an older dstack would ignore the first. The same script refuses a `chat-<name>.json` that lacks either.

**Whose keys it gets.** `app_id` decides which keys the KMS gives a machine, and so who else can have them. It is the address of a contract, whose owner decides which compose hashes get those keys. Anybody can register a contract, and a hostile one answers every question below as a holder hopes. So the holders treat an `app_id` like the key of a new holder: before the first entry that has it, each hears it from the owner of the app, in person or on video and not through the author, and writes it down. The same goes for the owner's address and for the KMS's contract. A new one of the three starts this again.

Then each asks two nodes that different people run, with `cast` from [Foundry](https://getfoundry.sh). For logs they must be nodes that keep them from the first block of the app on and say so if they do not; many free ones refuse such a question.

```sh
export ETH_RPC_URL=<node>
at="--block finalized"
kms=<KMS contract> app=0x<app_id> since="--from-block <a block before the app was made>"
```

*Is it the code we know?* What a contract answers is worth something only then.

```sh
cast logs $since --address $kms "AppDeployedViaFactory(address indexed,address indexed)" $app   # one
cast logs $since --address $app "Upgraded(address indexed)"
cast implementation $app
```

The first shows that the KMS's contract made the app, so nothing was put into it before. If there is none, do not sign. The second names every code that the app ever ran, the last of which `cast implementation` names too. Each must be one that the holders have reviewed: they compare the source that [Sourcify](https://sourcify.dev) gives for that address as an exact match with `dstack/kms/auth-eth/contracts/DstackApp.sol` at a tag of `Dstack-TEE/dstack`.

*What does it allow?*

```sh
cast call $at $kms "kmsInfo()(bytes,bytes,bytes,bytes)"                       # the second: kms.ca_public_key
cast call $at $kms "currentRootEpoch()(uint256,bytes32)"                      # the first: <root epoch>
cast call $at $kms "allowedOsImagesAtEpoch(uint256,bytes32)(bool)" <root epoch> 0x<image_hash>   # true
cast call $at $kms "registeredApps(address)(bool)" $app                       # true
cast call $at $app "owner()(address)"                                         # the agreed one
cast call $at $app "currentAppEpoch()(uint256)"                               # <epoch>
cast call $at $app "allowedComposeHashesAtEpoch(uint256,bytes32)(bool)" <epoch> 0x<compose_hash>   # true
```

*Which others get the same keys?* These two name every compose hash that was ever allowed. The first is needed because the hash an app starts with, and those from before it had epochs, are only there.

```sh
cast logs $since --address $app "ComposeHashAdded(bytes32)"
cast logs $since --address $app "EpochPolicyChanged(bytes32 indexed,bytes32 indexed,uint256 indexed,bool)" $(cast keccak compose-hash)
```

For each hash that is not listed, ask `allowedComposeHashesAtEpoch` for every epoch from 0 to `<epoch>` + 1: a machine may ask for the keys of any earlier epoch, and the next one can be filled in advance. One `true` is a reason not to sign, as that release may get the same keys, TLS keys included.

An older contract may have no epochs. Then the calls with `Epoch` in their name fail, and `allowedOsImages(bytes32)` and `allowedComposeHashes(bytes32)` say everything.

The owner can allow another release at any time, or change the contract's code. So the list says what a machine is, and not who else could hold its keys.

With a KMS that asks no contract, `app_id` is only a name that the operator gave. Nobody outside can see which releases get its keys, or that the KMS key is the operator's. The holders then take both from the operator, and compare only that they are the same as in the entries before. That is a reason to run the gateway under a KMS with a contract.

**OS image and boot registers.** Download and unpack `dstack-<version>.tar.gz` from the release `os-v<version>` of `Dstack-TEE/dstack`.

```sh
# in the unpacked directory
gh attestation verify sha256sum.txt -R Dstack-TEE/dstack \
  --signer-workflow Dstack-TEE/dstack/.github/workflows/mkosi-build.yml \
  --source-ref refs/tags/os-v<version> --source-digest <git revision>   # says nothing; the exit code counts
sha256sum -c sha256sum.txt
sha256sum sha256sum.txt                     # os.image_hash
cargo build --release -p dstack-mr-cli      # in dstack/ of the source at that tag
dstack-mr measure --json --cpu <vcpus> --memory <memory> --qemu-version <version> <unpacked directory>/metadata.json
```

This was compared with a real machine only for dstack OS 0.6.9 with 4 CPUs, 8 GB and QEMU 10.2.1.

**TLS keys.** The gateway's ingress derives them from the KMS, one for each app and hostname. A new release of the same app under the same KMS so has the keys that are listed already, and other ones need an explanation. For a new app, KMS or hostname, the author gives the address of the new machine, not the keys. Each holder has it prove itself, with our own `pap` and a name that leads to it:

```sh
docker run --rm --add-host <hostname>:<address> -v "$PWD":/entry <image with pap> \
  pap verify https://<hostname> --accept-measurements /entry/<entry>.json
```

The verdict must be `VERIFIED`. `pap` asks with a number of its own, checks the machine's report up to Intel's root, and compares all values of the entry with it, the TLS key of every hostname included. This shows that a genuine machine has these keys. It does not show that nobody else has them: that rests on the app's contract and what the listed releases do with their keys.

### Before traffic moves

Chat stops if its gateway changes to a release that is not listed. So whoever rolls a gateway out runs the example `release_list` of `aci-client`, with the `measurements.json` that the new replica was checked against:

```sh
release_list <url of the list> 1.root.json <empty directory> measurements.json
```

It reads the list as the service does, and fails if the list does not hold or does not have exactly this release. Traffic moves only if it passed, and at least 90 minutes ago: services read the list every hour, and a reading may fail once or twice.

A withdrawal is step 1 with the file removed. It reaches a running service within 70 minutes: it reads the list every hour and checks its gateway again every 10 minutes.

## Alerts

Each service logs `release list` every hour, with two numbers. An alert on any of these goes to the holders and whoever runs the service:

| Alert when | It means |
| --- | --- |
| `expires_in_hours` is under 36 | CI has not signed for a day and a half. Chat stops when it reaches 0 |
| `signed_for_hours` is under 240 | The holders are 4 days late. Two must sign within 10 days |
| `may hold back a newer root` appears | The host answers 403 where it should say that there is no newer root. Check whether there is one |
| no line `release list` for 2 hours | The service does not run, or its logs do not arrive |

## A lost key or a holder who leaves

The two others run `tuf-on-ci-delegate sign/new-holder root` and the same for `targets`, with the new person in the list. The new holder reads the fingerprint of the new key aloud, in person or on video, and adds the key with `tuf-on-ci-sign`. Both compare it with `metadata/root.json` as in step 6 of the setup, and only then sign: a new key can sign releases. Clients follow by themselves, because two old holders signed the change. If two keys are lost at once, no change can be signed: a new list starts, and every client needs an update to trust it, with a new state directory, as its versions start again at 1. So a lost key is replaced the same week.

## Rehearse

```sh
rehearse.sh <directory of tuf-on-ci> <directory of aci-client's examples>
```
