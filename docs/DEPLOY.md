# Deploying AgentKoin without anyone's laptop (tag deploy over SSH)

Status: **built and tested locally, not installed.** Nothing in this document has been run against the droplet.
Installing the keys and secrets below is a credential change and waits for Carter's own typed yes in chat.

## How it works

1. Someone with permission pushes a tag named `deploy-<version>` (for example `deploy-0.5.41-ad054`) on a commit that is on the release branch.
   (A manual run of the `deploy` workflow from that tag works too; it defaults to a **dry run**.)
2. Workflow `.github/workflows/deploy.yml`, job **preflight**: validates the tag, runs `agent/test/deploy.test.mjs`, compiles the contract ABIs the service reads
   and builds the same docker context tarball as `deploy/make-context.sh` (tracked files + ABIs, no keys).
3. Job **deploy testnet** (GitHub Environment `testnet`): pipes the tarball over SSH to the droplet. The droplet runs only the forced command
   `agentkoin-deploy deploy testnet <tag>` (`deploy/remote/agentkoin-deploy.sh`).
4. Job **deploy mainnet** (GitHub Environment `mainnet`, **Required reviewers**): starts only after testnet succeeded and a reviewer approved. Same command with `mainnet`.
5. On the droplet the script, for one network at a time:
   - refuses anything but `agentcoin-mainnet` / `agentcoin-testnet` (container) and `agentcoin-<net>:<tag>` (image);
   - builds `agentcoin-<net>:<tag>` from the tarball **before** touching the running container (a failed build leaves production untouched);
   - tags the running image `agentcoin-<net>:pre-<tag>-rollback`;
   - stops the live container and renames it `agentcoin-<net>-pre-<tag>-<UTC timestamp>` (kept stopped, `--restart no`, as the fallback);
   - starts the new container with exactly the flags of the manual AD-052 deploy (mainnet: `127.0.0.1:8403`, `/etc/agentcoin/mainnet.env`,
     `AGENTCOIN_NETWORK=base`, state `/var/lib/agentcoin-mainnet`; testnet: port 8402, `/etc/agentcoin/testnet.env`, `/var/lib/agentcoin`);
   - waits for `/healthz` 200 (90 s), then runs every line of `deploy/health-checks.<net>.tsv` from the release being deployed (status codes plus content checks:
     privacy retention section, zh-TW pages, llms.txt links, the Serverdex footer badge, mainnet registration agentId, `POST /v1/notarize` -> 402, mainnet pages free of testnet wording);
   - on **any** failure: removes only the new `agentcoin-<net>` container, renames the fallback back, starts it, prints `healthz <code>` and exits 1
     (the workflow job then fails). Logs shown are tail-20 of the failed container with 64-hex strings redacted.
   - never runs prune, `docker system`, volume/network commands, `docker inspect`, `env`, and never touches Caddy, logging, journald or any other service.

### Dry run

`dry-run` (workflow_dispatch input, default on) runs the whole validation on the droplet (command parsing, key permissions, tarball safety checks,
checks-file format, env file readable, a running `agentcoin-<net>` container exists with an `agentcoin-<net>:*` image) and prints the plan. It builds, stops and changes nothing.
The mainnet job still waits for reviewer approval in a dry run.

### Static content

`llms.txt`, README/doc copy and anything else that is a tracked file is in the tarball and ships through the same path.
**The `/reports` page does not exist in the service yet** (it returns 404 today). When its route lands and its publication is approved,
reports go out through this same tag path. Nothing here publishes reports.

## Security model

- **Two keys, two networks.** The testnet key's `authorized_keys` line says `--allow testnet`; the mainnet key's says `--allow mainnet`. The mainnet key is stored only as a secret of the
  `mainnet` Environment, so only a job that a required reviewer approved can read it.
- **Forced command.** Each key can run only `/usr/local/sbin/agentkoin-deploy`. The client's command is validated word by word (`[A-Za-z0-9._ -]`, known verbs, known networks, tag pattern);
  it is never passed to a shell or `eval`.
- **Root-owned script.** The deploy user cannot modify the script, so CI cannot change what the key is allowed to do. The flip side: changes to the **remote script**
  are installed by a human as root (CI deploys the app, not its own guard rail).
