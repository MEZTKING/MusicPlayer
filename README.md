# Music Player

A local-first music player that runs entirely in your browser. Import audio from
your device, keep the library between visits, and play it back with a play queue,
shuffle/repeat, cover art, a spectrum visualizer and a fixed 3-second crossfade —
all dressed in the **Record Shop Sleeve** look (see `design/DESIGN.md`): warm
paper tones, one vermilion accent, Fraunces display type and a vinyl disc peeking
out of the sleeve behind the cover art.

There is **no build step, no backend, no account and no network traffic**: just
static files (`index.html`, `design/tokens.css`, `css/styles.css`,
`js/player-core.js`, `js/app.js`), two classic scripts and the self-hosted
typefaces in `fonts/`. Your audio never leaves the machine.

---

## How to run

Any of these works — nothing needs to be installed:

```sh
# 1. Simplest: open the file directly
open index.html            # macOS
xdg-open index.html        # Linux
start index.html           # Windows

# 2. Or serve the folder (recommended, any static server will do)
python3 -m http.server 8000
#    then open http://localhost:8000/
```

Notes:

- Browsers only persist site data per **origin**. `file://…/index.html` and
  `http://localhost:8000/` are different origins, so each keeps its own library
  and settings. Pick one and stick to it.
- A few browsers restrict IndexedDB (and therefore the saved library) on
  `file://` URLs. If your library is empty after a reload, use the local server.
- JavaScript must be enabled. No autoplay on load: the first track starts when
  you click it.

---

## Install on Windows

The Windows app is the same player in its own window, with the library kept on
the PC between launches. There is no download page: you build the zip on a
computer yourself, or get it directly from the person who built it.

**What you need:** Windows 10 or 11, 64-bit.

### Step 1 — build the zip (once)

On a computer with Node.js 20.6 or later installed (see `engines` in
`package.json`), open a terminal in the project folder and run these three
commands, one after the other:

1. `npm --prefix desktop ci` — installs the Windows packager and Electron. This
   is the step that needs the internet, the first time only.
2. `npm run package:win` — copies the player, builds the app and writes the zip.
3. `npm run verify:win-zip` — checks the zip. Every line it prints should say
   `PASS`; nothing should run `FAIL`.

The zip appears at `release/music-player-1.0.0-windows-x64.zip` (the version
number is the one in `desktop/package.json`; Step 3 printed the exact file name
for you). If you built it on a different computer, copy that file to the Windows
PC with a USB stick or your own shared folder.

> **Only use a zip you built yourself, or one you got directly from the person
> who built it.** A zip from anywhere else could have been changed by someone
> else, and Windows would still open it. If you are not sure where it came from,
> stop.

### Step 2 — unblock the zip

Right-click the zip, choose **Properties**, tick **Unblock** if it is shown, then
click **OK**.

### Step 3 — extract it

Right-click the zip and choose **Extract All…**, then pick a folder such as
Documents and click **Extract**. Don't run the app from inside the zip: it needs
to be extracted first.

### Step 4 — start it

Open the new **MusicPlayer** folder and double-click **MusicPlayer.exe**.

### Step 5 — if Windows stops it

If **Windows protected your PC** appears, and you built the zip yourself or got
it directly from the person who built it, click **More info**, then click
**Run anyway**. If you are not sure where the zip came from, click
**Don't run**.

### Step 6 — make a shortcut (optional)

Right-click **MusicPlayer.exe**, choose **Send to**, then **Desktop (create
shortcut)**. You can also drag the exe onto the taskbar to pin it.

### Keeping and updating your things

- Your library is kept in `%APPDATA%\MusicPlayer`. The app folder and the
  library are separate, so replacing the app folder never loses your music.
- To update, delete the old app folder and extract the newer zip in its place.
  Your library, its order and your settings stay as they were.
- Starting the app a second time brings the window you already have to the
  front; it never opens a second one.
- To uninstall, delete the app folder, and also the `%APPDATA%\MusicPlayer`
  folder if you want the library gone too.
- To make a newer version, run the three commands from Step 1 again.

### If something goes wrong

- **A missing DLL message, or the app closes at once:** it was started from
  inside the zip. Extract the zip first (Step 3), then run the exe from the
  extracted folder.
