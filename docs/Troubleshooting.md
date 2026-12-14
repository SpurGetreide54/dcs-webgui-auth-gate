# Troubleshooting

Each entry states a symptom, then the fix.

## `/s/<slug>/` returns 503

`webgui-static/` is empty. Populate it.<br>Copy a real DCS webgui bundle
in by hand, or run `/admin/servers/webgui-sync`.<br>See
[Installation](Installation.md). `/admin/diag` flags this before an
admin has to hit the 503 to find out.

## The mission-agent rejects every request

`MISSION_AGENT_TOKEN` does not match on both sides.<br>In production,
read `agent-token.txt` in the agent's install directory for the real
value. Compare it against the auth-gate's own env value.<br>In local
development, check both env values directly. `/admin/diag` flags an
unreachable or misconfigured agent before a feature that depends on
it fails with a generic error.

## Need to rotate or recover the mission-agent token

Delete `agent-token.txt` in the agent's install directory. Restart
the service.<br>It generates a fresh token on the next start.<br>Or re-run
`install.ps1` with an explicit `-MissionAgentToken` to set a specific
value.<br>Either way, update `MISSION_AGENT_TOKEN` on the auth-gate side
to match afterward.

## The installer window does not open, or shows "Not installed" for an agent that runs

Double-clicking `Install.cmd` starts the window through a UAC prompt. If
the prompt is declined, a message says the installer needs administrator
rights and nothing is changed. Double-click it again and accept.<br>
Windows may show "Windows protected your PC" for a file from a downloaded
zip. Choose **More info**, then **Run anyway**, or unblock the zip in its
properties before unpacking it.<br>
The window reads the service `DcsWebguiAgent` in `C:\Program
Files\dcs-webgui-agent`. An agent installed with another `-ServiceName` or
`-InstallDir` is not found and the window offers a fresh install. Manage
that agent with `install.ps1` and `uninstall.ps1` and the same flags.<br>
When a fresh install says the package is missing a file, unpack the whole
release zip and start the window from that folder.

## The agent log says it is waiting for its bind address

The agent was installed with `-AgentBindAddress`, and that address is not
on the host yet. The log line reads "Waiting for `<address>` to come up,
listen failed with EADDRNOTAVAIL".<br>A host whose network interface
comes up late after a boot, such as a Hyper-V virtual switch, shows this
for a short while. The agent tries again every 5 seconds and starts
listening by itself once the address exists. The log then says it is
listening.<br>The line repeats once a minute. If it never stops, the
address is wrong or never assigned: check it with
`Get-NetIPAddress`, then run `install.ps1` again with the right
`-AgentBindAddress`.<br>Another error at the same step, such as
`EADDRINUSE`, is not waited on. The agent stops with a log line and the
service restarts it. Another program holds the port in that case.

## A server on the dashboard shows a grey dot

Grey means the gate does not know the state. The text of the dot says
why, hover it:

| Text | Cause and fix |
|---|---|
| the agent cannot be reached | The gate cannot call the mission agent. See the diagnostics page. |
| update the agent to see the state | The agent is older than the status feature. Update it. |
| no webgui_port is set | The server's `autoexec.cfg` has no `webgui_port`. Assign one on `/admin/servers/webgui-ports`. |
| two running servers match this name | Two `DCS_server.exe` were started with the same `-w` name. Stop the wrong one. |
| could not list the dcs server processes | The agent could not run PowerShell. Check the agent log. |

A yellow dot means starting, a mission loading, or no mission loaded.
Orange means the server has not answered its control port for over 10
minutes, a large mod can take several minutes to load before that. A
server started without `-w <instance name>` is shown as red "Not
running", because it cannot be told apart from other servers.

## A mods or restart page says the agent cannot do it

The page names the cause. Fix it on the DCS host:

