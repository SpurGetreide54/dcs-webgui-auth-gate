# Upgrading from 1.6.0-alpha to 1.7.0-alpha

This page starts at 1.6.0-alpha and ends at 1.7.0-alpha. It holds for
every release in between, for example 1.6.1-alpha. On 1.5.0-alpha, do
[the page before](Upgrading-1.5.0-alpha-to-1.6.0-alpha.md) first.

This release adds the mod library, the mods page of each server and the
restart page. The update page warns that it needs a service change.
That is step 2, on the DCS host. The auth-gate side needs no change to
its systemd units.

## 1. Update the auth-gate and the agent

Click **Update now** on `/admin/update`. The auth-gate relays the agent's
update in the same click, see [A/B Self-Update](A-B-Self-Update.md).

The auth-gate changes its database when it starts. It adds a column for
each new permission and a table for the mods of each server. You do
nothing. Every account and invite starts without the new permissions.

## 2. Run the installer again on the DCS host

The agent updates `agent.exe` itself. It does not update what only
`install.ps1` sets up: the 7-Zip files and the settings of the service.
Without this step the agent still works, but a mod archive is refused
with "7-Zip is not installed next to the agent".

1. Download the agent zip of the version the agent now runs, from
   [GitHub Releases](https://github.com/SpurGetreide54/dcs-webgui-auth-gate/releases).
   Unpack it into a new folder.
2. Double-click `Install.cmd` and accept the administrator prompt. The
   installer window opens with the values of the installed service.
3. Click **Apply changes**. The bind address, the firewall address and
   the token stay as they are. The window says so first when the agent
   updated itself and this zip holds another version.

To install from a script instead, run `.\install.ps1` from an
administrator PowerShell in the unpacked folder. A flag you leave out
keeps its stored value, see [Installation](Installation.md).

Mod downloads through the auth-gate are on. To turn them off, untick
**Allow mod downloads through the auth gate**, or pass
`-DisableModDownloads` to `install.ps1`. See
[Why can the agent turn mod downloads off?](Why.md#why-can-the-agent-turn-mod-downloads-off).

## 3. Grant the new permissions

No account has them after the update, a site admin included. Open the
permission popup of each admin and invite, see
[Roles and Permissions](Roles-and-Permissions.md). A mod runs code on
the DCS host, so grant it with care.

## 4. Check the DCS host before the first restart

The restart page only stops the server process. A scheduled task on the
DCS host, one per instance, has to start it again. Each server needs to
run with `-w <instance name>` and to have a `webgui_port`. See
[Restart permission](Roles-and-Permissions.md#restart-permission) and
[Troubleshooting](Troubleshooting.md#a-restart-stopped-the-server-and-it-did-not-come-back).
