# The program that makes and removes the computers

Keeps a set number of blank [computers](../computer/README.md) ready for the [chat service](../chat/README.md) on Phala Cloud, and deletes each that is used up, failed or lost. It is off unless somebody deploys it with `ready` above 0. It has not run in production.

## How it works

Every 10 seconds it compares what the platform lists with what the database notes, and does the next step. It keeps nothing that matters in memory: after a crash or a refused request the next round goes on.

| Seen | Done |
| --- | --- |
| Fewer blank ones than `ready`, and room under both limits | Notes a name in the database, then makes a machine with that name |
| A new one answers | The chat service gets its address |
| A new one does not answer within 15 minutes | Deleted |
| A blank one is off | Deleted, with its disk |
| A used one, which no run has, is off, or does not answer in three visits and its last run ended more than 4 minutes ago | Deleted, with its disk |
| A used one, which no run has, was last used more than an hour ago, even if it answers | Deleted, with its disk |
| The chat service has it no more, as it failed its checks or its owner is gone | Deleted |
| A blank one does not answer for 5 minutes, is of another release, or is too many | Taken back if it is still blank, and deleted |
| A machine with a name of this program and without a note, while there are other notes | Deleted |
| A note without a machine for 10 minutes | Forgotten. Should the machine come after all, nobody knows it, and it is deleted |
| A computer that the list lacks | Asked for by its UUID. Only if the platform has none by that, it is gone |

The platform learns only within the hour that a machine switched itself off. So this program looks for itself: a used one does so 3 minutes after its last request. One that a run has is never deleted, and one that still answers only after an hour: then its own switch-off has failed.

After a refusal it waits 10 seconds, and twice as long each time, up to 10 minutes. A lock in the database lets one program work at a time.

It works from the list and counts what is on its way, as the warm pool of [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) does, and writes its intent down before it makes anything, as [actions-runner-controller](https://github.com/actions/actions-runner-controller) does.

**What it never deletes:** the template, a machine whose name is not `<name>-<number>`, and anything at all while the settings or the database do not fit the app: the list holds a machine of another app or lacks the template, the template has a name of that form, or the database has no notes though there are such machines. Then it makes none either, and says so in its log.

**One app, one database.** Two programs with different databases on the same app would delete each other's machines. If the database was really lost, delete all machines of the app but the template by hand in the dashboard; after that the program goes on by itself.

**If it is gone for good:** used machines switch themselves off after 3 minutes, blank ones after 24 hours. Their disks cost money until somebody deletes them, or this program runs again.

## Alarms

It writes to its log and does nothing else. Watch for these:

| In the log | Means |
| --- | --- |
| `no computer has been free` (error, every 10 minutes) | People get none. `spent` at `limit`: the limit of the day. `failures` above 0: the platform makes none, or they do not start |
| `nothing was done` (error) | The settings do not fit the app, or the database is another one |
| No line `works` after a start, or the program does not run | Nobody replaces or deletes computers. They still switch themselves off |

The spending alert of the workspace is a second one, as it does not depend on this program.

## Limits

- `max` machines, those in use included. At most 200, as the platform lists no more than 300.
- `dollars_per_day`, by UTC days. It counts all its machines, on or off, times `dollars_per_hour`, so rather too much. The template is not counted. At the limit it makes none and removes the blank ones; those in use may finish, and what they still cost comes on top. Chats go on: a step that needs a computer says that none is free.

**The money limit is part of this program, so it does not stop somebody who has its key.** Do not switch this on without a spending alert or a quota on the workspace.

## Set up

1. **App and template.** The accepted release names one app ID, so all computers are machines of one app, which holds nothing else. Create its first machine from the released compose, with port 8443 in its `port_policy`, on a host whose processor and version the release was measured on (`phala deploy --node …`): on another kind it does not start, or the chat service refuses it and all that are made like it. New ones are made like it. They get its SSH keys too: it must have none (`phala ssh-keys show <machine>`, then `phala ssh-keys revoke`). Give it a name of another form than `<name>-<number>`, or the program refuses to work. Then stop it. It must stay, and costs its disk.
2. **Key.** In the dashboard, make a service account and a key for it, with access to **this app only**, the scopes `apps:write`, `cvms:write` and `cvms_delete:write`, and an IP rule for the address of this program. Only a person can do that.
3. **Database user.** It sees which addresses are taken, whether a run has them, and when it was last. Like every user of the database it can also listen when the chat service tells its instances that something changed. It does not learn whose a computer is or what changed for whom, nor anything else.

   ```sql
   create role computer_pool login password '…';
   grant select, insert, update, delete on pool_machines, pool_days to computer_pool;
   grant select, delete, insert (address) on pool_computers to computer_pool;
   ```

4. **Program.** Run the image away from the chat service, with the settings as a file and `PHALA_CLOUD_API_KEY` and `DATABASE_URL` from a secret store. The database needs a certificate that can be verified.

```json
{
  "app": "<app ID>",
  "template": "<UUID of the template>",
  "release": "<compose hash of the accepted release>",
  "name": "chat-computer",
  "ready": 2,
  "max": 20,
  "dollars_per_day": 20,
  "dollars_per_hour": 0.12
}
```

For a new release, add it to the app, change `release` here and the chat service's settings: blank ones are replaced, those in use finish. To switch everything off, set `ready` to 0; delete the template by hand.

## If something is stolen

- **The key** can make machines in this app, up to the workspace's quota and at our cost, and run any program in them. It can change or delete machines, so that people lose what changed since the last save and find none free. It cannot read files, chats or keys: a machine that runs another program does not pass the chat service's checks, and gets nothing. It cannot reach other apps, SSH keys, secrets or billing.
- **The database password** can add addresses, which fail the same checks, and remove computers.

The chat service never trusts a machine because it comes from here.

## Test

Needs Postgres in `DATABASE_URL`. The platform is a stand-in with the real one's answers.

```sh
cargo test
```
