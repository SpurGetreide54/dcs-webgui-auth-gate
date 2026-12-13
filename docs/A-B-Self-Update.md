# A/B self-update

## How it works

Both the auth-gate and the mission-agent can update themselves.

1. The auth-gate checks a signed GitHub release every hour.
2. A site admin triggers the actual update from `/admin/update`. The
   sidebar shows this page once a new version is found, or always, if
   pinned from `/admin/settings`.
3. The update stages the new version into whichever A/B slot is not
   currently running.
4. It relays and commits the mission-agent's own matching update.
5. It flips the active-slot pointer and exits.
6. The service supervisor restarts into the new slot.
7. A version that fails to start rolls back automatically, after three
   starts within 120 seconds. One crash only restarts it. The
   rollback unit clears the failed unit's start-limit hit
   (`systemctl reset-failed`) before restarting it, since a unit that
   just hit its `StartLimitBurst` refuses a plain `systemctl start`
   otherwise. See
   [Why.md](Why.md#why-does-the-rollback-unit-call-reset-failed-before-start).

A 60-second cooldown follows every trigger. It stops a double-click,
or a page reload, from starting a second update on top of one still
running.

See [Architecture](Architecture.md#ab-self-update) for why the
active-slot pointer is a flat file, not a database row.<br>See
`src/updateCheck.js`'s own top comment for the full design, including
the Ed25519 signature check.

## Update channels

Every release starts on the alpha channel. A version moves to beta, and
later to stable, only when its maintainer decides it is ready. Not
every version goes further.

| Channel | Offers |
|---|---|
| alpha | Every release, newest first. |
| beta | Releases promoted to beta or stable. |
| stable | Releases promoted to stable. |

A site admin picks the channel on `/admin/update`. The default,
Automatic, follows the most mature channel that has a release, so it
leaves alpha the day the first beta exists. Pick Alpha to keep
following every release.

A release is promoted by a signed record, `channels.json`, published
under the GitHub release tag `channels`. The release itself is not
rebuilt, so what ran on alpha is what reaches beta, and its version
stays as built: a gate on the beta channel can show `1.7.1-alpha`.<br>See
[Why.md](Why.md#why-do-update-channels-use-a-signed-record-instead-of-the-version-suffix).

Switching to a more mature channel never installs an older version.
The gate stays where it is until the channel offers something newer.
The agent has no channel of its own. It receives the build that the
auth-gate installs.

Installs from before channels existed ignore the record and follow
every release, like alpha.

## Prerequisites

New deployments need this setup once, on each side, before
`/admin/update` works.

A fresh deployment is a plain single checkout. None of these exist
yet:

- two A/B slot directories on disk
- shared state (`webgui-static/`, the active-slot pointer, the log
  file) living outside either slot, so both slots read and write the
  same copy
- a second systemd unit, for rollback
- a stable `launcher.js` at the top level, outside both slots, for
  systemd to always point at

Both sides automate this now, each safe to re-run:
`scripts/linux/install.sh` on the VM, `install.ps1` on the physical
host. Routine updates after this need no further manual steps.

### auth-gate side (on the VM)

Run the guided installer as root, from the unpacked release:

```
sudo sh scripts/linux/install.sh
```

It derives `AUTH_GATE_STATE_DIR`, creates both slot directories,
seeds slot A, copies `launcher.js` to the top level, and installs
both systemd units, in one step. See the script's own top comment
for every field it can be pre-seeded with, and
[Installation](Installation.md) for where it fits in a fresh deploy.

#### Doing it by hand instead

1. Add this line to `.env`, if not already there:
   ```
   AUTH_GATE_STATE_DIR=/var/www/dcs-webgui-auth-gate
   ```
   It must point outside either A/B slot's own directory — the
   install root itself, sibling to `releases/`. A value left at a
   slot-relative default breaks every path it derives. See
   [FAQ](FAQ.md) for the active-slot pointer specifically.

   This value must also match the hardcoded `STATE_FILE`/`LOG_FILE`
   paths in `scripts/systemd/dcs-webgui-auth-gate-rollback.sh`
   exactly (`<AUTH_GATE_STATE_DIR>/active-slot` and
   `<AUTH_GATE_STATE_DIR>/auth-gate.log`). That script runs as root,
   separately from the main service, and cannot read `.env`.

   The same script has a `SERVICE_ACCOUNT=` line. If your service runs
   under another account than `dcs-webgui-auth-gate`, change it to
   match, or the rollback fails. `scripts/linux/install.sh` fills in
   all three lines itself.

   (The older `WEBGUI_STATIC_PATH`/`ACTIVE_SLOT_PATH`/
   `AUTH_GATE_LOG_PATH`/`SQLITE_PATH` vars still work individually
   instead, see [Configuration](Configuration.md), but a fresh setup
   should use `AUTH_GATE_STATE_DIR`.)

2. Create both slot directories.<br>Seed slot A with the code already
   running, so the first real update has something to diff against:
   ```
   cd /var/www/dcs-webgui-auth-gate
   sudo mkdir -p releases/a releases/b
   sudo rsync -a --exclude releases --exclude local-only --exclude webgui-static --exclude node_modules . releases/a/
   sudo cp -r node_modules releases/a/
   sudo chown -R dcs-webgui-auth-gate:dcs-webgui-auth-gate releases
   echo -n a | sudo tee active-slot
   sudo chown dcs-webgui-auth-gate:dcs-webgui-auth-gate active-slot
   ```
   The last `chown` matters. See [FAQ](FAQ.md) for what happens if
   you skip it.

3. Copy `launcher.js` to the top level. It is not part of either
   slot. The rollback unit's own logic lives outside `AUTH_GATE_STATE_DIR`
   entirely, in a root-owned directory the service account can't touch —
   see [Why.md](Why.md#why-does-the-rollback-script-install-outside-install_dir) —
   which its `ExecStart=` just invokes, so copy it there too before
   installing the unit files, rewriting `ExecStart=` to match:
   ```
   sudo mkdir -p /usr/local/lib/dcs-webgui-auth-gate
   sudo cp releases/a/scripts/systemd/dcs-webgui-auth-gate-rollback.sh /usr/local/lib/dcs-webgui-auth-gate/
   sudo mkdir -p scripts/systemd
   sudo cp releases/a/scripts/systemd/dcs-webgui-auth-gate.service releases/a/scripts/systemd/dcs-webgui-auth-gate-rollback.service scripts/systemd/
   sudo sed -i 's#^ExecStart=.*#ExecStart=/bin/sh /usr/local/lib/dcs-webgui-auth-gate/dcs-webgui-auth-gate-rollback.sh#' \
     scripts/systemd/dcs-webgui-auth-gate-rollback.service
   sudo cp scripts/systemd/dcs-webgui-auth-gate.service scripts/systemd/dcs-webgui-auth-gate-rollback.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now dcs-webgui-auth-gate
   ```

4. Confirm it started through the new launcher:
   ```
   systemctl status dcs-webgui-auth-gate
   ```
   It should show active, and the app should still be reachable.
   `/admin/update` now handles every future update.<br>This setup never
   needs repeating.

### mission-agent side (on the physical host)

Re-run `install.ps1` once, with whatever `-DcsSavedGamesRoot` the
original install used (it now defaults to the installing user's own
"Saved Games" folder if omitted — see [Installation](Installation.md)):

```
.\install.ps1 -DcsSavedGamesRoot "C:\Users\dcsservice\Saved Games"
```

The updated script copies `agent.exe` into `releases\a\` and points a
`current` junction at it, instead of placing it directly in the
install directory.<br>NSSM's own config targets `current\agent.exe`, a
path that never changes again across future updates. Safe to re-run
with the same parameters.<br>See the script's own `.DESCRIPTION` for
exactly what changes.