- **`npm run package:win` stops with "Could not download Electron for
  Windows":** there is no internet, or it dropped. Check the connection and run
  `npm run package:win` again.
- **`npm test` on Windows says "Skipped on Windows" for a few symlink tests:**
  that is expected. Windows only lets some of those files be made when Developer
  Mode is on, so the tests that need one say SKIP instead of failing.

---

## Install on Android

There is no ready-made APK to download: you build it yourself from this folder.
Building the APK needs a computer with Android Studio or the Android SDK
installed. Without one, `npm run verify:android` prints `SKIP` and no APK is
made — that is not an error, it just means this computer cannot build it.

**What you need:**

- JDK 17 and Android Studio (or the Android SDK, with `ANDROID_HOME` set to its
  folder).
- A phone or tablet running Android 8.0 (API 26) or later — the `minSdk` in
  `android/app/build.gradle.kts`.

### Debug build (the quick way)

1. `npm run verify:android` — copies the player into the app, runs the Kotlin
   tests and builds the debug APK. Every line it prints should say `PASS`.
2. The APK is at `android/app/build/outputs/apk/debug/app-debug.apk`.
3. Put it on the phone, either way:
   - plug the phone in with a USB cable, turn on USB debugging and run
     `adb install -r android/app/build/outputs/apk/debug/app-debug.apk`; or
   - copy the file to the phone with a USB cable, tap it in the phone's file
     manager, and allow **Install unknown apps** for that app when Android asks.
4. Open **Music Player** from the app list.

The debug APK is signed with Android's throwaway debug key. It is fine for your
own phone; use the release build below for anything you keep or share.

### Release build (signed, for keeping or sharing)

Everything here runs from the project folder.

1. Make the signing key (once per machine):

   ```sh
   node scripts/make-android-keystore.js
   ```

   It writes `android/keystore/musicplayer-release.jks` (the key) and
   `android/keystore.properties` (the passwords and key alias) and prints both
   paths. Running it again reuses the key. It needs `keytool`, which comes with
   the JDK.

   The signing settings in `android/app/build.gradle.kts` are read from
   `android/keystore.properties`, using exactly these four property names:
   `storeFile`, `storePassword`, `keyAlias`, `keyPassword`.

2. Build the release APK. From the `android/` folder:

   ```sh
   ./gradlew :app:assembleRelease
   ```

   On Windows, use `gradlew.bat :app:assembleRelease` instead.

3. The signed APK is at `android/app/build/outputs/apk/release/app-release.apk`.
   Install it the same way as the debug APK (step 3 above).

> **Keep the key and its passwords safe and backed up** —
> `android/keystore/musicplayer-release.jks` and `android/keystore.properties`.
> Both are gitignored on purpose: never commit them, never put them in a zip and
> never send them to anyone. Without them, no future update will install over
> the app you have on your phone, and you would have to uninstall it first — and
> uninstalling deletes your library.

### Keeping and updating your things

- Your library is kept in the app's own private storage on the phone. An update
  keeps it only when the new APK is signed with the same key.
- Uninstalling the app, or clearing its storage in Android settings, deletes the
  library.
- **Add files** opens the phone's own file picker. You can pick several files
  at once.
- Links to other websites open in your normal browser, never inside the app.

### If something goes wrong

- **"App not installed":** the update was signed with a different key from the
  app already on the phone. Uninstall the old app first (this deletes its
  library), then install the new APK.
- **`npm run verify:android` prints `SKIP`:** no Android SDK was found on this
  computer. Install Android Studio, or set `ANDROID_HOME` to your SDK folder,
  then run it again.

---

## Features

**Import**
- `Add files` and `Add folder` pickers, plus drag & drop anywhere on the page.
- Supported extensions: `.mp3 .m4a .m4b .mp4 .aac .wav .wave .ogg .oga .opus
  .flac .weba` (plus anything the browser reports as `audio/*`). Exactly which
  of these actually decodes depends on the browser's own codecs.
- Title/artist are read from the file name (`01 - Artist - Title.mp3` →
  *Artist* / *Title*); there is no full tag parser in v1.
- Durations are probed in the background (metadata only — tracks are never
  decoded); rows show `--:--` until a length is known, and a file that cannot be
  read simply keeps `--:--`.

