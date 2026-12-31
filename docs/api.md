# Local HTTP and WebSocket API

When **Local Server & Widget** is enabled in Preferences, Spotilocal starts an HTTP and WebSocket server bound to `127.0.0.1` on the configured port (default `24872`).

For JavaScript and TypeScript apps, use [`@spotilocal/client`](../packages/client/README.md). To inspect live payloads and test commands in your browser, open `http://127.0.0.1:24872/debug/`.

## Endpoints

| Endpoint       | Protocol  | Opt-in toggle          | Purpose                                                        |
| -------------- | --------- | ---------------------- | -------------------------------------------------------------- |
| `/health`      | HTTP GET  | Local server           | Server status, version, login state, and enabled capabilities. |
| `/api/state`   | HTTP GET  | Local server           | One-shot `SpotilocalState` JSON snapshot (`schemaVersion: 3`). |
| `/`            | WebSocket | Local server           | Read-only live stream of `state` and `patch` messages.         |
| `/api/command` | HTTP POST | Allow playback control | Playback transport, device transfer, and queue edits.          |
| `/api/search`  | HTTP GET  | Allow catalog search   | Track catalog search.                                          |
| `/api/lookup`  | HTTP GET  | Allow catalog search or extra metadata | Track lookup by URI with optional extended metadata.           |
| `/web-widget/` | HTTP GET  | Local server           | Built-in OBS Studio browser source widget.                     |
| `/debug/`      | HTTP GET  | Local server           | Built-in API playground and live state inspector.              |

## `GET /health`

Returns server status, host wall-clock time (`serverTime`, Unix epoch ms in the same clock domain as `state.lastUpdatedAt`), and which opt-in features are enabled in Preferences.

```json
{
  "ok": true,
  "version": "1.0.0-beta.6",
  "schemaVersion": 3,
  "serverTime": 1766304000000,
  "isLoggedIn": true,
  "isPlaying": true,
  "capabilities": {
    "extraMetadata": false,
    "passiveLyrics": true,
    "playbackControl": false,
    "search": false,
    "lookup": false
  }
}
```

Consumers or relays running on another host can sample `GET /health` (`Cache-Control: no-store`) to measure clock skew against Spotilocal's host clock (e.g. minimum-RTT midpoint across a few probes) and pass the host-aligned timestamp as `now` into `getPositionMs(state, now)` or `getPlaybackFrame(state, now)`.

## `GET /api/state` and WebSocket `/`

Both endpoints provide `SpotilocalState` (`schemaVersion: 3`) and accept the same query parameters.

### Query parameters

| Param          | Values                                | Default  | Behavior                                                                                   |
| -------------- | ------------------------------------- | -------- | ------------------------------------------------------------------------------------------ |
| `queue`        | `0..20` or `true` (`5`)               | `0`      | Number of upcoming items in `state.queue`.                                                 |
| `previous`     | `0..20` or `true` (`5`)               | `0`      | Number of session-recent items in `state.previous` (alias `history`).                      |
| `transitions`  | `true` or `false`                     | `true`   | Include Mix/Crossfade `transition` and `queue[i].transitionIn`.                            |
| `curves`       | `true` or `false`                     | `false`  | Include Spotify Mix `curves` and `effects` polylines on `transition`.                      |
| `devices`      | `true` or `false`                     | `false`  | Include `state.devices` (requires **Allow playback control**; returns `[]` when disabled). |
| `meta`         | `all`, `true`, or `field[:scope],...` | Omitted  | Opt into `state.meta`. See [Extended Metadata Reference](metadata.md).                     |
| `waveformBins` | `1..4096`                             | Unbinned | Max-pool `waveform` and `vocals` on the server.                                            |
| `patches`      | `false` (WebSocket only)              | `true`   | Disable `patch` diffs and send full `state` snapshots on every change.                     |

### Sample `SpotilocalState`

Response from `GET /api/state?devices=true` (when `?devices=true` is omitted, `devices` is absent):

