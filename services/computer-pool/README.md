# The program that makes and removes the computers

Keeps a set number of blank [computers](../computer/README.md) ready for the [chat service](../chat/README.md) on Phala Cloud, and deletes each that is used up, failed or lost. It is off unless somebody deploys it with `ready` above 0. It has not run in production.

## How it works

Every 10 seconds it compares what the platform lists with what the database notes, and does the next step. It keeps nothing that matters in memory: after a crash or a refused request the next round goes on.

Every machine has one row in `pool_machines` with one state, which is written down before the platform is asked for what it means:

| State | Means | Next |
| --- | --- | --- |
| `asked` | A name is noted, and the platform is asked for a machine with it. Without an answer it may still come | `made` when its UUID is known, `gone` if the platform refuses, `retiring` if it is listed as failed without ever getting a UUID |
| `made` | It may be starting | `given` when it answers. `retiring` if it ends, does not answer within 15 minutes, is of another release, or is too many |
| `given` | The chat service has its address | `retiring` in the cases below |
| `retiring` | It is to be deleted with its disk. It is never given again, whatever is wanted later | `gone` when the platform has none by its UUID. Until then its deletion is asked for again: after a minute, then after twice as long each time, up to 10 minutes |
| `gone` | Kept for two days | |

One that was given retires when

- it is blank, and is off, does not answer for 5 minutes, is of another release, or is too many. It is taken back in the same step, unless somebody has just taken it;
- it is used, no run has it, and it is off, or does not answer in three visits and its last run ended more than 4 minutes ago. The platform learns only within the hour that a machine switched itself off, so this program looks for itself: a used one does so 3 minutes after its last request;
- it is used, no run has it, and it was last used more than an hour ago, even if it answers: then its own switch-off has failed;
- the chat service has it no more, as it failed its checks or its owner is gone.

**Which machine is which.** A machine is known by its UUID, and until it has one by the platform's own `id`. A new name changes nothing. A name is used only once, to find one whose making gave no answer. If anything is not clear, the round ends before it changes anything, and says so in the log: a machine with a name of this program that nobody noted, two machines with one name, or one whose making was refused. One that is missing in the list is gone only if the platform has none by its UUID or `id`.

**Failures.** These count: a refusal or no answer when a machine is asked for, one that ends or is silent before its time, one that does not start, and one that the chat service refuses as it cannot prove itself. After one it waits 10 seconds, and twice as long with each other one within the hour, up to 10 minutes. They are counted in the database, so neither a new start nor a success in between makes it forget them.

A round asks for at most 4 deletions and 3 new machines, and those deletions first that were asked for longest ago. A lock in the database lets one program work at a time.