**Playlist**
- Scrollable list with the index, title, artist and duration; unknown durations
  stay `--:--`.
- Click a row to play it; click the playing row again to resume it.
- `+` on a row queues it as *play next* (without changing what is playing),
  `×` removes it (stopping playback if it was the current track).
- Drag a row onto another to reorder; the new order is saved.
- `Search` filters the visible rows by title, artist or file name (visual only —
  the library and playback order are untouched).
- Sortable column headers: `Title`, `Artist`, `Duration`. Each click cycles
  **ascending → descending → off** (off restores the manual order). The resulting
  order is persisted through each track's `order` value.
- `Compact` toggles a denser row layout (session-only, not persisted).
- `.m3u` export writes `#EXTM3U` + one `#EXTINF` per track plus the original
  file name; `.m3u` import matches those file names against your library
  case-insensitively and **replaces** the playlist with the matched tracks in
  file order, reporting any names it could not find. Because it is a replace and
  not a merge, a playlist that matches nothing empties the playlist (your files
  are untouched and can be re-imported); an `.m3u` with no entries changes
  nothing.

**Playback**
- Fixed bottom player bar: cover art, title/artist, previous / play-pause /
  next / shuffle / repeat, seek slider with elapsed/total times, volume, mute,
  status line, and the visualizer.
- Live seek scrubbing (the thumb is not fought by `timeupdate` while dragging).
- Volume `0–1` in `0.01` steps; raising the volume clears mute.
- Shuffle keeps the original order in a permutation, so turning it off returns
  to the plain album order; the order is rebuilt whenever the library changes.
- Repeat cycles **off → all → one**. Repeat-one restarts the same track
  immediately (no fade); manual next/prev are never trapped by repeat-one.
- **Crossfade** is always on and fixed at **3 seconds**: the outgoing and
  incoming tracks are two `<audio>` elements whose volumes ramp in opposite
  directions. It uses element volumes only — no decoding, no buffer sources and
  no re-encoding. Repeat-one restarts the same track immediately, without a fade;
  clicking the row that is already playing just resumes it.
- Media Session integration where the browser supports it: lock-screen/OS
  controls and track metadata (including the cover when one was extracted).
- Failed playback is reported in the status line and marks the row; it never
  silently skips to another track.

**Play queue**
- Every row's `+` button adds it to **Up next**; `Queue` in the player bar opens
  the panel (`Queue (2)` shows how many are waiting).
- `Next` / natural track end plays from Up next first, records the track that
  just finished into **History**, and only then falls back to the playlist order
  (with shuffle/repeat applied).
- `Prev` walks back through History first, then the playlist.
- `Clear queue` empties Up next (History is kept). The queue and history live in
  memory only and start fresh on every visit.

**Storage and data**
- The library is persisted as `Blob`s in IndexedDB, restored on load, and the
  object URLs are recreated per session.
- A storage meter shows the best-effort
  `navigator.storage.estimate()` figure (falling back to the size of the stored
  blobs) to help you stay under the ~1 GB this version targets.
- `Clear site data` removes the library, the settings and the database and
  resets the UI.

---

## Look & feel — "Record Shop Sleeve"

Warm, unhurried and tactile — flipping through a crate in a well-loved record
shop. The design source of truth is `design/DESIGN.md` + `design/tokens.css`,
which `index.html` links **before** `css/styles.css`. Every colour, typeface and
corner radius in the app comes from the tokens file: **warm paper neutrals** with
**one vermilion accent** (the palette table lives in `design/DESIGN.md`),
hairline warm borders and a single 4px radius — never a cool grey, a second
accent hue or a drop shadow.

- Both themes come from that one file: dark mode follows `prefers-color-scheme`
  (there is **no manual toggle**), swapping paper for warm ink while the accent
  hue and all layout stay identical.
- Type is **Fraunces** for display copy (app title, now-playing title, panel
  and queue titles, the empty state, track numbers) and **Instrument Sans** for
  everything else, both vendored as `.woff2` under `fonts/` with their OFL
  licences — **no CDN**, so the app stays fully offline and renders identically
  from `file://`.
