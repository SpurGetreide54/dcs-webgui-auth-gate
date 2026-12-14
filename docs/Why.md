# Why

Each entry answers a coding-level question a comment pointed here from.
For why the app behaves a certain way to an operator running it, see
[FAQ](FAQ.md) instead.

## Why is the flash cookie a plain unsigned cookie?

It is not a session: the sessions table requires a logged-in
`admin_id`, but flash also has to work on pre-auth routes like
`/login` and `/setup`, where no admin is logged in yet.<br>It is
unsigned because everything it ever carries (a validation error, an
invite URL) is something the same browser's own user is about to see
again anyway, so there's nothing sensitive in that user tampering with
their own cookie before their own next page load.<br>That assumption
doesn't quite cover `inviteUrl`: unlike `error`/`notice`, which are
only ever displayed as text, it becomes a real `<a href>`, and the
cookie's own origin isn't guaranteed to be the same browser's own
tampering (a sibling subdomain could set it too). `readFlash()` in
`src/flash.js` only lets it through when it starts with `http://` or
`https://`, closing that gap without needing to sign the cookie.<br>
`setFlash` also sets `secure: COOKIE_SECURE`, matching
`setSessionCookie`'s own flag, since the cookie can carry that same
live invite URL: a plain-http request in the 10 second window it
lives for would otherwise send a bearer credential in cleartext.

## Why does the flash cookie cap error and notice length?

Browsers drop a cookie outright once it's over about 4KB, with no
error and no signal to the app that it happened, so an unbounded
`error`/`notice` string (an agent's full response body, a raw
`err.message`) could silently erase the whole flash payload instead
of just being long.<br>`setFlash` truncates both fields to 500
characters plus an ellipsis, comfortably under that limit even with
multibyte text, and logs the full original to `console.error` first
so it still reaches the `/admin/logs` page. 500 was checked against
the longest legitimate message in the app, the server-created notice
in `src/server.js`, which stays well under the cap for any real
server/instance name.<br>`inviteUrl` is left uncapped: it's a fixed-shape
URL the app builds itself, never free text from an error, so it has
no unbounded-length path to guard against.

## Why is the active slot pointer a flat file?

`launcher.js` reads it to decide which slot to launch, and
`launcher.js` has its own hard rule of zero dependencies beyond Node
itself, across every update, forever.<br>A database row would need
`better-sqlite3`, a native module, which breaks that rule.<br>A flat
file needs nothing but `fs`. See [db.js](../src/db.js)'s `update_state`
table comment, which documents the same boundary from the database
side.

## Why do control-port requests use a separate token instead of the session cookie?

The real DCS webgui reaches its backend via `fetch()` to a swapped
hostname:port origin, not a path under the page that loaded it.<br>A
browser's default same-origin credentials mode never attaches the
session cookie to that request.<br>The token, minted server-side and
injected into that page's own `fetch()` calls (see `server.js`), is
the substitute.

## Why does a control token's expiry slide forward instead of using a fixed TTL?

The real DCS webgui polls its own backend every 2 seconds on its own
(see `webgui-static/js/app.js`'s `lifecycleTick`), so an admin who
just leaves a server's control panel open, the normal way to use this
app, keeps it alive indefinitely instead of losing control after a
flat 5 minutes with no visible error.<br>`MAX_TOKEN_LIFETIME_MS` still
bounds it, so a leaked or forgotten token can't stay useful forever
just because something keeps polling it.<br>Hitting that ceiling just
means the next page load mints a fresh one, same as any other page
load already does.<br>This doesn't weaken what the token protects
either way: `serverProxy.js` re-checks live database access on every
single proxied request, independent of token freshness, and also
re-checks that the session which minted the token is still live
(not logged out, not expired), so logout and password change evict
the control channel too, not just the session cookie itself.

## Why is there only one shared control port?

It matches the real DCS webgui's own default, so admins never learn a
different port per server.<br>Which real upstream a connection reaches
is resolved from the control-gate token (see `controlTokens.js`),
never from anything the client supplies directly, which is what stops
"just try a different port" from reaching a server without a grant
for it.

## Why do the agent's own /status and /ensure-port routes live under /admin?

They used to live at `/webgui/:instanceName/status` and
`/webgui/:instanceName/ensure-port`, inside the same prefix the relay's
own `pathRewrite` forwards arbitrary client-supplied sub-paths
into.<br>Express matches routes in registration order, so those two
routes, registered before the `/webgui/:instanceName` proxy mount,
shadowed it: any admin with a bare "access" grant on the server (not
just a site admin) could reach them directly, flipping a
`webgui_port` the real `/admin/servers/webgui-ports` flow is meant to
gate.<br>Moving them to `/admin/webgui/:instanceName/...`, entirely
outside the `/webgui/:instanceName/*` namespace, is the root-cause
fix: nothing a token holder appends after the instance name under
`/webgui/...` can ever reach them again, and no future internal route
needs its own case carved out of the proxy's own exclusion list.<br>No
dual-route compatibility shim exists for the rename: during the one
release that ships it, if the gate updates before the agent commits
its own self-update (or vice versa), `/admin/servers/webgui-ports`
502s/404s until both sides are current, documented in that release's
changelog -- admin-only tooling, not a live/security path, so it
self-heals once the lagging side updates.

## Why doesn't the control-port proxy handle websocket upgrades?

The real DCS webgui doesn't use WebSockets at all (confirmed by
grepping the synced `webgui-static/js/app.js`, zero matches for
`WebSocket`/`socket`/`ws://`/`wss://`).<br>The old `ws: true` option
plus `httpServer.on("upgrade", proxyMiddleware.upgrade)` wiring, on
both the gate and the agent, let an unauthenticated raw upgrade
request reach `http-proxy-middleware`'s own `error` handler with a
bare `Socket` standing in for `res`, and that handler's
`res.writeHead(...)` call then threw, crashing the whole
process.<br>Since nothing needs upgrades, the fix removes the
capability instead of authenticating it: with no `upgrade` listener
registered at all, Node treats the request as an ordinary one and
routes it through the normal request path, same as any other request
to that URL.

## Why is it safe to reflect the request origin?

The control token rides in a custom header, so a cross-origin
`fetch()` sends a CORS preflight `OPTIONS` first.<br>Reflecting the
request's own origin (never a wildcard) is safe to pair with
`Access-Control-Allow-Credentials`, because authorization rides
entirely on the opaque token, not on any browser-ambient credential a
third-party origin could piggyback on.

## Why does the control-port proxy strip Cookie/Origin before relaying?

`http-proxy-middleware` forwards every incoming header except the
ones a `proxyReq` hook explicitly overwrites, so the browser's own
`X-Auth-Gate-Token`, session cookie, and origin all rode along
unchanged on both the gate-to-agent and agent-to-DCS hops by
default.<br>Both hops are server-to-server once past this app's own
checks, so none of those headers do anything useful on the other
end, and forwarding them widens what a compromised agent or DCS
process could see.<br>Each hop's `proxyReq` hook now calls
`removeHeader` on all three before the request leaves.

## Why does the log path default to a path under local-only?

Something created fresh on every run shouldn't need its own
`.gitignore` entry, the same reasoning as `db.js`'s own `SQLITE_PATH`
default.<br>That default only fits a plain single-checkout local dev
setup, so production overrides it with `AUTH_GATE_LOG_PATH` in `.env`,
set once during the A/B migration alongside `ACTIVE_SLOT_PATH` and
`WEBGUI_STATIC_PATH`.

## Why does AUTH_GATE_STATE_DIR not replace the older vars?

`WEBGUI_STATIC_PATH`, `ACTIVE_SLOT_PATH`, `AUTH_GATE_LOG_PATH`, and
`SQLITE_PATH` were four independent values a production `.env` had to
get right, each pointing outside either A/B slot.<br>`AUTH_GATE_STATE_DIR`
replaces that with one directory, deriving the other four as fixed
sub-paths (`<dir>/webgui-static`, `<dir>/active-slot`,
`<dir>/auth-gate.log`, `<dir>/auth-gate.sqlite`).

Renaming the old vars outright would break every existing deployment's
`.env` on upgrade with no warning. Instead, `src/stateDir.js` lets any
old var still set win over `AUTH_GATE_STATE_DIR` for that one path, and
the server logs a deprecation warning at startup (listing exactly
which old vars are still in play) without refusing to start. A future
version can drop the old vars once deployments have had time to
migrate.

## Why is each log line a single JSON object?

It's what makes a structured, chat-style rendering possible on
`/admin/logs` without scraping free text.<br>It's also resilient to a
multi-arg `console.log(a, b, c)` call, since all of its arguments are
joined into one message before anything's written.

## Why does every expiry use SQLite's own datetime() instead of JS Date?

Comparing a JS ISO string (`...T...Z`) against SQLite's own
`datetime('now')` format (`YYYY-MM-DD HH:MM:SS`) is a plain string
comparison, and the two formats sort inconsistently at the same
instant.<br>That looks fine for a 12 hour session expiry, since the
date part alone usually differs, but it silently breaks the 15 minute
rate-limit window, where same-day comparisons depend on the mismatched
`T`/space byte.<br>Keeping every timestamp in SQLite's own format
sidesteps the mismatch entirely.

## Why is verifyPassword async but hashPassword isn't?

A bcrypt compare at this app's cost factor takes around 260ms, measured
directly with the project's own `bcryptjs` dependency.<br>Run
synchronously, that blocks the whole event loop solid for 260ms on
every login attempt, including the 2-second control-panel polling
every open server panel relies on.<br>`bcryptjs`'s own async `compare`
yields the event loop between internal rounds instead, so `/login` and
`/change-password`'s current-password check both call it with
`await`.<br>`hashPassword` stays synchronous: every call site
(`/setup`, invite-accept, a new password on `/change-password`,
account creation) is a rare, admin-triggered write, not part of the
threat model the event-loop stall is about, and converting it too
would force two more handlers to become `async` for no benefit.

The same `await auth.verifyPassword(...)` call in `/login` also closes
a timing side channel: skipping the compare entirely for an unknown
username let it return in a couple of milliseconds, while a known
username paid the full ~260ms, letting anyone enumerate valid
usernames by timing alone (measured directly: known-username median
264ms vs. unknown-username median 2.3ms).<br>`DUMMY_PASSWORD_HASH`, a
hash of no real password computed once at module load, is compared
via that same call whenever the submitted username doesn't match a
real admin, so both paths always pay for one real bcrypt compare.

## Why does validateNewPassword reject passwords over 72 bytes?

`bcryptjs` 2.x silently truncates its input to 72 bytes: anything past
that point is ignored both when hashing and when comparing, so an
admin who sets a 100-character passphrase could later log in with any
string sharing just the first 72 bytes, with no visible symptom at
either step.<br>Multibyte characters reach that limit sooner than the
character count suggests, hence the byte count
(`Buffer.byteLength(password, "utf8")`), not `.length`.

Rejecting over the limit was chosen over pre-hashing the password (for
example with SHA-256) before bcrypt, which would remove the limit
entirely: this project already has a live deployment with real stored
admin password hashes, and pre-hashing changes every hash's input
going forward, needing a hash-version marker and a re-hash-on-login
upgrade path for every account created before that shipped. That's
real migration work, filed as a separate todo rather than bundled
into this fix.

The form fields show a plain hint instead of a `maxlength` attribute:
HTML's `maxlength` counts UTF-16 code units, not bytes, so it can't
express this limit accurately. The real enforcement stays server-side
in `validateNewPassword`, same as the minimum length already is.

## Why does requireAuth check Sec-Fetch-Dest?

`Sec-Fetch-Dest` is set by the browser itself, `app.js` can't override
it, so it reliably tells apart a real page load from the SPA's own
`fetch()` calls, both of which hit `/s/<slug>/...` paths.<br>A missing
header (curl, very old browsers) defaults to `"document"`, so a human
hitting the URL directly sees the login page, not raw JSON.

## Why does getSessionAdmin report a cookie-refresh flag?

`sessions.expires_at` already slides on every authenticated request,
but the browser's own `dcs_session` cookie (a fixed 12h `maxAge`) was
only ever set at login, setup, or invite redemption, so it expired at
hour 12 regardless of activity, contradicting `SESSION_TTL_SECONDS`'s
own "12h sliding idle timeout" comment.<br>Reissuing the cookie on
every single request would work too, but adds a `Set-Cookie` header
to every response for no reason; comparing `expires_at` against the
same threshold the DB row already uses means the cookie only gets
reissued once an hour of real idle time has actually passed, same
cadence as `src/controlTokens.js`'s own slide.<br>`requireAuth` takes
`onCookieRefreshNeeded` as a parameter, rather than importing
`setSessionCookie` directly, because that function (and the `secure`
cookie flag it needs) lives in `server.js`, not `auth.js`.<br>The
`sessions.expires_at` DB write piggybacks on the same flag now,
instead of running on every authenticated request: once a request
already falls inside the cookie-refresh window, sliding the DB row
in step costs nothing extra, and outside that window there's nothing
for the write to accomplish that the next in-window request won't
also do.

## Why does getAccessibleServers select server_id explicitly?

`servers.*` alone gives a bare `id`, the server's own id, with no way
to tell it apart from an `admin_server_access` row's id.<br>A caller
checking "does this admin have access to server X" via `.server_id`
would get `undefined` and never match.<br>Left unfixed, the accounts
page rendered every checkbox as unchecked, regardless of the real
grant.

## Why does My account filter to accessible servers instead of getAllServers?

`loadAccountsPageData` used to pass every server system-wide into
`myAccountPage` for a non-site-admin, same as the site-admin
roster.<br>That page renders one column per server with every
permission box, ticked or not, so a restricted admin saw (and could
tell the name of) servers they have no grant on at all, the one page
inconsistent with the dashboard's own filtering.<br>`getAccessibleServers`
already returns the full server row joined with this admin's own
grants, so it now doubles as both `own.access` and the server list
itself; no second query needed.

