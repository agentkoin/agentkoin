# AgentKoin data retention (AD-049)

Schedule approved by Carter on Nov 29, 2026. The privacy page (§7) is generated from `agent/lib/retention.mjs`, so it lists only what is enforced.

| Data | Period | Enforced by |
|---|---|---|
| Order, payment and job records (`ex_orders`, router `orders`, `ex_order_intents`, `ex_first_free`, beta fee ledgers, `jobs.json`, payer addresses in `stats.json`) | 5 years after close (unfunded quotes close 30 days after their last update; open escrow jobs are never purged) | in-app, daily (`service/app.mjs` -> `lib/retention.mjs`) |
| Job content (order input and deliverable bytes, open-job posts, unreferenced criteria, notarize notes) | 3 years after the job ends | in-app, daily |
| Removed listings, removal requests (`removal-requests.json`: listing, evaluator-profile, service, verified-agent) | next daily run (< 30 days) | in-app, daily; queue with `node scripts/retention.mjs queue ...` |
| Rate-limit IP maps | in memory, pruned hourly; per-IP caps are salted hashes reset daily | in-app |
| agentcoin-* container logs (keepers and canary excluded) | 30 days | host: `agentcoin-retention-host.timer` |
| Backup copies (`*.bak*` in the agentcoin state dirs, `/root/agentcoin-backups/var-lib-agentcoin-*.tgz`) | 35 days | host timer |

Run logs: `<state dir>/retention-runs.jsonl` (in-app) and `/var/log/agentcoin-retention.log` (host). Counts and record ids only.

Host journal: Carter approved a server-wide 30-day cap (Nov 29, 2026). The drop-in `/etc/systemd/journald.conf.d/60-retention-30d.conf` sets `MaxRetentionSec=30day`, so reverse-proxy error lines with client IPs leave the journal after 30 days. Evidence is in /workspace/ad049/journald-evidence.md. The rsyslog copy (/var/log/syslog*, weekly, rotate 4) still keeps them for about 5 weeks. Changing that is a separate host-wide decision.

Not enforced here (not on the privacy page): the rsyslog copy of reverse-proxy lines (~5 weeks), email and support mail at the mail provider, outreach records in the repository history, provider-level droplet backups, sanctions refusals (none recorded), accounting records.

Install (droplet, root):
```
install -m 0755 agentcoin-retention-host.py /usr/local/sbin/
install -m 0644 agentcoin-retention-host.service agentcoin-retention-host.timer /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now agentcoin-retention-host.timer
```