- The signature detail: the cover art sits in a paper sleeve with a **vinyl
  disc peeking out from behind it** (a CSS pseudo element with grooves, a
  vermilion label and a spindle hole; it turns while a track plays), and **the
  playing row gets a vermilion left edge with its track number set in italic
  Fraunces**.
- The layout works from phone widths up.

---

## Supported browsers

Current versions of **Chrome, Edge, Firefox and Safari**, on desktop and on
phones/tablets.

| Capability | Needed for | Notes |
| --- | --- | --- |
| IndexedDB, Blob URLs | Library persistence | Falls back to an in-memory library if unavailable or full; playback keeps working |
| `localStorage` | Settings (volume, mute, shuffle, repeat) | Guarded; private modes that refuse writes just do not persist |
| Web Audio (`AnalyserNode`) | Visualizer | Best effort — without it the bars stay flat |
| Media Session | Lock-screen / OS media keys | Optional; skipped where unsupported |
| Canvas 2D | Visualizer drawing | Optional |

Known limitations:

- Decoding (and therefore which files play) follows the browser's own codec
  support. MP3, M4A/AAC and WAV are the safest; FLAC/Ogg/Opus vary by browser.
- Embedded cover art is extracted from **MP3 (ID3v2 `APIC`)** and
  **MP4/M4A (`covr`)** only. FLAC/Ogg art and ID3v2.2 `PIC` are deferred — those
  tracks show the `♪` placeholder.
- On iOS Safari the element `volume` property is read-only, so the volume slider
  and the 3-second crossfade cannot change loudness there; use the hardware
  buttons. Everything else works.
- Playback always starts from a gesture (a click, tap or key press), which is
  what browser autoplay policies require.

---

## Your data stays on this device

Nothing is uploaded and the app makes no network requests at runtime (the
favicon is inline; the design tokens, the CSS, the scripts and the fonts are all
local files).

**What is stored, and where**

| Where | Key / database | Contents |
| --- | --- | --- |
| IndexedDB | `music-player-library`, version 1, store `tracks` | One record per track: `{id, name, title, artist, duration, type, blob, coverBlob, order}` — a copy of the audio file and, when found, its cover image |
| `localStorage` | `music-player-settings.v1` | `{volume, muted, shuffle, repeatMode}` — nothing else |

- Audio is **never** stored in `localStorage`.
- The player keeps its own copies of your files as blobs; your original files are
  never moved, renamed or modified. Deleting the player's data does not delete
  your music.
- Object URLs are created fresh for each session and revoked when they are no
  longer needed.
- **Not** persisted (by design): the play queue, the history, the current track,
  the search text, the active sort column, and the compact density setting.
- Site data is unencrypted and belongs to the origin you opened the page from.
  Anyone using the same browser profile can read it; clear it when you share a
  machine.

**Clearing**

- **`Clear`** removes the tracks from the playlist and from the saved library,
  and revokes their URLs. Your saved settings are kept.
- **`Clear site data`** deletes the `music-player-library` database, removes the
  `music-player-settings.v1` key, revokes every object URL, resets playback and
  the UI, and reports the result in the status line. It is asynchronous and
  never blocks import or playback.
- The same effect can be had from the browser's own "clear site data" /
  "forget this site" UI.
- Private/incognito windows normally discard everything when they close.
- The storage meter is best effort: browsers may report an estimate, may include
  other data of the origin, and may evict stored data under pressure. Keep the
  original files — the library is a convenience copy, not a backup.

---

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| <kbd>Space</kbd> or <kbd>K</kbd> | Play / pause |
| <kbd>→</kbd> or <kbd>L</kbd> | Seek forward 5 seconds |
| <kbd>←</kbd> or <kbd>J</kbd> | Seek back 5 seconds |
| <kbd>↑</kbd> | Volume +5% (unmutes) |
| <kbd>↓</kbd> | Volume −5% |
| <kbd>M</kbd> | Mute / unmute |
| <kbd>S</kbd> | Shuffle on / off |
| <kbd>R</kbd> | Repeat off → all → one |
| <kbd>N</kbd> | Next track |
| <kbd>P</kbd> | Previous track |
| <kbd>Esc</kbd> | Close the play queue panel |

Where the browser supports Media Session, the OS media keys
(play/pause, next, previous) do the same thing.