```json
{
  "schemaVersion": 3,
  "isPlaying": true,
  "isTransitionPreview": false,
  "shuffleMode": "off",
  "repeatMode": "context",
  "restrictions": {
    "disallowSeeking": false,
    "disallowTogglingShuffle": false,
    "disallowSmartShuffle": false,
    "disallowTogglingRepeatContext": false,
    "disallowTogglingRepeatTrack": false,
    "disallowAddToQueue": false,
    "disallowSetQueue": false
  },
  "positionMs": 42180,
  "durationMs": 218400,
  "playbackSpeed": 1,
  "lastUpdatedAt": 1766304000000,
  "context": {
    "type": "playlist",
    "uri": "spotify:playlist:4d5e6f7g8h9i0j1k2l3m4n",
    "name": "Late Night Synth Mix",
    "isAutoplay": false
  },
  "device": {
    "name": "Studio Speakers",
    "type": "speaker",
    "volume": 0.65,
    "supportsVolume": true,
    "isRestricted": false
  },
  "devices": [
    {
      "id": "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0",
      "name": "Studio Speakers",
      "type": "speaker",
      "volume": 0.65,
      "supportsVolume": true,
      "isActive": true,
      "isRestricted": false
    }
  ],
  "current": {
    "type": "track",
    "uri": "spotify:track:1a2b3c4d5e6f7g8h9i0j1k",
    "name": "Midnight Signal",
    "durationMs": 218400,
    "isLocal": false,
    "isExplicit": false,
    "canvas": "https://canvaz.scdn.co/upload/artist/3c4d5e6f7g8h9i0j1k2l3m/video/example.mp4",
    "images": null,
    "album": {
      "uri": "spotify:album:2b3c4d5e6f7g8h9i0j1k2l",
      "name": "Neon Horizons",
      "images": {
        "small": "https://i.scdn.co/image/ab67616d00004851example0000000000000000",
        "medium": "https://i.scdn.co/image/ab67616d00001e02example0000000000000000",
        "large": "https://i.scdn.co/image/ab67616d0000b273example0000000000000000"
      }
    },
    "artists": [
      {
        "uri": "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m",
        "name": "Nova Pulse"
      }
    ],
    "uid": "u9f8e7d6c5b4",
    "source": "context",
    "playbackId": "p1a2b3c4d5e6"
  },
  "transition": null,
  "queue": [],
  "previous": []
}
```

### Top-level state fields

| Field                 | Type                            | Description                                                                                                                               |
| --------------------- | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`       | `3`                             | Protocol schema version.                                                                                                                  |
| `isPlaying`           | `boolean`                       | `true` while audio is advancing.                                                                                                          |
| `isTransitionPreview` | `boolean`                       | `true` while previewing a transition in Spotify's Mix Editor.                                                                             |
| `shuffleMode`         | `'off' \| 'on' \| 'smart'`      | Current shuffle mode.                                                                                                                     |
| `repeatMode`          | `'off' \| 'track' \| 'context'`  | Current repeat mode.                                                                                                                      |
| `restrictions`        | `SpotilocalPlaybackRestrictions` | Realtime Spotify Connect command restrictions (1:1 with `POST /api/command` `409 command_restricted` checks).                             |
| `positionMs`          | `number`                         | Playback position in ms as of `lastUpdatedAt`.                                                                                            |
| `durationMs`          | `number`                         | Current item duration in ms (`0` if unknown; may be cropped during Mix/Crossfade).                                                        |
| `playbackSpeed`       | `number`                         | Playback rate (`0` when paused).                                                                                                          |
| `lastUpdatedAt`       | `number \| null`                 | Clock-drift-adjusted epoch timestamp (ms) for extrapolating live position.                                                                |
| `context`             | `SpotilocalContext \| null`      | Active playlist, album, artist, show, audiobook, or collection (`{ type, uri, name, isAutoplay }`).                                       |
| `device`              | `SpotilocalDevice \| null`       | Active Spotify Connect device (`name`, `type`, `volume` in `0..1`, `supportsVolume`, `isRestricted`), or `null` when idle.                |
| `devices`             | `SpotilocalConnectDevice[]`     | Opt-in (`?devices=true`). Online Connect devices (excludes Spotilocal's background player); populated even when idle.                     |
| `current`             | `SpotilocalCurrent \| null`     | Active item (`'track'`, `'episode'`, `'chapter'`, `'ad'`, or `'unknown'`). Track `images` is track-only art.                              |
| `transition`          | `SpotilocalTransition \| null`  | Upcoming or active Mix/Crossfade transition with deck timings, handoff ms, and optional `curves`/`effects`.                               |
| `queue`               | `SpotilocalQueueItem[]`         | Up to 20 upcoming items (`?queue=N`), each with `uid`, `source`, and optional `transitionIn`.                                             |
| `previous`            | `SpotilocalHistoryItem[]`       | Up to 20 session-recent items (`?previous=N`), most-recent-first, with `playedAt` and `playbackId`.                                       |
| `meta`                | `SpotilocalMeta`                | Opt-in (`?meta=...`). Four URI-keyed buckets (`tracks`, `albums`, `artists`, `contexts`). See [Extended Metadata Reference](metadata.md). |

Track `images` is usually `null`; fall back to `album.images` (or call `getArtworkUrl(item)` in `@spotilocal/client`).

When `?curves=true` is enabled on Spotify Mix transitions, `transition.curves` channel values use two different unity scales: `volume` unity (full gain) is **`1.0`** (`0` = silent), whereas `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, and `noise` flat 0 dB / neutral unity is **`0.5`** (`0` = full cut / low-pass sweep, `1` = boost / high-pass sweep). Real Spotify Mix curves also frequently contain exact or near-vertical step jumps (for example `0 -> 1` at `x = 0.0001` or an abrupt bass-swap near `x ≈ 0.498`).

