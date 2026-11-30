#!/usr/bin/env python3
"""AD-049 host-side retention for AgentKoin on ai-agents-01. Scope: agentcoin-* only.

  1. Container logs (docker json-file) of agentcoin-* containers: lines older than 30 days are removed.
     Excluded: keeper and canary containers (left alone by rule; their logs carry only public chain data).
  2. Backup copies older than 35 days (by mtime):
     - *.bak* files directly in /var/lib/agentcoin and /var/lib/agentcoin-mainnet (and their legal/ subdir)
     - /root/agentcoin-backups/var-lib-agentcoin-*.tgz
Never touches: other containers or services, Caddy, keeper/canary state dirs, docker images, the host journal.
Usage: agentcoin-retention-host.py [--dry-run] [--now ISO] [--log FILE]
Prints/appends one JSON summary line (counts, container names, file names; no log content).
"""
import argparse, datetime as dt, glob, json, os, re, subprocess, sys

LOG_DAYS = 30
BACKUP_DAYS = 35
STATE_DIRS = ["/var/lib/agentcoin", "/var/lib/agentcoin-mainnet"]
BACKUP_GLOBS = ["/root/agentcoin-backups/var-lib-agentcoin-*.tgz"]
EXCLUDE = re.compile(r"keeper|canary", re.I)
NAME_OK = re.compile(r"^agentcoin-[A-Za-z0-9_.-]+$")
DOCKER_ROOT = "/var/lib/docker/containers"


def parse_ts(s):
    # docker json-file time: 2026-11-24T16:13:50.528123456Z
    return dt.datetime.strptime(s[:19], "%Y-%m-%dT%H:%M:%S").replace(tzinfo=dt.timezone.utc)


def trim_json_log(path, cutoff, dry):
    """Remove lines whose 'time' is before cutoff. Lines appended while we work are kept (O_APPEND writer)."""
    with open(path, "rb") as f:
        data = f.read()
    lines = data.splitlines(keepends=True)
    keep, drop = [], 0
    for ln in lines:
        try:
            t = parse_ts(json.loads(ln)["time"])
        except Exception:
            keep.append(ln)  # unparsable: keep, counted
            continue
        if t < cutoff:
            drop += 1
        else:
            keep.append(ln)
    if drop and not dry:
        with open(path, "r+b") as f:
            f.seek(len(data))
            tail = f.read()
            f.seek(0)
            f.write(b"".join(keep) + tail)
            f.truncate()
    oldest_kept = None
    for ln in keep:
        try:
            oldest_kept = json.loads(ln)["time"][:19] + "Z"
            break
        except Exception:
            pass
    return {"lines": len(lines), "removed": drop, "oldestKept": oldest_kept}


def containers(docker):
    out = subprocess.run(docker + ["ps", "-a", "--no-trunc", "--filter", "name=^agentcoin-", "--format", "{{.ID}} {{.Names}}"], capture_output=True, text=True, check=True).stdout
    res = []
    for row in out.splitlines():
        cid, name = row.split(" ", 1)
        if NAME_OK.match(name) and re.fullmatch(r"[0-9a-f]{64}", cid):
            res.append((cid, name))
    return res


def backup_candidates():
    files = []
    for d in STATE_DIRS:
        for sub in (d, os.path.join(d, "legal")):
            if os.path.isdir(sub):
                files += [p for p in glob.glob(os.path.join(sub, "*.bak*")) if os.path.isfile(p)]
    for g in BACKUP_GLOBS:
        files += [p for p in glob.glob(g) if os.path.isfile(p)]
    return sorted(set(files))


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--now")
    ap.add_argument("--log")
    ap.add_argument("--docker", default="docker")
    ap.add_argument("--docker-root", default=DOCKER_ROOT)
    ap.add_argument("--state-dirs", nargs="*")
    ap.add_argument("--backup-globs", nargs="*")
    a = ap.parse_args(argv)
    global STATE_DIRS, BACKUP_GLOBS
    if a.state_dirs is not None:
        STATE_DIRS = a.state_dirs
    if a.backup_globs is not None:
        BACKUP_GLOBS = a.backup_globs
    now = dt.datetime.fromisoformat(a.now.replace("Z", "+00:00")) if a.now else dt.datetime.now(dt.timezone.utc)
    log_cut = now - dt.timedelta(days=LOG_DAYS)
    bak_cut = (now - dt.timedelta(days=BACKUP_DAYS)).timestamp()
    summary = {"at": now.isoformat(timespec="seconds"), "dryRun": a.dry_run, "logCutoff": log_cut.isoformat(timespec="seconds"),
               "backupCutoff": dt.datetime.fromtimestamp(bak_cut, dt.timezone.utc).isoformat(timespec="seconds"),
               "logs": {}, "logsSkipped": [], "backups": {"checked": 0, "deleted": [], "oldest": None}, "errors": []}
    for cid, name in containers(a.docker.split()):
        if EXCLUDE.search(name):
            summary["logsSkipped"].append(name)
            continue
        p = os.path.join(a.docker_root, cid, cid + "-json.log")
        if not os.path.isfile(p):
            continue
        try:
            r = trim_json_log(p, log_cut, a.dry_run)
            summary["logs"][name] = r
        except Exception as e:
            summary["errors"].append(f"{name}: {e}")
    oldest = None
    for p in backup_candidates():
        summary["backups"]["checked"] += 1
        m = os.path.getmtime(p)
        if m < bak_cut:
            summary["backups"]["deleted"].append(p)
            if not a.dry_run:
                os.remove(p)
        elif oldest is None or m < oldest[0]:
            oldest = (m, p)
    if oldest:
        summary["backups"]["oldest"] = {"file": oldest[1], "mtime": dt.datetime.fromtimestamp(oldest[0], dt.timezone.utc).isoformat(timespec="seconds")}
    summary["totals"] = {"containersChecked": len(summary["logs"]), "logLinesRemoved": sum(v["removed"] for v in summary["logs"].values()), "backupsDeleted": len(summary["backups"]["deleted"])}
    line = json.dumps(summary)
    print(line)
    if a.log:
        with open(a.log, "a") as f:
            f.write(line + "\n")
    return 1 if summary["errors"] else 0


if __name__ == "__main__":
    sys.exit(main())
