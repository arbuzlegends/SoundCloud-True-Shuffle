[English](README.md) | [Русский](README.ru.md)

# SoundCloud True Shuffle

SoundCloud's native shuffle only touches the tracks currently buffered in memory.  
This script fixes that at the source.

Zero custom UI. Zero floating players. Zero extra buttons.  
Just SoundCloud's own interface — backed by a real, uniform **Fisher–Yates** shuffle over your **entire** Likes library or Playlist.

---

## What It Changes

- **Native Everything** — Hooks directly into SoundCloud's internal `PlayManager`, `QueueItem`, and `Sound` runtime. Your standard **Shuffle** button (`Shift+S`), **Next up** drawer (`Q`), **Play/Pause**, **Next**, **Previous**, and **Repeat** work natively.
- **Full Collection Indexing** — Paginates through all available tracks via SoundCloud API v2 (`track_likes`, full playlist resolution, and `/tracks?ids=` batching for large sets), rather than shuffling only what is rendered in the DOM.
- **Mathematically Uniform Cycles** — True **Fisher–Yates** permutation across all playable tracks. Deduplicated across API page boundaries, dead/blocked tracks filtered out, no repeats before a full cycle completes.
- **Repeat-Aware Cycle Rotation**
  - `Repeat Off` — plays the full shuffled cycle once and stops cleanly without station hijacking.
  - `Repeat One` — repeats the current track.
  - `Repeat All` — generates a fresh Fisher–Yates permutation at the end of every cycle.
- **Zero External Footprint** — Talks strictly to SoundCloud (`soundcloud.com`, `api-v2.soundcloud.com`, `a-v2.sndcdn.com`). No third-party servers, no telemetry, no leaked tokens.

---

## Installation (Tampermonkey)

### 1. Install Tampermonkey
- [Chrome / Edge / Brave](https://www.tampermonkey.net/)
- [Firefox](https://addons.mozilla.org/en-US/firefox/addon/tampermonkey/)

> **Chrome / Chromium note:** Open `chrome://extensions` → **Tampermonkey → Details** and enable **Developer mode** / **Allow User Scripts**.

### 2. Add the Script

**From GitHub (1-click):**
Open [`SC Trueshuffle.user.js`](SC%20Trueshuffle.user.js) → click **Raw** → **Install**.

**Manual:**
1. Open **Tampermonkey Dashboard** → **Create a new script**.
2. Clear the template and paste the contents of [`SC Trueshuffle.user.js`](SC%20Trueshuffle.user.js).
3. Save with `Ctrl+S` and reload `https://soundcloud.com/`.

---

## Usage

1. Open **Likes** (`/you/likes` or `/{user}/likes`) or any **Playlist** (`/{user}/sets/{playlist}`).
2. Hit SoundCloud's standard **Shuffle** button (or `Shift+S`).
3. Open **Next up** (`Q`) — your entire collection is already there, uniformly shuffled.

---

## Architecture

- Discovers SoundCloud's internal `PlayManager`, `QueueItem`, and `Sound` models directly from `webpackJsonp` via structural duck-typing — immune to chunk/module ID shifts across builds.
- Preserves original collection indices on every `QueueItem` so toggling Shuffle off restores the exact original order without interrupting playback.
- Replaces SoundCloud's partial stream reader with an ended source sentinel and suppresses autoplay fallback so the queue stays strictly yours.

---

## Verify Locally

```bash
npm test
```

Runs syntax checks and a full VM integration suite against SoundCloud's `PlayManager` queue lifecycle.

---

[MIT](LICENSE)