### Playback restrictions (`state.restrictions`)

Each boolean in `state.restrictions` reflects Spotify Connect's current cluster state and matches the server-side `409 command_restricted` checks in `POST /api/command`:

| Flag                            | Blocked commands when `true`                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `disallowSeeking`               | `seek`                                                                                      |
| `disallowTogglingShuffle`       | `set_shuffle`                                                                               |
| `disallowSmartShuffle`          | `set_shuffle` with `mode: 'smart'`                                                          |
| `disallowTogglingRepeatContext` | `set_repeat` with `mode: 'context'`                                                         |
| `disallowTogglingRepeatTrack`   | `set_repeat` with `mode: 'track'`                                                           |
| `disallowAddToQueue`            | `queue_add` (default / `position: 'end'`)                                                   |
| `disallowSetQueue`              | `queue_move`, `queue_remove`, `queue_clear`, and positioned `queue_add` (`front`/`beforeUid`/`afterUid`) |

When `state.device.isRestricted` is `true`, playback control commands targeting that active device also return `409 command_restricted`. In `@spotilocal/client`, use `getPlaybackCapabilities(state)` for a precomputed capability summary (`control`, `seek`, `volume`, `shuffle`, `repeat`, `queue`) combining `state.device` and `state.restrictions`.

### WebSocket wire protocol

The WebSocket stream is read-only. On connect, Spotilocal sends a full snapshot:

```json
{ "command": "state", "value": { "schemaVersion": 3, "...": "..." } }
```

Subsequent updates send shallow top-level diffs:

```json
{
  "command": "patch",
  "value": {
    "isPlaying": false,
    "positionMs": 51200,
    "playbackSpeed": 0,
    "lastUpdatedAt": 1766304009020
  }
}
```

When `?meta=` is active, metadata changes arrive inside `value.metaPatch` with updated entries under `tracks`, `albums`, `artists`, and `contexts`, plus deleted keys under `remove`.

The server allows up to 64 concurrent WebSocket clients, runs a 30-second ping/pong heartbeat, and disconnects slow consumers whose send buffer exceeds 1 MiB (4 MiB when timelines are enabled).

## `POST /api/command`

Requires **Allow playback control** in Preferences and `Content-Type: application/json` (16 KB max body). Returns HTTP `200` with `{ "ok": true }` (or `{ "ok": true, "uid": string | null }` for `queue_add`).

All command payloads require canonical `spotify:...` URIs. In `@spotilocal/client`, normalize `open.spotify.com` links explicitly with `toSpotifyUri()` before calling `play` or `queue.add`.

```bash
curl -X POST http://127.0.0.1:24872/api/command \
  -H 'Content-Type: application/json' \
  -d '{"command":"set_volume","volume":0.5}'
```

### Transport commands

