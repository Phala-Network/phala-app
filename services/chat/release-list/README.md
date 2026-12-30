# Release list

The signed list of releases that clients and the chat service accept. It is a [TUF](https://theupdateframework.io) repository, run with [tuf-on-ci](https://github.com/theupdateframework/tuf-on-ci) v0.22.0: Git holds the files, pull requests collect the signatures, and hardware keys make them. There is no real list yet. [rehearse.sh](rehearse.sh) plays everything below with test keys, and CI runs it.

## What is in it

One file for each accepted release, under `targets/`. A release is accepted while its file is there.

| File | Content |
| --- | --- |
| `gateway-<name>.json` | The release's `measurements.json`, unchanged |
| `chat-<name>.json` | The same for this service, `sealed-service-measurements/v1` |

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

- **To a client that has seen the list before:** nothing older than that. It can hold back news, such as a withdrawal, until the list the client has expires: at most 30 days after the holders signed it.
- **To a client that has seen none** (a new device, or a service that lost its state): any earlier list that the holders signed and that has not expired. A release withdrawn in the last 30 days can so be accepted again.

The key signs snapshot and timestamp, because tuf-on-ci has one key for both. Without the key, whoever controls the network can only keep a client on what it has, for at most 3 days.

Expiry is judged by the client's clock. The host cannot set the clock of the service back, as long as its compose keeps `secure_time` on (SPEC §6). Holders check that before they sign an entry `chat-*.json`.

After a theft, two holders replace the key: `tuf-on-ci-delegate sign/online-key timestamp`. Clients that get the new root refuse the stolen key. Whoever can also keep the new root from a client is stopped only by the 30 days.

## Setting it up

Needed: a repository made from [tuf-on-ci-template](https://github.com/theupdateframework/tuf-on-ci-template), which brings all workflows; one signing key in a cloud KMS that only its `online-sign` workflow may use; an address of our own that serves the published files; and three people with a YubiKey each. The three keep their keys in different places, and no two of them share a key, a PIN or a computer.

1. Each holder prepares the YubiKey (firmware 5.7 or later: older ones can leak such a key to whoever holds the device) after tuf-on-ci's [YubiKey guide](https://github.com/theupdateframework/tuf-on-ci/blob/v0.22.0/docs/YUBIKEY-PIV-SETUP.md): new PIN, PUK and management key, then a P-384 signature key **made on the device**. It cannot be copied; there is no backup, the other two holders are the backup.
2. Each installs `tuf-on-ci-sign` 0.22.0 and writes `.tuf-on-ci-sign.ini` after the [signer guide](https://github.com/theupdateframework/tuf-on-ci/blob/v0.22.0/docs/SIGNER-SETUP.md).
3. The three meet, in person or on video. Each reads the fingerprint of their public key aloud, and the others write it down.
4. The first holder runs `tuf-on-ci-delegate sign/init` and answers as `rehearse.sh` does: root and targets with all three as signers and a threshold of 2, expiries as in the table, the KMS key for snapshot and timestamp.
5. The two others run `tuf-on-ci-sign sign/init` to add their keys. Then the first holder signs again, now that all three keys are in it.
6. Everybody compares the keys in `metadata/root.json` with the fingerprints from step 3. Only then is the pull request merged.
7. `1.root.json` from the published list goes into the settings of the service and into the clients. Whoever puts it there compares its SHA-256 with a second holder.

## A release

1. Its author adds `targets/gateway-<name>.json` on a branch `sign/<name>` and pushes it. The author's own signature is never one of the two; the tool does not check that, so whoever merges does.
2. Two holders run `tuf-on-ci-sign sign/<name>`. Before the PIN, each works out the values of the entry themselves (below) and compares them.
3. The pull request is merged. CI signs and publishes. The service reads the list every hour, clients daily and when they meet a release they do not know.
4. The rollout may start, with one check before any traffic moves (below). Both the old and the new release stay listed while both answer.
5. After the rollout the old file is removed in the same way.

**Working out the values.** None of them is asked of the machine that is to be listed.

| Value | How |
| --- | --- |
| Compose hash | SHA-256 of the `app-compose.json`, made from the released source and image |
| OS image | Download and unpack `dstack-<version>.tar.gz` from the release `os-v<version>` of `Dstack-TEE/dstack`. Check its `sha256sum.txt` and files with the commands below. The image hash is the SHA-256 of `sha256sum.txt` |
| Boot registers (MRTD, RTMR 0 to 2) | Build `dstack-mr-cli` from the same tag and let it measure the image for the machine's CPUs, memory and QEMU version |
| KMS key | `kmsInfo().caPubkey` of the KMS's contract, asked of two independent nodes at the block `finalized` |

```sh
# in the unpacked directory
gh attestation verify sha256sum.txt -R Dstack-TEE/dstack \
  --signer-workflow Dstack-TEE/dstack/.github/workflows/mkosi-build.yml \
  --source-ref refs/tags/os-v<version> --source-digest <git revision>   # says nothing; the exit code counts
sha256sum -c sha256sum.txt
sha256sum sha256sum.txt                     # the image hash
cargo build --release -p dstack-mr-cli      # in dstack/ of the source at that tag
dstack-mr measure --json --cpu 4 --memory 8G --qemu-version 10.2.1 <unpacked directory>/metadata.json
```

What this leaves open: the QEMU version is the host's, so it is known only from the host's operator. A KMS without a contract, such as "Phala KMS", gives no independent source for its key. The way was compared with a real machine only for dstack OS 0.6.9 with 4 CPUs, 8 GB and QEMU 10.2.1.

**The check before traffic moves.** Chat stops if its gateway changes to a release that is not listed. So whoever rolls a gateway out runs the example `release_list` of `aci-client`, with the `measurements.json` that the new replica was checked against:

```sh
release_list <url of the list> 1.root.json <empty directory> measurements.json
```

It reads the list as the service does, and fails if the list does not hold or does not have exactly this release. Traffic moves only if it passed, and at least an hour ago, because services read the list every hour.

A withdrawal is step 1 with the file removed. It reaches a running service within 70 minutes: it reads the list every hour and checks its gateway again every 10 minutes.

## Alerts

Each service logs `release list` every hour, with two numbers. An alert on any of these goes to the holders and whoever runs the service:

| Alert when | It means |
| --- | --- |
| `expires_in_hours` is under 36 | CI has not signed for a day and a half. Chat stops when it reaches 0 |
| `signed_for_hours` is under 240 | The holders are 4 days late. Two must sign within 10 days |
| no such line for 2 hours | The service does not run, or its logs do not arrive |

## A lost key or a holder who leaves

The two others run `tuf-on-ci-delegate sign/new-holder root` and the same for `targets`, with the new person in the list. The new holder adds a key with `tuf-on-ci-sign`, and both sign. Clients follow by themselves, because two old holders signed the change. If two keys are lost at once, no change can be signed: a new list starts, and every client needs an update to trust it. So a lost key is replaced the same week.

## Rehearse

```sh
rehearse.sh <directory of tuf-on-ci> <the example release_list of aci-client>
```