| Message or sign | Cause and fix |
|---|---|
| "The mission agent is too old for mods", "for mod downloads" or "for restarts" | The agent runs a build from before 1.7.0-alpha. Click **Update now** on `/admin/update`, which updates the agent too. |
| "7-Zip is not installed next to the agent. Run the installer again." | A self-update replaces `agent.exe` only. Open `Install.cmd` from the agent zip of the running version and click **Apply changes**. See [Upgrading](Upgrading-1.6.0-alpha-to-1.7.0-alpha.md#2-run-the-installer-again-on-the-dcs-host). |
| No **Download** buttons for a mod | The host owner turned mod downloads off. Tick **Allow mod downloads through the auth gate** in the installer window, or run `install.ps1` with `-DisableModDownloads:$false`. |

## A folder stays in "Waiting for the next restart"

Moving a hand-installed folder into the library needs the server to have
the folder closed. A running server holds the files of every mod it
loaded, so the move is staged and runs when the server stops. See
[Why does moving a folder into the library wait for a restart?](Why.md#why-does-moving-a-folder-into-the-library-wait-for-a-restart).

| Sign | Cause and fix |
|---|---|
| The folder is listed under "Waiting for the next restart" | Restart the server from its restart page, or stop it by hand and press **Try now**. |
| After a restart the folder still waits, "Last try" says a file is in use | The server started again before the move ran, or something else holds a file. Stop the server, press **Try now**, then start it. |
| "Last try" names another reason | The folder is gone, or the library has a mod of that name now. Press **Cancel**, the folder stays as it is. |
| One mod has a folder under `Mods` and one under `CoreMods` | Tick both under "Installed by hand" and press **Move the ticked folders into the library as one mod**. Moved one by one, they become two library mods. |

## A merge of two library mods is refused

On the mod library page, press **Edit** on a mod. At the bottom of its card
**Merge** moves the files of one version into a version of another mod. See
[Why does a merge need the server stopped?](Why.md#why-does-a-merge-need-the-server-stopped).

| Message | Cause and fix |
|---|---|
| "... is on for `<server>`. Switch it off there first." | A server has one of the two versions on. Switch it off on that server's mods page. |
| "A file in `<mod>` is in use, most likely by the running server" | The server loaded the mod and still holds its files. Stop the server, then merge again. A switch-off alone does not free them. |
| "`<path>` is in both mods. Nothing was moved." | Both versions hold the same file. A file is never overwritten. Delete or rename the file on the host, or merge a different version. |
| "A download of `<mod>` is running." | Try again when the download is done. |

The merge is all or nothing. A refused or interrupted merge puts every file
back, an interrupted one when the agent starts again. The merged-in mod is
gone from the library when it had no other version, and the servers that
could use it can use the target. Its remembered install destinations are
dropped.

## A folder of a library version cannot be moved to another place

Press **Edit** on a mod of the mod library page. Each version lists its
folders, such as `Mods/tech/<name>`. The field and **Move folder** change
where a server puts that folder, for example from `Mods/tech/X` to `Mods/aircraft/X` or to
`CoreMods/aircraft/X`. The first part has to be `Mods`, `CoreMods` or
`Liveries`.

| Message | Cause and fix |
|---|---|
| "... is on for `<server>`. Switch it off there first." | A switch-on links the folder at the old place, so the version has to be off on every server. The button is greyed out meanwhile. |
| "A file in `<folder>` is in use, most likely by the running server" | The server loaded the mod and holds its files. Stop the server, then move the folder. |
| "`<place>` is in `<mod>` version `<n>` already." | Something sits at the new place, in any letter case. Pick another place. |
| "A folder is written like Mods/&lt;group&gt;/&lt;name&gt;..." | The new place needs three parts and a first part a mod may use. `Config` and `Logs` are never allowed. |

Servers that run the version later link the folder at its new place.
Remembered install destinations of the mod that named the old place follow.

## A restart stopped the server and it did not come back

The agent only stops the server process. A scheduled task on the DCS
host, one per instance, starts it again. A missing or broken task looks
like a restart that did nothing, or like a server that stays down.<br>
Read the agent log. The lines start with `restart <instance>:` and tell
what the agent did, the process it stopped and the result.<br>Then open
the Task Scheduler on the DCS host. The task of that instance has to
start `DCS_server.exe` with `-w <instance name>` and has to run when the
process is gone. Run it by hand once to prove it works.

## A server refuses every mission start with "game already started"

`dcs.log` of the instance shows `server_start failed: game already
started` after each attempt, and no mission loads, also not after a
restart from the restart page.<br>The server stopped its simulation
without loading a next mission. The log shows a `Dispatcher: Stop` with
no `loadMission` after it. DCS still holds the network session, so it
refuses every start. The mission list and the settings are not the
cause.<br>End the `DCS_server.exe` process of that instance, so the
scheduled task starts a new one. If the old process stays, the task did
not start a replacement, see the entry above.<br>The times in `dcs.log`
can be UTC, not local time. Compare the first log line with the creation
time of the process to know the offset.

## Login keeps looping back to the login page

`COOKIE_SECURE=true` needs real HTTPS in front of the auth-gate.<br>Without it, the browser never sends the session cookie back.<br>Put a
working reverse proxy in front, or set `COOKIE_SECURE=false` for
local HTTP-only testing.

## Uploads, relay, or webgui-sync cannot find a server

`instance_name`, set in `/admin/servers`, must match the real DCS
instance folder name under `Saved Games` on the physical host,
exactly.

## The browser cannot reach the control-port proxy directly

`WEBGUI_CONTROL_PORT` must match the reverse proxy's second server
block.<br>See [Installation](Installation.md).<br>This is a separate
connection from the mission-agent one above. Check both
independently.<br>A fix to one does not cover the other.

## `webgui-sync` 404s for a server

`webgui-sync` assumes a DCS install's WebGUI files sit directly under
`<install path>\WebGUI`.

## `webgui-sync` fails because the bundle holds a link

The named file under `<install path>\WebGUI` is a symbolic link, a hard
link or a junction. The gate does not accept links in a bundle.<br>Put
a real copy of the file or folder in its place, then sync again.

## The update sidebar icon never appears, even after a real release

To reach `/admin/update` regardless, pin it visible from
`/admin/settings` instead of debugging this.

Otherwise, check `update_state.last_checked_at` in the SQLite
database.<br>`NULL` means the hourly check has not run, or keeps
failing. A failure is logged, not thrown.<br>Check the service's own
log or journal for `Update check failed: ...`. Common causes: the
GitHub release has no `signed_updates.json` asset, or it failed
Ed25519 verification.

## Clicking "Update now" a second time shows a cooldown message

"Try again after HH:MM:SS UTC" is the 60-second cooldown working as
designed, not a bug.<br>It stops a double-click, or a page reload, from
starting a second update on top of one still running.<br>Wait for the
window to pass, or check `update_state.update_triggered_at` in the
database for when it last fired.<br>See [A/B Self-Update](A-B-Self-Update.md).

## Clicking "Update now" does nothing visible, or the service never comes back

The update runs in the background, after the page responds. It ends
in a deliberate process exit on success.<br>`systemctl status
dcs-webgui-auth-gate` and its journal are the real source of truth,
not the browser.

If the new slot fails to start, the rollback unit should fire.<br>Check:
```
journalctl -u dcs-webgui-auth-gate-rollback
```
It should **not** fire after an update that completed and restarted
cleanly.<br>If it does, the exit-on-success fix is not live yet.<br>See
[FAQ](FAQ.md).<br>See [A/B Self-Update](A-B-Self-Update.md) if the
rollback unit was never installed.

## The gate went back to the previous version after several restarts

A fourth start within 120 seconds counts as a failing version, also
when you restart by hand.<br>To restart repeatedly, for example while
you change `.env`, clear the count first:

```
sudo systemctl reset-failed dcs-webgui-auth-gate
sudo systemctl restart dcs-webgui-auth-gate
```

If it already switched back, write the other letter into `active-slot`,
see [If the new version does not start](Upgrading-1.5.0-alpha-to-1.6.0-alpha.md#if-the-new-version-does-not-start).

## Updates keep restarting into the same slot, or the agent and gate end up on different versions

`AUTH_GATE_STATE_DIR` (or the older `ACTIVE_SLOT_PATH`) is not
set.<br>Without it, the gate resolves the active-slot file to a path
inside the current release slot, while `launcher.js` resolves it to
a different path under the install root, so a successful update
flips the slot the gate wrote to, not the one the launcher
reads.<br>Set `AUTH_GATE_STATE_DIR` in `.env`, see
[Configuration](Configuration.md#auth-gate-srcserverjs). The sidebar
diagnostics panel also flags this before you ever click "Update now".

## A diagnostics check failed on its last run

One of the periodic checks behind `/admin/diag` (mission-agent,
rollback-log scan, or webgui-static) threw instead of completing, most
often an unreadable file or a permissions problem.<br>The server's own
log has a line starting "Diagnostics: " that ends with the exact
error. The issue clears itself once that check succeeds again; it does
not need dismissing by hand.
