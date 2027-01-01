# The database

Postgres 18 on three machines of our own, in three places, and its archive at another company. Chats are ciphertext in it (SPEC §2, §4); what this folder is for is that none gets lost.

| What happens | What is lost | What people notice |
| --- | --- | --- |
| A machine dies, or is cut off | Nothing that was answered as saved | Nothing if another one leads; else no saving for about half a minute |
| Two machines are gone | Nothing | No saving until one is back. Chats can be read where the leading one is left |
| Somebody deletes or overwrites by mistake | Nothing from before it: any moment of the last 7 days comes back | The time of a restore |
| All three are gone, or the whole platform | At most the last minute or two | The time of a restore, on machines anywhere |

## How it works

- **[Patroni](https://patroni.readthedocs.io) decides who leads**, by a vote of the three machines in etcd. Who cannot reach a second machine does not lead. That is why there are three: of two, neither could tell whether the other is dead or only out of reach.
- **A commit is answered when a second machine has it on its disk** (`synchronous_mode` with `synchronous_mode_strict`). A machine that was cut off and still takes itself for the leading one therefore cannot answer any. If no second one is there, nothing is saved, and nobody is told otherwise. The service looks for this on every connection, and uses no database that answers alone.
- **Everything written goes to the archive** within about a minute, encrypted, with [WAL-G](https://github.com/wal-g/wal-g): base backups every 6 hours and all changes between them. All three machines send it, so nothing is missing when one dies; what is there already is compared and never written over. The image of Postgres with WAL-G is the one of [Phala Pay](https://github.com/Phala-Network/phala-pay), which that team keeps up to date.
- **A fourth machine restores the archive every 4 hours** ([check.sh](check.sh)): only what came out of it again counts as a copy. It looks whether the newest state is less than 15 minutes old, of this database, with all tables, and reads every row, page and index.
- **Each restore makes a new generation**, with an archive of its own that begins where the old one is read. Nothing ever writes to an older generation, and the repairs that a restored database needs ([after-restore.sql](../deploy/after-restore.sql)) are made by Patroni's start of it, before anybody reaches it. There is no command for them that could be given the wrong database.

## The way in

The platform's gateway passes TLS on unopened (`<app>-5432s.<domain>`), so Postgres is asked for TLS from the first byte. All certificates come from an authority of our own ([certificates.sh](certificates.sh)). The service has its certificate in the measured settings and takes no other, a public one neither. Between the machines both sides show one.

| Port | For | Who gets in |
| --- | --- | --- |
| 5432 | Postgres | The service with its password; the other machines with password and certificate |
| 8008 | Who leads | Anybody may ask; changes need a certificate of ours |
| 2379, 2380 | The vote | Certificates of ours only |

## What somebody could do

| Who | Can | Cannot |
| --- | --- | --- |
| The platform's operator, or whoever takes over a machine | See what SPEC §4 lists; stop machines, delete or change rows, go back to an older state; read and, for 7 days from each upload, not delete the archive | Read a chat, or pass for its owner (SPEC §7) |
| Whoever has the access to the store | See when something was written and how much; fill it | Read it; delete or overwrite anything younger than 7 days, as long as the lock of the bucket stands. The lock can be taken away only with the company's Cloudflare account |
| Whoever has the key of the archive, and the access | See what the database's operator sees | Read a chat |
| Somebody outside | Ask who leads; take up connections for 10 s each | Get in |

## The store

An R2 bucket for this alone, with two rules on `db/`, and a key that may read and write its objects and not change its rules:

- **Lock:** nobody deletes or overwrites an object in its first 7 days (604800 s).
- **Expiry:** objects go after 7.5 days (648000 s). R2 takes up to a day for it, so a deleted chat is gone from the backups after 9 days at the latest. The fourth machine raises the alarm if something older is left.

7 days back means a base backup from before that moment and all changes since, which is why they are kept a little longer.

## Keys

| Key | Needed for | Kept |
| --- | --- | --- |
| Of the archive, 64 hex digits | Any restore. **Without it the archive is worth nothing** | In the company's secret store and, once more, offline |
| `ca.key` | A certificate for a new machine | In the company's secret store |
| Passwords of `chat` and `replicator` | Running | In the company's secret store, and with the machines |

## Setting it up

1. Three machines in three places (`phala nodes list`), with a small image first: the addresses are known only after they exist. They keep their disk (`--no-ephemeral-data-disk`). Ports 2379, 2380, 5432, 8008 and 8090.
2. `machines.json` with the three addresses, `certificates.sh <directory> machines.json`, and the keys: `openssl rand -hex 32` for each.
3. The bucket, with its rules. `HEARTBEAT_URL` for each machine, missed after 5 minutes; for the fourth, after 9 hours. None starts without.
4. [compose.yaml](compose.yaml) on all three, with `GENERATION=1`. They find each other, and the first makes an empty database. It does so only where the archive is empty too.
5. The chat service, which makes the tables. Then the fourth machine with [compose.check.yaml](compose.check.yaml).

## Updating

One machine after the other, those that follow first. Before each: `patronictl -c /tmp/patroni.json list` on any of them shows one leader and two that stream. A newer main version of Postgres is not an update, and needs a plan of its own.

## Restoring

Stop the chat service first. Choose the moment: an ISO time in UTC, or `latest`. What people see afterwards is in [deploy/README.md](../deploy/README.md#restoring-the-database).

1. Use the image of the release that ran at that moment.
2. Take all three machines down, and start them with `GENERATION` one higher and `RESTORE_TIME=<moment>`. They may be the same ones, and then need room for both databases, or new ones anywhere. Without room a restore does not begin, and says so. The archive and its key are enough. If the moment turns out to be the wrong one, do it again with the next number and `RESTORE_FROM=<the generation that you want to go back in>`.
3. When one leads and two follow, start the chat service. Its settings change only if the addresses did.
4. Take `RESTORE_TIME` away with the next update. The fourth machine finds the new generation by itself. The old one on the disks can go once all is well.

## A machine is lost

With its disk: make a new one, with the old name and a new certificate if its address is new (then all three and the service need the new `MACHINES`). On one that is well: `node.sh replace <name>`. Then start the new one with `REPLACED=yes`, and take that away when it follows. Without this it does not start, as a machine that has forgotten how it voted must not vote.

If it still has its disk, just start it again.

## Alarms

[watch.sh](watch.sh) on each machine says every minute that all is well, or for what it is not: disk over 70%, a certificate with less than 30 days, a machine that does not follow or is behind, a save that is not answered or does not wait for a second machine, an archive later than 5 minutes, no base backup for 8 hours. A machine that says nothing is an alarm too.

## Trying it

[rehearse/run.sh](rehearse/run.sh) breaks all of this in containers, while others write, and counts every save that was answered.