- **No secrets in logs or the repo.** Keys are GitHub secrets, passed only as `env:` to the step, written to `$RUNNER_TEMP` with mode 600 and deleted in an `always()` step.
  No `set -x`. The host key is pinned (`StrictHostKeyChecking=yes` with the stored `known_hosts` line); there is no `ssh-keyscan` in CI.
- **Pinned actions.** Actions use exact release tags (`actions/checkout@v4.2.2`, `actions/upload-artifact@v4.4.3`, `actions/download-artifact@v4.1.8`).
  See "Pinning actions". Workflow `permissions: contents: read`, no `pull_request` trigger, concurrency group so two deploys never overlap.
- **Tag/branch gate.** The tagged commit must be an ancestor of the release branch (repository variable `DEPLOY_BRANCH`, default `main`).
- **`from=` caveat.** `from="<ip>"` in `authorized_keys` is only useful if the runner has a stable address (a self-hosted runner). GitHub-hosted runners come from large, changing ranges,
  so for them leave `from=` out and rely on the forced command, `restrict`, the per-network keys and the reviewer gate. Do not paste GitHub's whole range list into `from=`.
- **docker = root.** Anything that can start containers on the droplet is root-equivalent. That is why the recommended setup runs the script as root via a single `sudo` rule from a
  dedicated user that has no shell access to docker itself (below).

## What Carter must install (waits for his typed yes; nothing below has been done)

### A. On the droplet (as root, once)

1. Copy `deploy/remote/agentkoin-deploy.sh` from this repo to `/usr/local/sbin/agentkoin-deploy` (`install -o root -g root -m 0755 ...`). Review it first; it is about 250 lines.
2. Create the user and its root-owned key file:
   ```
   adduser --disabled-password --gecos '' --shell /usr/sbin/nologin agentkoin-deploy
   install -d -o root -g root -m 0755 /etc/agentkoin-deploy
   ```
   Do not add the user to the `docker` group.
3. `/etc/sudoers.d/agentkoin-deploy` (check with `visudo -cf` before saving), exactly:
   ```
   agentkoin-deploy ALL=(root) NOPASSWD: /usr/local/sbin/agentkoin-deploy --allow testnet -- *, /usr/local/sbin/agentkoin-deploy --allow mainnet -- *
   ```
4. `authorized_keys` for that user (root-owned so the user cannot edit it; if your sshd keeps keys in `~/.ssh/authorized_keys`, make `~agentkoin-deploy` and `.ssh` root-owned 0755 and the file 0644).
   One line per key, **no line breaks**:
   ```
   command="/usr/local/sbin/agentkoin-deploy --allow testnet",restrict,no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA...testnet-public-key... agentkoin-deploy-testnet
   command="/usr/local/sbin/agentkoin-deploy --allow mainnet",restrict,no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-user-rc ssh-ed25519 AAAA...mainnet-public-key... agentkoin-deploy-mainnet
   ```
   Add `from="<runner IP or CIDR>",` in front only for a self-hosted runner with a fixed address (see the caveat above).
   (Simpler but weaker alternative: use the existing root login for the forced command. The script also works when started as root and then needs no sudoers rule. A dedicated user is recommended.)
5. Make sure `/etc/agentcoin/testnet.env` and `/etc/agentcoin/mainnet.env` exist and are readable by root (they already are; this is where the running containers get their keys). Nothing else is created on the droplet.

### B. Keys (on a trusted machine, once)

```
ssh-keygen -t ed25519 -N '' -C agentkoin-deploy-testnet -f ./agentkoin-deploy-testnet
ssh-keygen -t ed25519 -N '' -C agentkoin-deploy-mainnet -f ./agentkoin-deploy-mainnet
```
Put the two `.pub` files into the `authorized_keys` lines above, paste each private key into the GitHub secret below, then delete the private key files.
Get the droplet's host key line for `DEPLOY_KNOWN_HOSTS` **from the droplet itself** (not by scanning from CI):
`echo "<droplet address> $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"`.

### C. GitHub (private repo `stos-technologies/agentcoin`)

