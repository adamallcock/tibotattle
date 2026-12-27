---
title: TiboTattle public-site local preview
date: 2026-08-17
type: runbook
status: maintained
---

# TiboTattle public-site local preview

Use this command to visually review checked-out public-site changes without
hand-serving `apps/web/public/community.html`. It first runs the reviewed
public release-site generator into a temporary directory and serves that
generated output on loopback. The temporary directory is removed when the
preview stops.

## Start a preview

From the repository root, use the offline preview for the current site.

```sh
npm run product:release-site:preview -- --offline
```

Open `/docs` and `/privacy` on the printed loopback origin to check the
guidance and links. Offline mode generates the source pages without a
published installer. Use the Electron release-site tests below for the
extra localized copy and links added during release preparation.

The command prints a `http://127.0.0.1:<port>/` URL. Open that URL in a
browser, then press `Ctrl+C` in the terminal to stop the server and remove its
temporary output. Port `0` is the default, so parallel previews do not collide.
Choose a stable port only when it is useful for a browser tool or another local
workflow:

```sh
npm run product:release-site:preview -- --offline --port 4175
```

Offline mode makes no upstream request. It leaves the download action and
community data unavailable so local review never invents a release or a sample.

## Preview a compatible published homepage

Without `--offline`, the preview requires the older Mac installer metadata
in the upstream HTML. The multi-platform Electron homepage does not provide
that format. The command stops with
`Published homepage is missing usage-monitor-installer-url metadata` before
it starts the server. Use the offline command above to review local changes.

On a compatible origin the preview makes two kinds of read-only request.

1. `GET /` to read the **already published** installer and link metadata, so
   the proposed page can display the matching download card.
2. `GET /api/v1/community/daily?from=…&to=…` when the page asks for the
   released aggregate community series.

The proxy accepts only that exact aggregate `GET`, only canonical `from` and
`to` day parameters, and only from the configured public HTTPS origin. It does
not forward browser cookies, authorization, request headers, local dashboard
data, or any `/api/local/` request. Every local response is `no-store` and
labels its mode with the `X-TiboTattle-Preview` response header.

## Preview another reviewed public origin

The optional upstream override requires the same installer metadata. Use a
reviewed public HTTPS origin without a local host, port, path, query or credentials.

```sh
npm run product:release-site:preview -- \
  --upstream https://reviewed-public-origin.example
```

Use it only for a reviewed, intentionally public origin. It is not a way to
serve a development Worker or a private endpoint; those should use their own
purpose-built tests.

## What this proves—and what it does not

A successful preview shows that the checked-out source passes the local
generator. Inspect the page in a browser to verify layout and interactions.

It does **not** prove that a candidate DMG is signed, notarized, available at
the shown URL, or matches its displayed digest; it does not deploy or upload
anything; and it does not prove the live website has the checked-out source.
Those remain separate release and deployed-site checks. Treat the remote
metadata and aggregate response as display inputs for visual review only.

## Troubleshooting and maintenance checks

- If a compatible origin reports missing or invalid metadata, check the
  published homepage separately. Never substitute installer values by hand.
- If the aggregate chart says the preview upstream is unavailable, the layout
  is still generated correctly; the proxy intentionally returns a bounded
  error instead of falling back to mock data.
- If a selected fixed port is in use, omit `--port` or choose another port.
- Verify the preview contract after changing its server, generator integration,
  or metadata parsing:

  ```sh
  node --test test/public-release-site-preview.test.js
  npm run product:release-site:test
  ```

The test fixture uses no live network data. It verifies source generation,
metadata validation, loopback-only asset serving, the narrowly scoped aggregate
proxy, offline behavior, and cleanup of the temporary output.
