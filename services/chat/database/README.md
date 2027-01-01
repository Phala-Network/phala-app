# The database

Postgres 18 on three machines of our own, in three places, and its archive at another company. Chats are ciphertext in it (SPEC §2, §4). This folder is there so that none gets lost, and so that there are never two databases.

- **One main machine, two standbys**, with Postgres' own streaming replication. A commit is answered once one of the standbys has it on its disk. If none follows, nothing is answered.
- **Nothing switches by itself.** If the main machine dies, the chat pauses, an alarm rings, and somebody runs [operate.sh](operate.sh). That takes a few minutes, and nobody has to guess whether the old machine is dead: the platform has to say that it is off.
- **The service knows one database**: its address, its system identifier and its timeline, which goes up with each switch and each restore. It refuses every other one, a main machine from before included.
- **Nobody can cut a waiting save off.** Postgres would make it visible although one machine alone has it. So no role that can come from outside may cancel or end what a connection does, and no time limit of the service reaches a commit. If it happens all the same, the service closes all its connections, and new ones wait until a standby has everything.
- **An answer that does not come is never a yes.** The scripts stop, and say what they know.
- **A standby counts only when it knows what it has.** One that has just started reads its own disk first, and until it has come to the end its position is too low. `operate.sh` waits for that, and stops if it takes too long. pg_auto_failover does the same: for a failover it starts each standby without the archive and the main machine, and only then compares. [own-first.sh](own-first.sh) makes it quick, whatever the archive does.
- **Nothing makes a database by itself.** First start, standby and restore are commands of their own ([node.sh](node.sh)), and each wants an empty disk.

| What happens | What is lost | The chat |
| --- | --- | --- |
| A standby dies | Nothing | Goes on |
| The main machine dies, or is cut off | Nothing that was answered as saved | Pauses until we switch |
| Two machines are gone for good, the main one among them | Perhaps the last seconds: the standby that is left may lack what only the other one had. `switch … without` says so | Pauses until we switch |
| Somebody deletes by mistake | Nothing from before it. Any recorded minute of the last 7 days comes back | Pauses for the restore |
| The archive is slow or away | Nothing | Goes on, also if standbys lose the main machine or one has to take its place. The alarm rings |
| All three are gone | What came after the last recorded minute. Usually that is one or two minutes, more if the archive was late | Pauses for the restore |

## The archive

