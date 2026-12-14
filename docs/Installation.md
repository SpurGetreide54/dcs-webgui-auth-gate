# Installation

For what each process does, see [Architecture](Architecture.md).<br>For
where each process runs, see [Deployment Topology](Deployment-Topology.md)
first.<br>"VM" and "physical host" below refer to that topology.

Use a release build for both processes. Building from source is a
maintainer concern, not a normal install step.

## auth-gate

1. Download the latest auth-gate release
   ([GitHub Releases](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases)),
   `.tar.gz` or `.zip`. It already includes `node_modules`. No build
   step.
2. Unpack it anywhere on the VM. It needs real HTTPS in front, from a
   reverse proxy. See [Deployment Topology](Deployment-Topology.md).
3. On the reverse proxy, add a second server block for
   `WEBGUI_CONTROL_PORT` (default 8088), with its own TLS passthrough.
   The browser dials this port directly. See
   [Architecture](Architecture.md) for why.
4. Run the guided installer as root:
   ```
   sudo sh scripts/linux/install.sh
   ```
   It writes `.env`, deploys the a/b slot layout, and starts it as a
   supervised systemd service, all in one step. Safe to re-run. See
   [A/B Self-Update](A-B-Self-Update.md) for what it sets up, and the
   script's own top comment for every field it can be pre-seeded
   with.

   To configure by hand instead, copy `.env.example` to `.env`,
   fill it in (see [Configuration](Configuration.md)), and follow
   [A/B Self-Update](A-B-Self-Update.md)'s prerequisites manually.

## mission-agent

1. Download the latest agent release
   ([GitHub Releases](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases)),
   a `.zip` with `agent.exe`, `Install.cmd` and `install-gui.ps1` (the
   installer window), `install.ps1`, `uninstall.ps1`, a vendored
   `nssm.exe`, and a `7zip` folder (7-Zip, which unpacks mod archives).
   No build step.
2. Unpack it on the physical host.
3. Install it as a Windows service. Double-click `Install.cmd`. Windows
   asks for administrator rights, then the installer window opens. It
   wraps `agent.exe` with NSSM, so Windows restarts it on crash and on
   boot. The window fills in a default for every field, so a click on
   **Install** is enough. Choose the "Saved Games" folder of the account
   DCS runs under when that is a dedicated account. The window warns when
   the folder holds no DCS instance folder.<br>
   Open the window again later to change a setting or reinstall. It
   reads the values of the installed service and the button reads **Apply
   changes**. It also removes the agent (**Uninstall**), starts and stops
   the service, opens the log and shows the token. If the agent updated
   itself, applying puts this package's version back until the next
   update, and the window says so first.<br>
   To install from a script, run the same installer from an
   administrator PowerShell, with no window:
   ```
   .\install.ps1
   ```
   Without a flag it defaults to the installing user's own "Saved Games"
   folder; pass `-DcsSavedGamesRoot "C:\Users\dcsservice\Saved Games"`
   instead when DCS runs under a dedicated account. Every box of the
   window is a flag of this script (`-DisableModDownloads`,
   `-AgentBindAddress`, `-AuthGateAddress`, `-MissionAgentToken`).
4. Bind it only to the interface reachable from the auth-gate VM, and
   restrict the firewall rules to that VM's address. In the window, tick
   "Bind to one address" and "Only accept this address" and enter both.
   From the command line:
   ```
   .\install.ps1 -AgentBindAddress "10.0.0.5" -AuthGateAddress "10.0.0.10"
   ```
   Omitting either leaves the agent reachable from any source on any
   interface, with a warning at install time. Keep it off the host's
   internet-facing side.<br>
   `-AgentBindAddress` must be an IP address. The installer also warns
   about `0.0.0.0` (every interface), a loopback address (the auth gate
   cannot reach it), an address that is not on this host, and an address
   outside the private ranges.

   Run the installer again later and it keeps the values of the
   installed service: a flag you leave out keeps its stored value, a flag
   you pass wins. Pass a flag empty to drop its value, for example
   `-AgentBindAddress ""` to bind every interface again. A variable the
   installer does not know stays too. To drop one, run `uninstall.ps1`
   first and install again.
5. Read the generated token, and copy it into the auth-gate's
   `MISSION_AGENT_TOKEN`. The window shows it after the install, press
   **Copy token**. From the command line:
   ```
   Get-Content "C:\Program Files\dcs-webgui-agent\agent-token.txt"
   ```
   This file is the only place the token appears.

### Windows Firewall

`install.ps1` creates two program rules automatically,
`DcsWebguiAgent-SlotA` and `DcsWebguiAgent-SlotB`, each pointed at one
A/B slot's real resolved path (`releases\a\agent.exe` and
`releases\b\agent.exe`). `uninstall.ps1` removes both. No manual step
needed.

`current` is a directory junction, a symlink-style path.<br>Windows
Firewall does not match a program-path rule against a symlink path,
which is why there are two per-slot rules instead of one pointed at
`current\agent.exe`.<br>Whichever slot `current` points at next, a
matching rule is already there. See
[FAQ](FAQ.md#why-does-a-windows-firewall-rule-need-two-copies-one-per-slot).

## Values that must match on both sides

| Value | Rule |
|---|---|
| `MISSION_AGENT_TOKEN` | Identical on both sides. The agent generates it in production. You choose it yourself in local development. |
| `instance_name` (set per server in `/admin/servers`) | Must match the real DCS instance folder name under `Saved Games` on the physical host. |
| `dcs_install_path` (optional, set per server) | Only needed to offer that server as a source on `/admin/servers/webgui-sync`. |

See [Configuration](Configuration.md) for every environment variable.

## Next step

New deployments also need the one-time A/B self-update setup. See
[A/B Self-Update](A-B-Self-Update.md).
