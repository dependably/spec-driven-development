"""Scheduled re-ingest loop.

Runs ingest on a fixed interval with jitter inside each window, so many
instances polling the same forge don't all hit it on the minute. The run itself
is cheap when nothing changed: ingest checks the remote HEAD with one
`git ls-remote` and exits without embedding anything if the index is already at
that revision.

Config (all optional, sensible defaults):
  INGEST_SCHEDULE_ENABLED   true      set false to park the container
  INGEST_INTERVAL_SECONDS   3600      one poll per hour
  INGEST_JITTER_SECONDS     3600      random offset within the window
  INGEST_RUN_ON_START       false     poll immediately instead of waiting

Exit codes from a single run are logged, never propagated: a transient failure
(forge unreachable, a malformed spec someone just pushed) must not kill the
scheduler, or one bad push stops all future indexing.
"""

import os
import random
import subprocess
import sys
import time


def env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        print(f"WARN: {name}={raw!r} is not an integer; using {default}", flush=True)
        return default
    if value < 0:
        print(f"WARN: {name}={value} is negative; using {default}", flush=True)
        return default
    return value


def env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if not raw:
        return default
    return raw in {"1", "true", "yes", "on"}


def next_delay(interval: int, jitter: int) -> float:
    """Seconds until the next run: the next interval boundary, plus jitter.

    Aligning to a boundary keeps one run per window even if a run takes a
    while, rather than drifting later each cycle the way a plain sleep does.
    """
    now = time.time()
    boundary = (int(now // interval) + 1) * interval
    return max(1.0, boundary - now + random.uniform(0, jitter))


def run_once() -> int:
    started = time.time()
    proc = subprocess.run([sys.executable, "/app/ingest.py"])
    took = time.time() - started
    status = "ok" if proc.returncode == 0 else f"FAILED (exit {proc.returncode})"
    print(f"[scheduler] run finished in {took:.1f}s — {status}", flush=True)
    return proc.returncode


def main() -> None:
    if not env_bool("INGEST_SCHEDULE_ENABLED", True):
        print("[scheduler] INGEST_SCHEDULE_ENABLED=false — parked, no runs will fire.",
              flush=True)
        while True:
            time.sleep(3600)

    interval = env_int("INGEST_INTERVAL_SECONDS", 3600) or 3600
    jitter = min(env_int("INGEST_JITTER_SECONDS", 3600), interval)
    print(f"[scheduler] interval={interval}s jitter={jitter}s", flush=True)

    if env_bool("INGEST_RUN_ON_START", False):
        print("[scheduler] INGEST_RUN_ON_START=true — polling now", flush=True)
        run_once()

    while True:
        delay = next_delay(interval, jitter)
        print(f"[scheduler] next poll in {delay / 60:.1f} min", flush=True)
        time.sleep(delay)
        run_once()


if __name__ == "__main__":
    main()
