# Testing

## Running the suite

```
npm test
```

This runs `node --test` against `test/`.

## What it covers

Login, access checks, uploads, proxying, the admin pages, the mod
library, restarts, the update path and the release scripts.<br>Dummy
in-process HTTP servers stand in for the mission-agent.<br>The suite
needs `node` on the path. It builds its own stand-in webgui bundle and
signing keys, so a fresh clone runs it. A test that needs 7-Zip, or the
maintainer's real signing key, is skipped where that is missing.

## What it does not cover

- a real DCS server
- a real Windows host running `agent.exe`
- a real reverse-proxy hop

A real deployment is the only way to check those.<br>See
[Installation](Installation.md).