It is made with the image and the wrappers of [Phala Pay](https://github.com/Phala-Network/phala-pay) as they are: WAL-G, a base backup each day, all changes between them, encrypted before they leave. We looked at pgBackRest, which would replace some lines of ours. But it writes some of its files again and again, so a store that lets nobody overwrite or delete anything cannot keep it. That lock is the protection against whoever takes over a machine.

- **The main machine records every minute how far the archive has come** ([watch.sh](watch.sh)): a named point, written down only when everything up to it has arrived, and a base backup of the same timeline had ended before. It raises the alarm when it cannot. Such a point is *recorded*. It is *tried* when the fourth machine has restored it.
- **A restore goes to such a point, or to a time**, and never just as far as it gets: if a file is missing on the way, Postgres refuses to start.
- **A fourth machine restores the newest point every 4 hours** ([check.sh](check.sh)) and reads every row, page and index. It knows which database it belongs to, and refuses an old record. The last point that it names in its message is the newest one that is known to work.
- After a switch there are no points until the first base backup of the new main machine has ended. The newest one before is from the old machine.

The store has two rules: nobody deletes or overwrites anything in its first 7 days, and everything goes after 13 days. The base backups of 8 days are kept. The fourth machine raises the alarm if anything of any database is older than 15 days.

**What was deleted stays in the archive for about two weeks.** Its ciphertext can also stay longer in free space of the database's files, and from there get into newer backups, until Postgres writes over it. So we promise no day.

## The way in

One port, 5432. The platform's gateway passes TLS on unopened (`<app>-5432s.<domain>`). All certificates come from an authority of our own ([certificates.sh](certificates.sh)).

| Who | With what | May |
| --- | --- | --- |
| The service | Password. It takes only the machine that our certificate names | Read and write chats |
| The program that makes the [computers](../../computer-pool/README.md) | Password, as the service | See which computers are taken, add and remove some, and keep its own notes ([pool-rights.sql](pool-rights.sql)). It cannot read a chat, a name or an account. But every user of a Postgres database may `listen` and `notify`, and no right can be taken away for that: so it hears the id of each vault in the moment that it changes, can guess by the times whose a computer is, and can send such notices or keep one from a device |
| A standby | Password and certificate | Copy everything |
| The operator | Password and certificate | See how the machines are, promote a standby, tell a standby whom to follow, change passwords. With a new one for the service they could come as the service does |

No machine has a shell. What a machine does is changed by an update from the platform (`DO=…`), or by `operate.sh`.

**What somebody could do.** Whoever runs the platform or takes over a machine sees what SPEC §4 lists, and can stop, delete, change, or go back to an older state. They cannot read a chat or pass for its owner (SPEC §7), and cannot remove the last 7 days of the archive without the company's account at the store. The store sees when something is written and how much. Whoever has the key of the archive as well sees what the platform sees.

## Commands

**A new machine comes first as a placeholder**: its certificate names its address, and that exists only once the machine does.

1. Make it with `--no-public-logs`, as logs are public otherwise, its disk, and an image that only waits. No secret is in it.
2. Revoke every SSH key (`phala ssh-keys revoke`) while the placeholder runs, as they are written down at a start. `phala ssh-keys show` has to list none before the next one.
3. Put its id and address into `machines.json`, and make its certificate: `certificates.sh keys a <address>`. For whoever runs `operate.sh` once `certificates.sh keys operator`.

Each command is then an update of that machine with [compose.yaml](compose.yaml), again with `--no-public-logs`, and ends with `done: …` in its log. Then the same machine gets `DO=run` and `SYSTEM=<the system identifier it has said>`.

| To do | On | With |
| --- | --- | --- |
| The very first start | `a` | `DO=first`, `ARCHIVE=s3://<bucket>/db/one`. Only where `db/` is empty |
| A standby | The other two | `DO=copy`, `SYSTEM`, `PRIMARY=<address of the main machine>` |
| A restore | `a`, with an empty disk | `DO=restore`, `SYSTEM=<as in the service's database.json, not from the archive>`, `FROM=<the archive until now>`, `ARCHIVE=<a new, empty one>`, `TARGET=minute-<seconds>` or a time, **and the image of the database from the release that ran at that moment**: a later one may look for tables that were not there yet, and stops. Then two standbys |

After a restore the service, the fourth machine and the other two get the new values. `operate.sh settings a` prints those of the service. It starts only when two standbys follow and `check.sh` has passed.

**No machine is taken down, updated or replaced before `operate.sh status` ends with `all is well`.** That means: one main machine, and two standbys that have everything it has.

**Update.** The standbys first, one after the other, with the same values and the new image, and `operate.sh status` after each. Then the main one in its place. The chat pauses while it starts anew, for a minute or two.

**A new release of the service goes onto the fourth machine too**, with the image of the database from the same release, and before the service starts with it. That image knows all migrations: it makes them once more beside a restored database, and what comes of that has to be there. At one it does not know it raises the alarm, and a restore stops. So a new table needs nothing here, except a word in [after-restore.sql](../deploy/after-restore.sql), which a test asks for.

**Computers for agents.** Once, after the service has made its tables: `operate.sh pool a`, with the service's password in `CHAT_PASSWORD`. Until then the role `computer_pool` may do nothing. From then on the alarm rings when people get no computer, so start the program right after it. After a restore to a moment before this it has to be done again. Once the computers are switched off for good and the program is stopped: `operate.sh pool a off`.

**The main machine is dead.**

1. `operate.sh switch a`. It makes sure that the id in `machines.json` is that of the address, has the platform cut the power of `a`, waits until the platform says so, promotes the standby that has everything, and lets the other one follow. It goes by `database.json`, the settings that the service runs with. If a standby does not answer, or says anything else than it should, it stops before it promotes one.
2. It writes the new `database.json`. The service gets these settings, and so does the program that makes the computers. Releases for each possible next main machine are on the list beforehand ([make-compose.sh](../deploy/make-compose.sh)), so nobody waits for signatures.
3. Delete the old machine, and make a new one of that name as a standby. Its id and its address are others: **change both in `machines.json`**. It needs a new certificate: delete the old files first, the tool overwrites none.
4. **List the releases for the next switch**: one for each standby as it is now, with its address and a timeline one higher. Also after every machine with a new address, and after a restore. Without them the next switch waits for signatures.

**If a switch stops**, it says where:

- *Nothing was promoted*: remove the cause and call it again. *Has not read its own disk to the end yet*: wait a minute and call it again. If that standby is lost, `operate.sh switch a without b`.
- *b did not say that it is promoted*: `operate.sh status`. If `b` is MAIN, `operate.sh settings b`, and if that has the same `system` and a higher `timeline`, it is the new `database.json`. Then `operate.sh follow c`. If it is a standby still, call the switch again.
- *c does not follow b*: `database.json` is right already. `operate.sh follow c`, or make `c` anew with `copy`. Until then nothing is saved.

The old machine is never started again. If it is, it answers no save, as no standby follows it, and the service refuses it.

**A standby is dead**: step 3. **Certificates** hold for 5 years, and the alarm rings 30 days before. **Passwords**: `operate.sh password a chat`, and then the service gets the new one. After a new one for `replicator`, each machine gets it by an update, the standbys first. It is in a file of its own there and in no setting of Postgres, which would write it into the log.

## Alarms

[watch.sh](watch.sh) says every minute that all is well, or what is not: disk over 70%, a certificate that runs out, a standby that does not follow or is behind, a save that is not answered, an archive more than 5 minutes late, no base backup for 26 hours. A machine that says nothing for 5 minutes is an alarm too.

The main machine says the same of the computers for agents, at an address of its own (`POOL_HEARTBEAT_URL`, the same on all three machines): the program that makes them has done nothing for 20 minutes, none is free and none on its way, five have failed within an hour, or one that was to go half an hour ago is still there ([pool-alarms.sql](pool-alarms.sql)). It rings also at the program's limit of a day and while the computers are emptied on purpose, as nobody gets one then. Without `operate.sh pool` all is well. Nothing said for 15 minutes is an alarm.

They are two addresses so that a computer that is stuck for hours does not hide that a standby is lost. Without both, or with one for both, it does not start.

## Trying it

[operate.test.sh](operate.test.sh) gives `operate.sh` wrong answers and none, in seconds. [rehearse/run.sh](rehearse/run.sh) does all of the above in containers, while a device saves chats through the real service, and then has the device look for each of them. At the end it searches all logs for our passwords and keys.
