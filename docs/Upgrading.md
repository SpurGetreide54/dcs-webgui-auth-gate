# Upgrading

Most releases need only "Update now" on `/admin/update`. See
[A/B Self-Update](A-B-Self-Update.md).<br>A release listed here needs
manual steps as well.

## 1.5.0-alpha to 1.6.0-alpha

Upgrade before the next release after 1.6.0-alpha. It can be signed
with a new key, which 1.5.0-alpha does not trust.<br>If you are too
late for that, see [Installing by hand](#installing-by-hand).

The update page warns that this release needs a service change. Those
are steps 3 and 4.

The commands below use the default install directory
`/var/www/dcs-webgui-auth-gate` and the default service account
`dcs-webgui-auth-gate`. Change them to match your setup.

### 1. Check where your data is

Do this first. On the auth-gate VM:

```
cd /var/www/dcs-webgui-auth-gate
sudo grep -E '^(SQLITE|ACTIVE_SLOT|WEBGUI_STATIC|AUTH_GATE_LOG)_PATH=' .env
sudo find . -name auth-gate.sqlite -not -path '*/node_modules/*'
```

All four variables should be set, to paths outside `releases/`. A
relative path counts from the install directory.<br>
`ACTIVE_SLOT_PATH` must be `/var/www/dcs-webgui-auth-gate/active-slot`.

**If `SQLITE_PATH` is missing, or the database is under `releases/`,
move it before you update.** Otherwise the new version starts with an
empty database.

```
sudo systemctl stop dcs-webgui-auth-gate
sudo mkdir -p data
# use the folder that the find command showed
sudo sh -c 'cp releases/a/local-only/data/auth-gate.sqlite* data/'
sudo chown -R dcs-webgui-auth-gate:dcs-webgui-auth-gate data
```

Then set this line in `.env` and start the service again:

```
SQLITE_PATH=/var/www/dcs-webgui-auth-gate/data/auth-gate.sqlite
```

```
sudo systemctl start dcs-webgui-auth-gate
```

Log in once to confirm that your accounts are still there.<br>Then
back up the database and `.env`.

### 2. Update from the web page

Click "Update now" on `/admin/update`. This updates the auth-gate and
the mission-agent together.

Do not install the new mission-agent by hand before this step. The
1.5.0-alpha auth-gate cannot update a newer agent.

### 3. Run the installer on the auth-gate VM

The service files changed, and an update does not replace them.<br>
The upgrade package holds only what the installer needs:

```
mkdir -p ~/auth-gate-upgrade
cd ~/auth-gate-upgrade
wget -nv -O- https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases/download/1.6.0-alpha/auth-gate-upgrade-1.6.0-alpha.tar.gz | tar -xz
sudo sh scripts/linux/install.sh --short
```

It offers your current values as defaults. It installs the new units,
the rollback script and `launcher.js`, and restarts the service. It
leaves `releases/` and your database alone.

It also sets `COOKIE_SECURE=true`, which needs HTTPS in front of the
auth-gate.

With systemd older than 254, the journal says "Unknown key" for
`RestartMode`. Nothing to do: those versions already roll back only
after repeated failures.

`/admin/diag` then lists your four path variables as deprecated. They
still work. Leave them in place: without `SQLITE_PATH` the gate looks
for the database in another place and starts with an empty one.

### 4. Run the installer on the Windows host

The installer does not remember your earlier values. Read them first,
in an administrator PowerShell:

```
(Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Services\DcsWebguiAgent\Parameters").AppEnvironmentExtra
```

Then download
[agent-1.6.0-alpha.zip](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases/download/1.6.0-alpha/agent-1.6.0-alpha.zip)
and unpack it. Run the installer in that folder, with the path that
`DCS_SAVED_GAMES_ROOT` showed:

```
.\install.ps1 -DcsSavedGamesRoot "C:\Users\dcsservice\Saved Games"
```

`dcsservice` is only an example. Use the `Saved Games` folder of the
Windows account that DCS runs under. Nothing is installed there.<br>
Without this flag, the installer takes the folder of the account that
the elevated PowerShell runs as. That is usually your administrator
account, not the DCS account.

Add these flags if the first command showed them:

- an `AGENT_PORT` other than 4000: `-AgentPort`
- a `MISSION_AGENT_TOKEN`: `-MissionAgentToken`

Two new optional parameters narrow who can reach the agent:
`-AgentBindAddress` and `-AuthGateAddress`. See
[Installation](Installation.md).

### 5. Check the result

- `/admin/update` shows 1.6.0-alpha.
- `/admin/diag` shows no mission-agent error.
- One mission list and one server WebGUI open.

`/admin/diag` also warns "The periodic update check keeps failing", and
"Check now" reports a failed signature check. This is expected:
1.6.0-alpha is signed with the old key, which it no longer trusts.<br>
Both stop with the next release.

If the log warns about duplicate instance names, rename the duplicates
in `/admin/servers` and restart the service.

### If the new version does not start

The 1.5.0-alpha rollback unit may not restart the service. Switch back
by hand:

```
cd /var/www/dcs-webgui-auth-gate
journalctl -u dcs-webgui-auth-gate -n 50
cat active-slot
# write the other letter, "a" or "b"
printf %s a | sudo tee active-slot
sudo systemctl reset-failed dcs-webgui-auth-gate
sudo systemctl start dcs-webgui-auth-gate
```

The mission-agent stays on the new version. Missions still work.
`/admin/servers/webgui-ports` does not until both sides run 1.6.0-alpha.

## Installing by hand

Use this when `/admin/update` cannot install a release, for example
because it cannot verify the signature.

Do [step 1](#1-check-where-your-data-is) first. Unpack the full
auth-gate archive of the release, for example
[auth-gate-1.6.0-alpha.tar.gz](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases/download/1.6.0-alpha/auth-gate-1.6.0-alpha.tar.gz),
into an empty folder. Replace `<that folder>` below:

```
cd /var/www/dcs-webgui-auth-gate
# pick the slot that is not running
NEW=b; [ "$(cat active-slot)" = b ] && NEW=a
sudo rm -rf "releases/$NEW"
sudo cp -r <that folder> "releases/$NEW"
sudo chown -R dcs-webgui-auth-gate:dcs-webgui-auth-gate "releases/$NEW"
printf %s "$NEW" | sudo tee active-slot
cd <that folder>
sudo sh scripts/linux/install.sh --short
```

Then do [step 4](#4-run-the-installer-on-the-windows-host) with the
matching agent zip.