| Command       | Payload fields                                         | Notes                                                                                                                  |
| ------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `play`        | `uri`, optional `contextUri`, `positionMs`, `deviceId` | Plays a track, episode, chapter, album, playlist, artist, show, audiobook, station, genre, or collection URI.          |
| `resume`      | optional `deviceId`                                    | Resumes playback. Transfers and resumes if `deviceId` is inactive.                                                     |
| `pause`       | none                                                   | Pauses playback on the active device.                                                                                  |
| `toggle_play` | optional `deviceId`                                    | Toggles play/pause on the active device, or transfers and resumes if `deviceId` is an inactive device.                 |
| `skip_next`   | none                                                   | Skips to the next track.                                                                                               |
| `skip_prev`   | optional `allowSeeking` (`boolean`)                    | Default `true` restarts if past ~3s. Pass `false` to skip back directly (some third-party Connect speakers ignore it). |
| `skip_to`     | `uid`                                                  | Jumps directly to an upcoming item in `state.queue` without replacing the context.                                     |
| `seek`        | `positionMs` (`>= 0`)                                  | Seeks to a position in the current item.                                                                               |
| `set_volume`  | `volume` (`0..1`), optional `deviceId`                 | Sets normalized volume. Passing an inactive `deviceId` changes its volume without transferring playback.               |
| `set_shuffle` | `mode` (`'off' \| 'on' \| 'smart'`)                    | Sets shuffle mode.                                                                                                     |
| `set_repeat`  | `mode` (`'off' \| 'context' \| 'track'`)               | Sets repeat mode.                                                                                                      |

For `play`: when `contextUri` is set, `uri` must be a single track, episode, or chapter. Starting playback replaces the active context while keeping user-queued items.

### Device commands

| Command    | Payload fields                          | Notes                                                                                                                                   |
| ---------- | --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `transfer` | `deviceId`, optional `play` (`boolean`) | Moves playback to a device `id` from `state.devices`. `play: true` resumes, `false` pauses, omitted preserves current play/pause state. |

Spotilocal excludes its background Web Player from `state.devices`. Explicit `hobs_*` `deviceId` values return `400 invalid_request`, and playback commands targeting the background player return `409 command_restricted` (pausing or transferring away to another device still works).

### Queue commands

