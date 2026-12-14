# Roles and permissions

## Site admin

An account with `can_manage_accounts`. A site admin:

- creates, edits, and deletes other admin accounts
- grants or revokes server access and mission permissions
- reaches `/admin/update`, `/admin/diag`, and `/admin/settings`

The app always keeps at least one site admin. Deleting the last one
is blocked.

## Per-server access

A site admin grants each admin access to specific servers,
individually.<br>Access to one server says nothing about any other.

The dashboard shows each server with a state dot and a player count
(`3 / 16`, the players without the server itself). Access alone is
enough to see both, there is no permission for it. The count is a
number only, no names.

## Mission permissions

Four separate grants, per admin, per server:

| Permission | Gates |
|---|---|
| `view` | Reaching that server's missions page at all. |
| `upload` | Uploading a `.miz` file. |
| `download` | Downloading one or more missions. |
| `delete` | Moving a mission to trash, and restoring one back out of it. See [FAQ](FAQ.md) for why this never actually deletes a file. |

An admin with `upload` but not `view` still cannot reach the missions
page.<br>Grant `view` alongside any of the other three.

Uploading a `.miz` whose name already exists never overwrites it: the
new upload is saved alongside the existing mission under a `(1)`,
`(2)`, ... suffix instead, file-manager style. `upload` alone can
never remove or replace a mission; only `delete` can.

## Restart permission

One more grant, per admin, per server:

| Permission | Gates |
|---|---|
| `restart` | The server's restart page: a red button that stops that server after a delay of 0 to 240 minutes, with chat warnings to the players, and a cancel button while the countdown runs. |

The restart page can also restart other servers in the same request, but
only those where the admin holds `restart` too.<br>The server must have
been started with `-w <instance name>` and have a `webgui_port` in its
`autoexec.cfg`, or the request is refused.<br>The agent only stops the
process. A scheduled task per instance on the DCS host starts it again.

## Mods permissions

Two grants cover mods. **Both allow running programs on the DCS host.**
Every instance runs as one Windows user, so a grant on one server reaches
all of them. The popup says so.

| Permission | Gates |
|---|---|
| Mod library (per account, not per server) | The `/admin/mods` page: installing a mod from an upload or a link, assigning it to servers, renaming it, merging two mods, moving a folder of a version to another place, downloading a version and deleting a mod for every server. |
| `mods` (per server) | The server's mods page: switching an assigned mod on or off, choosing its version, downloading a version, taking a mod off the server's list, and moving hand-installed folders into the library, one mod from several folders if you tick them. A folder the running server holds open waits for the next restart, or for **Try now**. |

Nobody gets `restart`, `mods` or the mod library automatically, not even
a site admin, and an upgrade never grants them.

## Where this is managed

All of the above is managed from a popup on each admin's row in
`/admin/accounts`, not inline checkboxes.<br>There are too many
permissions for that to stay readable on one row.