## Why are there two ways to set an admin's permissions?

`setAccess` replaces a row's whole permission set at once, used only
where every flag is decided together (initial grant at account/invite
creation, the bootstrap site admin); any flag left out of `grants` is
explicitly cleared, not left alone.<br>`setPermission` toggles exactly
one cell instead, for the matrix popup's per-cell click, and never
touches the other columns.<br>`invites.js`'s `setInvitePermission`
mirrors `setPermission` for the same popup on a pending invite.

## Why does any-mission exist alongside view?

The permissions matrix lets a site admin grant `upload` (or
`download`, or `delete`) alone, with no `view`, but `GET
/s/:slug/missions` used to gate on `view` specifically, leaving an
upload-only admin with no way to reach the one page the upload form
lives on: a grantable permission that couldn't be used.<br>The
mission list itself had the same narrower gate (`access.canView`
alone, in both `missionsPage` and the agent fetch in
`renderMissionsPage`), which would have left a download-or-delete-only
admin on a page with nothing to select from, so both now check
`canView || canDownload || canDelete`, since the list is also how such
an admin picks what to act on, not just how a view-only admin reads
it.<br>`upload`'s own form stays gated on `canUpload` alone; it needs
no list.

## Why is instance_name backed by a unique index instead of a column constraint?

sqlite has no `ALTER TABLE ... ADD CONSTRAINT`, so a `UNIQUE` added to
an existing column (the way `slug` already had it from the table's
first version) isn't possible once the column already
exists.<br>A `CREATE UNIQUE INDEX` does the same job and can be added
later, guarded the same way every other migration here is: if any
duplicate `instance_name` already exists, the index is skipped (with a
`console.warn` naming the duplicates) rather than failing boot, and
picked up automatically on the next restart once they're renamed.

## Why does the permission migration backfill from can_upload_missions?

Adding the `can_view_missions`/`can_download_missions`/`can_delete_missions`
columns is harmless on its own, they default to 0, but a database that
already had upload-granted admins would otherwise lock every one of
them out of the now-view-gated `/missions` page the moment this
ships.<br>The one-time backfill right after adding the columns carries
their existing access forward.<br>It only runs in the same pass the
columns are first added, so a later toggle of upload alone never
re-grants view.

## Why does update_state track when an update was last triggered?

`update_state` didn't originally track this.<br>It's needed for the
cooldown guard against double-triggering `applyUpdate()`, confirmed in
production: a double-click once fired two full update cycles 24
seconds apart.<br>That db cooldown's own window is a fixed 60 seconds,
shorter than `applyUpdate()` can genuinely run (download, extract,
`npm install`, two agent relay calls of up to 60 seconds each), so a
second click after the window lifts but while the first run is still
going needs its own guard: an in-process `updateInFlight` flag,
`src/updateCheck.js`'s `isUpdateInFlight()`, set for as long as this
process's own `applyUpdate()` call is actually running. Both guards
stay: the db cooldown survives a restart, so a crash mid-update still
blocks a retry for the rest of its 60 seconds; the in-process flag
covers whatever that fixed window doesn't.

## Why does update_state track last_succeeded_at separately from last_checked_at?

A check that fails every hour must still update `last_checked_at`
every time it runs, or `/admin/update`'s "Last checked" label and the
failure's own log line would be the only trace that anything happened
at all. But the "update check keeps failing" diagnostic
(`isUpdateCheckStale()`) needs to know the last genuine success, not
the last attempt — reading `last_checked_at` for that would mean a
check that always fails but always updates that timestamp can never
be detected as stale, defeating the diagnostic entirely.
`last_succeeded_at` is set only on `checkForUpdate()`'s success path
(an update found, or confirmed already current — anything that didn't
throw), never from its catch branch.

## Why does diagnostics mirror updateCheck.js's own shape?

`src/diagnostics.js` (`/admin/diag`) needed the exact same shape
`updateCheck.js` already has: an immediate first run, then
`setInterval(...).unref()` so it never keeps the process alive on its
own, swallowing each cycle's own errors into `console.warn`, and
always recording the attempt into a single-row table either way
(`diagnostics_state`, same `id = 1` convention as `update_state`).
Rather than invent a second pattern for the same problem, it reuses
the proven one.

This did introduce one coupling the other direction: a successful
`applyUpdate()` is also the signal that clears a previously-detected
rollback (a fresh update with no new rollback is the "resolved"
signal). `updateCheck.js` requires `diagnostics.js` for that, but only
inside `applyUpdate()` itself, not at module load time, so the two
files never form an actual circular require.

`clearRollback()` marks the rollback resolved rather than erasing
`rollback_detected_at` outright. Erasing it would make a follow-up
check think no rollback had ever happened, when what actually
happened is the update succeeded and the rollback is now stale.
Marking it dismissed reuses the same field an admin's own manual
dismiss already writes, keeping the history intact through the one
state transition the diagnostics table already has.

## Why does a failed diagnostics check get its own issue row?

`runDiagnosticsCheck` used to persist all three checks' results in
one `updateDiagnosticsState` call inside one outer `try`, so one check
throwing (an unreadable log, a permissions error on `WEBGUI_STATIC_PATH`)
discarded the other checks' fresh results too, leaving every field at
whatever it was on the last successful run with no sign anything had
failed.<br>Each check now runs in its own `try`, so only the checks
that actually ran this cycle update their own field; a throwing
check's name goes into `failed_checks` (recomputed fresh each run, not
accumulated) instead, surfacing as its own issue row on `/admin/diag`
until it stops throwing.

## Why is signed_updates.json the trust root instead of GitHub itself?

It's attached as a release asset on GitHub, signed with an Ed25519
private key kept off this repo entirely (gitignored, never
committed, see `scripts/release/sign-updates.js`).<br>Only the
public key ships with the app.<br>A compromised GitHub account or a
MITM'd download can serve bytes, but can't produce a manifest this
code will accept without that private key.

## Why does sign-updates.js not require updateCheck.js?

`updateCheck.js` requires `./db`, which opens and migrates the SQLite
file and loads the native `better-sqlite3` module as a side
effect.<br>`sign-updates.js` runs on the releaser's own machine, not a
deployed instance, and only ever needed one constant,
`GITHUB_REPO`.<br>Requiring `updateCheck.js` just for that left a
stray database file behind on every release run, and failed outright
if the native module wasn't built there.<br>`updateConstants.js`
holds `GITHUB_REPO` with no further requires of its own, so
`sign-updates.js` can read it without booting anything.

## Why is fetchVerifiedManifest always re-fetched instead of cached?

Callers never see an unsigned or tampered manifest this way.<br>It's
re-fetched fresh every time `checkForUpdate` and `applyUpdate` both
call it, never trusted from a cache.<br>The database's own cached
fields exist for display only, never as something to act on.

## Why does fetchLatestVersionRelease list releases instead of calling releases/latest?

`GET /repos/<repo>/releases/latest` returns whichever non-draft,
non-prerelease release was created most recently.<br>The key-state
release (see "Why is key-state/rotation a separate signed record?"
below) lives on the same repo under its own tag, reuploaded in place
on every rotation, and nothing marks it as a pre-release.<br>If it's
created after the newest version release, `releases/latest` resolves
to it instead, and every update check fails with "no
signed_updates.json asset" until the next version release.

Listing `GET /repos/<repo>/releases` (newest-created-first) and
filtering out the key-state tag, drafts and pre-releases finds the
right release regardless of publish order, without depending on a
maintainer remembering to mark the key-state release as a
pre-release.

## Why do update channels use a signed record instead of the version suffix?

GitHub only marks a release as pre-release or latest, and the check
(`fetchLatestVersionRelease`) takes the newest release without
looking at its tier.<br>Reading the tier from the version suffix does
not fit either: `1.7.1-alpha` outranks `1.7.0-beta` by SemVer, and
moving a version from alpha to beta would mean a new build with a new
suffix, so what ships is not what was tested.

A small record under the fixed release tag `channels` maps each tier
to a version: `{ sequence, signed_at, channels: { alpha, beta, stable } }`,
signed with the same key as `signed_updates.json`.<br>Promoting a
version is one signed edit of that record, with no rebuild, so the
artifact that was tested on alpha is the one that reaches beta.<br>The
version string stays as built, so a gate on the beta channel can run
`1.7.1-alpha`.

A channel takes its own tier and every more mature one, newest
first.<br>Without that, a gate on beta would never see a release that
went to stable.<br>The `sequence` only rises, and a record with a lower
one than the highest seen is refused, so an old record cannot be
replayed.

The record sits on its own release, like the key-state record, and
that release has no `signed_updates.json`, so gates from before
channels skip it.<br>Those gates take the newest release, which makes
them follow alpha.<br>Never tick GitHub's pre-release box on a version
release: those gates skip such a release and would stop updating.

## Why does checkForUpdate re-throw its own errors?

`checkForUpdate` only ever updates `update_state` for display, never
stages or applies anything, that's `applyUpdate()`'s own job, run
explicitly by a site admin.<br>A failure still records that a check
was attempted, but is re-thrown rather than swallowed: an admin who
just clicked "check now" needs to know the check itself failed, not
see a false "you're up to date."<br>`startHourlyCheck()`'s own silent
background-poll behavior comes from catching it there instead.

## Why does checkForUpdate reject a lower or equal version?

The signature on `signed_updates.json` proves the release was signed
with the real key, not that it's the newest one.<br>Any older,
validly-signed manifest could still be offered as GitHub's "latest"
(a compromised GitHub account replacing the release asset, or a stale
cache), and this app would install it as a downgrade, rolling every
site back to a build with a known bug.<br>`isVersionGreater` parses
each version's `X.Y.Z` numeric triple and, on a tied triple, a
hand-written SemVer prerelease comparison (no `semver` dependency
needed) so a pre-release install can still take the final release of
the same triple -- `1.5.0-alpha` to `1.5.0-beta` to plain `1.5.0` --
and only treats a strictly greater manifest version as an
update.<br>`checkForUpdate`'s own check
only guards what gets cached into `update_state` for display;
`applyUpdate()` re-runs the identical check itself, right after
fetching its own verified manifest, so the guard holds no matter how
an install gets triggered, not only through a prior `checkForUpdate`
call.<br>No deliberate-rollback path exists through this channel: the
automatic, local, crash-triggered rollback unit already covers a bad
release's real failure mode without touching GitHub at all.

## Why does the agent also check the offered version at /self-update/stage?

`/self-update/stage`'s own signature and sha256 checks only prove the
bytes match a validly signed manifest, not that the manifest is the
newest one, and the gate's own downgrade guard (above) only protects
a caller going through the gate's own `checkForUpdate`/`applyUpdate`
path, not one calling `stage` directly with an old but still validly
signed manifest replayed from a past release.<br>The agent therefore
runs the same `isVersionGreater` check itself, against its own
running version (`AGENT_VERSION`, baked in at build time by
`scripts/build-agent-exe.sh`'s esbuild `--define`), before staging
the bytes.<br>`src/versionCompare.js` exists precisely so this pure,
side-effect-free check is written once and required by both sides,
the same shape `src/keyRotationVerify.js` later followed for the
key-rotation trust check.<br>No rollback flag exists to bypass this
either: the A/B slot
flip is the sole sanctioned way back to an older build, matching the
gate's own downgrade guard, which has no override either.<br>The
rejection itself answers with 409, not 400; see "Why does staging an
already-current version return 409 instead of 400?" below for why.

## Why does the agent's self-update upload limit have its own fixed constant?

`MAX_MISSION_BYTES` caps `.miz` uploads, a value an admin may tune
down well below a staged `agent.exe`'s own size (currently ~91.7 MB on
`agent-1.5.0-alpha.exe`).<br>Reusing it for `/self-update/stage` would
make every self-update fail with an unrelated-looking 413 once an
admin lowered that cap, so staging instead uses its own fixed
`MAX_SELF_UPDATE_BYTES` (150 MB), independent of mission size and not
exposed as an env var since it isn't something an admin needs to
tune.<br>Revisit the fixed ceiling only if the exe's own size
approaches it.

## Why does staging an already-current version return 409 instead of 400?

`applyUpdate()` commits the agent's new build (via `relayAgentUpdate`)
before flipping the gate's own active-slot file.<br>If anything
between those two steps throws, the agent is already on the new
version but the gate hasn't flipped yet, so a retry re-stages the same
manifest and hits the version check above -- which, from the agent's
own already-current perspective, isn't a caller mistake the way a bad
signature or a wrong sha256 is.<br>409 (Conflict) lets
`relayAgentUpdate` tell the two cases apart: on 409 it logs and
returns early, skipping `/self-update/commit` too (the already-
committed agent has nothing staged in the slot a retried commit would
look at), so `applyUpdate` reaches the gate's own slot flip instead of
aborting again on an update that, as far as the agent is concerned,
already happened.

## Why is the agent relay timeout only 60 seconds?

Without it, a stalled upload to a real remote host can hang
indefinitely with no error at all, the in-flight `applyUpdate()` call
just sits there forever.<br>Kept short deliberately: the auth-gate and
mission-agent only ever talk over the internal network between the
control-panel VM and the DCS host (see
[Deployment Topology](Deployment-Topology.md)), never the open
internet, so even the agent's ~96MB build should move in single-digit
seconds.<br>Anything still running after a minute already means
something's broken, not just slow, and failing fast beats an admin
waiting minutes to find that out. This same reasoning, not just the
relay's own call, is why `agentClient.js` applies it as every agent
call's default timeout, not only this one's.

## Why does getDownloadTimeoutMs read its env var fresh on every call?

