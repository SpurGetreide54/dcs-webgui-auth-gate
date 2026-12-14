# Glossary

One term, one meaning, used the same way on every page.

**auth-gate**
The `src/server.js` process. Runs on the control-panel VM.<br>Handles
login, access checks, and the control-port proxy.

**mission-agent**
The `src/agent.js` process. Runs on the physical host that runs DCS.<br>Handles mission files, mods and restarts, and reads the DCS control port directly.

**control port**
The DCS dedicated-server's own admin port.<br>Accepts connections only
from 127.0.0.1 on its own machine.

**control-port proxy**
A shared listener inside the auth-gate.<br>Relays an admin's browser
traffic to the right DCS server's control port, through the
mission-agent. See [Architecture](Architecture.md).

**control token**
A short-lived value minted per page load.<br>Authorizes a control-port
proxy request in place of a cookie. See [Architecture](Architecture.md).

**slug**
A short text ID for one DCS server inside this app, for example
`main` or `server-2`.<br>Set in `/admin/servers`. Used in URLs
(`/s/<slug>/`).

**instance_name**
The real folder name for one DCS server under `Saved Games` on the
physical host.<br>Must match exactly. Set per server in `/admin/servers`.

**site admin**
An account with `can_manage_accounts`.<br>Manages other accounts and
grants server access.

**per-server access**
A grant that lets one account reach one specific DCS server.<br>Set per
admin, per server, in `/admin/accounts`.

**mission permission**
One of four separate grants per admin per server: upload, view,
download, delete.<br>`view` gates reaching the missions page at all.

**mod library**
The folder `_mod-library` under the `Saved Games` root on the physical
host.<br>Holds every version of every mod once.<br>A server uses a mod
through a folder link into it. See
[Roles and Permissions](Roles-and-Permissions.md#mods-permissions).

**installer window**
The window that `Install.cmd` opens on the physical host.<br>Installs,
reinstalls and removes the mission-agent service. See
[Installation](Installation.md#mission-agent).

**A/B slot**
One of two parallel copies of the auth-gate's code on disk,
`releases/a/` and `releases/b/`.<br>Self-update stages into the idle
slot, then flips to it.

**active slot**
Which A/B slot is live right now.<br>Stored in a plain file, not the
database. See [Architecture](Architecture.md).

**flash cookie**
A one-shot cookie that carries a result message across a redirect, so
reloading the resulting page does not resubmit the form.

**webgui-static/**
The folder that holds a real copy of the DCS webgui's own files
(`index.html`, `app.js`, and so on).<br>Not shipped in this repo. Each
deployment supplies its own copy.

**signed release**
A GitHub release carrying a `signed_updates.json` asset, signed with
this project's own private key.<br>The auth-gate only applies a release
whose signature it can verify.