It keeps the states of its machines as the [cluster autoscaler](https://github.com/kubernetes/autoscaler/blob/master/cluster-autoscaler/FAQ.md) of Kubernetes does (creating, running, deleting, and ever longer pauses for a group that fails), counts what is on its way, as the warm pool of [agent-sandbox](https://github.com/kubernetes-sigs/agent-sandbox) does, and writes its intent down before it makes anything, as [actions-runner-controller](https://github.com/actions/actions-runner-controller) does.

**What it never deletes:** the template, and any machine that is not in its own notes. It does nothing at all while the settings do not fit the app: the list holds a machine of another app or lacks the template, or the template has a name of the form `<name>-<number>`. Nor while the database has machines of another app.

**One app, one database.** With another database on the same app it stops, as nobody noted the machines there. If the database was really lost, delete all machines of the app but the template by hand in the dashboard; after that the program goes on by itself.

**If it is gone for good:** used machines switch themselves off after 3 minutes, blank ones after 24 hours. Their disks cost money until somebody deletes them, or this program runs again.

## Alarms

The main machine of the database looks at its notes every minute and raises the alarm ([database/README.md](../chat/database/README.md#alarms)): if it does nothing for 20 minutes, if none is free, if one after the other fails, or if the platform does not delete them. So it rings also at the limit of a day, after a stop with no computer left, and while you drain. It begins with `operate.sh pool` and ends with `operate.sh pool … off`. Why, the program's log says:

| In the log | Means |
| --- | --- |
| `no computer has been free` (error, every 10 minutes) | People get none. `spent` at `limit`: the limit of the day. Else the platform makes none, or they do not start |
| `one computer after the other fails` (error, every 10 minutes) | Five failures within the hour. The release may be bad, or the chat service accepts another one |
| `the platform does not delete these machines` (error, every 10 minutes) | Half an hour after they were to go they are still there. It keeps asking, and they count for `max`. Delete those that it names by hand in the dashboard |
| `nothing was done` (error) | The settings do not fit the app, the database is another one, or it is not clear which machine is which. The line names it |
| No line `works` after a start, or the program does not run | Nobody replaces or deletes computers. They still switch themselves off |

The low balance alert of the workspace is a second one, as it does not depend on this program.

## Limits

- `max` machines, those in use included. At most 200, as the platform lists no more than 300.
- `dollars_per_day`, by UTC days. It counts all its machines, on or off, times `dollars_per_hour`, so rather too much. The template is not counted. At the limit it makes none and removes the blank ones; those in use may finish, and what they still cost comes on top. Chats go on: a step that needs a computer says that none is free.

These are known and accepted for a small trial that somebody watches:

- The figure of a day is an estimate. What a machine costs between the last count and its end is missing, and a round that takes long goes on with the figure from its start.
- A machine whose making gave no answer, and that is not listed, counts for `max` for an hour, and is not waited for after 10 minutes. If it comes even later, there is one more for a moment, until it is deleted.
- The platform takes no mark that makes a request count once. So nothing proves that it never makes two for one request. Two with one name stop the program.

**The money limit is part of this program, so it does not stop somebody who has its key.** Do not switch this on without a limit that does not depend on it: a quota of the workspace, or a workspace of its own with little credit, no automatic top-up and a low balance alert.

## Set up

1. **App and template.** The accepted release names one app ID, so all computers are machines of one app, which holds nothing else. Create its first machine from the released compose, with port 8443 in its `port_policy`, on a host whose processor and version the release was measured on (`phala deploy --node …`): on another kind it does not start, or the chat service refuses it and all that are made like it. New ones are made like it. They get its SSH keys too: it must have none (`phala ssh-keys show <machine>`, then `phala ssh-keys revoke`). Give it a name of another form than `<name>-<number>`, or the program refuses to work. Then stop it. It must stay, and costs its disk.
2. **Key.** In the dashboard, make a service account and a key for it, with the scopes `apps:write`, `cvms:write` and `cvms_delete:write` (under `Custom`: Apps and CVMs on Write, Delete CVMs on Allow), without approvals, and with an IP rule for the address of this program. Only a signed-in person can do that. It must reach **this app only**, and the dashboard has no field for that: give the app a workspace of its own, or make the key through the API with `app_access`. It ends after a year at most, and with it the program's work.
3. **Database user.** `computer_pool` is there from the database's first start, with its password (`POOL_PASSWORD`), and `operate.sh pool` gives it its rights ([database/README.md](../chat/database/README.md#commands)). It sees which addresses are taken, whether a run has them, and when it was last. Like every user of the database it can also listen when the chat service tells its instances that something changed, and so hears the id of each vault in that moment. From the times it can guess which vault a computer belongs to. It reads no chat, name or account.
4. **Program.** Run the image away from the chat service, on a machine of its own, with what [deploy/make-compose.sh](deploy/make-compose.sh) makes of the settings below, without public logs and SSH keys, and with `PHALA_CLOUD_API_KEY` and `DATABASE_PASSWORD` from a secret store. `database` names the same files as for the chat service: the one machine that leads, and who it has to be. It refuses every other one. **After a switch or a restore of the database it needs the new settings, as the service does.** Until then it makes and deletes nothing, and the database's alarm says so.

```json
{
  "image": "ghcr.io/phala-network/phala-computer-pool@sha256:<digest>",
  "database": {"settings": "<database.json>", "authority": "<ca.crt>"},
  "pool": {
    "app": "<app ID>",
    "template": "<UUID of the template>",
    "release": "<compose hash of the accepted release>",
    "name": "chat-computer",
    "ready": 2,
    "max": 20,
    "dollars_per_day": 20,
    "dollars_per_hour": 0.12
  }
}
```

For a trial, give `name` a word of its own, like `chat-trial-computer`: names are unique in the whole workspace. One that another app has is passed over, but each costs a pause.

## Another release

The chat service accepts exactly one release. While the two differ, it refuses each blank computer, which is then lost, and a person's computer with whatever changed on it since the last save. So:

1. Add the release to the app. The old one stays there.
2. **Drain.** Set `ready` to 0 and start this program again. Blank ones go at once, and used ones a few minutes after their last run. Wait for `drained: no computer is left` in the log. Meanwhile a step that needs a computer says that none is free; chats go on.
3. **Switch together.** Give every instance of the chat service the new settings, and this program the new `release`, still with `ready` at 0. Wait until no instance with the old settings is left.
4. **Fill.** Set `ready` back, and wait for `a computer is ready`.
5. **Prove one claim.** Let a model run one command in a chat of a test account. It works, and `select count(*) from pool_machines where failed_at > now() - interval '10 minutes'` stays 0.

The way back is the same, with the release before. The chat service for it must be a build that knows migration 0009.

To switch everything off, set `ready` to 0 and wait for `drained`. Then stop the program, and end the alarm with `operate.sh pool a off`. Only then delete the template by hand: without it this program does nothing, so the others would stay. `drained` does not know of a machine whose making gave no answer more than an hour ago and that may still come. If the log has `no machine was made` with `the platform failed` from the last day, leave the template and this program for one more day.

## If something is stolen

- **The key** can make machines in this app, up to the workspace's quota and at our cost, and run any program in them. It can change or delete machines, so that people lose what changed since the last save and find none free. It cannot read files, chats or keys: a machine that runs another program does not pass the chat service's checks, and gets nothing. It cannot reach other apps, SSH keys, secrets or billing.
- **The database password** can add addresses, which fail the same checks, and remove computers. It hears which vault changes when, without what, and can so guess whose a computer is. It can send such notices itself: a device then looks for nothing new, or a notice of a reply does not come.

The chat service never trusts a machine because it comes from here.

## Test

Needs Postgres in `DATABASE_URL`. The platform is a stand-in with the real one's answers.

```sh
cargo test
```

[deploy/make-compose.test.sh](deploy/make-compose.test.sh) needs Docker Compose, jq and openssl.