A module-level constant computed once at load time can't be changed
after `updateCheck.js` is first required, which every test file in
the same process does exactly once.<br>Reading `process.env.UPDATE_DOWNLOAD_TIMEOUT_MS`
fresh inside the function instead means a test exercising a stalled
download can set the env var to a few milliseconds just for that one
call, without waiting out the real 10-minute default and without
leaving a shorter timeout in place for any other test in the same
file, the same `agentClient.js` reasoning below applied to this
module's own env var.

## Why does agentClient read its env vars lazily?

`MISSION_AGENT_URL`/`MISSION_AGENT_TOKEN` used to be read once, at
module load, independently in four different files.<br>A module-level
read is exactly what forced `test/diagnostics.test.js` to bust
`require.cache` and re-require `diagnostics.js` every time a test
needed a different value -- a dance that would otherwise need
extending to every module that reads these vars.<br>Reading
`process.env` fresh inside `agentFetch`/`isConfigured`/`getUrl`/`getToken`
at call time means any test can just set the env var before calling,
no re-require needed, for every caller at once.

## Why does the auth-gate relay the agent's update?

The agent needs no internet access for its own update, and the host
is kept off the internet-facing side (see
[Deployment Topology](Deployment-Topology.md)).<br>The auth-gate is
the one that reaches GitHub, so it hands the bytes onward over the
existing internal auth-gate to agent channel instead. Downloading a mod
from a link is the one job that gives the agent an outbound request, see
[Why does the agent fetch mod links from the internet?](#why-does-the-agent-fetch-mod-links-from-the-internet).

## Why does the agent verify the staged build's signature itself?

Before this, `/self-update/stage` only checked the uploaded bytes
against an `X-Sha256` header the same caller supplied -- that
authenticates nothing by itself, since a leaked bearer token plus the
right network position could push any exe past it.<br>The real
signature check against the key-rotation trust root happened only on
the auth-gate side, before it relayed the bytes onward (see "Why does
the auth-gate relay the agent's update?" above); anyone who could
still reach the agent after that hop could push unsigned code.

A key baked into `agent.exe` at build time can't work: the primary
signing key rotates independently of app releases
(`scripts/release/rotate-key.js`), and a fixed key would reject a
manifest signed after a legitimate rotation, bricking self-update
until someone fixes it by hand.<br>So the agent keeps its own
persisted trust file (`agent-key-state.json`, seeded from the same
`keyRotationConstants.js` placeholder keys db.js seeds `key_state`
from) and replays whatever rotation history the gate posts to
`/self-update/key-state` (see "Why does relayAgentUpdate post the
key-state history instead of heading it?" below) through
`keyRotationVerify.js`'s `verifyKeyState`, the same side-effect-free
module `keyRotation.js` itself requires -- the agent can't require
`keyRotation.js` directly, since it pulls in `db.js`'s native sqlite,
wrong for a standalone Windows exe.<br>Once the trust file reflects
any relayed rotations,
`/self-update/stage` verifies `X-Manifest-Signed`/`X-Manifest-Signature`
against the (possibly just-updated) trusted primary key, then checks
the uploaded bytes' own hash against that signed manifest's `"agent"`
download entry -- not a caller-supplied header -- which is what
actually closes the gap.

## Why does relayAgentUpdate post the key-state history instead of heading it?

It used to ride in an `X-Key-State-History` header on `/self-update/stage`.<br>`key_state.json`
is an append-only history, never pruned (see "Why is key_state.json an
append-only history instead of a single record?" below), so it grows
without bound.<br>Node's default header-size limit
(`http.maxHeaderSize`, 16 KiB) means that history eventually stops
fitting in a header at all, and every later relay fails with a 431
until the install is stuck on an old build it can't self-update past.

Posting it as its own request (`POST /self-update/key-state`, a JSON
body) has no such limit, and resending the full history every time
instead of just newer records is deliberately simple: the same
append-only entry already notes the history stays negligible in size
even over decades of rotations, so there's no real cost to trim.

## Why does applyUpdate() exit(0) instead of exit(1)?

Confirmed the hard way in production: `exit(1)` made this deliberate,
successful handoff look like a failure to systemd, which fired
`OnFailure=` (the rollback unit) on literally every successful update,
undoing it before the new slot ever got a real chance.<br>The unit's
`Restart=always` (not `on-failure`, which only restarts on a failing
exit) is what brings the new slot up after a clean `exit(0)`.<br>A
genuine crash is still a non-zero or signal exit, and repeated ones
still reach `OnFailure=`, see "Why does the rollback wait for the start
limit?".

## Why does the mission agent have no accounts, just a shared bearer token?

The agent is small and deliberately short of real delete access: a
mission-upload endpoint, a list/download pair, a soft-delete-to-trash
(moves a file aside, never unlinks it), a webgui control-port relay,
and a shared-token check.<br>No accounts and no login means the
shared bearer token can't tell admins apart, so nothing here can
destroy a mission file outright.<br>A leaked token can add files and
move files into `Missions/.trash/`, never erase one for good.

## Why does a colliding upload auto-rename instead of overwriting?

`upload` only ever lists as "Uploading a `.miz` file" in
`docs/Roles-and-Permissions.md`; nothing says it can replace an
existing mission, and delete is otherwise "move aside, never
unlink."<br>An admin with only `upload` overwriting a same-named
mission outright would bypass both `delete`'s permission gate and
its trash-not-unlink guarantee.<br>Auto-renaming the *new* upload to
`<name>(1).miz`, `<name>(2).miz`, ... — file-manager style, the
existing mission on disk never touched — avoids that bypass without
needing a new permission or a confirm-overwrite round trip.

## Why does the upload claim its final name with fs.link instead of checking then renaming?

Checking whether `<name>(n).miz` already exists and then renaming the
tmp file into it leaves an async window between the check and the
rename; two uploads of the same filename landing in that window both
pick the same free name, and the second `rename` silently replaces
the first.<br>`fs.link(tmpPath, finalPath)` claims the name
atomically: a second upload's `link` call to that same path fails
with `EEXIST` instead of succeeding, so it retries the next `(n)`
suffix instead of overwriting anything.<br>`fs.link` only works
within one filesystem, which this app accepts rather than adding a
fallback path for: the agent's mission folder lives under a DCS
install's own `Saved Games` tree, on the same local Windows volume as
the OS itself, practically always NTFS for any deployment this
project targets. FAT and network-share installs aren't a supported
configuration.

## Why does the agent check typeof before every path operation?

`path.basename`, `path.join`, and friends throw `ERR_INVALID_ARG_TYPE`
on anything that isn't a string, and that throw happens inside an
async Express 4 handler with no try/catch, so it becomes an unhandled
rejection and kills the whole process.<br>Confirmed by reproducing it:
`POST /missions/Inst/download` with `{"missions":[{"a":1}]}` crashed
the agent via `path.basename`, and an array `instance_name` on
`/upload` crashed it via `path.join`: a single-element array like
`["Inst"]` stringifies to `"Inst"` and passes `INSTANCE_NAME_RE.test()`
by coercion, then reaches `path.join` as the array itself, not a
string.<br>Checking `typeof === "string"` first, before any other
validation, closes both without having to reason about what every
downstream `path.*` call would do with the wrong type.

## Why does safeMissionPath reject empty and dot-led names?

`.` and `""` both resolve to `targetDir` itself once joined and
resolved, and the old path check had a special case
(`resolvedFinal !== resolvedTarget && ...`) that let exactly that
through as "safe."<br>Confirmed by reproducing the crash: downloading
a mission named `.` passed that check, then
`fsSync.createReadStream(dir)` emitted an uncaught `EISDIR` with no
error listener, killing the agent process and every server's control
channel with it until NSSM restarted it.<br>Rejecting any name that is
empty or starts with `.` removes the one case the special-case check
existed for, so the check could be simplified back to a plain
`startsWith(resolvedTarget + path.sep)`.<br>The same gap let the trash
route rename the Missions directory into itself (`EINVAL`) after
already moving earlier names in the same request, which is why every
name in a trash request is still validated before any file is moved.

## Why do download, trash and restore require .miz, like upload already did?

Upload and the mission list already restricted to `.miz`; download,
trash and restore did not, only enforcing containment and rejecting
dot-led names.<br>This tool only ever manages missions, not arbitrary
files that happen to sit in the same folder, so a user with
`download` or `delete` could otherwise reach a `.lua`, `.trk`, or
leftover `.tmp` file the UI never lists.<br>`safeMissionPath`'s
`requireMiz` option stays optional rather than unconditional, because
restore resolves a *trash entry's* own on-disk name first (ending in
`.<timestamp>`, never `.miz`), then separately checks the parsed
*original* name against the same rule once `parseTrashEntryName` has
split the suffix back off.

## Why does agent.js duplicate appLog.js's log format instead of importing it?

This covers the *write* side only: `installConsoleCapture` here keeps
its own copy of appLog.js's ndjson shape rather than requiring
`appLog.js`, since `appLog.js` runs `fs.mkdirSync` at module load, a
side effect this agent must not trigger.<br>NSSM's own
`AppStdout`/`AppStderr` redirection (`install.ps1`) still does the
actual writing and rotation, unchanged.

## Why does agent.js's GET /logs use logTail.js instead of appLog.js?

The *read* side has no such side effect, so `readTailEntries` and
`parseLogLine` live in `logTail.js`, a module with no top-level code,
required by both `appLog.js` and `agent.js`.<br>`GET /logs` reads only
`AGENT_LOG_TAIL_BYTES` (512 KiB, comfortably above 1000 lines in this
format) instead of the whole file, the same reasoning as
`checkRollback`'s own byte tail, then re-renders each parsed entry back into an
ndjson (or raw, for an unparseable line) line for the response.

## Why does the agent persist its own generated token instead of requiring one upfront?

An explicit `MISSION_AGENT_TOKEN` env value always wins, but
otherwise this agent is the source of truth: it generates one on
first start and persists it next to itself, so a deployer never has
to invent a value by hand for a headless service with no interactive
prompt.<br>The value itself is never logged, only which of these two
cases happened, since `agent.log` is easy to end up pasted into a
chat or a screen share.

## Why does Content-Disposition carry two filenames?

RFC 6266 clients don't decode percent-escapes in the plain `filename`
parameter, so a mission named `My Mission.miz` sent as
`filename="My%20Mission.miz"` could save under that literal encoded
name instead of the real one.<br>`filename*=UTF-8''<encoded>` is the
form browsers actually decode, but a client that doesn't understand
it falls back to `filename=`, so both are sent: a quoted ASCII
fallback (non-ASCII bytes replaced, `"`/`\` backslash-escaped per
quoted-string syntax) for the clients that ignore `filename*`, and
the real UTF-8 name in `filename*` for the ones that don't.

## Why does multer need defParamCharset: "utf8"?

multer's own default, `'latin1'`, reads a multipart filename's UTF-8
bytes as latin1, mangling anything non-ASCII — the deployer community
is German-speaking, so names like `Übung` are expected, not an edge
case.<br>Without this, the gate's own upload route mangles the name
once, then forwards it to the agent in a new `FormData` that fetch
re-encodes as UTF-8, which the agent's multer (with the same default)
decodes as latin1 a second time, doubly garbling the file on
disk.<br>Both multer instances — the gate's upload route and the
agent's `/upload` — need the fix, not just one.

## Why isn't the DCS install path confined to a fixed root?

Unlike `instanceName`, which is confined under `SAVED_GAMES_ROOT`,
the install path for pulling a webgui bundle is arbitrary admin-typed
input with no fixed root to confine it to.<br>This is the same trust
level an account-manager admin already has via `instance_name` and
mission uploads, not a new privilege boundary.

## Why does readWebguiPort anchor its regex per line?

The original `/webgui_port\W*=\W*(\d+)/i` had no line anchor and let
`\W*` span newlines, so a commented-out example line (`-- webgui_port
= 8088`, a real pattern DCS itself writes into a fresh
`autoexec.cfg`) or an unrelated key like `my_webgui_port` would match
and silently report the wrong port.<br>Anchoring per line
(`^\s*webgui_port\s*=\s*(\d+)\s*(?:--.*)?$`, with `m` so `^`/`$` match
line boundaries) fixes both, while still tolerating a trailing Lua
comment on the real line.<br>Taking the last match when several exist
mirrors how Lua itself would evaluate repeated assignments in the
same file.

## Why doesn't the webgui proxy fall back to a default port?

It used to, to 8088 when an instance's `autoexec.cfg` had no
`webgui_port` line.<br>Two unconfigured instances, or one unconfigured
instance sharing a host with another instance that happens to use
8088, would collide: an admin scoped to the unconfigured instance's
token still got proxied straight into the other instance's control
port, breaking the scoping `src/serverProxy.js` otherwise
guarantees.<br>Confirmed no real deployment relies on the
fallback -- every instance gets an explicit port via
`/admin/servers/webgui-ports` -- so `requireWebguiPort` now 502s
instead of guessing.

## Why does the agent wait for its bind address instead of exiting?

With `-AgentBindAddress` set, the agent binds one address.<br>On a
host whose interface comes up late after a boot (a Hyper-V virtual
switch, for example), that address does not exist yet, and `listen`
fails with `EADDRNOTAVAIL`.<br>Exiting makes NSSM restart the agent
after its 5 second delay, and an exit within about 1.5 seconds also
trips NSSM's throttle, which lengthens the restarts.

The agent therefore tries `listen` again every 5 seconds while the
error is `EADDRNOTAVAIL`, and logs it once at the start and then once a
minute.<br>A service dependency in `install.ps1` cannot do this:
Windows has no dependency that means "this IP address exists", only
ones on whole services such as the network stack.

Only `EADDRNOTAVAIL` is waited on.<br>`EADDRINUSE` and `EACCES` are
configuration errors that waiting does not fix, and a crash with a log
line is more visible than a running service that never answers.

## Why does the agent use a "current" junction instead of NSSM's own config?

`"current"` is a directory junction NSSM's `ExecStart` always targets
(`...\current\agent.exe`).<br>Flipping the junction, not NSSM's own
config, is what switches versions between restarts.<br>The restart
itself is deliberate, not a crash, same reasoning as the auth-gate's
own exit-based flip: no `sc.exe`/NSSM call is needed, the Windows
service's own restart-on-exit policy brings the process back up
through the now-repointed junction.

## Why does the commit handler build the junction under a temp name first?

`fs.symlink` can fail partway through (permission, a locked directory,
antivirus), and the old approach removed `current` before recreating
it, so a failure there left no junction at all and the next NSSM
restart couldn't find `agent.exe`.<br>Building `current.new` first and
only then swapping it in means a failure during the build step leaves
the original `current` completely untouched, and a failure during the
swap step leaves a known-good junction sitting at `current.new` for
manual recovery (rename it to `current`, restart), logged with that
exact path so it's easy to find.

## Why does views.js read the DB for the update icon?

Every other piece of page data is loaded by `server.js` and passed
in, but the update-available and diagnostics sidebar icons both have
to show on every authenticated page.<br>Threading one more parameter
through every single page function's call site for a single cheap
synchronous read isn't worth it, and `updateCheck.js`/`diagnostics.js`'s
own DB reads are single-row `SELECT`s, not network I/O, so this stays
fast.

## Why are icons inlined instead of referenced via <img src>?

An `<img>` is a separate network and decode step after the HTML
itself has already painted, which showed up as a visible placeholder
flash on every navigation.<br>This app has no client-side JS to hide
the page behind a "wait until images are loaded" gate, by deliberate
house style, so inlining sidesteps the problem instead of needing
one.

## Why does the permissions matrix use a shared popup?

It replaces inline per-server checkboxes, which got unreadable once
server access, upload, view, download, and delete were five separate
per-server toggles at once instead of two.<br>One popup, filled in by
whichever row's button was last clicked, scales to any number of
permission categories without the table itself growing columns.

## Why does each table row get its own out-of-band form?

A `<form>` can't legally wrap a `<tr>`/`<td>`.<br>Browsers silently
relocate or drop it during HTML parsing, so checkboxes "inside" it
never actually belong to it and don't get submitted.<br>The fix: one
empty `<form id="...">` per row, placed outside the table, with every
input/button in that row linked to it via `form="..."` instead of
nesting. It must carry `class="row-form"` (`style.css`) or the plain
`form { ... }` rule renders it as a visible blank box;
`test/auth-gate.test.js`'s `assertNoBrokenTableForms()` checks both
of these automatically on any page that uses the pattern.

## Why does the logs page merge both sources into one timeline?

One merged, chat-style timeline, oldest at top and newest at bottom
like a real chat transcript, reads easier than two separate
auth-gate/agent blocks.<br>`#latest`, an empty anchor right after the
newest entry, is what every link to this page points at, so landing
here always lands scrolled to the newest entries without any
client-side script, which this app has none of anywhere else.

## Why does the app trust exactly one proxy hop?

nginx's `$proxy_add_x_forwarded_for` appends to `X-Forwarded-For`
rather than replacing it.<br>Trusting the full chain would let a
client spoof `req.ip` with their own header and dodge the login rate
limiter, so only the one real hop (nginx itself) is trusted.

## Why is there a separate per-IP login throttle?

The existing per-username bucket (`ip:username`) lets one IP spray
unlimited usernames, five wrong passwords each, with no ceiling on
total attempts or on the bcrypt-cost-12 compute each one
costs.<br>`RATE_LIMIT_IP_MAX_ATTEMPTS` (20, four times the
per-username ceiling) adds a second bucket keyed on IP alone, under
its own `"login-ip"` purpose, checked alongside the per-username one
in `/login` — either ceiling being hit blocks the attempt. 4x gives
enough headroom for a few real usernames behind one shared NAT
address to each mistype a password a couple of times without
tripping it.<br>Unlike the per-username bucket, this one is never
cleared on a successful login: one correct login out of a spray
shouldn't reset the count, since the bucket exists specifically to
bound a spray across many usernames, not to track one legitimate
user's own mistakes.<br>This is defense-in-depth on top of the real
network boundary, not a substitute for it — see
`docs/Deployment-Topology.md`'s own note on `trust proxy` and
`X-Forwarded-For`.

## Why do static assets get a 1-day cache lifetime?

Without it, every page load or reload sends a fresh conditional
request for every sidebar icon before the browser is allowed to reuse
what it already has, which showed up as a visible placeholder flash
on each reload.<br>These are small, rarely-changed icons with no
content-hashed filename to cache-bust on, so a day is long enough to
kill the flash and short enough that an icon swap still shows up again
without a hard refresh.

## Why does changing your password sign out every other session?

This is self-service, available to every admin, not just site admins,
which is why it isn't gated by `requireAccountManager`.<br>Requiring
the current password first, then signing out every other session, is
what lets the real account owner kick out anyone (or anything
hijacked) still logged in elsewhere.

## Why does change-password use a separate rate-limit bucket from login?

Change-password now rate limits the current-password check, through
the same `login_attempts` machinery `/login` uses (`rateLimitKey`'s
`purpose` parameter, default `"login"` so every existing `/login`
call site stays untouched), under its own `"change-password"` prefix
rather than sharing `/login`'s bucket.<br>A stolen-session attacker
guessing the current password here would otherwise also lock the
real owner out of `/login` itself, which is the one path that still
works once the session is dead.<br>Keyed on `req.admin.username`
(the authenticated identity, from the session), not a body field.

## Why does /s/:slug redirect to add its own trailing slash?

Express's default non-strict routing already matches a bare `GET
/s/foo` to the same `app.get("/s/:slug/", ...)` handler that serves
`/s/foo/`, so the index HTML loads either way.<br>The problem is the
browser's address bar, not the server: it stays at `/s/foo`, and the
served page's own relative asset URLs (`js/app.js`, `styles.css`)
resolve against that missing segment, landing on `/s/js/app.js`, which
`requireServerAccess` then answers with "Unknown server." for the slug
`js`.<br>The handler checks `req.path` first (it reports
`/s/foo` or `/s/foo/` exactly as received, unlike `req.originalUrl`
which also carries the query string) and redirects 302, not 301, so a
later slug rename is never cached by the browser.

## Why does webgui-ports confirm use hidden fields instead of a signed token?

Only site admins reach `/admin/servers/webgui-ports`, so there's no
adversary who'd benefit from tampering with their own hidden
fields.<br>The guard this closes is a race with reality changing
between review and click — a server added, or an instance's
`autoexec.cfg` edited, in between — not distrust of the reviewer, so
a plain hidden `instance_name`/`port` pair per reviewed row, compared
server-by-server against a freshly recomputed proposal on confirm, is
enough.<br>The comparison is order-based, safe because
`serversDb.getAllServers()` orders by `id`, a stable order.

## Why is webgui-static/ synced explicitly rather than automatically?

This is an explicit admin action, the same shape as the webgui-ports
confirm flow: a silent DCS update on the host must not silently change
what every admin sees.<br>`webgui-static/` stays one shared folder for
every server slug, the admin just picks which configured server to
sync *from*.

## Why must the webgui-sync scratch directory be a sibling of webguiRoot?

`rename()` across filesystems fails with `EXDEV`, and
`WEBGUI_STATIC_PATH` can point anywhere, so nothing guarantees a
scratch directory placed elsewhere (e.g. under `local-only/`) would
share a filesystem with it.<br>A sibling directory is guaranteed to,
which is what makes the fast, atomic swap-via-rename actually safe.

## Why does a failed backup cleanup not fail the swap?

`swapDirectoryInto` (shared by server.js's webgui-sync and
updateCheck.js's `stageAuthGateSlot`) renames the old contents aside,
renames the new contents into place, then tries to remove the now-
unused backup.<br>The rename pair is what actually matters: once both
have succeeded, the swap is done and the caller's own success path
(reloading the webgui index template, continuing the self-update) is
correct to run.<br>A `backupDir` that can't be removed afterward (a
locked file, a permission problem) is a leftover few kilobytes on
disk, not a reason to report the whole sync or update as failed, so
it's logged with `console.warn` instead of thrown.

## Why is webgui-static/ gitignored instead of shipped?

The real DCS webgui is shared-source, not open source, so
redistributing it isn't allowed.<br>Each deployment populates this
directory itself, from its own legitimate copy.<br>Its absence is an
expected state on a fresh checkout, not a bug, and login/accounts/
servers admin all still work before it's in place.

## Why does the bootstrap injection match the script tag with a regex?

A real DCS webgui build ships this minified, with no quotes around the
`src` attribute (`<script src=js/app.js></script>`), which an exact
literal-string match misses silently.<br>A silent miss means the
bootstrap never gets injected: `app.js` runs with native `fetch()`,
talks straight to `127.0.0.1` instead of the control-port proxy, and
every admin just sees "server not responding" with no error anywhere.

## Why does the auth-gate rewrite fetch() instead of a plain reverse proxy?

The real DCS webgui is a static SPA with no server of its own.<br>Its
own connection logic tries to reach a backend at whatever host/port it
decides on, undocumented and not necessarily the page's own
hostname:port, so this rewrites it at the network layer instead of
guessing that logic.<br>Cross-port `fetch()` doesn't carry cookies by
default even though the cookie is host-scoped, so a plain reverse
proxy would have nothing to authorize the connection with, which is
why a short-lived per-load token (see `controlTokens.js`) is attached
instead.

## Why does the backend-url rewrite undo a literal backslash?

The real DCS webgui's own default backend URL is malformed,
`http://127.0.0.1\:8088/...` with a literal backslash before the port
colon.<br>Per the URL spec, a backslash right after the host ends
authority parsing for http(s) URLs, so the port number falls into the
path instead and rides along untouched, showing up doubled next to the
port this code sets correctly, unless that one escape is undone
first.<br>The quadruple/double backslashes in the actual regex (not a
plain single/double) are themselves needed because this block is a JS
template literal inside `server.js`: confirmed with `node -e` that a
plainer count gets silently mis-escaped by Node's own parser before it
ever reaches the browser.

## Why does the bootstrap fake the control-port discovery call?

The real DCS webgui's own discovery call (`ACTION=GetJSONData`) only
exists to hand back `{ address, webPort, webKey }` so the app can set
its live backend URL and derive its AES key from `webKey`.<br>The
app's own code already skips this call entirely when opened via
`file://` or localhost, hardcoding this exact response instead,
because `webKey` is a fixed, publicly known constant baked into every
DCS install, never a per-server secret.<br>Mirroring that same
shortcut here, for the reverse-proxied case, is exactly as legitimate
as the app's own file://+localhost path already is.

## Why does the missions page fetch its lists concurrently?

`fetchMissionsList` and `fetchTrashList` are two independent agent
round trips -- neither needs the other's result, so awaiting them one
after another only adds a second network hop's worth of latency to
every missions-page load (and every POST that re-renders it) for no
reason.<br>`Promise.all` runs them together, with the trash fetch
kept behind the same `access.canDelete` gate it already had, as a
`Promise.resolve([])` stand-in when it doesn't apply -- so a
view-only or download-only admin still pays for exactly one agent
call, not two.

## Why does the download handler remove its own Content-Type header on failure?

The download handler sets `Content-Type: application/zip` and
`Content-Disposition` from the agent's response headers, then pipes
the agent's body straight through with `pipeline`.<br>`stream/promises`'
`pipeline()` destroys every stream it's given, including the
destination, as soon as one of them errors -- even before a single
byte has been written and before `res.headersSent` becomes
`true`. A repro confirmed this directly: a source that errors before
its first byte leaves `res` with `headersSent=false,
destroyed=true`.<br>That splits this handler into two genuinely
different failure paths, not one. A pre-pipeline failure (`agentFetch`
itself rejecting, or the agent answering a non-200) never touches
`res` at all, so the outer `catch` removes the already-`res.set()`
headers and falls back to `renderMissionsPage` for the error --
without that removal, the error page would render as html but still
carry the zip's `Content-Type` and `Content-Disposition`, so the
browser would try to save and open it as a corrupt zip file instead
of showing the error. A pipeline failure, by contrast, always finds
`res` already destroyed, so its own local `.catch` only calls
`res.destroy(err)` to reset the connection -- attempting a reply
there would throw on an already-destroyed stream.<br>The agent's own
three download/bundle handlers apply the same split, with one
exception: its single-mission download opens the file before setting
any header at all, so a failure that narrow (the file vanishing in
the moment between the earlier existence check and this open) still
gets a real 500 body -- cheap to offer there, since it's one file,
checked to exist moments earlier, unlike the zip and tar-bundle sites,
where headers are already streaming by the time a per-entry read
could fail.

## Why doesn't the mission download have a body-stream timeout?

The download handler only bounds the wait for the agent's response
headers, with its own `AbortController` and the same default timeout
`agentClient` would otherwise apply.<br>Once the agent answers and the
body starts streaming to the browser, no further deadline applies --
a large mission file on a slow but healthy connection should not be
cut off just because it takes a while, and there is no reliable
"stalled" signal to distinguish from "still transferring" once bytes
are flowing.<br>The safety net instead lives in the `catch`: a
mid-stream failure calls `res.destroy(err)` rather than `res.end()`,
so the browser's connection resets instead of looking like a
successfully completed, merely truncated, download.

## Why does the index injection use a function replacer instead of a string one?

A string second argument to `String.prototype.replace` treats `$&`,
`` $` ``, `$'`, `$$` and `$<name>` as special, expanding them against
whatever the regex matched.<br>`APP_JS_SCRIPT_RE` has no capture group
today, so `$1` in the bootstrap stays literal by accident, not by
design -- adding a capture group later, or a `$`-containing token
anywhere in the bootstrap script, would silently corrupt the injected
JS with no error, just a webgui that shows "server not
responding".<br>A function replacer's return value is inserted
verbatim, with no such expansion, closing that off for good regardless
of what the regex or the bootstrap script later become.

## Why does the fetch shim rebuild a Request instead of just reading its url?

A plain string is the common, confirmed-real case (`fetch(url, options)` is
the only shape the actual synced DCS webgui bundle ever calls), so that
path's existing two-argument `nativeFetch.call(this, rewritten, init)`
shape is left untouched on purpose.<br>A `Request` object carries its own
method, headers and body; reading only its `.url` and discarding the rest
would silently turn a POST into a GET with no body.<br>`new Request(rewritten,
input)` rebuilds one at the rewritten url while copying everything else
from the original by standard Fetch-spec structural property access -- this
is defensive hardening for a call shape the current bundle doesn't use,
not a fix for an observed bug, since `webgui-sync` can point this app at a
different DCS install (and so a different bundle) at any time.

## Why is the back button anchored to the navbar brand?

The real DCS webgui has no link back to the auth-gate dashboard, so
the only way out is otherwise the browser's own back button, unreliable
since the webgui's Vue router does its own in-page navigation.<br>The
button is anchored next to the "DCS Server" title rather than a fixed
screen corner because the left icon sidebar can collapse or expand and
would shift or cover a corner-anchored button, while the top bar
itself never moves.

## Why does shutdown call db.close() explicitly?

Leaving `better-sqlite3`'s native handles to garbage collection or
finalizers has crashed the process during teardown instead of exiting
cleanly, so shutdown closes the database explicitly before exiting.

## Why does every async handler need asyncHandler?

Express 4 wraps a synchronous handler's own throw in a try/catch, but
has no idea an `async` handler's returned promise can reject, so a
rejection inside one becomes an unhandled rejection instead of a
caught error, taking the whole process down on the very next bug, not
just the one that happened to be found and fixed first.<br>Confirmed
present-day, not just a future risk: before this fix, `GET
/missions/:instanceName`'s `Promise.all`/`fs.stat` call, `POST
/missions/:instanceName/trash`'s `fs.mkdir`, `src/server.js`'s own
`GET /s/:slug/missions` (a malformed mission-agent reply crashed the
whole process, not just that one request), and several other routes
in both `src/server.js` and `src/agent.js` ran with no `try`/`catch`
at all.<br>`(req, res, next) => fn(req, res, next).catch(next)` is
hand-rolled rather than a dependency (`express-async-handler` or
similar) because it's one line and both files already minimize their
own dependency surface.

## Why does the crash handler exit immediately with no graceful close?

Reaching `unhandledRejection`/`uncaughtException` at all means a bug
got past every `try`/`catch` and `asyncHandler`, so the process is in
an unknown state; attempting a graceful shutdown (closing the DB,
draining in-flight requests) risks hanging or corrupting further
rather than just exiting.<br>Logging first, two-tier (`console.error`
for a short always-visible line, `console.debug` for the full detail
behind `/admin/logs`'s verbose filter) matters more here than a clean
shutdown, since the service supervisor (`Restart=always`) brings the
process back up immediately either way.

## Why does launcher.js never update itself?

It's deliberately tiny: read which slot is active, run that slot's
real `server.js`, no business logic and no npm dependencies, nothing
an update should ever need to touch.<br>It intentionally doesn't share
code with `src/activeSlot.js`, which the rest of the app uses for the
same read, to keep its own dependency surface at exactly zero beyond
Node itself.<br>It sits at the top level, a sibling of `releases/a/`
and `releases/b/`, so systemd's `ExecStart` targets it directly and
never needs to change across updates. Changing it is a manual,
deliberate step (edit it over SSH, restart the service by hand).

It does read `process.env.ACTIVE_SLOT_PATH`/`AUTH_GATE_STATE_DIR`
directly, the same precedence `stateDir.js` uses for that one path.
Reading an env var needs no package, so this doesn't break the
zero-dependency rule above, and without it a custom `--state-dir`
install would have the launcher and the real app disagreeing about
where the A/B flip lives.

## Why is the node.exe zip's sha256 checked into the script instead of fetched fresh?

It's pinned against nodejs.org's own `SHASUMS256.txt` for this
specific release, checked into this repo's own git history rather
than trusted fresh from a re-downloaded checksums file on every
build.<br>A compromised or altered download has to fake a value that
already lives in this repo's history, not just whatever nodejs.org
happens to serve today.

## Why does sign-updates.js care about key order?

This exact object, stringified, is what gets signed.<br>`verifyManifest()`
in `src/updateCheck.js` re-stringifies the same keys (everything except
`signature`) in the order they were parsed from the file, so writing
`{...signed, signature}` here keeps that order intact end to end;
reordering the fields would make a genuinely valid manifest fail
verification.

## Why does the service unit redirect stdout/stderr to their own file, not the app log?

A true native crash (a segfault, a V8 fatal error) never reaches
`uncaughtException`, since no JS runs at all to catch it; the OS-level
`StandardOutput=append:`/`StandardError=append:` redirect is the only
thing that can still capture it.

It used to point at the same `auth-gate.log` file `AUTH_GATE_LOG_PATH`
already writes structured lines to, mirroring the Windows side's
`AGENT_LOG_FILE`/NSSM `AppStdout`/`AppStderr` pairing, so one crash
dump could land mid-file without a viewer change (`appLog.js`'s
`readRecentEntries` already renders a line that fails to parse as
JSON as a raw row instead of breaking the page). That turned out to
cause two confirmed problems, both reproduced directly rather than
just reasoned about:

1. **Every ordinary log line was written twice.** `appLog.js`'s
   `installConsoleCapture()` calls both the original `console.*`
   method (real stdout/stderr, captured by the OS redirect into
   `auth-gate.log`) and its own `appendLine()` (a second, direct
   `fs.appendFileSync` into the same file). One `console.log()` call
   produced two lines — the plain message and the structured JSON —
   doubling every row `/admin/logs` showed.
2. **Rotation leaked disk, invisibly.** `appendLine()` rotates by
   `fs.renameSync`-ing the live file to `.1`. systemd opens its
   `StandardOutput`/`StandardError` fd once, at service start, and
   keeps it open for the service's whole lifetime — a rename doesn't
   follow that fd. After one rotation, systemd's fd keeps writing into
   the now-`.1` file; after a second, that file is itself renamed away
   again, and systemd's fd is left attached to a fully unlinked inode —
   invisible to `ls -l` on the directory, discoverable only via `ls -l
   /proc/<pid>/fd`, growing without bound for as long as the service
   runs.

The Windows mission agent doesn't share this: `agent.js`'s own
`installConsoleCapture()` only ever calls the *original* console
method with the JSON-formatted line — there's no second, independent
file write or rotation logic anywhere in `agent.js`. NSSM's
`AppStdout`/`AppStderr` is the only writer and `AppRotateOnline=1` the
only rotator, and NSSM reopens its own handle on rotation, so there's
no second writer and no stale-fd race to begin with.

The fix gives the OS-level redirect its own dedicated
`auth-gate-native-crash.log`, decoupled from the self-rotated
structured log (`scripts/linux/install.sh`'s `NATIVE_CRASH_LOG_PATH`).
A genuine crash is still captured — that redirect's only job — and
`/admin/logs` no longer doubles every line. The cost: a crash dump no
longer lands inline in the same timeline `/admin/logs` shows, so an
admin checks the dedicated file separately over SSH. That file sees
nothing under normal operation (only a real segfault/V8 fatal writes
to it, which kills the process and triggers `Restart=always`), so its
own unbounded growth is no longer an invisible leak, just an ordinary,
visible, by-name file that only ever grows on a rare real crash.

## Why is the rollback a separate systemd unit?

It runs when `dcs-webgui-auth-gate.service`'s `OnFailure=` fires,
which is once the start limit is used up (see "Why does the rollback
wait for the start limit?").<br>This is deliberately a *separate* unit,
not logic inside the app, because the `dcs-webgui-auth-gate` service
account has no sudo (confirmed during the A/B design's own live-infra
audit), so it cannot call `systemctl` itself.<br>It flips
`active-slot` to the other slot. After a failed update, that is the
last version that worked.

## Why does the rollback wait for the start limit?

A rollback is meant for a version that cannot run, not for one crash.
From systemd 254 on, a unit with `Restart=` passes through the failed
state before every restart, and that fires `OnFailure=` each time. One
`kill -9` of a healthy gate switched it to the previous release.<br>
`RestartMode=direct` restarts without the failed state, so
`OnFailure=` fires only when `StartLimitBurst` is used up. Older
systemd does not know the key, logs that, and already behaves this way
(checked on 249 and 252).

The window is `StartLimitIntervalSec=120`. Three starts and their 5 s
pauses must fit inside it, so a broken version has up to 35 s to crash
each time. A version that hangs without exiting is not caught.<br>
Manual restarts count too: a fourth within the window rolls back a
healthy gate, unless `systemctl reset-failed` ran first.

## Why does the rollback unit hardcode its own paths?

`LOG_FILE` must match whatever `AUTH_GATE_LOG_PATH` is set to in the
shared `.env`, but this is a separate root-run unit with no
`EnvironmentFile` of its own, so it can't read that value and has its
own hardcoded copy instead, same as `STATE_FILE` already is.<br>A
rollback is exactly the kind of event `/admin/logs` exists to surface,
so it's worth logging here too, not just via `systemctl`'s own
journal.

## Why does the rollback unit call reset-failed before start?

The real unit's `OnFailure=` only fires after it has already hit its
own `StartLimitBurst`/`StartLimitIntervalSec`, so by the time the
rollback unit runs, `dcs-webgui-auth-gate` is in systemd's rate-limited
"failed" state.<br>A plain `systemctl start` on a rate-limited unit is
refused ("Start request repeated too quickly") until
`systemctl reset-failed` clears it or the interval passes, which would
leave the service down right when the rollback is supposed to bring it
back.<br>Confirmed with a throwaway `systemd --user` unit: the refusal
and the `reset-failed` fix both reproduce exactly as described.

## Why is the rollback logic a separate .sh file, not inline in ExecStart?

An inline `ExecStart=/bin/sh -c '...'` line is parsed twice over:
systemd's own unit-file specifier syntax expands a bare `%` *before*
the shell ever sees the line, and systemd's own `ExecStart=` value
escaping consumes backslash sequences like `\"` meant for the inner
shell's `printf`, before the shell gets to interpret them
itself.<br>Both bit in production: the specifier expansion once
silently turned `printf %s "$NEW"` into `printf /usr/bin/bash "$NEW"`,
writing the literal text `/usr/bin/bash` into `active-slot` instead of
`"a"`/`"b"`; separately, the `\"` consumption broke the JSON log
line's own quoting, which (reproduced on a throwaway, non-root unit)
made POSIX `printf` recycle its now-truncated format string once per
leftover word, producing repeated garbled output instead of one
well-formed line.<br>Moving the logic into its own `.sh` file that
`ExecStart=` merely invokes removes both parsers from the picture at
once: systemd treats the `ExecStart=` value as a plain command line,
not a string it escapes or expands, so the script's own `%s` and `\"`
are exactly what the shell sees.

## Why does DcsSavedGamesRoot default to the installing user?

DCS server installs conventionally run as whatever account was used
to install the service, and the service itself always runs as
LocalSystem (no `-ObjectName` is ever set in the NSSM registration
block below), so there's no ACL mismatch between the installing
user's own "Saved Games" folder and the account the service runs
under.<br>Auto-detecting which account DCS actually runs under was
considered and rejected: the installing user's own folder is right
for the common case (one admin installs both DCS and this agent), and
a dedicated-account setup (the `dcsservice` examples throughout this
script and its docs) already needs `-DcsSavedGamesRoot` passed
explicitly for other reasons, so there's no real case that falls
through a gap.<br>The post-check warning (an empty-but-existing
folder) is a hint, not a hard failure, since an empty folder is also
just what a brand new DCS install looks like before its first server
is ever created.

## Why does install.ps1 only ever point the junction at slot a?

The junction is what makes the A/B self-update system work on the
agent's side (see `src/agent.js`'s "self-update: stage + commit"
section): NSSM always points at `current\agent.exe`, a path that
never changes, while an update flips the junction between
`releases\a\` and `releases\b\` and restarts.<br>This script only
ever (re)creates the junction pointing at `releases\a\`, it never
touches `releases\b\` or an update already staged there.<br>Re-running
it always resets the junction back to `releases\a\`, discarding any
staged-but-not-yet-active update in `releases\b\`: fine for a config
change, but worth knowing before re-running this right after an
update was staged.

## Why is there a separate upgrade package?

The auth-gate updates its own code from the web page, but not the
service files. Only those need a manual step, so a release that changes
them ships them on their own.<br>The web update also puts a copy into
`releases/`, but that folder belongs to the service account. Running
an installer from there with `sudo` would let a compromised gate
become root.<br>The package cannot make a first install: it holds no
application code.

## Why does install.ps1 not use Remove-Item on the current junction?

Windows PowerShell 5.1 treats a junction like a folder with content.
`Remove-Item` on it asks whether to remove all child items, so every
re-run stopped at that prompt with the agent service already down.
<br>`[System.IO.Directory]::Delete()` without the recursive flag removes
the junction alone. On a real folder that holds files it fails
instead of deleting them.

## Why does install.ps1 stop the service twice?

On a host that's already installed and running, `releases\a` holds
the currently-executing `agent.exe` (`current\` points there by
default), and Windows refuses to overwrite a locked, running
executable.<br>Stopping it before the copy, not just before
re-registering further down, is what actually makes re-running this
script safe.<br>The full stop-and-remove-via-NSSM teardown still runs
again later, right before re-registering the service.

## Why are bind address and firewall remote-address two separate install params?

`-AgentBindAddress` and `-AuthGateAddress` cover two independent
axes: bind address is which local interface the agent listens on,
firewall remote-address is which remote address may connect.<br>A
host could need one without the other — a single-NIC host has
nothing to bind narrower, but still wants the firewall scoped — so
collapsing them into one parameter would force a false coupling.<br>
Both default to open, with a loud warning rather than a refusal to
install, matching this script's existing `-DcsSavedGamesRoot`
precedent: an unattended re-install must not start failing just
because these two optional flags weren't repeated.

The installer judges the bind address it will write, whether passed or
reused from the installed service. The agent hands the text straight
to `listen`, and only an empty value means every interface, so the
installer warns about every value that acts the same or breaks the
setup:<br>`0.0.0.0` and `::` bind every interface, a loopback address
cannot be reached from the auth-gate VM, an address that no local
interface has stops the service from starting, and one outside the
private ranges may face the internet.<br>A value that is not an IP
address stops the script, because the agent would pass a hostname to
DNS. All other cases stay warnings, as above.

## Why does install.ps1 only update a firewall rule's scope when AuthGateAddress is passed?

Re-running this script for an unrelated reason (a new NSSM version, a
config change) must never silently change an already-scoped firewall
rule's behavior.<br>Before, the firewall block only ever created a
missing rule and never touched one that already existed, so a later
re-run with a new `-AuthGateAddress` had no effect at all on it.<br>Now
an existing rule's `-RemoteAddress` is updated only when
`-AuthGateAddress` was actually passed on this run; an omitted
parameter is treated as "no change requested," never as "requested
Any," so a previously-restricted rule is never silently widened back
to open just because a later re-run left the flag off.

For the same reason the warning about open firewall rules reads the
rules first: with `-AuthGateAddress` omitted, it stays quiet when every
slot rule exists and has a remote address, and the output names that
address.

## Why does install.ps1 reuse the values of the installed service?

The installer removes and registers the service again on every run, so
a run that left out a flag used to drop the value that flag had set.<br>
`DCS_SAVED_GAMES_ROOT` fell back to the installing user's folder, the
port to 4000, and a pinned token or a narrowed bind address simply
vanished.<br>The installer now reads the environment of the installed
service from the registry first, the same value the upgrade guide
used to tell you to read by hand. For each setting a flag passed on
this run wins, then the stored value, then the built-in default.

A flag is "passed" even when it is empty (`$PSBoundParameters`), so
`-AgentBindAddress ""` or `-MissionAgentToken ""` is how you drop a
stored value. There is no reset switch, because one would also drop the
values you wanted to keep.

Variables the installer does not know are carried over as they are, so
a variable added by hand, or by a later release, survives a re-run
without the installer having to learn its name. The three file paths
(`MISSION_AGENT_TOKEN_FILE`, `AGENT_LOG_FILE`,
`AGENT_KEY_STATE_FILE`) are the exception: they are always written from
`InstallDir`, see "Why are token and log paths pinned to InstallDir?".

The output names what was reused. The token is only named, never
printed, because console output gets pasted into logs and chats. Other
variables are shown by name only, as the installer cannot know whether
one of them is a secret.

Same shape as `scripts/linux/install.sh`, which takes its defaults from
the deployed `.env`.

## Why is the installer window a front end that runs install.ps1?

The window (`scripts/windows/install-gui.ps1`) holds no install logic.<br>
It reads the values of the installed service, shows them as fields and
checkboxes, builds the parameters of `install.ps1` from what changed and
runs it as a child process, showing the output in a log box.

One script keeps the install behaviour (stop, copy, junction, service,
firewall, stored values), so the command line and the window cannot drift
apart, and the scripts that call `install.ps1` with parameters (the VM
checks) test the same code a click runs. The alternative, moving the logic
into functions that both share, would rewrite a tested script and would
break the single `install-<version>.ps1` release file, which has to stay
one file.

Only the fields that differ from the stored values are passed. A left-out
parameter keeps its stored value (see "Why does install.ps1 reuse the
values of the installed service?"), so values the window does not show,
like extra variables set by hand, stay as they are. A cleared field is
passed empty, which is how that script drops a value. Unticking the
"only accept the auth gate's address" box passes `Any`, because an empty
address never widens a firewall rule on purpose (see "Why does install.ps1
only update a firewall rule's scope when AuthGateAddress is passed?").

The window gives the child its parameters as one `-EncodedCommand`, a
base64 text of the whole call with every value as a quoted string literal.
That avoids Windows command line quoting, where a value with a quote, a
trailing backslash or a leading dash would be read wrong.

The log box shows the output stream of the child and drops its error
stream when that starts with `#< CLIXML`. An encoded command with a
redirected error stream repeats every `Write-Host` line there as XML, the
same text is already on the output stream, and a stopped run writes its
"Failed: ..." line to the output stream too. NSSM prints UTF-16, so its
lines hold NUL characters that would cut a line short in the box, they are
removed before a line is shown.

The token the window shows is the one the agent uses: a token set on the
service wins, the generated one in `agent-token.txt` is the fallback. The
agent writes that file only when no token is set, so with a chosen token
the file does not exist.

## Why does only the installer window ask for administrator rights?

The window starts itself again through the UAC prompt when it is not
elevated. `install.ps1` and `uninstall.ps1` do not: they keep
`#Requires -RunAsAdministrator` and stop with an error.<br>A script that a
VM check or an automation runs must fail where it stands. A UAC prompt in a
session nobody watches hangs the run instead, and the output of the
elevated copy never reaches the shell that started it.<br>The window is
for a person at the screen, who can answer the prompt, and the scripts it
starts inherit its elevation.

## Why does the agent run the restart countdown itself?

The countdown lives in the agent on the DCS host, not in the auth gate.<br>
The control port of a server answers on 127.0.0.1 only, so only the agent
can send the chat warnings, and only the agent can find and stop the
process.<br>If the gate ran the clock, a gate restart (a self-update, a
rollback) in the middle of a countdown would lose it after the players
were already warned.

The countdown is kept in the agent's memory only. If the agent restarts
during a countdown, the countdown is gone and nothing is stopped. The
players got a warning and no restart, which is the safe side of the two
possible mistakes.

The process is found by its `-w <instance_name>` argument, which equals
`servers.instance_name`, and looked up again at zero, not trusted from
the start of the countdown. A server started without `-w` cannot be told
apart from another one, so a restart is refused for it, and so is a
request where two processes carry the same name.<br>The process is
ended at once, the way you would end it by hand. A scheduled task per
instance on the host starts it again, the agent does not start servers.

A restart needs a `webgui_port` for the instance, because the warnings
go through it. Without one the request is refused instead of stopping a
server with players on it and no warning.<br>A chat line that fails
(the control port is busy or down) is logged and the countdown goes on:
the admin asked for a restart, and a dead control port is often the very
reason for it.

## Why are both NSSM checksums pinned instead of fetched fresh?

Both were verified once against the real nssm.cc download and pinned
here, not trusted fresh on every install run.<br>`NssmExeSha256`
covers the bare win64 binary the release zip vendors at
`NssmSourcePath`, reusing a copy already fetched and verified once
rather than hitting nssm.cc (a small, flaky site that has 503'd on
us) again on every single install.<br>`NssmSha256` covers the nssm.cc
zip this falls back to downloading only when that vendored copy is
missing or stale.

## Why are token and log paths pinned to InstallDir?

`agent.js`'s own default for `MISSION_AGENT_TOKEN_FILE` (next to
`process.execPath`) would otherwise resolve to
`current\agent-token.txt`, which the `current` junction makes
slot-local (`releases\a\agent-token.txt` today).<br>An update flipping
to `releases\b\` would then look like the token got reset, when really
the file just got left behind in the old slot.<br>Pinning it to the
stable top-level `InstallDir` keeps one token file shared across both
slots, the same way `.env` is shared on the auth-gate side.
`AGENT_LOG_FILE` is pinned for the identical reason, and to the exact
path `AppStdout`/`AppStderr` already write to, since `/admin/logs`
relays through this same file and has to agree with where NSSM is
actually writing it. `AGENT_KEY_STATE_FILE` is pinned for the same
slot-local-default reason again, see
[Why does the agent migrate a legacy key-state file?](#why-does-the-agent-migrate-a-legacy-key-state-file)
for what an install from before this pin needs on top of it.

## Why does install.sh leave an existing active-slot file alone?

`scripts/linux/install.sh` is designed to be safe to re-run, the same
property `install.ps1` already has on the mission-agent side.<br>The
one-time manual prerequisites it replaces always wrote `active-slot`
unconditionally, because they were only ever meant to run once. A
script meant to be rerun cannot do the same: a production deployment
that has since self-updated onto slot b would get silently rolled
back to slot a on every rerun, just from an admin tweaking an
unrelated `.env` value. Permissions on the file are still fixed every
run; only its content is write-once.

## Why does install.sh read the deployed unit file for its rerun defaults, not .env?

Install directory and service account are not `.env` keys, so the
usual "current `.env` value as the default" rule has nothing to read
for them. Each is still remembered across a re-run anyway, taken from
the already-installed `dcs-webgui-auth-gate.service`'s own
`WorkingDirectory=`/`User=` lines, the one fixed, always-present
source of truth checked before `.env`'s own location can even be
known.

## Why is .env chmodded 600 on every write, instead of once at the end?

`set_env_value` writes through a `touch`, an awk redirect into a
`.tmp` file, and a `mv`.<br>`mv` on the same filesystem is a rename,
so the file that survives it carries whichever mode the `.tmp` file
had, not whatever mode the old `.env` had — a single `chmod` at the
very end of `install.sh` would still leave every intermediate write
briefly world-readable under the default `0644` umask.<br>Chmodding
right after `touch` (first creation) and right before every `mv`
(every later call) closes that window on both paths.<br>`UMask=0077`
in the service unit covers the other half: every file the running
service creates itself (the sqlite db plus its `-wal`/`-shm` files,
`auth-gate.log`, the webgui-sync scratch and backup dirs) is private
from creation, not just `.env`.<br>The rollback unit, which appends
to the native-crash log, needs neither: it runs as root with no
`User=`/`UMask=` of its own, and root bypasses file-mode checks
entirely on Linux, so tightening that file's mode can't block it.

## Why does assertNoBrokenTableForms exist?

A `<form>` can't legally wrap a `<tr>`/`<td>`.<br>Browsers silently
relocate or drop it during HTML parsing, so inputs "inside" it are
never actually part of it and don't get submitted, which caused a
real bug: per-server checkboxes on the accounts page silently reset
on every save.<br>A functional test that posts hand-built bodies via
`fetch()` can't catch this at all, since it skips browser HTML parsing
entirely, so this check has to run against the actual served markup.

## Why does this test run the bootstrap with vm instead of just checking it's present?

This exact function shipped four broken versions in a row to a real
production deploy with nobody catching it, including one break from a
`\d` escape silently getting eaten by Node's own template-literal
parsing.<br>`server.js`'s source has to double-escape backslashes
precisely so the *browser* receives a working regex, a mistake
invisible by reading the source and only caught by running what
actually reaches the browser, which is what `node:vm` does here
against a stub DOM.

## Why is node_modules rebuilt fresh instead of copied?

It's rebuilt from scratch (`npm ci --omit=dev`) in a scratch
directory, not copied from the working tree's own install.<br>That
keeps devDependencies (`esbuild`, `postject`) out of every shipped
archive, and makes the lockfile the single source of truth for what's
actually in it.

## Why doesn't applyUpdate() run npm install in the new slot?

It used to, right after staging. Removed after reproducing on the
real production VM: that service account is created with `useradd
--no-create-home`, so `HOME` resolves to `/nonexistent`.<br>The moment
npm needed to touch its cache for anything beyond a no-op, it died
with `EACCES: permission denied, mkdir '/nonexistent'`, aborting the
whole update before the active-slot pointer ever flipped.

The staged slot's `node_modules` is already complete and correct: it
comes straight from the same archive `npm ci --omit=dev` built
against its own pinned lockfile, see "Why is node_modules rebuilt
fresh instead of copied?" above.<br>There's nothing left for a second
`npm install` to do, confirmed on the real VM too: run against that
already-correct `node_modules`, the same command reports "up to date"
and exits clean without ever touching the cache.

The one native dependency, `better-sqlite3`, uses N-API
(`NAPI_VERSION=10` in its own `binding.gyp`) and ships a prebuilt
binary per platform, both specifically so it never needs rebuilding
for a different Node version. Whatever the original motivation was,
an ABI mismatch was never actually a risk for this dependency.

## Why is key-state/rotation a separate signed record?

`signed_updates.json` already has its own trust root (`key_state`'s
primary key, checked on every routine release).<br>Folding key
rotation into that same file would force its
signature to become conditional — dual-signed only in months a
rotation happens to land — and would recouple release cadence to
rotation cadence for no reason. A separate record, on its own fixed
`key-state` tag, lets a leaked key get revoked the moment it's
noticed, with no new app version and no change to how
`signed_updates.json` itself is built or signed.

## Why is key_state.json an append-only history instead of a single record?

A rotation record's vouch signature is checked against whatever the
*surviving* slot's key the verifying install currently has, not
whatever the record's own author had.<br>When `key_state.json` held
only the newest record, overwritten in place, an install that missed
two rotations between hourly checks (secondary rotated, vouched by the
old primary; then primary rotated, vouched by the *new* secondary)
only ever saw the second record. Its own stored secondary was still
the old one, so that vouch could never verify, and the install
rejected that record and every later one forever. That is the exact
failure key rotation exists to avoid, happening to key rotation itself.

`key_state.json` is now a JSON array of every rotation record ever
issued, oldest first, never pruned (ed25519 records are tiny; even
decades of rotations stay negligible). `checkKeyState()` replays the
whole array in order on every check, re-reading trusted state between
records, so a record vouched by a key the same batch just rotated in
verifies correctly. However far behind an install falls, it just has
more records to replay; it can never get permanently stuck. Fixed
before the feature's first real use: no `key_state.json` had ever been
published, so there was no live consumer of the old single-record
format to migrate.

## Why does verifyManifest read key_state instead of a hardcoded constant?

Key rotation only matters if revoking a leaked key actually changes
which key the update path trusts, not just a record in
`key_state`.<br>`verifyManifest()` now reads
`key_state.primary_public_key_pem` fresh on every check, so a
rotation applied by the hourly `checkKeyState()` poll takes effect on
the very next update check, with no new app release. Secondary is
never accepted here, only primary, matching the existing
single-signature manifest format; secondary stays reserved for
vouching a primary rotation record, which already carries two
signatures.

A production deployment was already live when this was wired up,
trusting only the old hardcoded key. That release's own manifest had
to stay signed with the old key for that reason alone; only the
release after it could sign with the new primary key, by explicit
`sign-updates.js --key` override.

## Why does key_state seed rotated_at with a fixed date instead of install time?

`verifyKeyState()`'s replay guard rejects any rotation record whose
`rotated_at` isn't strictly newer than what's already trusted, which
is what stops an attacker replaying an old, previously-valid
record.<br>Seeding `primary_rotated_at`/`secondary_rotated_at` with
the install's own first-run time meant a real rotation published
before a given install's first run was rejected by that install
forever, keeping it on a key that may have already been revoked. The
seed is instead `INITIAL_KEY_ROTATED_AT` in
`src/keyRotationConstants.js`, fixed at the date the two keys
themselves were created and the same on every install, so it is older
than any real rotation will ever be. No guarded migration was needed
for this fix: `key_state` had not yet shipped in a released version
when the bug was found.

## Why was a third hardcoded key, guarding a compromised GitHub account, dropped?

Neither the primary nor the secondary private key ever touches
GitHub — both live in `local-only/keys/` or the maintainer's own
password manager.<br>`verifyKeyState()`'s own signature checks already
mean an attacker who only has GitHub account or token access can, at
most, delete or replace the `key-state` release's asset with
something that fails verification (denial of service), never get a
forged rotation accepted. A third key would guard against a threat
that doesn't exist here.

## Why is tooling split into automatable and user-run-only halves?

The secondary private key is the only thing that makes rotating
primary a real two-key decision rather than theater.<br>As long as it
is read only by a script the user runs themselves, in their own
terminal, it never has to pass through any other machine, service, or
automated tool, no matter where the rest of the tooling lives. That's why
`sign-key-state-with-secondary.js` is a separate, minimal script that
reads the key and prints only the resulting signature — never the key
itself, never a finished, publishable file — leaving the actual
publish step to `rotate-key.js primary-finalize`, which only ever
touches that pasted-back signature.

## Why do key rotation constants live in their own file?

`db.js` seeds `key_state`'s initial row from the two hardcoded public
keys, and needs them at module load time, before anything else is
set up.<br>Putting them in `src/keyRotation.js` instead would force
`db.js` to require a module that itself requires `db.js`, the same
circular-dependency shape `updateConstants.js` already exists to
avoid for the version-check side.

## Why is next_target_rotation_at jittered?

A fixed 30-day clock would make the exact day of the next rotation
predictable from the previous one's own timestamp.<br>Jittering it a
few days either way, computed fresh each time a rotation is applied,
only helps against an attacker trying to time an attack around that
moment — it does nothing to shrink how long an already-stolen key
stays usable before someone notices and rotates it by hand.

## Why is there no admin UI surface for key rotation?

This is not a deployer or site-admin concern at all — every
deployment trusts the same two keys this project's own maintainer
controls, the same person who already runs `rotate-key.js` by
hand.<br>No individual deployment ever rotates its own keys, so
there is nothing for an admin UI to expose. Checking `key_state`
directly in the database, the same way `update_state` is checked, is
enough for the one person who ever needs to.

## Why does archive-old-release.sh skip key_state.draft.json?

`rotate-key.js` keeps an in-progress rotation's draft
(`key_state.draft.json`) in `local-only/release/`, the same directory
`archive-old-release.sh` sweeps into the version archive before every
release build.<br>A release cut between the draft and finalize steps
would archive the draft along with everything else, and finalize
would then fail to find it, stranding the rotation until someone
moves the draft back by hand.<br>The two key PEM files live under
`local-only/keys/`, never in `RELEASE_DIR`, so they're never at risk;
`key_state.json` does live here too, but every rotation step rewrites
it unconditionally from `local-only/keys/`'s own history, so archiving
a stale copy costs nothing.

## Why does the agent migrate a legacy key-state file?

`AGENT_KEY_STATE_FILE` is now pinned to `InstallDir` by `install.ps1`,
matching `MISSION_AGENT_TOKEN_FILE`/`AGENT_LOG_FILE`.<br>An install
from before that pin has its real trust state sitting at the old
slot-relative default instead. Copying it once, the first time the
pinned path is empty, means re-running `install.ps1` after an
upgrade never looks like a factory-reset of trust to an admin who
didn't ask for one.

## Why is the relay timeout size-scaled instead of fixed?

The mission upload and the agent's own self-update stage both relay
a body through `agentClient.agentFetch`, which otherwise applies one
fixed `AGENT_RELAY_TIMEOUT_MS` (60s default) meant for small
pings.<br>A mission upload can be 200MB and the staged agent build
~90MB; either can still be transferring well past 60s on a slow
gate-to-agent link, long after the agent itself received every
byte. A fixed larger constant would just move the same cliff to a
bigger file. Scaling the deadline by the body's own size, against a
deliberately pessimistic 256 KB/s floor, lets a slow link degrade
instead of aborting a transfer that was always going to finish.

## Why does errorHandler pass through 4xx status and message?

`errorHandler` used to hard-code every error to a 500 with a generic
message, including body-parser's own 400 (bad JSON) and 413
(oversized body), which Express already sets `err.status` for.<br>
Those messages carry no server internals — this codebase already
sends `err.message` straight to callers everywhere else, e.g. every
"Could not stage update: ..." site — so passing them through is no
new leak, and it tells the caller what was actually wrong instead of
a generic 500. A 4xx is logged at `warn`, not `error`: a client
mistake isn't an unhandled server fault. The 500 path is unchanged:
generic message, `error` level, no message leak.

## Why does applyUpdate refuse without AUTH_GATE_STATE_DIR or ACTIVE_SLOT_PATH?

`stateDir.js` and `launcher.js` resolve the active-slot path with
identical precedence for both vars, diverging only on the final
fallback, when neither is set: each then falls back to a path
relative to its own module's directory, and those are genuinely
different directories in the real A/B layout (inside the current
release slot for the gate, the install root for `launcher.js`).<br>A successful
update would then flip the slot the gate wrote to, while the
launcher restarts into the slot it already had, silently splitting
the gate and the agent onto different versions. Refusing up front,
before any download, is cheaper than discovering the mismatch after
a slot flip that already happened.

## Why does webgui-sync keep serving the old template after a failed reload?

Extracting and swapping the new bundle into `webgui-static/` and
reloading `webguiIndexTemplate` from it used to share one `try`
block, so an unreadable `index.html` after a successful swap
reported "Sync failed" even though the live files on disk were
already the new, complete bundle.<br>The two are split now: a reload
failure only ever means this process's in-memory cache is stale
until the next restart or a successful reload, not that the sync
itself failed, so it keeps serving the old in-memory template and
reports "Synced, but could not reload..." instead of dropping to a
503 state that would make a cosmetic reload hiccup look like a worse
outage than it is.

## Why does the permissions popup keep its own live state?

`render()` used to always run from a fresh `JSON.parse` of the
button's own `data-access` attribute, a snapshot frozen at page
load.<br>`toggle()` only ever mutated the DOM cells, never that
snapshot, so closing and reopening the same popup without a page
reload showed stale grants: a toggle from earlier in the session
reverted to "denied" on reopen, and a failed request's revert only
restored the one clicked cell, leaving the rest of that row
mismatched from the server. Keeping one persistent `state` object per
row, updated on every successful toggle and restored wholesale (not
cell-by-cell) on a failed one, keeps the popup's view consistent with
the server across any number of opens within the same page load.

## Why does loadWebguiIndexTemplate throw on anything but a missing file?

Its own comment used to say it would "warn (never throw)", but the
body already threw on any non-`ENOENT` read error (a permission
problem, or `webgui-static/` itself being a file, not a
directory).<br>It's called from two places with very different
needs: once unguarded at module load, and once inside the webgui-sync
reload path's own try/catch, which depends on the throw to show its
distinct "Synced, but could not reload index.html" flash instead of a
silent false success. Making the function itself never throw would
have fixed the startup crash-loop at the cost of silently breaking
that already-shipped reload-failure distinction. The real fix leaves
the function's throw behavior exactly as it already was — only its
comment was wrong — and wraps just the one caller that needed it: the
startup call now catches the error, keeps `webguiIndexTemplate` null,
and remembers the error so `/s/<slug>/`'s 503 can distinguish "not
installed yet" from "couldn't be read" instead of always showing the
former.

## Why does webgui-sync/confirm guard against a concurrent sync?

`swapDirectoryInto` does an `existsSync`/`rename`/`rename` sequence
with no lock of its own.<br>Two concurrent `POST
/admin/servers/webgui-sync/confirm` requests could interleave: one
moves `webgui-static/` to its own backup, the other then sees it
missing and renames its own tmp dir into place first, and the first
request's own renames onto the now-occupied target fail, surfacing a
raw rename error and stranding a `webgui-static.swap-backup-*`
directory on disk. A process-local `webguiSyncInFlight` flag, checked
before anything touches the filesystem, answers a second request
immediately instead. `stageAuthGateSlot` (the self-update path) needs
no equivalent guard here: it already has its own `updateInFlight`
flag for its own concern, and its target directory
(`releases/<idle slot>`) never overlaps `webgui-sync`'s
(`webgui-static/`) — `swapDirectoryInto` only ever races against a
concurrent call on the same `targetDir`.

## Why does the rollback script install outside $INSTALL_DIR?

`install.sh` used to install the rendered rollback script at
`$INSTALL_DIR/scripts/systemd/...sh`, inside the same tree it chowns
to the service account right afterward for `$AUTH_GATE_STATE_DIR`.<br>
The service account could rename that `scripts/` directory aside and
substitute its own script, then crash the unit until its start limit
is used up so root's `OnFailure=` runs it — turning a compromised
service account into root. The fix installs the rendered copy at
`/usr/local/lib/dcs-webgui-auth-gate/`, a root-owned, FHS-appropriate
path for a locally-installed package's own internal executable,
mirroring the already-root-owned `/etc/systemd/system/` used for the
unit files themselves. `$AUTH_GATE_STATE_DIR` itself staying
service-owned is unchanged — that's a separate, broader question
about who owns the install directory, out of scope for this fix.

## Why does the rollback script validate active-slot and refuse a symlinked log?

The rollback unit runs as root against two files the service account
owns.<br>Before this fix it read `active-slot` with no validation and
wrote both files with `>`/`>>`, which follow a symlink straight
through to its target. A compromised service account could point
`auth-gate.log` at a root-owned path and inject arbitrary text into
`active-slot` to have it appended as root on the next automatic
rollback. The fix narrows `active-slot`'s value to `a`/`b` (anything
else maps to `a`, the same tolerant default `readActiveSlot` already
used), writes it through a tmp-file-plus-rename (`rename(2)` replaces
a symlink's own directory entry instead of following it, unlike `>`;
see "Why does the rollback script write active-slot as the service account?"
below for who does that write), and refuses the log
append outright when the log path is a symlink. The log-append check
is still a check-then-write race in POSIX `sh` — no atomic "append if
not a symlink" exists — so it narrows the window rather than closing
it; closing it fully would mean moving off a plain log file, which
`checkRollback`'s own marker scan still depends on, a larger redesign
kept out of this fix's scope.

## Why does the rollback script write active-slot as the service account?

The tmp-file-plus-rename above still wrote the tmp file as root, under
a predictable name, through `>`, which follows a symlink. The service
account owns the state dir, so it could plant symlinks at likely names
and have the next automatic rollback overwrite a root-owned file.<br>The
script now does that write through `runuser` as the service account. A
planted symlink can then only reach what that account could already
write.<br>It also keeps `active-slot` owned by the account that has to
read it.<br>Creating the tmp file with `mktemp` as root was tried and
dropped: `mktemp` creates mode 0600, which left `active-slot`
unreadable to the service, and root would still be writing into a dir
the account controls.<br>If `runuser` fails, for example on a wrong
`SERVICE_ACCOUNT`, `set -eu` stops the script before anything changes.

## Why does checkRollback read a byte tail instead of readRecentEntries?

`readRecentEntries` reads the whole log file (up to the 5 MB rotation
cap) just to return its last N lines, which is fine for `/admin/logs`
loaded on admin demand.<br>`checkRollback` instead polls every 5
minutes looking for one fixed marker, so the same whole-file read
turned into a recurring cost with no benefit: `readTailEntries` seeks
to the last 256 KB of the file and reads only that, comfortably
covering well over 1000 typical log lines without ever reading the
full file. `/admin/logs` keeps `readRecentEntries` as-is — a byte
budget would blur its "exact last N lines" guarantee for a page that
was never the cost problem in the first place.

## Why does the trash/restore render-not-awaited test mock serversDb.getAccess instead of closing the database?

The first draft closed the test's own sqlite connection right before
firing the trash/restore request, mirroring a `SQLITE_BUSY`-class
failure.<br>That hits the wrong code: `requireServerAccess` runs its
own synchronous db read first, through `hasPermission`, so a closed
connection throws there and never reaches the final, previously-
unawaited `renderMissionsPage` this test is actually about.
`hasPermission` also calls `servers.js`'s local `getAccess` function
directly, not through the exported `serversDb.getAccess` reference,
so mocking that reference leaves `requireServerAccess`'s own check
untouched and only intercepts the one call that does go through it:
`loadMissionAccess`'s, deep inside the unawaited render. Throwing
there on the mock's first call reaches exactly the line this fix
changed.

## Why does the upgrade test also search the release archive?

The release build moves the previous release into
`local-only/release-archive/` before it builds anything.<br>A build
that fails after that step leaves `local-only/release/` without a
previous release, and a plain rerun would find nothing to compare
against.<br>With `--below <version>` the test takes the newest built
release older than the one being built, from either place.<br>Without
the flag it uses `local-only/release/`, which is what development work
wants: there `package.json` still holds the last released version.

## Why does webgui-sync refuse a bundle that holds links?

The bundle is an archive built on the DCS host and unpacked on the
gate's own machine. A link inside an archive is the usual way to make
an unpacker write outside its target folder, and the `tar` library has
had several such flaws.<br>A DCS `WebGUI` folder holds plain files and
folders only, so the gate refuses symbolic and hard links outright.
The sync fails as a whole, so a partial copy never replaces the live
one.<br>The self-update archive is unpacked without this filter: its
hash is covered by the release signature, and `node_modules/.bin`
holds links.

## Why does package.json override minimatch under readdir-glob?

`archiver` depends on `readdir-glob`, which pins `minimatch` 10, a
version with open advisories. The override moves that one dependency to
the patched 11.<br>The app never reaches this code, it only adds files
by path. Remove the override once `readdir-glob` asks for 11 itself.


## Why does the agent answer the status from a short cache and not a timer?

The dashboard needs the state of each server every few seconds, and
only while somebody looks at it.<br>A timer inside the agent would ask
every control port around the clock, also at night, and a hung server
would pile up requests.<br>So the gate asks, the dashboard page asking
every 10 seconds is the period. The agent keeps each answer for 5
seconds and runs one refresh at a time per server, so ten open
dashboards cost one round, and nobody looking costs nothing.<br>The
process list is shared by all servers in a round, the maximum player
count is cached for 60 seconds because it changes with a restart only.

## Why does the player count leave out the server itself?

A dedicated server joins its own player list as a player, so the list
is one longer than the number of people on it.<br>The dashboard shows
the list length minus one, never below zero.

## Why does the stylesheet link carry a content hash?

Static files get a one-day cache lifetime, so a browser that loaded the
stylesheet yesterday keeps using it after an update. A new page then
meets old styles for up to a day.<br>The link now ends in `?v=` and a
short hash of the file, computed once at start. A changed stylesheet
gives a new address and is fetched at once, an unchanged one stays
cached.

## Why does the agent keep mods in one library and link them into servers?

A mod can weigh gigabytes, and several servers on one host often run
the same one.<br>The agent keeps one copy per mod version in
`_mod-library` under the saved games root and puts a folder link
(a junction on Windows) at the mod's own folder inside each server, such
as `Mods\tech\<name>`.<br>Switching a mod on or off is then a link made
or removed, so it takes no copy time and no second copy on disk, and a
server can run its own version.<br>The parent folders stay real folders,
because DCS and its tools treat a link higher up less reliably.<br>Files
outside a mod's own folder, such as a hook script, are copied one by
one. The agent never overwrites an existing file, never writes into
`Config` or `Logs`, and never writes through a link it did not make.<br>
`_mod-library` is refused as a server name, because it sits next to the
instance folders.<br>What is on per server lives in the library's
`_state` folder, not in the server's folder, so a server folder holds
nothing of the agent's but the links and copies.

## Why does the agent guess where a mod archive belongs?

Mod archives come in many shapes: with the `Mods\tech\<name>` structure,
with the mod folder at the top, inside a wrapper folder named after the
download, or with the files lying flat.<br>The agent strips wrapper
folders that hold nothing of their own, takes a folder with `entry.lua`
as a mod folder and one with `description.lua` as a livery, and offers
`Mods\tech\<name>` as the default place. An archive that already has
`Mods`, `CoreMods`, `Liveries` or `Scripts` at the top is kept as it is.<br>The
guess is only a proposal on the review page, never installed unseen: the
agent cannot know a mod's category, and a livery needs its unit, which no
archive says.<br>A mod made of several archives is one library version:
the parts merge into the same folders, and two parts that bring the same
file are refused, because a silent overwrite would hide which one wins.

## Why does the review page show a mod type and not a package kind?

A user asks what a mod is (an aircraft, a tech object like a pylon, a
terrain), not how its archive was laid out.<br>The page therefore shows the
type that DCS itself gives a mod through its folder: `Mods\<group>\<name>`
or `CoreMods\<group>\<name>` is of the type `<group>`, a folder under
`Liveries` is a livery. An archive that brings its own structure shows the
types of the mods inside it, the agent searches the structure folders for
folders with an `entry.lua` or `description.lua`.<br>The type follows the
destination field, because the destination is what decides the group DCS
loads the mod from. An edit of the field changes the type shown, so a wrong
guess is visible before anything is installed.<br>An archive without
structure gets only a hint: a mod whose `entry.lua` calls `make_flyable` is
offered under `Mods\aircraft`, everything else under `Mods\tech`. The
file names no type itself, so this is a guess and the page says why.

## Why does the agent run 7-Zip as a program and check the list first?

A mod archive may be a zip, a 7z or a rar, and the agent is one
bundled program with no archive library for all three.<br>It runs
`7z.exe` from the agent folder with the arguments as a list, never through a
shell, so a file name cannot become a command.<br>Before anything is
unpacked it reads the archive's list and refuses a link, an encrypted
file, an empty archive, or a path that leaves its folder. The same list gives the
unpacked size for the disk check.<br>After unpacking, the agent checks
again for links, because the list is only what the archive claims.

## Why does the agent stage an install and keep one job at a time?

An archive can be gigabytes, and the user must see and confirm what it
holds before it touches the library.<br>So every part is unpacked into a
staging folder beside the library, on the same drive, which makes the last
step a rename and not a copy. Only the confirmed commit puts files into a
library version, and a failed commit removes the half made version.<br>Staging that a
crash left behind is deleted when the agent starts, since the archives are
gone by then and the user starts again.<br>Only one job runs at a time,
because the space check counts the whole drive and two installs would both
pass it and then fill the disk together.

## Why does the agent refuse private addresses and links without a size?

The agent downloads a link that a user typed, from a host that sits inside
the server's own network.<br>Without a check, a link to a private, loopback
or link-local address would let a user make the agent ask machines the user
cannot reach, so the agent resolves the name itself and refuses such an
address, also after a redirect.<br>A download must announce its size, so the
disk rule (twice the package and 10 GB free) can be applied before one byte is
written, and the agent stops when more arrives than was announced.<br>A login
given for one host is never sent on to another host that a redirect names.

## Why does the agent use a Nextcloud login flow and keep the app password in memory?

Some mod links are Nextcloud links that need a login, and the user must not
type a Nextcloud password into a game server's page.<br>The agent asks
Nextcloud to open a login (Login Flow v2). The user logs in at their own
Nextcloud in a new tab, and Nextcloud hands the agent an app password made for
this one job.<br>The agent keeps it in memory only, never writes or logs it,
never shows it to the gate, and revokes it as soon as the download ends,
fails, is cancelled, or waits too long for a choice.<br>The login and polling
addresses must belong to the same server as the link, so a wrong answer cannot
send the agent to another host.

## Why does the gate relay an upload in pieces and keep nothing?

A mod archive can be gigabytes, and the reverse proxy in front of the gate
limits one request to 250 MB.<br>So the browser cuts the file into pieces of
8 MB and sends them one after the other. The gate passes each piece on to the
agent at once and writes nothing to its own disk, because the gate runs on a
small Linux VM and the files belong on the DCS host.<br>Every piece says where
it starts. When the agent's file is at another length, the agent answers with
its length and the browser goes on from there, so a lost piece or a dropped
connection does not restart a big upload.

## Why is 7-Zip shipped with the agent and kept in InstallDir?

The agent unpacks zip, 7z and rar archives, and a Windows host has no tool
that reads all three.<br>The release zip carries `7z.exe` and `7z.dll` from the
official 7-Zip release, and `install.ps1` refuses to copy them unless both match
the SHA-256 values pinned in the script, the same way it treats `nssm.exe`. The
agent has no fallback download, because the installer of 7-Zip itself needs a
7-Zip to be opened.<br>The files go to `InstallDir\7zip`, not into a release
slot, because self-update replaces the slot's contents and would leave the new
slot without them. The installer sets `SEVEN_ZIP_PATH` to that file, so the
agent does not guess where it is.<br>An agent that was installed before this
needs `install.ps1` run once more, the same step as for any other change to the
service's settings.

## Why can the agent turn mod downloads off?

A mod download streams a zip of one library version from the DCS host
through the gate to the browser. One mod can be 8 GB, so one download
takes the host's upload line and the gate's bandwidth for a long time,
while players are on the server.<br>The owner of the host decides whether
that is acceptable, not an account on the gate, so the switch is an
installer setting: `install.ps1 -DisableModDownloads` sets
`AGENT_MOD_DOWNLOADS=off` on the service, and a re-run keeps it.<br>The
agent itself refuses the route with a 403, because hiding the buttons on
the gate would not stop a typed address. It also reports the setting in
its library answer, so the gate hides the buttons. An agent from before
downloads sends no such flag, which shows no buttons either.<br>The switch
covers downloads out of the library only. It is read on each call, not at
start, so a test can flip it without a second process.

While a download runs, a delete of that version is refused. Files taken
from under a running zip make it fail half way, and the browser would be
left with a reset connection after a long wait.

## Why does the agent fetch mod links from the internet?

Mods are big, often several gigabytes. Sending one through the browser and the
gate uses the admin's own upload line, while a file that already sits in a
cloud folder needs only its link.<br>So the agent downloads the link on the DCS
host. It is the first request the agent makes to the internet by itself. Its
own update still goes through the gate.<br>The risk is that a user makes the
agent ask for an address the user cannot reach.
The agent refuses private, loopback and link-local addresses, also after a
redirect, and a download must announce its size (see
[Why does the agent refuse private addresses and links without a size?](#why-does-the-agent-refuse-private-addresses-and-links-without-a-size)).
Only an account with the mod library permission can start one.<br>
An upload through the gate needs no outbound access. A host owner who blocks
outbound traffic for the agent loses only the link download, and the upload of
an archive from the browser still works.

## Why does moving a folder into the library wait for a restart?

Moving a hand-installed folder into the library is a rename of the whole
folder. Windows refuses a rename of a folder that holds a file open, and a
running DCS server holds files of every mod it loaded. The same rename by
hand fails too, as the user that owns the folder. It works once the
server has stopped.<br>No setting or retry changes that, and a copy needs
the original gone before the link can take its place, which is the same
refusal.<br>So the agent tries the rename at once, and when Windows refuses
it, the move is staged in `_mod-library\_state\<instance>.pending.json`.
The folder stays where it is and keeps working.<br>The staged move runs
right after a restart from the restart page stopped the server, at the
start of the agent, and on **Try now** for a server stopped by hand. A move
that is still refused stays on the list with the reason.<br>The agent does
not ask the server whether it runs. The file system is the judge, so a
folder that the server never loaded moves at once and nothing is staged.
A restart takes at least a minute until the server loads mods again, and the
move is one rename on the same volume, instant even for 8 GB, so the move
is done long before. If it is not, it waits for the next stop.

## Why can a mod be renamed but not its id?

The name is the text on the pages and lives in one file, `mod.json`. The id is
the folder name in the library, and everything else names it: the folder links
on every server point into `_mod-library\<id>\versions\...`, each server's
state file lists the mod by id, the gate keeps its server assignments by id,
and the remembered destinations sit in the mod's folder.<br>An id change would
need every server off, every link made again and every row rewritten, and a
crash in the middle leaves links that point nowhere. It would buy nothing over
a name, which people read and the id is only a key.<br>So the name changes at
any time, also while a server runs, because no folder moves. A mod that needs
another id is installed again under the new one.

## Why does a merge need the server stopped?

A merge moves the files of one library version into another version, as one
rename for each folder or file the target lacks.<br>Both versions have to be
off on every server first. A switch-off removes the folder link but not the
files the running server already opened through it. DCS keeps them open until
it stops, and Windows refuses to rename a folder that holds an open file, the
same refusal as in [Why does moving a folder into the library wait for a restart?](#why-does-moving-a-folder-into-the-library-wait-for-a-restart).<br>
Unlike that move, a merge does not wait for a restart. The move of a
hand-installed folder knows its one server and the stop that frees it. A
merge touches a library that every server shares, so the agent cannot tell
which stop would free which folder, and a queue for it would hide a change
that no page shows. It refuses, names the cause, and the admin stops the
server and tries again.<br>The merge is all or nothing. Every planned rename
is written to a journal before the first one runs. A refused rename puts the
earlier ones back, and a crash is undone, or the clean up finished, when the
agent starts. A path that both versions hold refuses the whole merge before
anything moves, a file is never overwritten.
