#!/usr/bin/env bash
# restore_command of a machine that runs: own-first.sh <file> <where to>
#
# Postgres asks the archive for each file before it looks on its own disk. A standby that starts
# while the archive is slow or away would take minutes until it knows what it has itself, and
# nothing can be switched meanwhile. So the first time the answer is "not there" for what lies on
# the own disk. Postgres then reads that. If it is not whole, it asks a second time.
#
# An archive that does not answer is "not there" too. Otherwise Postgres stops, and with both
# standbys the chat. A standby only asks the main machine instead, and then again here: it ends
# nothing by that, as a restore would, which has the strict command (lib.sh).
set -uo pipefail
if [[ $1 =~ ^[0-9A-F]{8}([0-9A-F]{16}|[.]history)$ && -e pg_wal/$1 && $(cat /tmp/asked 2>/dev/null) != "$1" ]]; then
    echo "$1" >/tmp/asked
    exit 1
fi
WALG_RESTORE_ATTEMPTS=1 WALG_RESTORE_TIMEOUT_SECONDS=10 walg-restore-command "$1" "$2" || exit 1