| Command        | Payload fields                                                                                       | Notes                                                                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue_add`    | `uri`, optional one of `position` (`'front' \| 'end'`), `beforeUid`, `afterUid`, optional `waitForUid` | Adds a track, episode, or chapter URI to the user queue (defaults to `'end'`). `beforeUid` and `afterUid` must reference user-queued items (`source: 'queue'`). Returns `{ "ok": true, "uid": string \| null }`. |
| `queue_move`   | `uid`, one of `position` (`'front' \| 'end'`), `beforeUid`, `afterUid`                               | Moves a user-queued item (`source: 'queue'`) within the user queue.                                                                                                    |
| `queue_remove` | `uid`                                                                                                | Removes an upcoming item in `state.queue` by its `uid`.                                                                                                                |
| `queue_clear`  | none                                                                                                 | Clears all user-queued items (`source: 'queue'`) while leaving context tracks intact.                                                                                  |

By default (`waitForUid: true`), `queue_add` waits up to 10 seconds for Spotify Connect to publish the newly added item's queue `uid` and returns `{ "ok": true, "uid": "q..." }`. Pass `waitForUid: false` to skip waiting and return `{ "ok": true, "uid": null }` immediately after Spotify accepts the add.

Once Spotify returns `200 OK` for `queue_add`, Spotilocal never fails the request if confirmation does not arrive — it resolves with `uid: null`. This can occur when:

- **Visible queue window cap**: Spotify Connect caps how many upcoming tracks it publishes in its rolling visible queue window (for example, Spotify Desktop caps `next_tracks` at ~80 items). Tracks appended past that window are still queued by Spotify and will play in order, but no `uid` is visible until earlier items finish or are removed.
- **Transient sync interruption**: Spotify's live WebSocket state is briefly disconnected or delayed past the 10-second confirmation window.

## `GET /api/search`

Requires **Allow catalog search** in Preferences. Searches Spotify's track catalog and caches results in memory for 60 seconds.

| Param    | Values       | Default  | Notes                       |
| -------- | ------------ | -------- | --------------------------- |
| `q`      | 1..200 chars | Required | Search query string.        |
| `limit`  | `1..50`      | `10`     | Number of tracks to return. |
| `offset` | `0..1000`    | `0`      | Pagination offset.          |

Sample response for `GET /api/search?q=Midnight+Signal&limit=1`:

```json
{
  "query": "Midnight Signal",
  "offset": 0,
  "limit": 1,
  "total": 42,
  "hasMore": true,
  "items": [
    {
      "type": "track",
      "uri": "spotify:track:1a2b3c4d5e6f7g8h9i0j1k",
      "name": "Midnight Signal",
      "durationMs": 218400,
      "isLocal": false,
      "isExplicit": false,
      "canvas": null,
      "images": null,
      "album": {
        "uri": "spotify:album:2b3c4d5e6f7g8h9i0j1k2l",
        "name": "Neon Horizons",
        "images": {
          "small": "https://i.scdn.co/image/ab67616d00004851example0000000000000000",
          "medium": "https://i.scdn.co/image/ab67616d00001e02example0000000000000000",
          "large": "https://i.scdn.co/image/ab67616d0000b273example0000000000000000"
        }
      },
      "artists": [
        {
          "uri": "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m",
          "name": "Nova Pulse"
        }
      ],
      "isPlayable": true
    }
  ]
}
```

## `GET /api/lookup`

Enabled whenever **Allow catalog search** or **Allow fetching extra metadata** is turned on in Preferences (`health.capabilities.lookup`). Looks up a single Spotify track by canonical URI and returns the same `SpotilocalSearchTrack` shape as `/api/search` (including `isPlayable` and `isExplicit`), with optional extended metadata.

| Param          | Values                       | Default  | Notes                                                                                                                          |
| -------------- | ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `uri`          | `spotify:track:<id>`         | Required | Canonical Spotify track URI (strictly tracks).                                                                                 |
| `meta`         | `all`, `true`, or `field,...` | Omitted  | Optional extended metadata fields (all fields except `context`; scopes are not accepted). Requires **Allow fetching extra metadata**. |
| `waveformBins` | `1..4096`                    | Unbinned | Max-pool `waveform` and `vocals` on the server when included in `meta`.                                                        |

Sample response for `GET /api/lookup?uri=spotify:track:1a2b3c4d5e6f7g8h9i0j1k&meta=catalog,artist`:

```json
{
  "item": {
    "type": "track",
    "uri": "spotify:track:1a2b3c4d5e6f7g8h9i0j1k",
    "name": "Midnight Signal",
    "durationMs": 218400,
    "isLocal": false,
    "isExplicit": false,
    "canvas": null,
    "images": null,
    "album": {
      "uri": "spotify:album:2b3c4d5e6f7g8h9i0j1k2l",
      "name": "Neon Horizons",
      "images": {
        "small": "https://i.scdn.co/image/ab67616d00004851example0000000000000000",
        "medium": "https://i.scdn.co/image/ab67616d00001e02example0000000000000000",
        "large": "https://i.scdn.co/image/ab67616d0000b273example0000000000000000"
      }
    },
    "artists": [
      {
        "uri": "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m",
        "name": "Nova Pulse"
      }
    ],
    "isPlayable": true
  },
  "meta": {
    "tracks": {
      "spotify:track:1a2b3c4d5e6f7g8h9i0j1k": {
        "catalog": {
          "isrc": "USNPL2400182",
          "label": "Starlight Audio",
          "releaseDate": "2024-09-20",
          "releaseDatePrecision": "day",
          "popularity": 72,
          "discNumber": 1,
          "trackNumber": 4,
          "durationMs": 218400,
          "languages": ["en"],
          "canonicalUri": "spotify:track:1a2b3c4d5e6f7g8h9i0j1k",
          "originalTitle": "Midnight Signal",
          "versionTitle": null
        }
      }
    },
    "albums": {},
    "artists": {
      "spotify:artist:3c4d5e6f7g8h9i0j1k2l3m": {
        "name": "Nova Pulse",
        "description": "Electronic producer based in Bristol.",
        "images": null,
        "banner": null,
        "colors": null,
        "followers": 284500,
        "monthlyListeners": 1420800,
        "isVerified": true,
        "aiPersona": null
      }
    },
    "contexts": {}
  }
}
```

When `meta` is omitted, the response contains only `{ "item": ... }`. Unknown or removed track URIs return `404 not_found`. In `@spotilocal/client`, normalize share links with `toSpotifyUri()`, validate lookup URIs with `canLookupSpotifyUri()`, and inspect all resolved artists with `getArtistsMeta(result)`.

## Security, origins, and rate limits

All endpoints bind to `127.0.0.1` and reject non-loopback `Host` headers.

| Endpoints                                              | Allowed callers                                                                                                                          | Blocked callers                                                                                |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `/health`, `/api/state`, WebSocket `/`                 | Non-browser clients, `http(s)://localhost`, `127.0.0.1`, `[::1]`, `file://` (`Origin: null`), OBS Local file (`http://absolute`).        | Remote browser websites.                                                                       |
| `POST /api/command`, `GET /api/search`, `GET /api/lookup` | Non-browser clients (Node, Python, curl, Streamer.bot), `http(s)://localhost`, `127.0.0.1`, `[::1]`, OBS Local file (`http://absolute`). | `Origin: null` (`file://`, sandboxed iframes), `Sec-Fetch-Site: cross-site`, and remote sites. |