Shortcuts are ignored while you are typing in the search box or any other form
control, when a modifier key (Ctrl/Cmd/Alt) is held, and for the one-shot actions
when a key auto-repeats — held <kbd>←</kbd>/<kbd>→</kbd>/<kbd>↑</kbd>/<kbd>↓</kbd>
keep seeking or changing the volume.

---

## Testing

The project ships unit and static-contract tests only — no bundler, no test
framework, no dependencies. Requirements: **Node 20 or newer**.

```sh
node --version                     # v20+

# 1. (optional, on demand) regenerate the audio fixtures
node scripts/make-fixtures.js

# 2. run everything
node --test

# ...or name the files explicitly
node --test test/*.test.js

# ...or run one suite
node --test test/player-core.test.js
node --test test/dom-contract.test.js
node --test test/app-contract.test.js
```

> Some Node builds reject `node --test test/` (they interpret `test` as a module
> name). Use `node --test` or `node --test test/*.test.js` instead.

**What the suites cover**

- `test/player-core.test.js` — every pure helper in `js/player-core.js`: time and
  file-name parsing, shuffle/repeat resolution, settings round-trips, key
  mapping, filtering/sorting/reordering, `.m3u` parsing and serialising, queue
  and history helpers, and the ID3v2 `APIC` / MP4 `covr` cover parser (including
  malformed, compressed and unsynchronised tags).
- `test/dom-contract.test.js` — the static shell: all required IDs present exactly
  once, classic (non-module) scripts in the right order, no remote assets, the
  fixed player bar and scrollable playlist, the sort and density controls, and
  every CSS state hook the app toggles. It also pins the design contract: the
  tokens are linked before `css/styles.css` and aliased (not redefined), every
  colour/font/corner referenced by the components resolves to a
  `design/tokens.css` token, no app file names a typeface or writes a hex
  colour, the fonts are vendored `.woff2` (no CDN), the sleeve + vinyl disc and
  the playing-row vermilion edge with its italic serif number are kept, and the
  look's discipline holds (one accent, no shadows, gradients only on the cover
  art, nothing rounding past 4px but the disc). A dedicated **Record Shop Sleeve
  design contract** block re-asserts the pass-level checklist as one gate —
  tokens first, every `@font-face` source local, the vermilion `--accent` in
  both themes with `--accent-soft`/`--danger`/`--player-height` still named,
  the signature rules, the `prefers-color-scheme` dark override, the responsive
  `--player-height` — and that `design/` and `fonts/` are committed source
  while only the generated `test/fixtures/` is gitignored.
- `test/app-contract.test.js` — drives `js/app.js` in a dependency-free fake DOM
  (with fake `Audio`, IndexedDB, `localStorage`, Media Session, timers and Web
  Audio) through import, playback, seek/volume, shuffle/repeat, the play queue,
  settings persistence, keyboard shortcuts, Media Session, library persistence,
  cover extraction, the visualizer, reorder/remove/search/`.m3u`, sort/density,
  the full crossfade lifecycle and its error paths, plus the fixture generator
  and its CLI.

**Fixtures**

`node scripts/make-fixtures.js` writes four deterministic 8 kHz mono WAV tones
(0.5 s, 1 s, 2 s, 3 s) to `test/fixtures/` — the same files the browser smoke
checklist below uses. They are generated on demand and are **not** committed
(`test/fixtures/` is in `.gitignore`); the test suite also generates them
itself. Options: `--out DIR` (write elsewhere) and `--help`.

### Android wrapper — what was checked on this machine

Every line below was run here; none of it is a guess.

**Built.** `cd android && ./gradlew clean assembleDebug` compiled the Kotlin
from an empty build directory, and `rm -rf android/app/src/main/assets &&
npm run build:android` then re-copied the twelve web files
(`node scripts/sync-web.js all`) and wrote `dist/MusicPlayer-debug.apk`. The
debug APK is signed with the standard debug key; `npm run build:android:release`
also builds and signs `dist/MusicPlayer-release.apk` with the generated key
(`apksigner verify` reports `CN=Music Player` for the release APK).

