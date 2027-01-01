# A second copy of the database

The supplier of the database keeps 7 days of it, which is the first thing to restore from. This is for the day on which that is gone too: an account closed or taken over, a fault of the supplier's, a mistake with their tools.

- **Every hour** [backup.sh](backup.sh) writes the whole database to a store of another supplier. At most an hour of chats is lost with it.
- **Encrypted before it leaves**, with [age](https://age-encryption.org) to public keys alone. The machine that writes the copies can read none of them. Chats are ciphertext in the database already; this also covers who has how many, and when.
- **Read back** after each upload and compared. Then it calls `HEARTBEAT_URL`; the alarm is raised where that call stays away for 2 hours.

## What the store must do

| Rule | Value | Why |
| --- | --- | --- |
| Nobody deletes or overwrites a copy | For 5 days (R2: a bucket lock of 432000 s on `hourly/`) | Whoever takes over the machine has the key to the store |
| A copy goes by itself | After 6 days (R2: a lifecycle rule) | The app says that backups are gone after 7 days, and R2 takes up to a day more |

The key of the machine may write objects to this one bucket, and not change these rules.

## Setting it up

1. Two people make a key each, on their own computer: `age-keygen -o chat-copies.txt`. Both keep it offline, not in the same place. The two public keys, one on each line, are `RECIPIENTS`. Either of them reads every copy; if both are lost, nobody does.
2. In the database, a role that may only read: `create role copies login password '…'; grant pg_read_all_data to copies;` Its address ends in `?sslmode=verify-full&sslrootcert=system`: unlike the service, `pg_dump` checks no certificate by itself.
3. The bucket with the two rules above, and a key for it.
4. [compose.yaml](compose.yaml) on a small machine of its own.
5. The next day: `restore.sh list` shows 24 copies, and one of them goes through the steps below into an empty database.

## Restoring

First [deploy/README.md](../deploy/README.md#restoring-the-database): which moment to choose, and what people see afterwards. All instances are stopped, and what follows goes into a new database, never into the damaged one. Use this image in the version of the release that ran at that moment.

- **From the database's supplier**: let them make the database as it was at a moment, beside the old one. Then `restore.sh finish`.
- **From a copy**: `restore.sh copy latest`, or a name that `restore.sh list` shows, and then `restore.sh finish`.

`finish` runs [after-restore.sql](../deploy/after-restore.sql), and with `OLD_DATABASE_URL` takes over the ids of later links. It runs once.

[rehearse.sh](rehearse.sh) plays all of it in containers with made-up data, and compares every row.
