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

Expiry is judged by the client's clock. The service gets its clock from the host. A host that sets it back can therefore keep the service on an old list for as long as it wants, and show it old files if it has lost its state. It still cannot add a release.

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
2. Two holders run `tuf-on-ci-sign sign/<name>`. Before the PIN, each compares the compose hash with what they computed themselves from the released source and image.
3. The pull request is merged. CI signs and publishes. The service reads the list every hour, clients daily and when they meet a release they do not know.
4. An hour after that the rollout may start. Both the old and the new release stay listed while both answer.
5. After the rollout the old file is removed in the same way.

A withdrawal is step 1 with the file removed. It reaches a running service within 70 minutes: it reads the list every hour and checks its gateway again every 10 minutes.

## A lost key or a holder who leaves

The two others run `tuf-on-ci-delegate sign/new-holder root` and the same for `targets`, with the new person in the list. The new holder adds a key with `tuf-on-ci-sign`, and both sign. Clients follow by themselves, because two old holders signed the change. If two keys are lost at once, no change can be signed: a new list starts, and every client needs an update to trust it. So a lost key is replaced the same week.

## Rehearse

```sh
rehearse.sh <directory of tuf-on-ci> <the example release_list of aci-client>
```