**Inspected in the APK itself** (`aapt`, `apksigner` and python's `zipfile`):
applicationId `com.roundtable.musicplayer`, label `Music Player`, minSdk 26,
targetSdk 35, the `INTERNET` permission, an exported launcher activity with
`configChanges` covering orientation/screenSize/screenLayout/keyboardHidden, the
adaptive launcher icon (no PNGs), the day **and** night `Theme.MusicPlayer` with
the token background/accent colours, and `assets/index.html` plus the whole
`assets/css/`, `assets/js/`, `assets/design/` and `assets/fonts/` trees —
byte-identical to the web sources, the three `.woff2` fonts included. The
compiled `classes*.dex` contains the appassets URL, `WebViewAssetLoader`,
`onShowFileChooser`, `createIntent`, `parseResult` and `font/woff2` (a string
scan of the dex, not a run of it).

**Two checks that run wrapper code outside the phone** (both in headless Chrome
here; neither is the Android WebView):

- the extension → Content-Type map was parsed out of `MainActivity.kt` and the
  APK's own assets were served at `/assets/` with it in Chrome: the page boots,
  Fraunces and Instrument Sans load from the `.woff2` files as `font/woff2`,
  nothing 404s and there are no console errors — so the map is sufficient for
  the app to look right, assuming the WebView accepts it;
- the exact `BACK_SCRIPT` string in `MainActivity.kt` was evaluated against the
  real page: it reports `false` with the queue panel closed, `true` and actually
  closes the panel with it open (resetting `aria-expanded`), reports `false`
  when `MusicPlayerApp` is missing, and leaves the page interactive.

**Not verified on a device — this machine has no Android device or emulator.**
The SDK here has no `emulator/` and no `system-images/`, there is no `/dev/kvm`
and the CPU exposes no virtualisation extensions, so an AVD cannot boot, and
`adb devices` lists nothing. **The APK was never installed or started:** there
is no logcat line from this app, so the launch below is unproven. These
behaviours should be checked by installing `dist/MusicPlayer-debug.apk` on a
phone:

- that the app launches and the page loads from
  `https://appassets.androidplatform.net/assets/index.html` with no crash;
- that the `.woff2` fonts are served with the right content type (i.e. the
  headings really render in Fraunces) — the extension map that does this
  (`font/woff2`) is in the built code, but only a device proves the WebView
  accepts it;
- that importing audio, playing it, and closing/reopening the app keeps the
  library (IndexedDB on the appassets origin) and the settings;
- that tapping `Add files` opens the phone's file picker, that cancelling it
  leaves the page usable and a second tap opens the picker again;
- that picking several files at once imports all of them (the native
  multiple-selection path);
- that a rotation or the keyboard appearing does not reload the page or cancel
  a picker;
- that the system Back press closes the queue panel first and only leaves the
  app on the second press (the page-side script it runs was checked in Chrome;
  the Android Back dispatch itself was not);
- that the page sits inside the status bar and above the gesture bar — the
  wrapper pads the WebView by the system-bar insets (Android 15 forces
  edge-to-edge for apps targeting SDK 35), which only a device can show.

Known v1 limits of the Android app (deliberate, not bugs): there is no
foreground service, wake lock or media notification, so playback can be stopped
when the screen turns off or the app leaves the foreground — the wrapper does
not itself pause the page, Android is simply free to freeze the process.
`Add folder` opens the same multi-audio picker (no folder picking), `Export
.m3u` does nothing (the WebView has no download handler), and `Import .m3u` may
show no files on phones whose file provider reports an unexpected MIME type for
`.m3u`.

---

## Manual browser smoke checklist

Owner/manual acceptance. Run it in each browser you care about, ideally once over
`http://localhost:8000` and once from `file://`. `python3 -m http.server 8000`,
then `node scripts/make-fixtures.js` for the four sample WAVs.

### 1. Import
- [ ] `Add files` → pick the four `test/fixtures/*.wav` files: four rows appear,
      titled *Short Blip*, *One Second*, *Two Seconds*, *Three Seconds*, artist
      *Test Tone*, durations resolve to `0:00`, `0:01`, `0:02`, `0:03`.
- [ ] The empty state disappears; the status line reports `Added 4 tracks`.
- [ ] `Add folder` works on a folder of audio; a second import **appends** and
      re-numbers the rows.
- [ ] Drag & drop files onto the page imports them (the drop zone highlights).
- [ ] A non-audio file (e.g. `.txt`) is skipped and counted in the status line.
- [ ] Nothing starts playing on load or after an import.

### 2. Playback
- [ ] Click a row: it highlights, the player bar shows its title/artist, the
      play button switches to pause, and the time advances.
- [ ] Play/pause toggles; the last position resumes.
- [ ] Drag the seek slider: audio scrubs live and the thumb does not jump back
      mid-drag; releasing settles on position. Clicking the slider seeks too.
- [ ] Volume slider moves 0→1 in 0.01 steps and changes loudness; mute silences
      and raising the volume unmutes.
- [ ] `Next` / `Prev` move through the list; at the edges the status line says
      `End of playlist.` / `Start of playlist.` and playback stops cleanly.
- [ ] Removing the current track (or `Clear`) stops playback immediately.

### 3. Crossfade
- [ ] Starting a different track while one is playing fades over ~3 seconds
      (both audible, one out / one in) instead of cutting.
- [ ] Row click, `Next`, `Prev`, queue drain and natural track end all fade.
- [ ] Repeat-one restart and re-clicking the playing row restart with **no** fade.
- [ ] Pausing during a fade settles it; resuming plays the expected track, and no
      second track keeps playing in the background.
- [ ] Rapid `Next` presses stay stable (no stacking, no runaway audio) and the
      visualizer keeps working.

### 4. Shuffle and repeat
- [ ] `Shuffle` toggles on/off with a pressed state and a status message; while
      on, `Next` follows a shuffled order, off returns to the list order.
- [ ] Importing, sorting, reordering or removing while shuffle is on keeps the
      shuffled order valid (no repeats, no dead ends).
- [ ] `Repeat` cycles off → all → one with distinct labels/badge.
      *All* wraps at the end of the list; *One* restarts the current track and
      still stays playing.
- [ ] Manual `Next`/`Prev` are never trapped by repeat-one.

### 5. Play queue panel
- [ ] `+` on a row adds it to **Up next** and changes nothing else (same track
      playing, same player bar); the `Queue` button shows the count.
- [ ] `Queue` opens/closes the panel; `Esc` closes it and returns focus.
- [ ] With two tracks queued, `Next` (or letting a track end) plays the first
      queued track, then the second, then continues in playlist order.
- [ ] The track that was playing appears in **History**; `Prev` returns to it.
- [ ] `Clear queue` empties Up next but keeps History.
- [ ] Reload: the queue and history are empty again (the library remains).

### 6. Cover art and visualizer
- [ ] A track with embedded art (an MP3 with an ID3v2 `APIC` frame, or an
      M4A/MP4 with `covr`) shows its cover in the player bar; the OS/lock-screen
      metadata shows it too where supported.
- [ ] A track without art shows the `♪` placeholder.
- [ ] The visualizer animates bars while playing and settles to a flat idle
      baseline when paused or stopped; it resumes on the next play.
- [ ] Importing lots of files never stalls on cover extraction.

### 7. Persistence
- [ ] Reload the page: the playlist comes back with its titles, artists,
      durations, cover art and order — and nothing starts playing.
- [ ] Volume, mute, shuffle and repeat are restored and the controls reflect them.
- [ ] Sort a column, reload: the sorted order is preserved (the sort *column*
      itself is not restored — only the resulting order).
- [ ] `Compact` resets to off after a reload (by design).
- [ ] The storage meter shows a plausible usage figure.

### 8. Search, sort, reorder, remove
- [ ] `Search` narrows the rows as you type (title, artist or file name,
      case-insensitive); clearing it restores the full list. Playback is
      unaffected by filtering.
- [ ] `Title` / `Artist` / `Duration` cycle ascending → descending → off, with an
      arrow on the active column; off restores the pre-sort order.
- [ ] Drag one row onto another to reorder; the new order survives a reload.
- [ ] `×` removes a single row, revokes nothing else and leaves playback alone
      (unless it was the current track, which stops).
- [ ] `Clear` empties the playlist, the saved library and the storage figure but
      keeps the settings; a reload stays empty.

### 9. `.m3u`
- [ ] `Export .m3u` downloads an `.m3u` whose `#EXTM3U` / `#EXTINF` entries name
      the tracks and end with the original file names.
- [ ] Rename/reorder those file names in a text editor and `Import .m3u`: the
      playlist is **replaced** by the matching tracks in file order, and any
      unknown names are listed in the status line.
- [ ] Importing an `.m3u` with only unknown names empties the playlist and says
      nothing matched (import is a replace, not a merge); your audio files are
      untouched, so re-importing them restores the library.
- [ ] Importing an empty `.m3u` leaves the playlist alone and reports that the
      playlist has no tracks.

### 10. Clear site data and privacy
- [ ] With DevTools open (Application → Storage), `Clear site data` deletes the
      `music-player-library` database **and** the `music-player-settings.v1`
      localStorage key, empties the playlist and resets volume/shuffle/repeat.
- [ ] After a reload nothing comes back, and nothing was written until you change
      a setting again.
- [ ] The Network panel shows no requests beyond the page's own local assets —
      no external calls while importing, playing or extracting covers.

### 11. Look and feel — "Record Shop Sleeve"
- [ ] Light and dark themes follow the OS setting (there is no manual toggle):
      light is warm paper, dark is warm ink, and both keep the single vermilion
      accent hue. The layout does not shift between them.
- [ ] The typefaces render offline: **Fraunces** for the app title, the
      now-playing title, the panel/queue titles and the empty state;
      **Instrument Sans** for buttons, rows, inputs and status text. The Network
      panel shows the fonts served from `fonts/` (or nothing at all offline),
      never a CDN.
- [ ] The cover art sits in a paper **sleeve** with a **vinyl disc** peeking out
      from behind it (grooves, vermilion label, spindle hole). The disc turns
      while a track plays and stops when paused.
- [ ] The playing row keeps its soft accent background and gains a **vermilion
      left edge**; its track number turns **italic Fraunces** in the accent
      colour, while the other rows keep a plain serif number in muted ink.
- [ ] Everything else reads like the design file: one 4px corner radius (nothing
      pill-shaped), hairline warm borders, a 2px ink rule above the player bar,
      no drop shadows and no gradients outside the cover art.
- [ ] At a 375 px-wide viewport the player bar and playlist remain usable with no
      horizontal scrolling.
- [ ] `Compact` still tightens the rows (shorter padding, smaller type) in both
      themes, and the density resets to comfortable after a reload (session-only,
      by design).
- [ ] Reduced-motion OS settings do not break the layout or playback (the disc
      does not spin; rows and hovers snap instead of fading).

### 12. Failure handling
- [ ] Point the player at a corrupt/unsupported file: the row is marked failed,
      the status line explains it, and playback does **not** skip to the next
      track on its own.
- [ ] Block/deny storage (or play in a private window that refuses IndexedDB):
      importing and playing still work, and the status line mentions the storage
      problem at most once.

---

## Project layout

```
index.html                 Markup: header, playlist, storage panel, queue panel, player bar
design/DESIGN.md           The chosen look: "Record Shop Sleeve" (palette, type, corners, motion)
design/tokens.css          Design tokens: colours, @font-face faces, radius — linked before css/styles.css
fonts/                     Vendored Fraunces + Instrument Sans .woff2 faces (+ their OFL licences)
css/styles.css             Component styling in the look; aliases the tokens onto the app's variables
js/player-core.js          Pure helpers (UMD classic script: window.PlayerCore / module.exports)
js/app.js                  All DOM, media, storage and Web Audio side effects
scripts/make-fixtures.js   Deterministic WAV fixture generator (Node, no dependencies)
test/player-core.test.js   Unit tests for the pure helpers
test/dom-contract.test.js  Static HTML/CSS contract tests (incl. the design contract)
test/app-contract.test.js  Behaviour tests driving app.js in a fake DOM
test/fixtures/             Generated WAVs (gitignored — never committed)
```

`js/player-core.js` loads first and knows nothing about the DOM; `js/app.js`
loads second and owns every side effect. Both are classic scripts — there are no
ES modules and no build step, which is why the page also works straight from
`file://`. The design tokens load before `css/styles.css` so the app's own
variables (`--accent`, `--radius`, `--font-display`, …) resolve to them: the
token file is the one place a colour, typeface or corner is written, in both
themes, and the fonts it `@font-face`s are the vendored files in `fonts/`.