1. **Environments** (Settings -> Environments):
   - `testnet`: no reviewers needed. Optional variable `PUBLIC_BASE_URL` (the testnet public URL) for the post-deploy public `/healthz` check.
   - `mainnet`: **Required reviewers = Carter**, "Prevent self-review" off if Carter is also the tagger, deployment branches/tags limited to `deploy-*`. Optional variable `PUBLIC_BASE_URL` (mainnet public URL).
2. **Environment secrets** (set the same four names in **each** environment, with different values for the key):

   | Secret | testnet environment | mainnet environment |
   |---|---|---|
   | `DEPLOY_SSH_KEY` | private key `agentkoin-deploy-testnet` | private key `agentkoin-deploy-mainnet` |
   | `DEPLOY_KNOWN_HOSTS` | host key line from step B | same line |
   | `DEPLOY_HOST` | droplet address | same |
   | `DEPLOY_USER` | `agentkoin-deploy` | same |

   (Do not create these as repository-level secrets: that would let the testnet job read the mainnet key.)
3. **Tag protection**: add a ruleset restricting who can create `deploy-*` tags to Carter (and any person he names).
4. Optional repository variable `DEPLOY_BRANCH` if the release branch is not `main`.
5. Commit `.github/workflows/*.yml` and `deploy/remote/*` to the private repo (this is a push; it also waits for Carter's yes).

### D. Acceptance run (after A-C; testnet only, then mainnet)

1. `deploy` workflow, run from a `deploy-*` tag with **dry_run on**: expect `dry-run: nothing changed` on the testnet job.
2. Tag push for testnet-only (dispatch with `testnet-only`, dry run off): expect `DEPLOY_OK agentcoin-testnet`.
3. Prove the rollback once: push a throwaway tag whose `deploy/health-checks.testnet.tsv` contains one impossible line (for example `GET<TAB>/healthz<TAB>404`).
   Expect `FAILED (checks)`, the old container restored, `restored; healthz 200`, job red. Delete the throwaway tag.
4. The real release tag with `testnet-then-mainnet`; approve the mainnet job; expect `DEPLOY_OK agentcoin-mainnet`.

## Day to day

- **Deploy:** `git tag deploy-0.5.41-ad054 <commit on the release branch> && git push origin deploy-0.5.41-ad054`. Update `deploy/health-checks.*.tsv` in the same release if page content changed
  (a stale expectation fails the deploy and rolls back, which is the intent).
- **Dry run:** run the `deploy` workflow from the tag via "Run workflow" (dry run is the default).
- **Roll back:** Actions -> `rollback` -> choose the network (dry run first). It restores the newest `agentcoin-<net>-pre-*` container and sets the bad one aside as
  `agentcoin-<net>-rolledback-<timestamp>`. By hand: `ssh -i <key> agentkoin-deploy@<host> "rollback mainnet"`, and `"status mainnet"` is a read-only check.
  The previous image also stays tagged `agentcoin-<net>:pre-<tag>-rollback`.
- **Cleanup:** old `agentcoin-<net>-pre-*` containers accumulate (stopped). Remove them by name, individually, when no longer needed. The script never prunes.
- **Revoke:** delete the key's line from the droplet `authorized_keys` (instant), then delete the environment secret in GitHub. To revoke everything: remove
  `/etc/sudoers.d/agentkoin-deploy`, `userdel agentkoin-deploy`, and delete `/usr/local/sbin/agentkoin-deploy`. Rotate by generating a new pair and replacing the line and the secret.
- **Droplet access from CI is the only addition.** The existing manual path still works.

## Pinning actions

Before enabling, replace each `uses: owner/repo@vX.Y.Z` with the full 40-character commit SHA of that tag and keep the version in a trailing comment, e.g.
`uses: actions/checkout@<40-hex-sha> # v4.2.2`. `agent/test/deploy.test.mjs` accepts either an exact `vX.Y.Z` tag or a 40-hex SHA and rejects branches and floating majors.
The foundry image in `FOUNDRY_IMAGE` should likewise be pinned to a digest.
The SHAs were not looked up while this was built (no outside access).

## Not verified here (honest limits)

- No docker and no droplet access in the build environment: the script was tested with fake `docker`/`curl` binaries (all branches: success, dry run, build/run/health/check failure, rollback, name and input refusals).
  The real `docker build`, the compile step in CI and the Actions run itself have **not** been executed.
- `shellcheck` was not installed in the build environment; the test runs it when available.
