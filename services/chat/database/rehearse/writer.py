"""Writes without a pause, as the service would, and notes every save that was answered.

writer.py <machines, by comma> <file of its notes> [threads]   writes until it is asked to end
writer.py count <its notes, …>                                  which answered saves are missing

A note is one line: the time, and the id that was answered. What broke off is unknown to
everybody, and is not counted."""
import glob
import os
import signal
import sys
import threading
import time
import uuid

import psycopg2

MACHINES = {name: value.split(".", 1) for name, value in __import__("json").loads(os.environ["MACHINES"]).items()}


def connect(names):
    hosts = [f"{MACHINES[name][0]}-5432s.{MACHINES[name][1]}" for name in names]
    return psycopg2.connect(
        host=",".join(hosts), port=",".join("443" for _ in hosts), dbname="chat", user="chat", password=os.environ["CHAT_PASSWORD"],
        sslmode="verify-full", sslnegotiation="direct", sslrootcert="/work/ca.crt", target_session_attrs="read-write",
        connect_timeout=3, tcp_user_timeout=8000, keepalives_idle=3, keepalives_interval=2, keepalives_count=2,
        # Those of the service.
        options="-c lock_timeout=5s -c transaction_timeout=30s",
    )


def write(names, notes, lock, ending):
    database = None
    while not ending.is_set():
        one = str(uuid.uuid4())
        try:
            if database is None:
                database = connect(names)
            with database.cursor() as cursor:
                cursor.execute("insert into saves (id, body) values (%s, %s)", (one, os.urandom(2000)))
            database.commit()
            if any("canceling" in notice for notice in database.notices):
                raise psycopg2.OperationalError("answered without a second machine")
        except psycopg2.Error:
            try:
                database and database.close()
            except psycopg2.Error:
                pass
            database = None
            time.sleep(0.2)
            continue
        with lock:
            notes.write(f"{time.time():.3f} {one}\n")
            notes.flush()
        time.sleep(0.01)


if sys.argv[1] == "count":
    answered = [line.split() for path in sys.argv[2:] for name in glob.glob(path) for line in open(name)]
    with connect(MACHINES).cursor() as cursor:
        cursor.execute("select id::text from saves")
        there = {one for (one,) in cursor}
    missing = [(at, one) for at, one in answered if one not in there]
    times = sorted(float(at) for at, _ in answered)
    pause = max((later - earlier for earlier, later in zip(times, times[1:])), default=0)
    print(f"{len(answered)} saves were answered, {len(missing)} of them are missing; the longest pause was {pause:.0f} s")
    for at, one in missing[:5]:
        print("missing:", at, one)
    sys.exit(bool(missing) or not answered)

ending = threading.Event()
signal.signal(signal.SIGTERM, lambda *_: ending.set())
with open(sys.argv[2], "a") as notes:
    lock = threading.Lock()
    threads = [threading.Thread(target=write, args=(sys.argv[1].split(","), notes, lock, ending)) for _ in range(int((sys.argv + ["6"])[3]))]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