Blocked callers on `/api/command`, `/api/search`, and `/api/lookup` receive `403 forbidden_origin`. Debounce continuous volume or seek drags (100 to 200 ms) or commit on pointer release to avoid `429 rate_limited`.

## Error responses

Failed `/api/command`, `/api/search`, and `/api/lookup` requests return a JSON error body:

```json
{
  "ok": false,
  "error": {
    "code": "rate_limited",
    "message": "Spotify rate limit is active",
    "retryAfterMs": 10000
  }
}
```

`429` responses also set the `Retry-After` HTTP header (in seconds). Upstream failures include `upstreamStatus` when available.

| Code                     | HTTP status | Cause                                                                                                          |
| ------------------------ | ----------- | -------------------------------------------------------------------------------------------------------------- |
| `invalid_request`        | `400`       | Malformed JSON, unknown command, invalid URI/UID, explicit `hobs_*` `deviceId`, or out-of-range params.        |
| `forbidden_origin`       | `403`       | Blocked browser `Origin` or cross-site request on `/api/command`, `/api/search`, or `/api/lookup`.                      |
| `feature_disabled`       | `403`       | Required Preferences toggle (**Allow playback control**, **Allow catalog search**, or **Allow fetching extra metadata**) is off. |
| `not_found`              | `404`       | Track URI was not found on Spotify (`GET /api/lookup`).                                                                 |
| `queue_item_not_found`   | `404`       | Queue `uid` was not found in the current upcoming queue.                                                                |
| `method_not_allowed`     | `405`       | Wrong HTTP verb (use `POST /api/command`, `GET /api/search`, and `GET /api/lookup`).                                    |
| `no_active_device`       | `409`       | No active Spotify Connect device, or the target `deviceId` is offline.                                         |
| `volume_unsupported`     | `409`       | Target device uses fixed hardware volume (such as iOS or AirPlay).                                             |
| `command_restricted`     | `409`       | Spotify disallowed the command in the current state, or target is restricted / Spotilocal's background player. |
| `payload_too_large`      | `413`       | `/api/command` body exceeded 16 KB.                                                                            |
| `unsupported_media_type` | `415`       | Missing `Content-Type: application/json` or unsupported encoding on `/api/command`.                            |
| `rate_limited`           | `429`       | Local concurrency cap or Spotify upstream rate limit hit (check `retryAfterMs`).                               |
| `upstream_auth_error`    | `502`       | Spotify rejected the session token or authorization.                                                           |
| `search_unavailable`     | `502`       | Spotify rejected the persisted search query hash.                                                              |
| `upstream_error`         | `502`       | Unexpected response or network failure talking to Spotify.                                                     |
| `not_logged_in`          | `503`       | Spotilocal is not signed into Spotify.                                                                         |
| `session_not_ready`      | `503`       | Spotify session token, queue state, or Connect state is not ready yet.                                         |
| `upstream_timeout`       | `504`       | Upstream Spotify request timed out (10 seconds).                                                               |

## Related docs

- [`@spotilocal/client`](../packages/client/README.md): official TypeScript client, helpers, and playback/search methods.
- [Extended Metadata Reference](metadata.md): sample payloads and field descriptions for all 14 `?meta=` fields.
- [Waveforms Guide](waveforms.md): SVG scrubbers, 60fps Canvas waveforms, and performance tips.
- [Examples](../examples/README.md): runnable OBS HTML overlays, React component, Node.js daemon, and Mix dual-deck script.
