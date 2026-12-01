/*!
 * app.js — UI shell and local import for the Music Player.
 *
 * Classic script (no ES modules), loaded after js/player-core.js. This file
 * owns every side effect (DOM, object URLs, media elements); the risky pure
 * logic lives in PlayerCore so it can be unit tested without a browser.
 *
 * Implemented here:
 *   - the collapsible play queue panel
 *   - importing local audio (file picker, folder picker, drag & drop)
 *   - rendering playlist rows and best-effort duration probing
 *   - playback: one primary audio element behind transitionTo(), transport
 *     buttons, live seek scrubbing, volume and mute
 *   - shuffle and repeat, plus the in-memory play queue (upNext) and history
 *     that the transport drains before it falls back to the playlist order
 *   - settings persistence in localStorage (volume, mute, shuffle, repeat)
 *   - best-effort Media Session integration and document keyboard shortcuts
 *   - the audio library, persisted in IndexedDB (load on boot, rewrite after a
 *     mutation), the best-effort storage meter and clear-site-data
 *   - embedded cover art (ID3v2 APIC / MP4 covr via PlayerCore) and the
 *     AnalyserNode visualizer
 *   - playlist editing: drag reordering, per-row removal, the search filter and
 *     .m3u import/export
 *   - the play queue panel: play-next on every row, the "up next" list and the
 *     history list, both rendered from the in-memory queue state
 *   - the sortable column headers (three-state asc -> desc -> none over the
 *     persisted track order) and the session-only compact list density
 *   - a fixed 3-second two-element crossfade: transitionTo() fades from the
 *     primary element to a reusable temporary element, then promotes it
 */
(function () {
  'use strict';

  var core = typeof PlayerCore !== 'undefined' ? PlayerCore : null;
  if (!core) {
    throw new Error('app.js requires js/player-core.js to be loaded first');
  }

  /* --- Configuration ---------------------------------------------------- */

  /** How many temporary Audio elements may probe durations at the same time. */
  var PROBE_CONCURRENCY = 3;

  /** Give up on a duration probe after this long; the row keeps '--:--'. */
  var PROBE_TIMEOUT_MS = 5000;

  /**
   * How many files may be scanned for embedded cover art at the same time.
   * Reading a whole file just to find its picture is best effort: every scan is
   * queued, never awaited, and never allowed to delay import or playback.
   */
  var COVER_CONCURRENCY = 2;

  /** v1 crossfade: always on and always this long (two-element volume ramp). */
  var CROSSFADE_MS = 3000;

  /** AnalyserNode size for the visualizer (256 -> 128 frequency bins). */
  var VISUALIZER_FFT_SIZE = 256;

  /** Bars drawn per frame. */
  var VISUALIZER_BARS = 28;

  /** Music lives in the low bands, so the top of the spectrum is not drawn. */
  var VISUALIZER_BAND = 0.7;

  /** Bar height (0-1 of the canvas) while nothing is playing: an idle baseline. */
  var VISUALIZER_IDLE_LEVEL = 0.06;

  /** Shown while a duration is unknown (probing, or the probe failed). */
  var UNKNOWN_DURATION = '--:--';
  var UNKNOWN_ARTIST = 'Unknown artist';
  var UNTITLED = 'Untitled';

  /** Player-bar placeholders (mirror the markup in index.html). */
  var NOTHING_PLAYING = 'Nothing playing';
  var NO_ARTIST = '\u2014';
  var EMPTY_LIBRARY = 'Nothing to play yet \u2014 add some music first.';

  /** #seek is a percentage slider (min 0, max 100, step 1). */
  var SEEK_PERCENT_MAX = 100;

  /** #repeat cycles through these modes in order. */
  var REPEAT_CYCLE = ['off', 'all', 'one'];

  /** Accessible labels / titles for the repeat toggle (index.html starts at off). */
  var REPEAT_LABELS = {
    off: 'Repeat off',
    all: 'Repeat all',
    one: 'Repeat one'
  };

  /** #status copy for each repeat mode. */
  var REPEAT_STATUS = {
    off: 'Repeat off.',
    all: 'Repeat all tracks.',
    one: 'Repeat one track.'
  };

  var SHUFFLE_ON = 'Shuffle on.';
  var SHUFFLE_OFF = 'Shuffle off.';

  /** MIME type of an exported .m3u playlist (the de-facto one). */
  var M3U_MIME = 'audio/x-mpegurl';

  /** How long the export download URL is kept alive before it is revoked. */
  var EXPORT_REVOKE_DELAY_MS = 1000;

  /** How many missing file names #status shows before it counts the rest. */
  var M3U_UNMATCHED_PREVIEW = 3;

  /** The #queue-toggle label; the queued count is appended while it is not 0. */
  var QUEUE_TOGGLE_LABEL = 'Queue';

  /** ArrowLeft/ArrowRight jump this many seconds (see mapKeyToAction). */
  var SEEK_STEP_SECONDS = 5;

  /** ArrowUp/ArrowDown change the volume by this much. */
  var VOLUME_KEY_STEP = 0.05;

  /**
   * The largest library the owner expects in v1. It is only used as the
   * reference for the storage meter's percentage when the browser cannot tell
   * us its own quota (navigator.storage.estimate is unavailable).
   */
  var LIBRARY_FALLBACK_QUOTA_BYTES = 1024 * 1024 * 1024; // < 1 GB

  /**
   * The sortable columns of the playlist toolbar, in markup order. The buttons
   * in index.html also carry data-sort-key, but the id -> key mapping keeps the
   * wiring correct even where that attribute is missing (test DOMs).
   */
  var SORT_BUTTONS = [
    { id: 'sort-title', key: 'title' },
    { id: 'sort-artist', key: 'artist' },
    { id: 'sort-duration', key: 'duration' }
  ];

  /** Three-state column header cycle: ascending -> descending -> no sort. */
  var SORT_DIRECTION_CYCLE = ['asc', 'desc', 'none'];

  /** #status copy uses these names for the sortable columns. */
  var SORT_LABELS = {
    title: 'title',
    artist: 'artist',
    duration: 'duration',
    order: 'playlist order'
  };

  var SORT_CLEARED = 'Sort cleared; back to your original order.';
  var DENSITY_ON = 'Compact list density on.';
  var DENSITY_OFF = 'Comfortable list density.';

  /* --- State ------------------------------------------------------------ */

  /**
   * The in-memory playlist. `tracks` holds track records:
   *   {id, file, name, title, artist, url, duration, coverUrl, coverBlob, order}
   *
   * `currentIndex` is a position in `tracks`; the authoritative pointer is the
   * active track id (see setActiveTrack), so re-sorting the array cannot make
   * the transport play the wrong row.
   */
  var state = {
    tracks: [],
    currentIndex: -1, // nothing is selected on load — playback never auto-starts
    isPlaying: false, // optimistic mirror of the element's play/pause state
    isSeeking: false, // true while the user drags #seek (timeupdate stands down)
    volume: 1,
    muted: false,
    shuffle: false,
    repeatMode: 'off',
    /**
     * A permutation of the *original* track positions, used only while shuffle
     * is on (see buildShuffledOrder). It is rebuilt whenever the library
     * changes (import/clear/load/remove/reorder) and sanitized before every
     * use, so a stale index can never be played.
     */
    shuffledOrder: [],
    /** Play queue (track ids, head = next up) and history (ids, newest first). */
    upNext: [],
    history: [],
    /**
     * The #search box. Filtering is visual only: `tracks` and `currentIndex`
     * are never touched, so transport, shuffle and playback keep using the
     * whole library (see applySearchFilter).
     */
    search: '',
    /**
     * The column sort: {key: 'title'|'artist'|'duration'|null, direction:
     * 'asc'|'desc'|'none'}. 'none' is the default and means "the playlist
     * order" — i.e. whatever order is persisted through each track's `order`.
     * The sort itself is session state; the resulting order is what persists.
     */
    sort: { key: null, direction: 'none' },
    /**
     * The manual (pre-sort) order as track ids, captured when a sort starts so
     * the third click of the header cycle can restore it. null when no sort is
     * active.
     */
    sortBaseline: null,
    /**
     * Compact list density: a session-only display preference. It is applied as
     * `.compact` on #playlist and deliberately never persisted.
     */
    compact: false
  };

  var refs = {}; // cached elements, filled in by init()
  var rowByTrackId = {}; // track id -> {row, titleEl, artistEl, durationEl, playNextEl, removeEl}
  var probeQueue = []; // tracks waiting for a duration probe
  var probesRunning = 0;
  /** True when a probe learned a duration that is not in the stored copy yet. */
  var durationsChanged = false;
  /** Tracks waiting for a best-effort cover-art scan, and how many are running. */
  var coverQueue = [];
  var coverScansRunning = 0;
  var dragDepth = 0;
  /** {trackId, fromIndex} while one playlist row is being dragged, else null. */
  var rowDrag = null;

  /**
   * The single primary audio element. Created lazily on the first play request
   * (never on load — the app must not auto-play) and swapped only by a future
   * crossfade through transitionTo(). Every track change goes through it.
   */
  var currentAudio = null;

  /** The id of the track `currentAudio` is loaded with; survives re-sorts. */
  var activeTrackId = null;

  /** track id -> true once the element reported a media error for that track. */
  var failedTrackIds = {};

  /** One entry per audio element that has transport listeners: {el, handlers}. */
  var audioBindings = [];

  /**
   * In-flight crossfade, or null. A crossfade keeps the previous primary
   * element as `outgoing`, plays the new track in a temporary `incoming`
   * element, and ramps their volumes with requestAnimationFrame. At the end
   * `incoming` becomes the new primary element and `outgoing` is released.
   *
   *   {incoming, outgoing, targetVolume, outgoingStartVolume, startTime,
   *    frameId, finished}
   */
  var activeCrossfade = null;

  /**
   * The released element of the last crossfade, kept for the next one.
   *
   * Every fade needs a second element; reusing this one (and, with it, its one
   * MediaElementSource) keeps a long session at exactly two audio elements and
   * two sources no matter how often the user skips.
   */
  var spareAudio = null;

  /* --- Visualizer bookkeeping ------------------------------------------- */

  /**
   * The one AudioContext, its one AnalyserNode (fftSize 256, connected to the
   * destination) and the MediaElementSources created for it.
   *
   * A MediaElementSource may only be created ONCE per element, so the sources
   * are kept in a Map keyed by the element and reused for as long as the page
   * lives. That is also why only one AudioContext is ever created: a second
   * context would need a second source for the same element, which throws.
   */
  var audioGraph = null; // {context, analyser}
  var mediaSources = new Map(); // audio element -> MediaElementSourceNode
  var connectedSourceElements = new Set(); // elements whose source feeds the graph
  var activeSourceElement = null; // the element currently feeding the analyser
  var visualizerFrameId = null; // pending requestAnimationFrame handle
  var visualizerAnimating = false; // true between the first and last frame
  var visualizerCtx2d = null; // cached canvas 2D context
  var visualizerAccent = ''; // cached bar colour (resolved from --accent)
  var visualizerData = null; // reused Uint8Array for getByteFrequencyData

  /* --- Library persistence bookkeeping ---------------------------------- */

  /** True once a write has been requested and has not been flushed yet. */
  var libraryDirty = false;
  /** The last queued write; every write chains onto it so none interleave. */
  var saveChain = null;
  /** True while a coalesced write is waiting to run. */
  var saveQueued = false;
  /** The open database (and the promise that produced it), or null. */
  var dbHandle = null;
  var dbPromise = null;
  /** The running deleteDatabase() request; new opens wait for it. */
  var pendingDelete = null;
  /** Incremented by clear-site-data so queued writes of the old library die. */
  var libraryGeneration = 0;
  var libraryLoadPromise = null;
  var libraryLoaded = false;

  /* --- Tiny helpers ----------------------------------------------------- */

  function byId(id) {
    return document.getElementById(id);
  }

  /** queryOrNull(selector) — an element, or null when the DOM has no match. */
  function queryOrNull(selector) {
    if (typeof document === 'undefined' || !document || typeof document.querySelector !== 'function') {
      return null;
    }
    try {
      return document.querySelector(selector);
    } catch (error) {
      return null;
    }
  }

  function toArray(list) {
    if (!list) {
      return [];
    }
    if (typeof list.length !== 'number') {
      return [list]; // a single File rather than a FileList/array
    }
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      out.push(list[i]);
    }
    return out;
  }

  function countLabel(count, singular) {
    return count + ' ' + singular + (count === 1 ? '' : 's');
  }

  function setStatus(message, isError) {
    if (!refs.status) {
      return;
    }
    refs.status.textContent = message || '';
    if (refs.status.classList) {
      refs.status.classList.toggle('is-error', !!isError);
    }
  }

  /** numberOr(value, fallback) — number, or `fallback` when it is not finite. */
  function numberOr(value, fallback) {
    var numeric = Number(value);
    return isFinite(numeric) ? numeric : fallback;
  }

  function clampPercent(value) {
    var numeric = numberOr(value, 0);
    if (numeric < 0) {
      return 0;
    }
    return numeric > SEEK_PERCENT_MAX ? SEEK_PERCENT_MAX : numeric;
  }

  function toggleClass(element, name, on) {
    if (element && element.classList) {
      element.classList.toggle(name, !!on);
    }
  }

  /* --- Track records ---------------------------------------------------- */

  /**
   * createTrackFromFile(file) -> track record, or null when the object URL
   * cannot be created (rare, but it must never break the import loop).
   */
  function createTrackFromFile(file) {
    var url;
    try {
      url = URL.createObjectURL(file);
    } catch (error) {
      return null;
    }
    if (!url) {
      return null;
    }

    var parsed = core.parseTrackName(file.name);

    return {
      id: core.makeTrackId(file),
      file: file,
      name: file.name || '',
      title: parsed.title || file.name || '',
      artist: parsed.artist || '',
      url: url,
      duration: 0, // 0 means "not known yet"; the probe fills it in later
      coverUrl: null,
      coverBlob: null,
      order: state.tracks.length
    };
  }

  /** Keep every track's `order` in step with its position in the list. */
  function renumberOrders() {
    for (var i = 0; i < state.tracks.length; i += 1) {
      state.tracks[i].order = i;
    }
  }

  /* --- Import ----------------------------------------------------------- */

  /**
   * importFiles(files) — accepts a FileList, an array of File objects or a
   * single File. A second call appends to the existing library. Nothing here
   * starts playback. Returns the number of tracks that were added.
   */
  function importFiles(files) {
    var list = toArray(files);
    if (!list.length) {
      return 0; // cancelled picker / empty selection: say nothing
    }

    var stats = { added: 0, unsupported: 0, failed: 0 };

    for (var i = 0; i < list.length; i += 1) {
      var file = list[i];
      if (!file) {
        continue;
      }
      // isSupportedAudioFile() checks the extension whitelist first and falls
      // back to the MIME type, so files with an empty File.type still import.
      if (!core.isSupportedAudioFile(file)) {
        stats.unsupported += 1;
        continue;
      }
      var track = createTrackFromFile(file);
      if (!track) {
        stats.failed += 1;
        continue;
      }
      state.tracks.push(track);
      stats.added += 1;
      // Probing and cover extraction are queued, not awaited: rendering (and
      // playback) must never wait for either.
      queueDurationProbe(track);
      queueCoverExtraction(track);
    }

    if (stats.added > 0) {
      renumberOrders();
      // A new import while a column is sorted folds the new tracks into the
      // visible order; the shuffle permutation then follows the new positions.
      if (refreshSortAfterImport()) {
        renumberOrders();
      }
      rebuildShuffledOrder();
      renderPlaylist();
      // Persist asynchronously — the write must never block the import.
      scheduleLibrarySave();
      refreshStorageMeter();
    }

    reportImport(stats);
    return stats.added;
  }

  function reportImport(stats) {
    if (stats.added === 0) {
      setStatus(
        stats.failed > 0
          ? countLabel(stats.failed, 'file') + ' could not be read'
          : 'No supported audio files found.',
        true
      );
      return;
    }

    var parts = ['Added ' + countLabel(stats.added, 'track')];
    if (stats.unsupported > 0) {
      parts.push(countLabel(stats.unsupported, 'unsupported file') + ' skipped');
    }
    if (stats.failed > 0) {
      parts.push(countLabel(stats.failed, 'file') + ' could not be read');
    }
    setStatus(parts.join(' \u00b7 '), false);
  }

  /* --- Duration probing (best effort, never blocks import) -------------- */

  function queueDurationProbe(track) {
    if (!track || !track.url) {
      return;
    }
    probeQueue.push(track);
    drainProbeQueue();
  }

  function drainProbeQueue() {
    while (probesRunning < PROBE_CONCURRENCY && probeQueue.length > 0) {
      var track = probeQueue.shift();
      probesRunning += 1;
      startDurationProbe(track, onProbeFinished);
    }
  }

  function onProbeFinished() {
    probesRunning -= 1;
    drainProbeQueue();
    // Persist the durations learned so far once the batch is done. It is one
    // coalesced, asynchronous rewrite — it never delays import or playback and
    // spares the next visit a fresh round of probing.
    if (probesRunning === 0 && probeQueue.length === 0 && durationsChanged) {
      durationsChanged = false;
      scheduleLibrarySave();
    }
    // Only a duration sort can go stale when a probe learns a length.
    if (probesRunning === 0 && probeQueue.length === 0) {
      refreshSortAfterProbes();
    }
  }

  /**
   * startDurationProbe(track, done) — spins up a short-lived detached Audio
   * element with preload="metadata", reads `duration` from its metadata event
   * and always calls `done()` exactly once (metadata, error or timeout).
   */
  function startDurationProbe(track, done) {
    var audio = null;
    var timerId = null;
    var finished = false;

    function finish(seconds) {
      if (finished) {
        return;
      }
      finished = true;

      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }

      if (audio) {
        audio.removeEventListener('loadedmetadata', onLoadedMetadata);
        audio.removeEventListener('error', onError);
        releaseProbeAudio(audio);
        audio = null;
      }

      if (seconds > 0) {
        applyDuration(track, seconds);
      }

      done();
    }

    function onLoadedMetadata() {
      var seconds = 0;
      try {
        seconds = audio ? Number(audio.duration) : 0;
      } catch (error) {
        seconds = 0;
      }
      // Live/streamed sources report Infinity; treat that as "unknown".
      finish(isFinite(seconds) && seconds > 0 ? seconds : 0);
    }

    function onError() {
      finish(0);
    }

    try {
      audio = new Audio();
      audio.preload = 'metadata';
      audio.addEventListener('loadedmetadata', onLoadedMetadata);
      audio.addEventListener('error', onError);
      timerId = setTimeout(function () {
        finish(0);
      }, PROBE_TIMEOUT_MS);
      audio.src = track.url;
    } catch (error) {
      finish(0);
    }
  }

  /** Abort the metadata fetch and drop the probe element. */
  function releaseProbeAudio(audio) {
    try {
      audio.removeAttribute('src');
      if (typeof audio.load === 'function') {
        audio.load();
      }
    } catch (error) {
      /* best effort: the element is thrown away either way */
    }
  }

  function applyDuration(track, seconds) {
    if (seconds > 0 && numberOr(track.duration, 0) !== seconds) {
      durationsChanged = true; // the stored copy still says 0
    }
    track.duration = seconds;
    var record = rowByTrackId[track.id];
    if (record && record.durationEl) {
      record.durationEl.textContent = durationLabel(seconds);
    }
  }

  /* --- Cover art (best effort, never blocks import or playback) --------- */

  /**
   * queueCoverExtraction(track) — schedule one embedded-cover scan. Scans run
   * COVER_CONCURRENCY at a time and finish whenever they finish: the import has
   * already returned, the playlist is already rendered and playback does not
   * wait for a byte of it.
   */
  function queueCoverExtraction(track) {
    if (!track || !track.id || track.coverBlob || track.coverUrl) {
      return;
    }
    coverQueue.push(track);
    drainCoverQueue();
  }

  function drainCoverQueue() {
    while (coverScansRunning < COVER_CONCURRENCY && coverQueue.length > 0) {
      var track = coverQueue.shift();
      coverScansRunning += 1;
      extractCoverForTrack(track).then(onCoverScanFinished, onCoverScanFinished);
    }
  }

  function onCoverScanFinished() {
    coverScansRunning -= 1;
    drainCoverQueue();
  }

  /**
   * readTrackBytes(track) — the file's bytes as an ArrayBuffer, or null.
   * Blob.arrayBuffer() is the modern path; FileReader is the fallback for
   * browsers that predate it. It never rejects.
   */
  function readTrackBytes(track) {
    var source = track ? track.file || track.blob : null;
    if (!source) {
      return Promise.resolve(null);
    }
    if (typeof source.arrayBuffer === 'function') {
      try {
        var pending = source.arrayBuffer();
        if (pending && typeof pending.then === 'function') {
          return pending.then(function (buffer) {
            return buffer || null;
          }, function () {
            return null;
          });
        }
      } catch (error) {
        /* fall through to FileReader */
      }
    }
    return readBytesWithFileReader(source);
  }

  function readBytesWithFileReader(source) {
    if (typeof FileReader !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var reader = null;
      try {
        reader = new FileReader();
      } catch (error) {
        resolve(null);
        return;
      }
      reader.onload = function () {
        resolve(reader.result || null);
      };
      reader.onerror = function () {
        resolve(null);
      };
      try {
        reader.readAsArrayBuffer(source);
      } catch (error) {
        resolve(null);
      }
    });
  }

  /**
   * extractCoverForTrack(track) — read the file, hand the bytes to the pure
   * PlayerCore parser and keep the picture when there is one. Resolves with
   * true when a cover was applied; it never rejects.
   */
  function extractCoverForTrack(track) {
    if (!track || !track.id) {
      return Promise.resolve(false);
    }
    if (track.coverBlob || track.coverUrl) {
      return Promise.resolve(false); // already has art (e.g. restored record)
    }
    return readTrackBytes(track).then(function (bytes) {
      var result = null;
      try {
        result = core.extractCoverArtFromBytes(bytes);
      } catch (error) {
        result = null; // the parser is defensive, but never trust it blindly
      }
      if (!result) {
        return false;
      }
      return applyExtractedCover(track, result);
    }, function () {
      return false;
    });
  }

  /**
   * applyExtractedCover(track, result) — keep the parsed picture: give it an
   * object URL, remember it on the track (so saveLibrary() stores coverBlob),
   * refresh the player bar when it is the current track and repaint the
   * storage meter. Returns false when the track left the library meanwhile.
   */
  function applyExtractedCover(track, result) {
    var blob = result && result.blob ? result.blob : null;
    if (!blob) {
      return false; // no Blob constructor in this browser: nothing to show
    }
    if (!blob.type && result.mime) {
      try {
        blob = new Blob([blob], { type: result.mime });
      } catch (error) {
        /* keep the untyped blob */
      }
    }

    // The scan is asynchronous: the track (or the whole library) may be gone.
    var index = indexOfTrackId(track.id);
    if (index < 0) {
      return false;
    }
    var current = state.tracks[index];

    var url = createObjectUrl(blob);
    if (!url) {
      return false;
    }
    if (current.coverUrl) {
      revokeObjectUrl(current.coverUrl); // replace, never leak the old URL
    }
    current.coverBlob = blob;
    current.coverUrl = url;

    if (current.id === activeTrackId) {
      updateCoverArt(current);
      // The lock screen picks the artwork up from coverUrl.
      updateMediaSessionMetadata(current);
    }

    refreshStorageMeter(); // the cover counts towards the stored bytes
    scheduleLibrarySave(); // persist coverBlob with the rest of the record
    return true;
  }

  /* --- Rendering -------------------------------------------------------- */

  function displayTitle(track) {
    return track.title || track.name || UNTITLED;
  }

  function displayArtist(track) {
    return track.artist || UNKNOWN_ARTIST;
  }

  function durationLabel(seconds) {
    return seconds > 0 ? core.formatTime(seconds) : UNKNOWN_DURATION;
  }

  /**
   * buildTrackRow(track, index) -> {row, titleEl, artistEl, durationEl,
   *                                 playNextEl, removeEl}
   * Built with createElement + textContent (never innerHTML) so file names
   * cannot inject markup. The row is draggable (see initPlaylistEditing) and
   * carries its own .play-next / .remove-track actions; both are handled by
   * delegation on #playlist (onPlaylistActionClick).
   */
  function buildTrackRow(track, index) {
    var row = document.createElement('li');
    row.className = 'track-row';
    row.setAttribute('data-track-id', track.id);
    row.setAttribute('data-index', String(index));
    row.setAttribute('draggable', 'true');
    row.draggable = true;
    row.title = track.name || displayTitle(track);

    var indexEl = document.createElement('span');
    indexEl.className = 'track-index';
    indexEl.textContent = String(index + 1);

    var textEl = document.createElement('span');
    textEl.className = 'track-text';

    var titleEl = document.createElement('span');
    titleEl.className = 'track-title';
    titleEl.textContent = displayTitle(track);

    var artistEl = document.createElement('span');
    artistEl.className = 'track-artist';
    artistEl.textContent = displayArtist(track);

    textEl.appendChild(titleEl);
    textEl.appendChild(artistEl);

    var durationEl = document.createElement('span');
    durationEl.className = 'track-duration';
    durationEl.textContent = durationLabel(track.duration);

    var actionsEl = document.createElement('span');
    actionsEl.className = 'track-actions';

    // Queue this track without starting it: the click handler only touches the
    // in-memory play queue (enqueueUpNext), never the transport.
    var playNextEl = document.createElement('button');
    playNextEl.className = 'row-action play-next';
    playNextEl.setAttribute('type', 'button');
    playNextEl.setAttribute('data-track-id', track.id);
    playNextEl.setAttribute('aria-label', 'Play next: ' + displayTitle(track));
    playNextEl.title = 'Play next';
    playNextEl.textContent = '+';
    actionsEl.appendChild(playNextEl);

    var removeEl = document.createElement('button');
    removeEl.className = 'row-action remove-track';
    removeEl.setAttribute('type', 'button');
    removeEl.setAttribute('data-track-id', track.id);
    removeEl.setAttribute('aria-label', 'Remove ' + displayTitle(track));
    removeEl.title = 'Remove from playlist';
    removeEl.textContent = '\u00d7';
    actionsEl.appendChild(removeEl);

    row.appendChild(indexEl);
    row.appendChild(textEl);
    row.appendChild(durationEl);
    row.appendChild(actionsEl);

    return {
      row: row,
      titleEl: titleEl,
      artistEl: artistEl,
      durationEl: durationEl,
      playNextEl: playNextEl,
      removeEl: removeEl
    };
  }

  function replaceChildren(parent, nodes) {
    while (parent.firstChild) {
      parent.removeChild(parent.firstChild);
    }
    for (var i = 0; i < nodes.length; i += 1) {
      parent.appendChild(nodes[i]);
    }
  }

  /** Re-render every row from `state.tracks` (structure changes re-render). */
  function renderPlaylist() {
    rowByTrackId = {};
    // The active track may have moved (sort/reorder/remove): re-derive the
    // index from the track id before the rows are rebuilt.
    syncActiveIndex();
    if (!refs.playlist) {
      return;
    }

    var nodes = [];
    for (var i = 0; i < state.tracks.length; i += 1) {
      var track = state.tracks[i];
      var record = buildTrackRow(track, i);
      rowByTrackId[track.id] = record;
      if (failedTrackIds[track.id]) {
        toggleClass(record.row, 'is-failed', true);
      }
      nodes.push(record.row);
    }

    replaceChildren(refs.playlist, nodes);
    updateEmptyState();
    updateActiveRow();
    // Search is a visual filter only: the rebuilt rows have to honour whatever
    // is in #search right now.
    applySearchFilter();
  }

  function updateEmptyState() {
    if (refs.emptyState) {
      refs.emptyState.hidden = state.tracks.length > 0;
    }
  }

  /* --- Playlist editing: drag reordering and removal --------------------- */

  /** True when `value` is a whole number inside [0, length). */
  function isTrackIndex(value, length) {
    return typeof value === 'number' && isFinite(value) && Math.trunc(value) === value &&
      value >= 0 && value < length;
  }

  /**
   * moveTrackTo(fromIndex, beforeIndex) — move one track so it lands before the
   * position `beforeIndex` (0..length; `length` means "at the end").
   *
   * The library order is the persisted order, so a move renumbers `order` for
   * every track, keeps the shuffle permutation valid and schedules a save.
   * Returns true when the order actually changed.
   */
  function moveTrackTo(fromIndex, beforeIndex) {
    var length = state.tracks.length;
    if (!isTrackIndex(fromIndex, length)) {
      return false; // nothing to move (or a stale row)
    }
    var before = numberOr(beforeIndex, length);
    if (before < 0) {
      before = 0;
    } else if (before > length) {
      before = length;
    }
    // core.moveTrack() takes the final index *after* the element was removed.
    var target = fromIndex < before ? before - 1 : before;
    if (target === fromIndex) {
      return false;
    }

    var track = state.tracks[fromIndex];
    var sortCleared = isSortActive();
    state.tracks = core.moveTrack(state.tracks, fromIndex, target);
    // A manual move is a manual order: an applied column sort no longer holds
    // (the rows stay exactly where the user dropped them).
    if (sortCleared) {
      clearSort();
    }
    renumberOrders();
    rebuildShuffledOrder(); // the permutation is positional, so it must follow
    renderPlaylist();
    scheduleLibrarySave();
    setStatus(
      'Moved "' + displayTitle(track) + '" to position ' + (target + 1) + '.' +
        (sortCleared ? ' Sorting cleared.' : '')
    );
    return true;
  }

  /** The .track-row an event target belongs to, or null. */
  function rowFromTarget(target) {
    if (!target || typeof target.closest !== 'function') {
      return null;
    }
    return target.closest('.track-row');
  }

  /**
   * dropBeforeIndex(event, row) — where the pointer sits relative to `row`:
   * the row's own index (above its midpoint) or index + 1 (below it). Without
   * geometry (older browsers, tests) the tracked row is used as "before it".
   */
  function dropBeforeIndex(event, row) {
    var index = numberOr(row ? row.getAttribute('data-index') : -1, -1);
    if (index < 0) {
      return state.tracks.length;
    }
    var rect = null;
    if (row && typeof row.getBoundingClientRect === 'function') {
      try {
        rect = row.getBoundingClientRect();
      } catch (error) {
        rect = null; // no layout information available
      }
    }
    var height = rect ? numberOr(rect.height, 0) : 0;
    if (!(height > 0)) {
      return index;
    }
    var middle = numberOr(rect.top, 0) + height / 2;
    var pointerY = numberOr(event ? event.clientY : middle, middle);
    return pointerY > middle ? index + 1 : index;
  }

  /** Where a drop event on the list would insert: a row midpoint, else the end. */
  function dropPositionFor(event) {
    var row = rowFromTarget(event ? event.target : null);
    return row ? dropBeforeIndex(event, row) : state.tracks.length;
  }

  /** Paint the drop indicator on exactly one row (or nowhere). */
  function setDropTargetRow(row) {
    if (!refs.playlist || typeof refs.playlist.querySelectorAll !== 'function') {
      return;
    }
    var nodes = refs.playlist.querySelectorAll('.track-row');
    for (var i = 0; i < nodes.length; i += 1) {
      toggleClass(nodes[i], 'is-drop-target', !!row && nodes[i] === row);
    }
  }

  function endRowDrag() {
    if (rowDrag && rowByTrackId[rowDrag.trackId]) {
      toggleClass(rowByTrackId[rowDrag.trackId].row, 'is-dragging', false);
    }
    rowDrag = null;
    setDropTargetRow(null);
  }

  function onRowDragStart(event) {
    var row = rowFromTarget(event ? event.target : null);
    if (!row) {
      return;
    }
    var id = row.getAttribute('data-track-id');
    var index = indexOfTrackId(id);
    if (index < 0) {
      index = numberOr(row.getAttribute('data-index'), -1);
    }
    if (!isTrackIndex(index, state.tracks.length)) {
      return;
    }
    rowDrag = { trackId: state.tracks[index].id, fromIndex: index };
    toggleClass(row, 'is-dragging', true);
    setDropTargetRow(null);
    if (event && event.dataTransfer) {
      try {
        event.dataTransfer.effectAllowed = 'move';
        // Some browsers need some data to start a drag at all.
        event.dataTransfer.setData('text/plain', String(index));
      } catch (error) {
        /* read-only in some engines: the drag still works */
      }
    }
    if (event && typeof event.stopPropagation === 'function') {
      event.stopPropagation(); // never let the OS-file drop handlers see it
    }
  }

  function onRowDragOver(event) {
    if (!rowDrag) {
      return; // an OS file drag: the import handlers own those
    }
    // Without preventDefault the drop is refused and the browser may navigate.
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    if (event && event.dataTransfer) {
      try {
        event.dataTransfer.dropEffect = 'move';
      } catch (error) {
        /* read-only */
      }
    }
    setDropTargetRow(rowFromTarget(event ? event.target : null));
  }

  function onRowDragLeave(event) {
    if (!rowDrag) {
      return;
    }
    var row = rowFromTarget(event ? event.target : null);
    if (row && row.classList && row.classList.contains('is-drop-target')) {
      toggleClass(row, 'is-drop-target', false);
    }
  }

  function onRowDrop(event) {
    if (!rowDrag) {
      return;
    }
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    var fromIndex = rowDrag.fromIndex;
    var trackId = rowDrag.trackId;
    var before = dropPositionFor(event);
    endRowDrag();

    // The row ids are authoritative: the list may have been re-rendered since
    // the drag started, so the stored position is re-derived.
    var currentIndex = indexOfTrackId(trackId);
    if (currentIndex < 0) {
      return;
    }
    if (currentIndex !== fromIndex) {
      fromIndex = currentIndex;
    }
    moveTrackTo(fromIndex, before);
  }

  function onRowDragEnd() {
    endRowDrag();
  }

  /**
   * detachCurrentTrack() — stop the transport and clear the player bar. Used
   * when the track that is playing leaves the library (removed, replaced by an
   * imported .m3u), so nothing keeps a revoked object URL alive.
   */
  function detachCurrentTrack() {
    activeTrackId = null;
    state.currentIndex = -1;
    state.isSeeking = false;
    releaseAudioSource();
    updateNowPlaying(null);
    updatePlayStateUi();
    resetSeekUi(null);
  }

  /** Drop a removed track from the play queue and the history. */
  function pruneTrackFromQueue(trackId) {
    var id = trackId ? String(trackId) : '';
    if (!id) {
      return false;
    }
    var changed = false;
    if (state.upNext.indexOf(id) >= 0) {
      state.upNext = state.upNext.filter(function (entry) {
        return entry !== id;
      });
      changed = true;
    }
    if (state.history.indexOf(id) >= 0) {
      state.history = state.history.filter(function (entry) {
        return entry !== id;
      });
      changed = true;
    }
    if (changed) {
      renderQueuePanel(); // a stale id must not linger in the queue panel
    }
    return changed;
  }

  /**
   * deleteStoredTrack(trackId) — delete one record from IndexedDB. The library
   * save rewrites the whole store anyway, but a targeted delete makes the
   * removal stick on its own (and frees the bytes immediately). Best effort:
   * it never rejects, never blocks playback and reports failures in #status.
   */
  function deleteStoredTrack(trackId) {
    var id = trackId ? String(trackId) : '';
    if (!id) {
      return Promise.resolve(false);
    }
    var generation = libraryGeneration;

    function fail(error) {
      reportLibraryFailure(error, 'That track could not be removed from storage.');
      return false;
    }

    return libraryReady().then(function () {
      if (generation !== libraryGeneration) {
        return false; // clear-site-data won: the record is already gone
      }
      return openLibraryDb().then(function (db) {
        if (!db) {
          return false; // no IndexedDB: the in-memory library is all there is
        }
        if (generation !== libraryGeneration) {
          return false;
        }
        return new Promise(function (resolve) {
          var settled = false;
          function finish(ok, error) {
            if (settled) {
              return;
            }
            settled = true;
            resolve(ok || fail(error));
          }

          var tx = null;
          try {
            tx = db.transaction(core.DB_STORE, 'readwrite');
          } catch (error) {
            finish(false, error);
            return;
          }
          tx.oncomplete = function () {
            finish(true);
          };
          tx.onerror = function (event) {
            finish(false, storageEventError(event) || tx.error);
          };
          tx.onabort = function (event) {
            finish(false, storageEventError(event) || tx.error);
          };

          try {
            tx.objectStore(core.DB_STORE).delete(id);
          } catch (error) {
            finish(false, error);
            try {
              tx.abort();
            } catch (abortError) {
              /* the request already failed */
            }
          }
        });
      }, function () {
        return false;
      });
    }, function () {
      return false;
    });
  }

  /**
   * removeTrackById(trackId) — take one track out of the library: stop the
   * transport when it is the track that is playing, revoke its object URLs,
   * drop it from the queue/history, delete the stored record, renumber `order`,
   * rebuild the shuffle permutation, re-render and save. Returns true when a
   * track was removed.
   */
  function removeTrackById(trackId) {
    var id = trackId && typeof trackId === 'object' ? trackId.id : trackId;
    var index = indexOfTrackId(id);
    if (index < 0) {
      return false;
    }

    var track = state.tracks[index];
    var title = displayTitle(track);
    var wasCurrent = track.id === activeTrackId;

    if (wasCurrent) {
      // Release the media before its object URL is revoked.
      detachCurrentTrack();
    }

    state.tracks.splice(index, 1);
    releaseTrackUrls(track);
    pruneTrackFromQueue(track.id);
    failedTrackIds[track.id] = false;

    // Removing a row cannot unsort the rest, so an active sort stays — unless
    // that was the last track, in which case there is no order left to keep.
    if (state.tracks.length === 0) {
      clearSort();
    } else {
      syncSortBaseline();
    }

    renumberOrders();
    rebuildShuffledOrder();
    renderPlaylist();
    scheduleLibrarySave();
    deleteStoredTrack(track.id);
    refreshStorageMeter();

    setStatus(
      'Removed "' + title + '".' + (state.tracks.length === 0 ? ' The playlist is empty.' : ''),
      false
    );
    return true;
  }

  /**
   * replaceLibrary(nextTracks) — swap the whole library for `nextTracks` (used
   * by .m3u import, which replaces the playlist with the matched tracks). Tracks
   * that are dropped lose their object URLs and are pruned from the queue and
   * history; playback stops when the current track is not in the new list.
   */
  function replaceLibrary(nextTracks) {
    var list = Array.isArray(nextTracks) ? nextTracks.slice() : [];
    var keep = {};
    var index;
    for (index = 0; index < list.length; index += 1) {
      keep[list[index].id] = true;
    }

    var dropped = [];
    for (index = 0; index < state.tracks.length; index += 1) {
      var track = state.tracks[index];
      if (!keep[track.id]) {
        dropped.push(track);
      }
    }

    var activeKept = activeTrackId !== null && keep[activeTrackId] === true;
    if (activeTrackId !== null && !activeKept) {
      detachCurrentTrack(); // before the URLs are revoked
    }

    for (index = 0; index < dropped.length; index += 1) {
      releaseTrackUrls(dropped[index]);
      pruneTrackFromQueue(dropped[index].id);
      failedTrackIds[dropped[index].id] = false;
    }

    state.tracks = list;
    // The imported .m3u order is the new playlist order, so any column sort is
    // dropped rather than re-applied.
    clearSort();
    renumberOrders();
    rebuildShuffledOrder();
    renderPlaylist();
    scheduleLibrarySave();
    refreshStorageMeter();
    return { tracks: list.length, dropped: dropped.length };
  }

  /* --- Search filter (visual only) --------------------------------------- */

  /** True while #status is showing our own "no tracks match" note. */
  var searchStatusShown = false;

  /**
   * applySearchFilter() — hide the rows that do not match core.filterTracks().
   * Nothing else changes: the library, the current index, the queue and the
   * transport all keep working on the full list. Returns the visible count.
   */
  function applySearchFilter() {
    var query = typeof state.search === 'string' ? state.search : '';
    var filtering = query.trim() !== '';
    var matched = core.filterTracks(state.tracks, query);

    var visible = {};
    var index;
    for (index = 0; index < matched.length; index += 1) {
      visible[matched[index].id] = true;
    }

    var shown = 0;
    if (refs.playlist && typeof refs.playlist.querySelectorAll === 'function') {
      var nodes = refs.playlist.querySelectorAll('.track-row');
      for (index = 0; index < nodes.length; index += 1) {
        var hidden = filtering && !visible[nodes[index].getAttribute('data-track-id')];
        toggleClass(nodes[index], 'is-filtered', hidden);
        if (!hidden) {
          shown += 1;
        }
      }
    } else {
      shown = matched.length;
    }
    return shown;
  }

  /**
   * setSearchQuery(query) — remember the search (session only) and re-apply it.
   * A query that matches nothing is reported; the note is removed again as soon
   * as the query matches something or the box is cleared.
   */
  function setSearchQuery(query) {
    var hadQuery = typeof state.search === 'string' && state.search.trim() !== '';
    state.search = typeof query === 'string' ? query : '';
    var shown = applySearchFilter();
    var trimmed = state.search.trim();

    if (!trimmed) {
      if (hadQuery || searchStatusShown) {
        searchStatusShown = false;
        setStatus('');
      }
      return shown;
    }

    if (shown === 0 && state.tracks.length > 0) {
      searchStatusShown = true;
      setStatus('No tracks match "' + trimmed + '".', false);
    } else if (searchStatusShown) {
      searchStatusShown = false;
      setStatus(''); // the previous "no match" note is stale now
    }
    return shown;
  }

  function onSearchInput(event) {
    var input = event && event.target ? event.target : refs.search;
    setSearchQuery(input ? input.value : '');
    return false;
  }

  function initSearch() {
    if (!refs.search) {
      return;
    }
    if (refs.search.value) {
      state.search = refs.search.value;
    }
    refs.search.addEventListener('input', onSearchInput);
    refs.search.addEventListener('search', onSearchInput); // the native clear (x)
    applySearchFilter();
  }

  /* --- Sortable columns (session sort over the persisted order) ---------- */

  /**
   * The array order of `tracks` is the persisted playlist order: sorting
   * reorders the array, renumbers every `order` value and saves the library, so
   * the sorted view survives a reload even though the sort *state* itself is
   * session-only. The third click of a header ("none") restores the manual
   * order captured when the sort started (state.sortBaseline).
   */

  /** The track ids of a list, in order — for "did the visible order change?". */
  function trackIdsOf(tracks) {
    var ids = [];
    for (var i = 0; i < tracks.length; i += 1) {
      ids.push(tracks[i].id);
    }
    return ids;
  }

  function orderChanged(before, after) {
    if (before.length !== after.length) {
      return true;
    }
    for (var i = 0; i < before.length; i += 1) {
      if (before[i] !== after[i]) {
        return true;
      }
    }
    return false;
  }

  /** True while one of the columns is the active sort. */
  function isSortActive() {
    return state.sort.direction !== 'none' && !!state.sort.key;
  }

  function sortLabel(key) {
    return SORT_LABELS[key] || String(key || '');
  }

  function sortStatusMessage() {
    if (!isSortActive()) {
      return state.tracks.length ? SORT_CLEARED : 'Sort cleared.';
    }
    return 'Sorted by ' + sortLabel(state.sort.key) +
      (state.sort.direction === 'desc' ? ' (descending).' : ' (ascending).');
  }

  /** Remember the order the list is in before the first sort of a cycle. */
  function captureSortBaseline() {
    state.sortBaseline = trackIdsOf(state.tracks);
  }

  /**
   * Keep the baseline in step with the library while a sort is active: ids that
   * left are dropped and tracks that arrived are appended (they were imported
   * at the end of the manual order).
   */
  function syncSortBaseline() {
    var baseline = Array.isArray(state.sortBaseline) ? state.sortBaseline : null;
    if (!baseline) {
      return;
    }

    var present = {};
    var index;
    for (index = 0; index < state.tracks.length; index += 1) {
      present[state.tracks[index].id] = true;
    }

    var kept = [];
    var known = {};
    for (index = 0; index < baseline.length; index += 1) {
      var id = baseline[index];
      if (present[id] && !known[id]) {
        kept.push(id);
        known[id] = true;
      }
    }
    for (index = 0; index < state.tracks.length; index += 1) {
      var trackId = state.tracks[index].id;
      if (!known[trackId]) {
        kept.push(trackId);
        known[trackId] = true;
      }
    }
    state.sortBaseline = kept;
  }

  /** Put the tracks back into the captured manual order (stable for the rest). */
  function restoreSortBaseline() {
    var baseline = Array.isArray(state.sortBaseline) ? state.sortBaseline : null;
    state.sortBaseline = null;
    if (!baseline || !baseline.length) {
      return;
    }

    var rank = {};
    var index;
    for (index = 0; index < baseline.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(rank, baseline[index])) {
        rank[baseline[index]] = index;
      }
    }

    var decorated = state.tracks.map(function (track, position) {
      var known = Object.prototype.hasOwnProperty.call(rank, track.id);
      return {
        track: track,
        position: position,
        rank: known ? rank[track.id] : baseline.length + position
      };
    });
    decorated.sort(function (a, b) {
      if (a.rank !== b.rank) {
        return a.rank - b.rank;
      }
      return a.position - b.position; // stable, engine independent
    });
    state.tracks = decorated.map(function (entry) {
      return entry.track;
    });
  }

  /**
   * applySortOrder() — the mechanical part of a sort, driven by state.sort:
   * sort (or restore) the array, renumber `order`, keep the shuffle permutation
   * valid, repaint and persist only when the visible order really changed.
   */
  function applySortOrder(options) {
    var before = trackIdsOf(state.tracks);
    if (isSortActive()) {
      syncSortBaseline();
      state.tracks = core.sortTracks(state.tracks, state.sort.key, state.sort.direction);
    } else {
      restoreSortBaseline();
    }

    renumberOrders();
    rebuildShuffledOrder(); // the permutation is positional, so it must follow
    renderPlaylist(); // re-renders the rows and re-applies the search filter
    syncSortUi();

    if (orderChanged(before, trackIdsOf(state.tracks))) {
      scheduleLibrarySave(); // the persisted `order` values just changed
    }
    if (!options || options.silent !== true) {
      setStatus(sortStatusMessage(), false);
    }
    return state.sort;
  }

  /**
   * setSort(key, direction, options) — apply (or clear) a column sort.
   * direction 'none' or an unknown key restores the manual order. Passing
   * {silent: true} keeps #status untouched (the queued/probe refreshes do).
   */
  function setSort(key, direction, options) {
    var nextKey = core.SORT_KEYS.indexOf(key) >= 0 ? key : null;
    var nextDirection = core.SORT_DIRECTIONS.indexOf(direction) >= 0 ? direction : 'none';
    if (!nextKey || nextDirection === 'none') {
      nextKey = null;
      nextDirection = 'none';
    }

    // Only the first sort of a cycle captures the manual order: switching
    // columns or directions keeps the same baseline, so 'none' always returns
    // to where the list was before sorting started.
    if (nextDirection !== 'none' && !isSortActive()) {
      captureSortBaseline();
    }

    state.sort = { key: nextKey, direction: nextDirection };
    return applySortOrder(options);
  }

  /** The next direction of the three-state header cycle. */
  function nextSortDirection(key) {
    if (!isSortActive() || state.sort.key !== key) {
      return SORT_DIRECTION_CYCLE[0]; // asc
    }
    if (state.sort.direction === 'asc') {
      return 'desc';
    }
    return 'none';
  }

  /** One click of a column header: asc -> desc -> none -> asc ... */
  function cycleSort(key, options) {
    return setSort(key, nextSortDirection(key), options);
  }

  /** The sort buttons, in markup order, with the key each one drives. */
  function sortButtonEntries() {
    var entries = [];
    for (var i = 0; i < SORT_BUTTONS.length; i += 1) {
      var spec = SORT_BUTTONS[i];
      var el = byId(spec.id);
      if (!el) {
        continue;
      }
      var attributeKey = typeof el.getAttribute === 'function' ? el.getAttribute('data-sort-key') : null;
      entries.push({
        key: core.SORT_KEYS.indexOf(attributeKey) >= 0 ? attributeKey : spec.key,
        el: el
      });
    }
    return entries;
  }

  /**
   * Paint the headers: .is-active + data-direction (the CSS arrow) on the
   * applied column, aria-pressed for the toggle state and aria-sort for
   * assistive tech. Titles describe what the next click does.
   */
  function syncSortUi() {
    var entries = refs.sortButtons || [];
    for (var i = 0; i < entries.length; i += 1) {
      var el = entries[i].el;
      var label = sortLabel(entries[i].key);
      var active = isSortActive() && state.sort.key === entries[i].key;
      if (!el) {
        continue;
      }

      toggleClass(el, 'is-active', active);
      if (active) {
        var ascending = state.sort.direction !== 'desc';
        el.setAttribute('data-direction', ascending ? 'asc' : 'desc');
        el.setAttribute('aria-pressed', 'true');
        el.setAttribute('aria-sort', ascending ? 'ascending' : 'descending');
        el.setAttribute('aria-label', 'Sort by ' + label + ', ' + (ascending ? 'ascending' : 'descending'));
        el.title = ascending
          ? 'Sorted by ' + label + ' ascending; click for descending'
          : 'Sorted by ' + label + ' descending; click to clear the sort';
      } else {
        if (typeof el.removeAttribute === 'function') {
          el.removeAttribute('data-direction');
        }
        el.setAttribute('aria-pressed', 'false');
        el.setAttribute('aria-sort', 'none');
        el.setAttribute('aria-label', 'Sort by ' + label);
        el.title = 'Sort by ' + label;
      }
    }
  }

  function initSort() {
    var entries = refs.sortButtons || [];
    for (var i = 0; i < entries.length; i += 1) {
      (function (entry) {
        if (!entry.el) {
          return;
        }
        entry.el.addEventListener('click', function () {
          cycleSort(entry.key);
        });
      })(entries[i]);
    }
    syncSortUi();
  }

  /**
   * clearSort() — drop an applied column sort without restoring the baseline.
   * Used when something else takes over the order (a manual drag, a .m3u
   * import, an emptied library). Returns true when a sort was active.
   */
  function clearSort(options) {
    var wasActive = isSortActive();
    state.sort = { key: null, direction: 'none' };
    state.sortBaseline = null;
    syncSortUi();
    if (wasActive && options && options.silent !== true) {
      setStatus(SORT_CLEARED, false);
    }
    return wasActive;
  }

  /**
   * Fold a new import into an active column sort (re-sort only: the caller
   * still renumbers, rebuilds, renders and saves). The new tracks were appended
   * to the manual baseline too, so 'none' still restores the pre-sort order.
   * Returns true when a sort was applied.
   */
  function refreshSortAfterImport() {
    if (!isSortActive()) {
      return false;
    }
    syncSortBaseline();
    state.tracks = core.sortTracks(state.tracks, state.sort.key, state.sort.direction);
    return true;
  }

  /**
   * A duration probe just learned a length, so a duration sort may be stale.
   * Re-apply it (quietly, with the whole pipeline) once the probe batch has
   * drained — probing must never block playback, and only this one column can
   * be affected.
   */
  function refreshSortAfterProbes() {
    if (!isSortActive() || state.sort.key !== 'duration') {
      return false;
    }
    applySortOrder({ silent: true });
    return true;
  }

  /* --- Compact list density (session only) ------------------------------- */

  /**
   * setCompact(on) — toggle the `.compact` class on #playlist. Rows get
   * shorter/tighter via CSS; the choice is deliberately session-only (it is not
   * part of the persisted settings) and survives re-renders because it lives on
   * the list element, which is never rebuilt.
   */
  function setCompact(on, options) {
    state.compact = !!on;
    toggleClass(refs.playlist, 'compact', state.compact);
    syncDensityUi();
    if (!options || options.silent !== true) {
      setStatus(state.compact ? DENSITY_ON : DENSITY_OFF, false);
    }
    return state.compact;
  }

  function toggleDensity(options) {
    return setCompact(!state.compact, options);
  }

  function syncDensityUi() {
    var el = refs.densityToggle;
    if (!el) {
      return;
    }
    toggleClass(el, 'is-active', state.compact);
    el.setAttribute('aria-pressed', state.compact ? 'true' : 'false');
    el.title = state.compact ? 'Switch to comfortable list density' : 'Toggle compact list density';
  }

  function initDensity() {
    if (refs.densityToggle) {
      refs.densityToggle.addEventListener('click', function () {
        toggleDensity();
      });
    }
    // Paint the button and make sure the list matches state.compact on boot.
    setCompact(state.compact, { silent: true });
  }

  /* --- .m3u export ------------------------------------------------------- */

  /** 'music-player-YYYYMMDD-HHMM.m3u' (a plain ASCII name for every browser). */
  function exportFileName(now) {
    var date = now instanceof Date ? now : new Date();
    function padTwo(value) {
      return value < 10 ? '0' + value : String(value);
    }
    return 'music-player-' + date.getFullYear() + padTwo(date.getMonth() + 1) + padTwo(date.getDate()) +
      '-' + padTwo(date.getHours()) + padTwo(date.getMinutes()) + '.m3u';
  }

  /** A Blob for the playlist text, or null when Blob is unavailable. */
  function playlistBlob(text) {
    if (typeof Blob !== 'function') {
      return null;
    }
    try {
      return new Blob([text], { type: M3U_MIME });
    } catch (error) {
      return null;
    }
  }

  /**
   * downloadUrlFor(text) — blob: URL when possible, data: URL as the fallback
   * (a browser without a Blob constructor can still export).
   */
  function downloadUrlFor(text) {
    var blob = playlistBlob(text);
    if (blob) {
      var url = createObjectUrl(blob);
      if (url) {
        return { url: url, blob: blob, temporary: true };
      }
    }
    return { url: 'data:' + M3U_MIME + ';charset=utf-8,' + encodeURIComponent(text), blob: null, temporary: false };
  }

  /** Revoke a download URL once the browser has had a moment to read it. */
  function scheduleObjectUrlRevoke(url) {
    var revoke = function () {
      revokeObjectUrl(url);
    };
    if (typeof setTimeout !== 'function') {
      revoke();
      return;
    }
    try {
      setTimeout(revoke, EXPORT_REVOKE_DELAY_MS);
    } catch (error) {
      revoke(); // no timers: still never leak the URL
    }
  }

  /** Hand `url` to the browser as a download named `name`. */
  function triggerDownload(url, name) {
    var link = document.createElement('a');
    link.className = 'visually-hidden';
    link.setAttribute('href', url);
    link.setAttribute('download', name);
    link.setAttribute('rel', 'noopener');
    link.href = url;
    link.download = name;

    var parent = document.body || document.documentElement;
    if (parent && typeof parent.appendChild === 'function') {
      parent.appendChild(link);
    }
    try {
      link.click();
    } catch (error) {
      /* the link is still in the document for a manual save */
    }
    if (parent && typeof parent.removeChild === 'function') {
      try {
        parent.removeChild(link);
      } catch (error) {
        /* already detached */
      }
    }
    return link;
  }

  /**
   * exportM3U() — write the current playlist as an extended .m3u (#EXTM3U +
   * one #EXTINF per track followed by its original file name) and start the
   * download. Returns {fileName, text, url} (or null when there is nothing to
   * export).
   */
  function exportM3U() {
    if (!state.tracks.length) {
      setStatus('There is nothing to export yet.', true);
      return null;
    }

    var text = core.serializeM3U(state.tracks);
    var fileName = exportFileName();
    var download = downloadUrlFor(text);
    if (!download.url) {
      setStatus('The playlist could not be exported.', true);
      return null;
    }

    triggerDownload(download.url, fileName);
    if (download.temporary) {
      scheduleObjectUrlRevoke(download.url);
    }
    setStatus('Exported ' + countLabel(state.tracks.length, 'track') + ' to ' + fileName + '.');
    return { fileName: fileName, text: text, url: download.url, blob: download.blob };
  }

  /* --- .m3u import ------------------------------------------------------- */

  /** Lower-cased name used to match a playlist entry against the library. */
  function playlistMatchKey(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  /**
   * matchPlaylistEntries(entries) — pair parsed .m3u entries with library
   * tracks by file name, case-insensitively, in file order. Each track is used
   * at most once (a library track cannot appear twice under one id), so a
   * repeated name falls through to the next copy or is reported as unmatched.
   */
  function matchPlaylistEntries(entries) {
    var byName = {};
    var index;
    for (index = 0; index < state.tracks.length; index += 1) {
      var track = state.tracks[index];
      var key = playlistMatchKey(track.name);
      if (!key) {
        continue;
      }
      if (!byName[key]) {
        byName[key] = [];
      }
      byName[key].push(track);
    }

    var matched = [];
    var unmatched = [];
    for (index = 0; index < entries.length; index += 1) {
      var entry = entries[index] || {};
      var name = entry.name || entry.path || '';
      var bucket = byName[playlistMatchKey(entry.name || entry.path)];
      if (!bucket || !bucket.length) {
        unmatched.push(name);
        continue;
      }
      matched.push(bucket.shift());
    }
    return { matched: matched, unmatched: unmatched };
  }

  /** #status copy for an import: how many matched, and which names did not. */
  function reportM3UImport(entryCount, matchedCount, unmatched) {
    var preview = unmatched.slice(0, M3U_UNMATCHED_PREVIEW).join(', ');
    if (unmatched.length > M3U_UNMATCHED_PREVIEW) {
      preview += ' and ' + (unmatched.length - M3U_UNMATCHED_PREVIEW) + ' more';
    }

    if (matchedCount === 0) {
      setStatus(
        'No tracks from that playlist are in your library' +
          (unmatched.length ? ' (' + preview + ')' : '') + '.',
        true
      );
      return;
    }

    var message = 'Imported ' + countLabel(matchedCount, 'track');
    if (matchedCount !== entryCount) {
      message += ' of ' + entryCount;
    }
    if (unmatched.length) {
      message += ' \u00b7 not in your library: ' + preview;
    }
    setStatus(message, false);
  }

  /**
   * importM3U(text) — parse an .m3u playlist, match its file names against the
   * library and *replace* the playlist with the matched tracks in file order.
   * Unmatched names are reported in #status. Returns
   * {entries, matched, unmatched} (arrays of tracks / names).
   */
  function importM3U(text) {
    var entries = core.parseM3U(text);
    if (!entries.length) {
      setStatus('That playlist has no tracks in it.', true);
      return { entries: 0, matched: [], unmatched: [] };
    }

    var result = matchPlaylistEntries(entries);
    replaceLibrary(result.matched);
    reportM3UImport(entries.length, result.matched.length, result.unmatched);
    return { entries: entries.length, matched: result.matched, unmatched: result.unmatched };
  }

  /** readPlaylistText(file) — the file's text, or null. Never rejects. */
  function readPlaylistText(file) {
    if (!file) {
      return Promise.resolve(null);
    }
    if (typeof file.text === 'function') {
      try {
        var pending = file.text();
        if (pending && typeof pending.then === 'function') {
          return pending.then(function (text) {
            return typeof text === 'string' ? text : null;
          }, function () {
            return null;
          });
        }
      } catch (error) {
        /* fall through to FileReader */
      }
    }
    if (typeof FileReader !== 'function') {
      return Promise.resolve(null);
    }
    return new Promise(function (resolve) {
      var reader = null;
      try {
        reader = new FileReader();
      } catch (error) {
        resolve(null);
        return;
      }
      reader.onload = function () {
        resolve(typeof reader.result === 'string' ? reader.result : null);
      };
      reader.onerror = function () {
        resolve(null);
      };
      try {
        reader.readAsText(file);
      } catch (error) {
        resolve(null);
      }
    });
  }

  /** importM3UFile(file) — read then import; a read failure is reported. */
  function importM3UFile(file) {
    return readPlaylistText(file).then(function (text) {
      if (typeof text !== 'string') {
        setStatus('That playlist could not be read.', true);
        return null;
      }
      return importM3U(text);
    }, function () {
      setStatus('That playlist could not be read.', true);
      return null;
    });
  }

  /** #import-m3u: open the hidden .m3u picker. */
  function openM3UPicker() {
    if (!refs.m3uInput || typeof refs.m3uInput.click !== 'function') {
      setStatus('This browser cannot open a file picker.', true);
      return false;
    }
    try {
      refs.m3uInput.value = '';
    } catch (error) {
      /* some browsers refuse; harmless */
    }
    refs.m3uInput.click();
    return true;
  }

  function onM3UInputChange(event) {
    var input = event && event.target ? event.target : refs.m3uInput;
    var file = input && input.files && input.files.length ? input.files[0] : null;
    // Reset the input so picking the same playlist again fires another change.
    if (input) {
      try {
        input.value = '';
      } catch (error) {
        /* some browsers refuse; harmless */
      }
    }
    if (!file) {
      return null; // cancelled picker
    }
    return importM3UFile(file);
  }

  function initM3U() {
    if (refs.exportM3u) {
      refs.exportM3u.addEventListener('click', function () {
        exportM3U();
      });
    }
    if (refs.importM3u) {
      refs.importM3u.addEventListener('click', function () {
        openM3UPicker();
      });
    }
    if (refs.m3uInput) {
      refs.m3uInput.addEventListener('change', onM3UInputChange);
    }
  }

  /* --- Playlist editing wiring ------------------------------------------ */

  /**
   * The row actions (play-next, remove) live on the list (delegation) like row
   * selection, so a re-render never leaves a stale listener behind. The
   * playback handler runs first and already ignores clicks on them.
   */
  function onPlaylistActionClick(event) {
    var target = event ? event.target : null;
    if (!target || typeof target.closest !== 'function') {
      return false;
    }

    var queueAction = target.closest('.play-next');
    if (queueAction) {
      return playNextTrack(trackIdFromAction(queueAction));
    }

    var removeAction = target.closest('.remove-track');
    if (!removeAction) {
      return false;
    }
    return removeTrackById(trackIdFromAction(removeAction));
  }

  /** The track id an action button belongs to (its row first, then itself). */
  function trackIdFromAction(action) {
    var row = rowFromTarget(action);
    return (row && row.getAttribute('data-track-id')) || action.getAttribute('data-track-id');
  }

  function initPlaylistEditing() {
    if (refs.playlist) {
      refs.playlist.addEventListener('click', onPlaylistActionClick);
      refs.playlist.addEventListener('dragstart', onRowDragStart);
      refs.playlist.addEventListener('dragover', onRowDragOver);
      refs.playlist.addEventListener('dragleave', onRowDragLeave);
      refs.playlist.addEventListener('drop', onRowDrop);
      refs.playlist.addEventListener('dragend', onRowDragEnd);
    }
  }

  /* --- Shuffle and repeat ----------------------------------------------- */

  /**
   * sanitizeShuffledOrder(order, length) -> new array
   *
   * Keeps only unique, whole indices that still point at a track. Anything
   * left over from a longer library (e.g. after removing tracks) is dropped
   * here, so resolveNext/resolvePrev never see a stale position.
   */
  function sanitizeShuffledOrder(order, length) {
    var list = Array.isArray(order) ? order : [];
    var count = length > 0 ? length : 0;
    var seen = {};
    var out = [];
    for (var i = 0; i < list.length; i += 1) {
      var value = list[i];
      if (typeof value !== 'number' || !isFinite(value) || Math.trunc(value) !== value) {
        continue;
      }
      if (value < 0 || value >= count || seen[value]) {
        continue;
      }
      seen[value] = true;
      out.push(value);
    }
    return out;
  }

  /**
   * completeShuffledOrder(order, length) -> new array
   *
   * Repairs an order that no longer covers the library: the surviving
   * positions keep their relative order (that continuity is what "shuffle
   * stays consistent" means) and freshly added tracks are folded in at random
   * positions.
   */
  function completeShuffledOrder(order, length) {
    var clean = sanitizeShuffledOrder(order, length);
    if (clean.length === length) {
      return clean;
    }
    var seen = {};
    var index;
    for (index = 0; index < clean.length; index += 1) {
      seen[clean[index]] = true;
    }
    var missing = [];
    for (index = 0; index < length; index += 1) {
      if (!seen[index]) {
        missing.push(index);
      }
    }
    return clean.concat(core.buildShuffledOrder(missing));
  }

  /**
   * rebuildShuffledOrder() — draw a fresh shuffle order for the current
   * library. Called when shuffle is switched on and whenever the library
   * changes (import/clear/load/remove/reorder) while shuffle is on. Does
   * nothing (and empties the order) while shuffle is off.
   */
  function rebuildShuffledOrder() {
    if (!state.shuffle || state.tracks.length === 0) {
      state.shuffledOrder = [];
      return state.shuffledOrder;
    }
    state.shuffledOrder = core.buildShuffledOrder(state.tracks.length);
    return state.shuffledOrder;
  }

  /**
   * shuffledOrderForUse() — the order handed to resolveNext/resolvePrev.
   * Always a sanitized permutation of the current library; repaired in place
   * when the library grew or shrank behind our back.
   */
  function shuffledOrderForUse() {
    if (!state.shuffle) {
      state.shuffledOrder = [];
      return state.shuffledOrder;
    }
    if (state.tracks.length === 0) {
      state.shuffledOrder = [];
      return state.shuffledOrder;
    }
    state.shuffledOrder = completeShuffledOrder(state.shuffledOrder, state.tracks.length);
    return state.shuffledOrder;
  }

  function normaliseRepeatMode(mode) {
    return REPEAT_CYCLE.indexOf(mode) >= 0 ? mode : 'off';
  }

  function setShuffle(on, options) {
    state.shuffle = on === true;
    rebuildShuffledOrder();
    syncShuffleUi();
    saveSettings();
    if (!options || options.silent !== true) {
      setStatus(state.shuffle ? SHUFFLE_ON : SHUFFLE_OFF, false);
    }
  }

  function toggleShuffle() {
    setShuffle(!state.shuffle);
    return state.shuffle;
  }

  /** off -> all -> one -> off */
  function setRepeatMode(mode, options) {
    state.repeatMode = normaliseRepeatMode(mode);
    syncRepeatUi();
    saveSettings();
    if (!options || options.silent !== true) {
      setStatus(REPEAT_STATUS[state.repeatMode], false);
    }
  }

  function cycleRepeatMode() {
    var position = REPEAT_CYCLE.indexOf(normaliseRepeatMode(state.repeatMode));
    setRepeatMode(REPEAT_CYCLE[(position + 1) % REPEAT_CYCLE.length]);
    return state.repeatMode;
  }

  function syncShuffleUi() {
    var button = refs.shuffle;
    if (!button) {
      return;
    }
    toggleClass(button, 'is-active', state.shuffle);
    if (typeof button.setAttribute === 'function') {
      button.setAttribute('aria-pressed', state.shuffle ? 'true' : 'false');
      button.setAttribute('aria-label', state.shuffle ? 'Shuffle on' : 'Shuffle off');
    }
    button.title = state.shuffle ? 'Shuffle on' : 'Shuffle off';
  }

  function syncRepeatUi() {
    var button = refs.repeat;
    if (!button) {
      return;
    }
    var mode = normaliseRepeatMode(state.repeatMode);
    // repeat-all and repeat-one both count as "repeat is on"; the extra
    // .is-repeat-one class lets CSS badge the one-track mode.
    toggleClass(button, 'is-active', mode !== 'off');
    toggleClass(button, 'is-repeat-one', mode === 'one');
    if (typeof button.setAttribute === 'function') {
      button.setAttribute('aria-pressed', mode === 'off' ? 'false' : 'true');
      button.setAttribute('aria-label', REPEAT_LABELS[mode]);
      button.setAttribute('data-repeat-mode', mode);
    }
    button.title = REPEAT_LABELS[mode];
  }

  /* --- Play queue (upNext) and history ---------------------------------- */

  /** The track record for an id, or null when it is no longer in the library. */
  function trackById(id) {
    var index = indexOfTrackId(id);
    return index < 0 ? null : state.tracks[index];
  }

  /**
   * recordPlayedTrack(trackId) — remember the track we are leaving, newest
   * first, capped at HISTORY_LIMIT. A repeat-one restart of the same track is
   * not a real transition, so an id that already sits on top is not repeated.
   * The history list in the queue panel is repainted.
   */
  function recordPlayedTrack(trackId) {
    var id = trackId ? String(trackId) : '';
    if (!id || state.history[0] === id) {
      return state.history;
    }
    state.history = core.recordHistory(state.history, id, core.HISTORY_LIMIT);
    renderQueuePanel();
    return state.history;
  }

  /**
   * enqueueUpNext(trackId, position?) — put a track at the head of the queue
   * ('next'), at the end (default) or at a numeric position. Ids that are
   * already queued are ignored. Returns true when the queue changed; the
   * "up next" list is repainted whenever it does.
   */
  function enqueueUpNext(trackId, position) {
    var id = trackId && typeof trackId === 'object' ? trackId.id : trackId;
    var next = core.enqueueTrack(state.upNext, id, position);
    if (next.length === state.upNext.length) {
      return false;
    }
    state.upNext = next;
    renderQueuePanel();
    return true;
  }

  /**
   * playNextTrack(trackId) — the #playlist .play-next action. It only feeds the
   * play queue: playback does not start, the current track does not change and
   * no audio element is created. Returns true when the queue changed.
   */
  function playNextTrack(trackId) {
    var id = trackId && typeof trackId === 'object' ? trackId.id : trackId;
    var track = trackById(id);
    if (!track) {
      return false; // a stale row: that track has left the library
    }
    if (!enqueueUpNext(track.id, 'next')) {
      setStatus('"' + displayTitle(track) + '" is already in the play queue.', false);
      return false;
    }
    setStatus('"' + displayTitle(track) + '" will play next.', false);
    return true;
  }

  /**
   * clearPlayQueue() — the #clear-queue action: forget the queued tracks. The
   * history is left alone (it is a record of what played, not a queue) and the
   * current track keeps playing. Returns how many entries were dropped.
   */
  function clearPlayQueue() {
    var dropped = state.upNext.length;
    state.upNext = [];
    renderQueuePanel();
    setStatus(
      dropped ? 'Cleared ' + countLabel(dropped, 'queued track') + '.' : 'The play queue is already empty.',
      false
    );
    return dropped;
  }

  /**
   * playFromUpNext() — drain the play queue. Entries whose track has left the
   * library are dropped instead of played. Returns true when a queued track
   * was started (it becomes the current track through transitionTo).
   */
  function playFromUpNext() {
    var played = false;
    while (state.upNext.length > 0) {
      var step = core.dequeueTrack(state.upNext);
      state.upNext = step.upNext;
      var track = trackById(step.trackId);
      if (track) {
        transitionTo(track, { crossfade: true });
        played = true;
        break;
      }
    }
    renderQueuePanel(); // the queue shrank, whether or not it held a live track
    return played;
  }

  /**
   * playFromHistory() — manual previous is history-aware: the most recent
   * entry is the track we came from. Stale ids (removed tracks) and the
   * current track are skipped. Returns true when a track was started.
   */
  function playFromHistory() {
    var played = false;
    while (state.history.length > 0) {
      var step = core.popHistory(state.history);
      state.history = step.history;
      var track = trackById(step.trackId);
      if (track && track.id !== activeTrackId) {
        transitionTo(track, { crossfade: true });
        played = true;
        break;
      }
    }
    renderQueuePanel();
    return played;
  }

  /* --- Playback: the primary audio element ------------------------------ */

  /**
   * True when `audioEl` is the element that should drive the player UI.
   *
   * During a crossfade the incoming element is already the selected track, so
   * its timeupdate/play/pause/ended events own the seek bar and play state; the
   * outgoing element is ignored even though it is still the `currentAudio`
   * reference until the fade completes.
   */
  function isActiveAudio(audioEl) {
    if (!audioEl) {
      return false;
    }
    if (activeCrossfade) {
      if (audioEl === activeCrossfade.incoming) {
        return true;
      }
      if (audioEl === activeCrossfade.outgoing) {
        return false;
      }
    }
    return audioEl === currentAudio;
  }

  /**
   * The element the player controls (seek, play/pause) should currently target:
   * the incoming crossfade element while a fade is in flight, otherwise the
   * primary element.
   */
  function getUiAudio() {
    if (activeCrossfade && activeCrossfade.incoming) {
      return activeCrossfade.incoming;
    }
    return currentAudio;
  }

  /** True when `audioEl` is the temporary element of the in-flight crossfade. */
  function isCrossfadeIncoming(audioEl) {
    return !!audioEl && !!activeCrossfade && activeCrossfade.incoming === audioEl;
  }

  /** Set an audio element's volume/muted state without ever throwing. */
  function setElementVolume(audioEl, volume, muted) {
    if (!audioEl) {
      return;
    }
    try {
      audioEl.volume = core.clampVolume(volume);
    } catch (error) {
      /* a refused volume assignment must not break playback */
    }
    try {
      audioEl.muted = muted === undefined ? state.muted === true : muted === true;
    } catch (error) {
      /* a refused muted assignment must not break playback */
    }
  }

  /** Create (or reuse) the temporary audio element a crossfade needs. */
  function createTemporaryAudioElement() {
    if (spareAudio) {
      var reused = spareAudio;
      spareAudio = null;
      return reused;
    }
    try {
      return new Audio();
    } catch (error) {
      return null;
    }
  }

  /** Keep a released crossfade element for the next fade instead of dropping it. */
  function retainSpareAudio(audioEl) {
    if (audioEl && audioEl !== currentAudio) {
      spareAudio = audioEl;
    }
  }

  /** Pause, unload and detach a temporary audio element after a crossfade. */
  function releaseTemporaryAudio(audioEl) {
    if (!audioEl) {
      return;
    }
    try {
      if (typeof audioEl.pause === 'function') {
        audioEl.pause();
      }
    } catch (error) {
      /* already stopped */
    }
    try {
      if (typeof audioEl.removeAttribute === 'function') {
        audioEl.removeAttribute('src');
      } else {
        audioEl.src = '';
      }
    } catch (error) {
      /* already released */
    }
    try {
      if (typeof audioEl.load === 'function') {
        audioEl.load();
      }
    } catch (error) {
      /* release is best effort */
    }
    try {
      audioEl.preload = 'none';
    } catch (error) {
      /* release is best effort */
    }
  }

  function indexOfTrackId(id) {
    if (!id) {
      return -1;
    }
    for (var i = 0; i < state.tracks.length; i += 1) {
      if (state.tracks[i].id === id) {
        return i;
      }
    }
    return -1;
  }

  /** The track the player bar is showing, or null when nothing is selected. */
  function currentTrack() {
    var index = state.currentIndex;
    if (index < 0 || index >= state.tracks.length) {
      return null;
    }
    return state.tracks[index];
  }

  /** Point the player at `track` (or at nothing) and keep currentIndex in step. */
  function setActiveTrack(track) {
    activeTrackId = track ? track.id : null;
    state.currentIndex = track ? indexOfTrackId(track.id) : -1;
  }

  /**
   * Re-derive currentIndex from the active track id. Sorting, reordering and
   * removing tracks all move rows around, so the position has to be recomputed
   * instead of trusted (the id is what actually identifies the audio).
   */
  function syncActiveIndex() {
    if (activeTrackId === null) {
      state.currentIndex = -1;
      return;
    }
    state.currentIndex = indexOfTrackId(activeTrackId);
  }

  /**
   * getCurrentAudio() — the single primary HTMLAudioElement, created on first
   * use. Nothing is created on load, so the page can never auto-play.
   */
  function getCurrentAudio() {
    if (currentAudio) {
      return currentAudio;
    }

    var audio = null;
    try {
      audio = new Audio();
    } catch (error) {
      audio = null;
    }
    if (!audio) {
      setStatus('This browser cannot create an audio element.', true);
      return null;
    }

    audio.preload = 'auto';
    currentAudio = audio;
    bindAudioEvents(audio);
    applyVolume();
    return audio;
  }

  function findAudioBinding(audioEl) {
    for (var i = 0; i < audioBindings.length; i += 1) {
      if (audioBindings[i].el === audioEl) {
        return audioBindings[i];
      }
    }
    return null;
  }

  /**
   * bindAudioEvents(audioEl) — attach the transport listeners to `audioEl`.
   *
   * Binding an element twice replaces the previous listeners (no duplicates),
   * and every handler ignores events from an element that is not the active
   * one, so a future crossfade can bind a temporary second element without it
   * stealing the player UI.
   */
  function bindAudioEvents(audioEl) {
    if (!audioEl || typeof audioEl.addEventListener !== 'function') {
      return;
    }
    unbindAudioEvents(audioEl);

    var handlers = {
      timeupdate: function () {
        onAudioTimeUpdate(audioEl);
      },
      loadedmetadata: function () {
        onAudioMetadata(audioEl);
      },
      durationchange: function () {
        onAudioMetadata(audioEl);
      },
      play: function () {
        onAudioPlay(audioEl);
      },
      pause: function () {
        onAudioPause(audioEl);
      },
      ended: function () {
        onAudioEnded(audioEl);
      },
      error: function () {
        onAudioError(audioEl);
      }
    };

    var types = Object.keys(handlers);
    for (var i = 0; i < types.length; i += 1) {
      audioEl.addEventListener(types[i], handlers[types[i]]);
    }
    audioBindings.push({ el: audioEl, handlers: handlers });
  }

  /** unbindAudioEvents(audioEl) — remove exactly the listeners we added. */
  function unbindAudioEvents(audioEl) {
    var binding = findAudioBinding(audioEl);
    if (!binding) {
      return;
    }
    var types = Object.keys(binding.handlers);
    for (var i = 0; i < types.length; i += 1) {
      if (typeof audioEl.removeEventListener === 'function') {
        audioEl.removeEventListener(types[i], binding.handlers[types[i]]);
      }
    }
    audioBindings.splice(audioBindings.indexOf(binding), 1);
  }

  /**
   * Push state.volume / state.muted onto the active element(s).
   *
   * Outside a crossfade this is the primary element. During a crossfade the
   * ramp owns the outgoing volume, so only `muted` is applied to the outgoing
   * element; the incoming element's ramp target is updated and it keeps being
   * ramped by the next animation frame.
   */
  function applyVolume() {
    var targetVolume = core.clampVolume(state.volume);

    if (activeCrossfade) {
      activeCrossfade.targetVolume = targetVolume;
      if (activeCrossfade.incoming) {
        setElementVolume(activeCrossfade.incoming, activeCrossfade.incoming.volume, state.muted);
      }
      if (activeCrossfade.outgoing) {
        setElementVolume(activeCrossfade.outgoing, activeCrossfade.outgoing.volume, state.muted);
      }
      return;
    }

    if (!currentAudio) {
      return; // getCurrentAudio() applies the stored values when it creates it
    }
    setElementVolume(currentAudio, targetVolume, state.muted);
  }

  /** Derive "is it playing" from the element when it can tell us. */
  function deriveIsPlaying(audioEl) {
    if (!audioEl) {
      return false;
    }
    // Chrome can leave paused === false after a media error and even fire a
    // 'play' event for the failed load, so a failed element is never playing.
    if (audioEl.error) {
      return false;
    }
    if (typeof audioEl.paused === 'boolean') {
      return !audioEl.paused && audioEl.ended !== true;
    }
    return state.isPlaying;
  }

  /**
   * playAudio(audioEl) — the only place that calls play(). Rejections (autoplay
   * blocks, unsupported files, interruptions) are always handled: the promise
   * gets a .catch and the synchronous throw path reports the same way.
   */
  function playAudio(audioEl) {
    var audio = audioEl || currentAudio;
    if (!audio) {
      return;
    }

    // Route the element through the shared analyser first, so the visualizer is
    // already listening when the audio starts. Best effort: no Web Audio (or a
    // refused source) must never stop playback.
    ensureVisualizerFor(audio);

    var result = null;
    try {
      result = audio.play();
    } catch (error) {
      onPlayRejected(audio, error);
      return;
    }

    if (result && typeof result.catch === 'function') {
      result.catch(function (error) {
        // A rejection handler must never reject: callers get no promise back
        // from playAudio(), so anything thrown here would surface as an
        // unhandled rejection with no explanation for the user.
        try {
          onPlayRejected(audio, error);
        } catch (failure) {
          try {
            state.isPlaying = false;
            updatePlayStateUi();
            setStatus(playbackErrorMessage(error), true);
          } catch (ignored) {
            /* the UI is unusable; there is nothing left to report to */
          }
        }
      });
    }

    state.isPlaying = true;
    updatePlayStateUi();
  }

  function onPlayRejected(audioEl, error) {
    // A failed crossfade play falls back to an immediate switch: make the
    // incoming element the primary one (and clean up the outgoing element), then
    // report the failure against the selected track.
    if (isCrossfadeIncoming(audioEl)) {
      completeCrossfade();
    }

    if (audioEl && !isActiveAudio(audioEl)) {
      return; // a superseded element: its failure is not the user's problem
    }
    state.isPlaying = false;
    updatePlayStateUi();

    // play() is aborted when the user pauses it (also mid-crossfade, when the
    // fade is settled and the incoming element paused). That is exactly what
    // was asked for, so it must not be reported as a playback error.
    if (error && error.name === 'AbortError' && audioEl && audioEl.paused !== false) {
      return;
    }

    if (audioEl && audioEl.error && activeTrackId !== null && failedTrackIds[activeTrackId]) {
      // The media-error handler already explained this one in a more useful
      // way; don't replace it with the generic rejection message.
      return;
    }
    setStatus(playbackErrorMessage(error), true);
  }

  function playbackErrorMessage(error) {
    var name = error && error.name ? String(error.name) : '';
    if (name === 'NotAllowedError') {
      return 'Playback blocked by the browser \u2014 press play to start.';
    }
    if (name === 'NotSupportedError') {
      return 'This file cannot be played in this browser.';
    }
    if (name === 'AbortError') {
      return 'Playback was interrupted.';
    }
    return 'Playback could not start.';
  }

  function pausePlayback() {
    // Pausing during a fade first completes the switch so the incoming element
    // becomes the single primary element; then pausing it pauses the music the
    // user is actually hearing.
    if (activeCrossfade) {
      completeCrossfade();
    }
    state.isPlaying = false;
    if (currentAudio && typeof currentAudio.pause === 'function') {
      try {
        currentAudio.pause();
      } catch (error) {
        /* nothing to do: the UI is already showing "paused" */
      }
    }
    updatePlayStateUi();
  }

  /* --- Crossfade (two-element volume ramp, fixed 3-second fade) ---------- */

  function crossfadeNow(timestamp) {
    if (typeof timestamp === 'number' && isFinite(timestamp) && timestamp >= 0) {
      return timestamp;
    }
    try {
      if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {
        return performance.now();
      }
    } catch (error) {
      /* fall through */
    }
    try {
      if (typeof Date !== 'undefined' && Date && typeof Date.now === 'function') {
        return Date.now();
      }
    } catch (error) {
      /* fall through */
    }
    return 0;
  }

  function scheduleCrossfadeFrame(callback) {
    try {
      if (typeof requestAnimationFrame === 'function') {
        return requestAnimationFrame(callback);
      }
    } catch (error) {
      /* fall through to setTimeout */
    }
    try {
      if (typeof setTimeout === 'function') {
        return setTimeout(function () {
          callback(crossfadeNow());
        }, 16);
      }
    } catch (error) {
      return null;
    }
    return null;
  }

  function cancelCrossfadeFrame(frameId) {
    if (frameId === null || frameId === undefined) {
      return;
    }
    try {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(frameId);
        return;
      }
    } catch (error) {
      /* fall through */
    }
    try {
      if (typeof clearTimeout === 'function') {
        clearTimeout(frameId);
      }
    } catch (error) {
      /* already gone */
    }
  }

  function beginCrossfadeRamp() {
    if (!activeCrossfade || activeCrossfade.frameId !== null) {
      return;
    }
    activeCrossfade.frameId = scheduleCrossfadeFrame(crossfadeFrame);
  }

  /**
   * One animation frame of the crossfade: fade the outgoing element down and
   * the incoming element up. Volume ramps only; no decoded buffers or gain
   * nodes are involved.
   */
  function crossfadeFrame(timestamp) {
    var x = activeCrossfade;
    if (!x || x.finished) {
      return;
    }

    var now = crossfadeNow(timestamp);
    if (x.startTime === null) {
      x.startTime = now;
    }
    var elapsed = now - x.startTime;
    if (elapsed < 0) {
      elapsed = 0;
    }
    var progress = Math.min(1, elapsed / CROSSFADE_MS);

    try {
      x.incoming.volume = core.clampVolume(x.targetVolume * progress);
    } catch (error) {
      /* keep the previous volume */
    }
    try {
      x.outgoing.volume = core.clampVolume(x.outgoingStartVolume * (1 - progress));
    } catch (error) {
      /* keep the previous volume */
    }

    if (progress >= 1) {
      completeCrossfade();
      return;
    }

    x.frameId = scheduleCrossfadeFrame(crossfadeFrame);
  }

  /**
   * Finish (or cancel) the in-flight crossfade immediately. The incoming
   * element becomes the one primary element at full volume, the outgoing
   * element is paused/unloaded/disconnected, and no further ramp frames run.
   */
  function completeCrossfade() {
    var x = activeCrossfade;
    if (!x || x.finished) {
      return;
    }
    x.finished = true;
    activeCrossfade = null;
    cancelCrossfadeFrame(x.frameId);

    var incoming = x.incoming;
    var outgoing = x.outgoing;

    try {
      incoming.volume = core.clampVolume(x.targetVolume);
    } catch (error) {
      /* leave the volume where it was */
    }
    try {
      incoming.muted = state.muted === true;
    } catch (error) {
      /* leave muted where it was */
    }
    try {
      // The ramp ends at silence for the outgoing element, however early the
      // fade is settled (completion, fallback or an abort-like teardown).
      outgoing.volume = 0;
    } catch (error) {
      /* leave the volume where it was */
    }

    currentAudio = incoming;
    unbindAudioEvents(outgoing);
    disconnectVisualizerSource(outgoing);
    releaseTemporaryAudio(outgoing);
    retainSpareAudio(outgoing);

    state.isPlaying = deriveIsPlaying(incoming);
    updatePlayStateUi();
    syncSeekUi(incoming);
  }

  /**
   * transitionTo(track, options?) — the single track-change entry point.
   *
   * Loads `track.url` into the primary element, refreshes the player bar, the
   * row highlight and the seek UI, then starts playback with a handled play()
   * promise. With `{crossfade:true}` and a different current track, the old
   * primary element becomes the outgoing element and the new track plays in a
   * temporary second element while the two volumes are ramped over
   * CROSSFADE_MS. Repeat-one restarts of the same track, single-track libraries
   * and first play all stay immediate.
   */
  function transitionTo(track, options) {
    if (!track || !track.url) {
      setStatus('That track cannot be played.', true);
      return null;
    }

    var crossfadeRequested = !!(options && options.crossfade);
    var sameTrack = !!currentAudio && activeTrackId === track.id;
    var canCrossfade = crossfadeRequested &&
      !!currentAudio &&
      !!currentAudio.src &&
      state.tracks.length > 1 &&
      !sameTrack;

    if (!canCrossfade) {
      return immediateTransitionTo(track);
    }
    return startCrossfadeTo(track);
  }

  function immediateTransitionTo(track) {
    // If a previous crossfade is still ramping, settle it first so the incoming
    // element becomes the current one before the next source is loaded.
    if (activeCrossfade) {
      completeCrossfade();
    }

    var audio = getCurrentAudio();
    if (!audio) {
      return null;
    }

    setActiveTrack(track);
    clearTrackFailure(track);
    state.isSeeking = false;

    updateNowPlaying(track);
    updateActiveRow();
    resetSeekUi(track);

    try {
      audio.src = track.url;
    } catch (error) {
      setStatus('That track cannot be played.', true);
      return audio;
    }

    setElementVolume(audio, state.volume, state.muted);
    playAudio(audio);
    return audio;
  }

  function startCrossfadeTo(track) {
    // Replace any in-flight fade first. This also makes the previous incoming
    // element the current one, which is the correct outgoing element for this
    // new transition.
    if (activeCrossfade) {
      completeCrossfade();
    }

    var outgoing = getCurrentAudio();
    if (!outgoing) {
      return immediateTransitionTo(track);
    }

    setActiveTrack(track);
    clearTrackFailure(track);
    state.isSeeking = false;

    updateNowPlaying(track);
    updateActiveRow();
    resetSeekUi(track);

    var incoming = createTemporaryAudioElement();
    if (!incoming) {
      return immediateTransitionTo(track);
    }

    incoming.preload = 'auto';
    incoming.volume = 0;
    incoming.muted = state.muted === true;
    bindAudioEvents(incoming);

    var targetVolume = core.clampVolume(state.volume);
    var crossfade = {
      incoming: incoming,
      outgoing: outgoing,
      targetVolume: targetVolume,
      outgoingStartVolume: targetVolume,
      startTime: null,
      frameId: null,
      finished: false
    };
    activeCrossfade = crossfade;

    try {
      incoming.src = track.url;
    } catch (error) {
      activeCrossfade = null;
      unbindAudioEvents(incoming);
      releaseTemporaryAudio(incoming);
      retainSpareAudio(incoming);
      setStatus('That track cannot be played.', true);
      return immediateTransitionTo(track);
    }

    // Route the incoming element through the analyser while keeping the
    // outgoing element connected, so both stay audible through the fade.
    setupVisualizerFor(incoming, { keepPrevious: true });

    playAudio(incoming);

    if (activeCrossfade !== crossfade) {
      // play() threw synchronously: onPlayRejected has already completed the
      // crossfade and made the incoming element current.
      return incoming;
    }

    beginCrossfadeRamp();
    return incoming;
  }

  /* --- Player bar UI ---------------------------------------------------- */

  function updateNowPlaying(track) {
    if (refs.nowTitle) {
      refs.nowTitle.textContent = track ? displayTitle(track) : NOTHING_PLAYING;
    }
    if (refs.nowArtist) {
      refs.nowArtist.textContent = track ? displayArtist(track) : NO_ARTIST;
    }
    updateMediaSessionMetadata(track);
    updateCoverArt(track);
  }

  /**
   * Cover art is best-effort: the extraction queue fills track.coverUrl, this
   * only paints it (no src = the CSS placeholder shows).
   */
  function updateCoverArt(track) {
    var img = refs.coverArt;
    if (!img) {
      return;
    }
    var url = track && track.coverUrl ? track.coverUrl : '';
    if (url) {
      if (typeof img.setAttribute === 'function') {
        img.setAttribute('src', url);
      } else {
        img.src = url;
      }
      img.alt = displayTitle(track) + ' cover';
      return;
    }
    if (typeof img.removeAttribute === 'function') {
      img.removeAttribute('src');
    } else {
      img.src = '';
    }
    img.alt = '';
  }

  /** Mark/unmark one rendered row as failed (.is-failed). */
  function setRowFailed(trackId, failed) {
    var record = rowByTrackId[trackId];
    if (record && record.row) {
      toggleClass(record.row, 'is-failed', !!failed);
    }
  }

  /** A fresh play attempt clears the previous failure marker for the track. */
  function clearTrackFailure(track) {
    if (!track) {
      return;
    }
    failedTrackIds[track.id] = false;
    setRowFailed(track.id, false);
  }

  /** Keep exactly one row highlighted and expose it to assistive tech. */
  function updateActiveRow() {
    if (!refs.playlist || typeof refs.playlist.querySelectorAll !== 'function') {
      return;
    }
    var activeId = currentTrack() ? activeTrackId : null;
    var rows = refs.playlist.querySelectorAll('.track-row');
    for (var i = 0; i < rows.length; i += 1) {
      var row = rows[i];
      var isActive = !!activeId && row.getAttribute('data-track-id') === activeId;
      toggleClass(row, 'is-current', isActive);
      if (isActive) {
        row.setAttribute('aria-current', 'true');
      } else {
        row.removeAttribute('aria-current');
      }
    }
  }

  function updatePlayStateUi() {
    // The OS/lock-screen play state follows the element, not the other way round.
    updateMediaSessionPlaybackState();
    syncVisualizer();
    var button = refs.playPause;
    if (!button) {
      return;
    }
    toggleClass(button, 'is-playing', state.isPlaying);
    if (typeof button.setAttribute === 'function') {
      button.setAttribute('aria-pressed', state.isPlaying ? 'true' : 'false');
      button.setAttribute('aria-label', state.isPlaying ? 'Pause' : 'Play');
    }
    button.title = state.isPlaying ? 'Pause' : 'Play';
  }

  /* --- Visualizer (one AudioContext, one analyser, one source per element) */

  /**
   * The AudioContext constructor, unprefixed or Safari's old prefixed one.
   * It is looked up lazily so a browser without Web Audio simply has no
   * visualizer (playback is never routed through a graph that does not exist).
   */
  function audioContextConstructor() {
    try {
      if (typeof window === 'undefined' || !window) {
        return null;
      }
      return window.AudioContext || window.webkitAudioContext || null;
    } catch (error) {
      return null;
    }
  }

  /** Close a context we refused to use (never leave a stray one running). */
  function closeAudioContext(context) {
    if (!context || typeof context.close !== 'function') {
      return;
    }
    try {
      var pending = context.close();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function () {});
      }
    } catch (error) {
      /* already closed */
    }
  }

  /**
   * ensureAudioGraph() -> {context, analyser} | null
   *
   * The single AudioContext of the page, created on first use (playback, i.e.
   * inside a user gesture) together with the single AnalyserNode, which is
   * connected to the destination once. Both are reused for the whole session.
   */
  function ensureAudioGraph() {
    if (audioGraph) {
      if (audioGraph.context && audioGraph.context.state !== 'closed') {
        return audioGraph;
      }
      // A closed context can never be revived, and a second AudioContext would
      // need a second MediaElementSource per element (which throws), so the
      // visualizer simply stays off and playback carries on untouched.
      return null;
    }

    var Ctor = audioContextConstructor();
    if (typeof Ctor !== 'function') {
      return null; // no Web Audio: the visualizer stays an idle baseline
    }

    var context = null;
    try {
      context = new Ctor();
    } catch (error) {
      return null;
    }
    if (!context || typeof context.createAnalyser !== 'function') {
      closeAudioContext(context);
      return null;
    }

    var analyser = null;
    try {
      analyser = context.createAnalyser();
    } catch (error) {
      analyser = null;
    }
    if (!analyser) {
      closeAudioContext(context);
      return null;
    }

    try {
      analyser.fftSize = VISUALIZER_FFT_SIZE;
      analyser.smoothingTimeConstant = 0.8;
    } catch (error) {
      /* the defaults still draw something */
    }
    try {
      analyser.connect(context.destination);
    } catch (error) {
      /* an unconnected analyser is silent; see setupVisualizerFor() */
    }

    audioGraph = { context: context, analyser: analyser };
    visualizerData = null;
    return audioGraph;
  }

  /** The MediaElementSource for `audioEl`, created at most once per element. */
  function mediaSourceFor(context, audioEl) {
    var existing = mediaSources.get(audioEl);
    if (existing) {
      return existing;
    }
    var source = null;
    try {
      source = context.createMediaElementSource(audioEl);
    } catch (error) {
      return null; // e.g. already routed by someone else: leave the element be
    }
    if (!source) {
      return null;
    }
    mediaSources.set(audioEl, source);
    return source;
  }

  /**
   * disconnectVisualizerSource(audioEl) — send one element's audio back to
   * nothing (used when a crossfade finishes with the outgoing element).
   * Disconnecting twice is harmless; only the element's routed state is
   * cleared, its (single, permanent) MediaElementSource is kept for reuse.
   */
  function disconnectVisualizerSource(audioEl) {
    var source = mediaSources.get(audioEl);
    if (!source) {
      return false;
    }
    try {
      source.disconnect();
    } catch (error) {
      /* already disconnected */
    }
    connectedSourceElements.delete(audioEl);
    if (activeSourceElement === audioEl) {
      activeSourceElement = null;
    }
    return true;
  }

  /**
   * setupVisualizerFor(audioEl, options?) — route `audioEl` through the shared
   * analyser and draw it.
   *
   * The element's MediaElementSource is created once and reused, and every
   * other element's source is disconnected, so exactly one thing feeds the
   * analyser at a time. options.keepPrevious keeps the outgoing element
   * connected (the crossfade needs both elements audible); call
   * disconnectVisualizerSource(oldEl) when the fade is over.
   *
   * Returns true when `audioEl` feeds the analyser. A browser without Web Audio
   * (or one that refuses the source) returns false and plays normally.
   */
  function setupVisualizerFor(audioEl, options) {
    if (!audioEl) {
      return false;
    }
    var graph = ensureAudioGraph();
    if (!graph) {
      return false;
    }
    var source = mediaSourceFor(graph.context, audioEl);
    if (!source) {
      return false;
    }

    var previous = activeSourceElement;
    var keep = options && options.keepPrevious === true ? previous : null;
    var elements = [];
    mediaSources.forEach(function (value, element) {
      elements.push(element);
    });
    for (var i = 0; i < elements.length; i += 1) {
      if (elements[i] !== audioEl && elements[i] !== keep &&
        connectedSourceElements.has(elements[i])) {
        disconnectVisualizerSource(elements[i]);
      }
    }

    if (connectedSourceElements.has(audioEl)) {
      // Already feeding the analyser: connecting the same nodes twice would
      // change nothing, so the element is simply made active again.
      activeSourceElement = audioEl;
      resumeAudioContext(graph.context);
      startVisualizerLoop();
      return true;
    }

    try {
      source.connect(graph.analyser);
    } catch (error) {
      // Routed through Web Audio but not connected anywhere would be silent:
      // wire it straight to the speakers instead.
      try {
        source.connect(graph.context.destination);
      } catch (ignore) {
        return false;
      }
    }

    connectedSourceElements.add(audioEl);
    activeSourceElement = audioEl;
    resumeAudioContext(graph.context);
    startVisualizerLoop();
    return true;
  }

  /**
   * ensureVisualizerFor(audioEl) — the play path: make sure the element that is
   * about to play is the one feeding the analyser. Waking an element that is
   * already active never re-disconnects anything (that would silence it).
   */
  function ensureVisualizerFor(audioEl) {
    if (!audioEl) {
      return false;
    }
    if (audioGraph && audioGraph.context.state !== 'closed' && activeSourceElement === audioEl &&
      mediaSources.has(audioEl)) {
      resumeAudioContext(audioGraph.context);
      startVisualizerLoop();
      return true;
    }
    return setupVisualizerFor(audioEl);
  }

  /** A paused context is silent: ask it to resume, ignore refusals. */
  function resumeAudioContext(context) {
    var ctx = context || (audioGraph ? audioGraph.context : null);
    if (!ctx || typeof ctx.resume !== 'function') {
      return;
    }
    // 'suspended' (autoplay policy) and Safari's 'interrupted' (a phone call,
    // another app taking the session) both go silent until resume() is called;
    // a running context needs nothing and a closed one can never come back.
    if (ctx.state === 'running' || ctx.state === 'closed') {
      return;
    }
    try {
      var pending = ctx.resume();
      if (pending && typeof pending.catch === 'function') {
        pending.catch(function () {});
      }
    } catch (error) {
      /* autoplay policy said no: playback keeps going, the bars stay idle */
    }
  }

  /** True while audio is genuinely coming out of the active element. */
  function visualizerIsPlaying() {
    return deriveIsPlaying(activeSourceElement || currentAudio);
  }

  function visualizerContext() {
    if (visualizerCtx2d) {
      return visualizerCtx2d;
    }
    var canvas = refs.visualizer;
    if (!canvas || typeof canvas.getContext !== 'function') {
      return null;
    }
    try {
      visualizerCtx2d = canvas.getContext('2d') || null;
    } catch (error) {
      visualizerCtx2d = null;
    }
    return visualizerCtx2d;
  }

  /** Match the backing store to the CSS box (crisp bars on HiDPI screens). */
  function syncCanvasBackingStore(canvas) {
    var dpr = numberOr(typeof window !== 'undefined' ? window.devicePixelRatio : 1, 1);
    if (!(dpr > 0)) {
      dpr = 1;
    }
    if (dpr > 2) {
      dpr = 2; // beyond 2x the extra pixels buy nothing
    }
    var cssWidth = numberOr(canvas.clientWidth, 0);
    var cssHeight = numberOr(canvas.clientHeight, 0);
    var width = numberOr(canvas.width, 0);
    var height = numberOr(canvas.height, 0);
    if (cssWidth > 0 && cssHeight > 0) {
      width = Math.round(cssWidth * dpr);
      height = Math.round(cssHeight * dpr);
    }
    if (!(width > 0)) {
      width = 180; // the attribute size in index.html
    }
    if (!(height > 0)) {
      height = 56;
    }
    if (canvas.width !== width) {
      canvas.width = width;
    }
    if (canvas.height !== height) {
      canvas.height = height;
    }
    return { width: width, height: height, dpr: dpr };
  }

  /**
   * Bar colour when the theme's --accent cannot be resolved. The canvas'
   * inherited ink is read back from the cascade instead of being hard-coded:
   * design/tokens.css stays the only file in the app that names a colour.
   */
  function inheritedInkColor(el) {
    try {
      if (typeof getComputedStyle === 'function' && el) {
        return String(getComputedStyle(el).color || '').trim();
      }
    } catch (error) {
      // No cascade available (which is why we are here): fall through.
    }
    return '';
  }

  /** Resolve the theme accent once per animation burst (not once per frame). */
  function visualizerBarColor() {
    if (visualizerAccent) {
      return visualizerAccent;
    }
    var accent = '';
    try {
      if (typeof getComputedStyle === 'function' && typeof document !== 'undefined' &&
        document.documentElement) {
        accent = String(getComputedStyle(document.documentElement)
          .getPropertyValue('--accent') || '').trim();
      }
    } catch (error) {
      accent = '';
    }
    visualizerAccent = accent || inheritedInkColor(refs.visualizer) ||
      inheritedInkColor(typeof document !== 'undefined' ? document.body : null);
    return visualizerAccent;
  }

  /**
   * readVisualizerLevels(analyser) — one 0-1 value per bar. The lower
   * VISUALIZER_BAND of the spectrum is averaged so the bars follow the music
   * instead of flickering on a single bin.
   */
  function readVisualizerLevels(analyser) {
    if (!analyser || typeof analyser.getByteFrequencyData !== 'function') {
      return null;
    }
    var bins = numberOr(analyser.frequencyBinCount, 0);
    if (!(bins > 0)) {
      return null;
    }
    if (!visualizerData || visualizerData.length !== bins) {
      try {
        visualizerData = new Uint8Array(bins);
      } catch (error) {
        visualizerData = null;
        return null;
      }
    }
    try {
      analyser.getByteFrequencyData(visualizerData);
    } catch (error) {
      return null;
    }

    var bars = Math.min(VISUALIZER_BARS, bins);
    var usable = Math.max(bars, Math.floor(bins * VISUALIZER_BAND));
    var levels = [];
    for (var i = 0; i < bars; i += 1) {
      var start = Math.floor((i * usable) / bars);
      var end = Math.max(start + 1, Math.floor(((i + 1) * usable) / bars));
      var sum = 0;
      var count = 0;
      for (var j = start; j < end && j < bins; j += 1) {
        sum += visualizerData[j];
        count += 1;
      }
      levels.push(count > 0 ? sum / count / 255 : 0);
    }
    return levels;
  }

  /**
   * drawVisualizer(levels) — paint one frame. `levels` is null for the idle
   * baseline (all bars at their minimum height). Returns false when the canvas
   * cannot be drawn on, so the animation loop stops instead of spinning.
   */
  function drawVisualizer(levels) {
    var canvas = refs.visualizer;
    var ctx = visualizerContext();
    if (!canvas || !ctx || typeof ctx.fillRect !== 'function') {
      return false;
    }
    var store = syncCanvasBackingStore(canvas);
    var width = store.width;
    var height = store.height;
    var gap = Math.max(1, Math.round(2 * store.dpr));
    var bars = levels && levels.length ? Math.min(levels.length, VISUALIZER_BARS) : VISUALIZER_BARS;
    var span = width - gap * (bars - 1);
    var barWidth = Math.max(1, Math.floor(span / bars));
    var bottom = Math.max(1, height - gap);
    var minHeight = Math.max(1, Math.round(height * VISUALIZER_IDLE_LEVEL));
    if (minHeight > bottom) {
      minHeight = bottom;
    }

    if (typeof ctx.clearRect === 'function') {
      ctx.clearRect(0, 0, width, height);
    }
    ctx.fillStyle = visualizerBarColor();

    for (var i = 0; i < bars; i += 1) {
      var level = levels ? numberOr(levels[i], 0) : 0;
      if (level < 0) {
        level = 0;
      } else if (level > 1) {
        level = 1;
      }
      var barHeight = minHeight + Math.round(level * (bottom - minHeight));
      var x = i * (barWidth + gap);
      var visible = Math.min(barWidth, Math.max(1, width - x));
      ctx.fillRect(x, bottom - barHeight, visible, barHeight);
    }
    return true;
  }

  /** Draw one frame; true when the bars are animating and need another frame. */
  function drawVisualizerFrame() {
    if (!visualizerContext()) {
      return false;
    }
    var graph = audioGraph;
    if (!graph || !visualizerIsPlaying()) {
      drawVisualizer(null);
      return false; // idle: one baseline frame, no loop
    }
    return drawVisualizer(readVisualizerLevels(graph.analyser));
  }

  function startVisualizerLoop() {
    if (!visualizerAnimating) {
      visualizerAnimating = true;
      visualizerAccent = ''; // a fresh burst re-reads the theme colour
    }
    if (visualizerFrameId !== null) {
      return false;
    }
    var raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null;
    if (!raf) {
      drawVisualizerFrame(); // no animation available: one honest frame
      visualizerAnimating = false;
      return false;
    }
    visualizerFrameId = raf(onVisualizerFrame);
    return true;
  }

  function onVisualizerFrame() {
    visualizerFrameId = null;
    if (drawVisualizerFrame()) {
      startVisualizerLoop();
    } else {
      visualizerAnimating = false;
    }
    return undefined;
  }

  function stopVisualizerLoop() {
    visualizerAnimating = false;
    if (visualizerFrameId === null) {
      return;
    }
    var cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : null;
    if (cancel) {
      try {
        cancel(visualizerFrameId);
      } catch (error) {
        /* nothing to cancel */
      }
    }
    visualizerFrameId = null;
  }

  /**
   * syncVisualizer() — keep the canvas in step with the transport: animate
   * while audio plays through the analyser, stop the loop and draw the idle
   * baseline when it does not (paused, stopped, errored, empty, or no Web
   * Audio at all). Cheap enough to call on every play/pause state change.
   */
  function syncVisualizer() {
    if (audioGraph && visualizerIsPlaying()) {
      startVisualizerLoop();
      return;
    }
    stopVisualizerLoop();
    drawVisualizer(null);
  }

  /* --- Seek bar, time labels and volume --------------------------------- */

  /** The element's duration, or 0 when it is unknown / infinite. */
  function mediaDuration(audioEl) {
    if (!audioEl) {
      return 0;
    }
    var seconds = numberOr(audioEl.duration, 0);
    return seconds > 0 ? seconds : 0;
  }

  /** Element duration, falling back to the probed duration of the track. */
  function knownDuration(audioEl) {
    var fromElement = mediaDuration(audioEl);
    if (fromElement > 0) {
      return fromElement;
    }
    var track = currentTrack();
    var fromTrack = track ? numberOr(track.duration, 0) : 0;
    return fromTrack > 0 ? fromTrack : 0;
  }

  /** Mirror the element's position onto #current-time / #duration / #seek. */
  function syncSeekUi(audioEl) {
    var audio = audioEl || getUiAudio();
    var duration = knownDuration(audio);
    var currentTime = audio ? numberOr(audio.currentTime, 0) : 0;
    if (currentTime < 0 || !isFinite(currentTime)) {
      currentTime = 0;
    }

    if (refs.currentTime) {
      refs.currentTime.textContent = core.formatTime(currentTime);
    }
    if (refs.duration) {
      refs.duration.textContent = core.formatTime(duration);
    }
    if (refs.seek) {
      var percent = duration > 0 ? (currentTime / duration) * SEEK_PERCENT_MAX : 0;
      refs.seek.value = String(Math.round(clampPercent(percent)));
    }
  }

  /** Fresh track: nothing has been played yet, so show 0:00 / its duration. */
  function resetSeekUi(track) {
    if (refs.currentTime) {
      refs.currentTime.textContent = core.formatTime(0);
    }
    if (refs.duration) {
      var seconds = track ? numberOr(track.duration, 0) : 0;
      refs.duration.textContent = core.formatTime(seconds > 0 ? seconds : 0);
    }
    if (refs.seek) {
      refs.seek.value = '0';
    }
  }

  /** Where the slider is pointing, in seconds; null when a seek is impossible. */
  function seekTargetSeconds() {
    if (!refs.seek) {
      return null;
    }
    var percent = numberOr(refs.seek.value, null);
    if (percent === null) {
      return null;
    }
    var duration = knownDuration(getUiAudio());
    if (duration <= 0) {
      return null;
    }
    return (clampPercent(percent) / SEEK_PERCENT_MAX) * duration;
  }

  /**
   * Scrubbing is live: every input event moves the audio element, but
   * state.isSeeking keeps timeupdate from overwriting the slider under the
   * user's finger. change ends the drag and re-syncs the labels.
   */
  function onSeekInput() {
    var audio = getUiAudio();
    if (!audio) {
      return;
    }
    var target = seekTargetSeconds();
    if (target === null) {
      return;
    }
    state.isSeeking = true;
    try {
      audio.currentTime = target;
    } catch (error) {
      state.isSeeking = false;
      return;
    }
    if (refs.currentTime) {
      refs.currentTime.textContent = core.formatTime(target);
    }
  }

  function onSeekChange() {
    var audio = getUiAudio();
    if (audio) {
      var target = seekTargetSeconds();
      if (target !== null) {
        try {
          audio.currentTime = target;
        } catch (error) {
          /* the element refused this position; keep the last known one */
        }
      }
    }
    state.isSeeking = false;
    syncSeekUi(audio);
  }

  function onVolumeInput() {
    if (!refs.volume) {
      return;
    }
    state.volume = core.clampVolume(refs.volume.value, state.volume);
    if (state.volume > 0) {
      state.muted = false; // turning the volume up always unmutes
    }
    applyVolume();
    syncVolumeUi();
    saveSettings();
  }

  function syncVolumeUi() {
    if (refs.volume) {
      refs.volume.value = String(state.volume);
    }
    var button = refs.mute;
    if (!button) {
      return;
    }
    toggleClass(button, 'is-muted', state.muted);
    if (typeof button.setAttribute === 'function') {
      button.setAttribute('aria-pressed', state.muted ? 'true' : 'false');
      button.setAttribute('aria-label', state.muted ? 'Unmute' : 'Mute');
    }
    button.title = state.muted ? 'Unmute' : 'Mute';
  }

  function toggleMute() {
    state.muted = !state.muted;
    applyVolume();
    syncVolumeUi();
    saveSettings();
  }

  /* --- Settings persistence (localStorage) ------------------------------ */

  // The persisted object is the one the pure helpers agree on:
  // {volume, muted, shuffle, repeatMode} at core.SETTINGS_KEY. Reading and
  // writing are both best effort — private mode, a full quota and a disabled
  // storage area must never break playback, so every access is guarded and the
  // session simply keeps its in-memory values.

  /**
   * False until the stored values have been applied. Nothing is written back
   * before that, so booting with no stored settings does not create them (and a
   * failed read is never turned into a "reset" write).
   */
  var settingsLoaded = false;

  /** The localStorage object, or null when it cannot be touched at all. */
  function settingsStorage() {
    try {
      if (typeof localStorage === 'undefined' || !localStorage) {
        return null;
      }
      // Safari's private mode throws on property access, not just on write.
      return localStorage;
    } catch (error) {
      return null;
    }
  }

  /** The settings currently in effect, normalised by core.parseSettings. */
  function currentSettings() {
    return core.parseSettings({
      volume: state.volume,
      muted: state.muted,
      shuffle: state.shuffle,
      repeatMode: state.repeatMode
    });
  }

  /** readStoredSettings() -> {volume, muted, shuffle, repeatMode} (defaults on junk). */
  function readStoredSettings() {
    var storage = settingsStorage();
    if (!storage) {
      return core.parseSettings(null);
    }
    var raw = null;
    try {
      raw = storage.getItem(core.SETTINGS_KEY);
    } catch (error) {
      raw = null; // unreadable storage: fall back to the defaults
    }
    return core.parseSettings(raw);
  }

  /**
   * saveSettings() — persist the current values. Returns true when the write
   * went through. Silently does nothing before the restore ran (the in-memory
   * defaults are not worth writing) and when storage is unavailable.
   */
  function saveSettings() {
    if (!settingsLoaded) {
      return false;
    }
    var storage = settingsStorage();
    if (!storage) {
      return false;
    }
    try {
      storage.setItem(core.SETTINGS_KEY, core.serializeSettings(currentSettings()));
      return true;
    } catch (error) {
      return false; // quota exceeded or storage disabled: keep playing
    }
  }

  /**
   * applySettings(settings) — push a normalised settings object into the state
   * and onto the controls. Silent on purpose: restoring must not overwrite the
   * #status line with "Shuffle on." notices. Shuffle goes through setShuffle()
   * so a restored flag on an empty library keeps the flag and leaves the order
   * empty until the library is imported or loaded.
   */
  function applySettings(settings) {
    var parsed = core.parseSettings(settings);
    state.volume = parsed.volume;
    state.muted = parsed.muted;
    applyVolume(); // no-op until the audio element exists
    syncVolumeUi();
    setShuffle(parsed.shuffle, { silent: true });
    setRepeatMode(parsed.repeatMode, { silent: true });
    return currentSettings();
  }

  /**
   * restoreSettings() — called once, after the controls are wired, so the
   * persisted values reach the elements the user is about to touch.
   */
  function restoreSettings() {
    var settings = applySettings(readStoredSettings());
    settingsLoaded = true;
    return settings;
  }

  /**
   * clearStoredSettings() — drop the persisted values and fall back to the
   * defaults. #clear-site-data (T9) uses it; the defaults are deliberately not
   * written back, so a cleared site stays cleared until the user changes
   * something, and the very next change persists again.
   */
  function clearStoredSettings() {
    var storage = settingsStorage();
    if (storage) {
      try {
        storage.removeItem(core.SETTINGS_KEY);
      } catch (error) {
        /* the values are reset in memory either way */
      }
    }
    var wasLoaded = settingsLoaded;
    settingsLoaded = false; // applying the defaults must not persist them
    applySettings(core.parseSettings(null));
    settingsLoaded = wasLoaded;
    return currentSettings();
  }

  function initSettings() {
    restoreSettings();
  }

  /* --- Library persistence (IndexedDB) ---------------------------------- */

  // The audio library lives in IndexedDB (music-player-library v1, store
  // "tracks", keyed by id) as
  //   {id, name, title, artist, duration, type, blob, coverBlob, order}
  // Audio is never written to localStorage. Every access is guarded: no
  // IndexedDB, a blocked upgrade, a broken transaction and a full quota all
  // degrade to an in-memory library instead of breaking playback.

  function indexedDbFactory() {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) {
        return null;
      }
      return indexedDB;
    } catch (error) {
      return null; // some privacy modes throw on the property itself
    }
  }

  function isLibraryStorageAvailable() {
    return !!indexedDbFactory();
  }

  /** The error carried by a DOM event (or the transaction), when there is one. */
  function storageEventError(event) {
    if (!event) {
      return null;
    }
    if (event.target && event.target.error) {
      return event.target.error;
    }
    return event.error || null;
  }

  function storageErrorMessage(error, fallback) {
    var name = error && error.name ? String(error.name) : '';
    if (name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED') {
      return 'This browser\u2019s storage is full \u2014 your library was not saved.';
    }
    if (name === 'NotFoundError' || name === 'InvalidStateError' || name === 'VersionError') {
      return 'The saved library is unavailable \u2014 reload the page to try again.';
    }
    return fallback;
  }

  function reportLibraryFailure(error, fallback) {
    setStatus(storageErrorMessage(error, fallback), true);
  }

  /**
   * openLibraryDb() — open (and on first use create) the library database.
   * Resolves with the database, or with null when IndexedDB cannot be used at
   * all; it never rejects and never runs before a pending delete finished.
   *
   * A clear-site-data that lands while the open is still running wins: the
   * fresh connection is closed on arrival (so the delete is not blocked) and
   * null is resolved, which keeps the cleared session empty.
   */
  function openLibraryDb() {
    if (pendingDelete) {
      return pendingDelete.then(function () {
        return openLibraryDb();
      });
    }
    if (dbPromise) {
      return dbPromise;
    }

    var generation = libraryGeneration;

    dbPromise = new Promise(function (resolve) {
      var factory = indexedDbFactory();
      if (!factory) {
        resolve(null);
        return;
      }

      var request = null;
      try {
        request = factory.open(core.DB_NAME, core.DB_VERSION);
      } catch (error) {
        resolve(null);
        return;
      }

      request.onupgradeneeded = function () {
        var db = request.result;
        if (!db) {
          return;
        }
        try {
          if (!db.objectStoreNames || !db.objectStoreNames.contains(core.DB_STORE)) {
            db.createObjectStore(core.DB_STORE, { keyPath: 'id' });
          }
        } catch (error) {
          /* the request's error path reports it */
        }
      };

      request.onsuccess = function () {
        var db = request.result || null;
        // clear-site-data ran while we were opening: hand the connection back
        // immediately so its deleteDatabase() is not blocked, and do not use it.
        if (generation !== libraryGeneration || pendingDelete) {
          if (db && typeof db.close === 'function') {
            try {
              db.close();
            } catch (error) {
              /* already closed */
            }
          }
          dbPromise = null;
          dbHandle = null;
          resolve(null);
          return;
        }
        if (db) {
          try {
            // Another tab wants to upgrade: let go of our connection.
            db.onversionchange = function () {
              closeLibraryDb();
            };
          } catch (error) {
            /* not supported everywhere */
          }
        }
        dbHandle = db;
        resolve(db);
      };

      request.onerror = function (event) {
        dbPromise = null; // allow a later retry
        dbHandle = null;
        resolve(null);
        reportLibraryFailure(
          storageEventError(event),
          'Your saved library could not be opened.'
        );
      };

      request.onblocked = function () {
        setStatus('Waiting for another tab to release the music library\u2026');
      };
    });

    return dbPromise;
  }

  /** Drop the cached connection so the database can be deleted or upgraded. */
  function closeLibraryDb() {
    if (dbHandle && typeof dbHandle.close === 'function') {
      try {
        dbHandle.close();
      } catch (error) {
        /* already closed */
      }
    }
    dbHandle = null;
    dbPromise = null;
  }

  /** The stored shape of one track, or null when there is no audio to store. */
  function libraryRecord(track) {
    if (!track || !track.id) {
      return null;
    }
    var blob = track.blob || track.file || null;
    if (!blob || typeof blob.size !== 'number') {
      return null;
    }
    return {
      id: track.id,
      name: track.name || '',
      title: track.title || '',
      artist: track.artist || '',
      duration: numberOr(track.duration, 0),
      type: track.type || blob.type || '',
      blob: blob,
      coverBlob: track.coverBlob || null,
      order: numberOr(track.order, 0)
    };
  }

  /** Every storable record for the current library, in playlist order. */
  function libraryRecords() {
    var records = [];
    for (var i = 0; i < state.tracks.length; i += 1) {
      var record = libraryRecord(state.tracks[i]);
      if (record) {
        records.push(record);
      }
    }
    return records;
  }

  /**
   * writeLibraryRecords(records, generation) — clear and rewrite the store in
   * one readwrite transaction. Resolves true when the transaction completed,
   * false when it failed (the failure is reported in #status) and true when the
   * write was dropped because clear-site-data ran in the meantime. Never
   * rejects and never blocks playback.
   */
  function writeLibraryRecords(records, generation) {
    if (generation !== libraryGeneration) {
      return Promise.resolve(true); // stale: clear-site-data already won
    }

    return openLibraryDb().then(function (db) {
      if (!db) {
        return false; // no IndexedDB: the session keeps an in-memory library
      }
      if (generation !== libraryGeneration) {
        return true; // cleared while the database was being opened
      }

      return new Promise(function (resolve) {
        var settled = false;

        function finish(ok, error) {
          if (settled) {
            return;
          }
          settled = true;
          if (!ok) {
            reportLibraryFailure(error, 'Your library could not be saved to this browser.');
          } else {
            // The bytes are committed now, so the figure the meter showed when
            // the mutation started (measured before the write landed) is stale.
            // Re-measuring is best effort and asynchronous: it never delays the
            // save, playback or the UI.
            refreshStorageMeter();
          }
          resolve(ok);
        }

        var tx = null;
        try {
          tx = db.transaction(core.DB_STORE, 'readwrite');
        } catch (error) {
          finish(false, error);
          return;
        }

        tx.oncomplete = function () {
          finish(true);
        };
        tx.onerror = function (event) {
          finish(false, storageEventError(event) || tx.error);
        };
        tx.onabort = function (event) {
          finish(false, storageEventError(event) || tx.error);
        };

        try {
          var store = tx.objectStore(core.DB_STORE);
          store.clear();
          for (var i = 0; i < records.length; i += 1) {
            store.put(records[i]);
          }
        } catch (error) {
          finish(false, error);
          try {
            tx.abort();
          } catch (abortError) {
            /* the request already failed */
          }
        }
      });
    }, function () {
      return false;
    });
  }

  /**
   * libraryReady() — resolves once the saved library has been read (or the
   * read failed). Writes wait for it so a fast import that lands while the
   * boot read is still running can never clear records that have not been
   * restored yet.
   */
  function libraryReady() {
    var pending = libraryLoadPromise;
    if (!pending || typeof pending.then !== 'function') {
      return Promise.resolve();
    }
    return pending.then(function () {
      return undefined;
    }, function () {
      return undefined;
    });
  }

  /**
   * saveLibrary() — snapshot the library now and rewrite the store. Writes are
   * serialised, so two saves can never interleave.
   */
  function saveLibrary() {
    libraryDirty = false;
    var generation = libraryGeneration;
    var records = libraryRecords();
    var run = function () {
      return libraryReady().then(function () {
        return writeLibraryRecords(records, generation);
      });
    };
    saveChain = (saveChain || Promise.resolve(true)).then(run, run);
    return saveChain;
  }

  /**
   * scheduleLibrarySave() — the entry point every library mutation uses. The
   * write happens asynchronously (an IndexedDB write must never block import or
   * playback) and a burst collapses: if a write is already queued it runs once
   * more with the final state instead of once per change.
   */
  function scheduleLibrarySave() {
    libraryDirty = true;
    if (saveQueued) {
      return saveChain || Promise.resolve(true);
    }
    saveQueued = true;
    var run = function () {
      saveQueued = false;
      if (!libraryDirty) {
        return true; // a direct saveLibrary() call already wrote this state
      }
      libraryDirty = false;
      return libraryReady().then(function () {
        return writeLibraryRecords(libraryRecords(), libraryGeneration);
      });
    };
    saveChain = (saveChain || Promise.resolve(true)).then(run, run);
    return saveChain;
  }

  /** Read every record from the store; resolves with [] on any failure. */
  function readLibraryRecords(db) {
    return new Promise(function (resolve) {
      var tx = null;
      try {
        tx = db.transaction(core.DB_STORE, 'readonly');
      } catch (error) {
        resolve([]); // no store yet: nothing to restore
        return;
      }

      var records = [];
      var settled = false;

      function finish(list, failure) {
        if (settled) {
          return;
        }
        settled = true;
        if (failure) {
          reportLibraryFailure(failure, 'Your saved library could not be loaded.');
        }
        resolve(list);
      }

      tx.oncomplete = function () {
        finish(records, null);
      };
      tx.onerror = function (event) {
        finish([], storageEventError(event) || tx.error);
      };
      tx.onabort = function (event) {
        finish([], storageEventError(event) || tx.error);
      };

      try {
        var request = tx.objectStore(core.DB_STORE).getAll();
        request.onsuccess = function () {
          var result = request.result;
          records = [];
          if (result && typeof result.length === 'number') {
            for (var i = 0; i < result.length; i += 1) {
              records.push(result[i]);
            }
          }
        };
        request.onerror = function () {
          records = [];
        };
      } catch (error) {
        finish([], error);
      }
    });
  }

  /** Stable sort of stored records by their saved playlist position. */
  function sortStoredRecords(records) {
    var decorated = [];
    for (var i = 0; i < records.length; i += 1) {
      decorated.push({
        record: records[i],
        index: i,
        order: numberOr(records[i] && records[i].order, i)
      });
    }
    decorated.sort(function (a, b) {
      if (a.order !== b.order) {
        return a.order - b.order;
      }
      return a.index - b.index;
    });

    var sorted = [];
    for (var j = 0; j < decorated.length; j += 1) {
      sorted.push(decorated[j].record);
    }
    return sorted;
  }

  /** URL.createObjectURL that returns null instead of throwing. */
  function createObjectUrl(blob) {
    if (!blob) {
      return null;
    }
    try {
      var url = URL.createObjectURL(blob);
      return url || null;
    } catch (error) {
      return null;
    }
  }

  /** URL.revokeObjectURL that never throws (and ignores empty values). */
  function revokeObjectUrl(url) {
    if (!url) {
      return;
    }
    try {
      URL.revokeObjectURL(url);
    } catch (error) {
      /* the URL is already gone: nothing leaks either way */
    }
  }

  /**
   * playableBlobFor(track) — the bytes handed to the audio element. A stored
   * record whose blob lost its MIME type gets it back so the browser can sniff
   * the codec.
   */
  function playableBlobFor(track) {
    var blob = track ? track.blob || track.file : null;
    if (!blob) {
      return null;
    }
    try {
      if (!blob.type && track.type && typeof Blob === 'function') {
        return new Blob([blob], { type: track.type });
      }
    } catch (error) {
      /* keep the original blob */
    }
    return blob;
  }

  /**
   * createTrackFromStoredRecord(record, index) — normalise one stored record
   * (PlayerCore.normalizeStoredTrack) and give it fresh object URLs. Returns
   * null for a record that could never play.
   */
  function createTrackFromStoredRecord(record, index) {
    var track = core.normalizeStoredTrack(record, index);
    if (!track) {
      return null;
    }
    track.url = createObjectUrl(playableBlobFor(track));
    if (!track.url) {
      return null;
    }
    if (track.coverBlob) {
      track.coverUrl = createObjectUrl(track.coverBlob);
    }
    return track;
  }

  /**
   * restoreLibrary(records, generation) — turn stored records into tracks
   * (saved order, fresh object URLs), render them and re-arm the duration probe
   * for tracks whose duration was never known. Nothing starts playing.
   * `generation` is the library generation the records were read in; if
   * clear-site-data ran in the meantime they are dropped.
   */
  function restoreLibrary(records, generation) {
    libraryLoaded = true;
    // clear-site-data ran while the records were being read: they belong to
    // the discarded library and must not come back.
    if (generation !== undefined && generation !== libraryGeneration) {
      refreshStorageMeter();
      return 0;
    }
    var sorted = sortStoredRecords(records || []);
    var restored = [];
    var index;

    for (index = 0; index < sorted.length; index += 1) {
      var track = createTrackFromStoredRecord(sorted[index], index);
      if (track) {
        restored.push(track);
      }
    }

    if (!restored.length) {
      refreshStorageMeter();
      return 0;
    }

    // Tracks imported while the load was still running keep their place after
    // the saved ones; the merged order is written back so a reload matches.
    var importedMeanwhile = state.tracks.length > 0;
    state.tracks = restored.concat(state.tracks);
    renumberOrders();
    rebuildShuffledOrder();
    renderPlaylist();

    if (importedMeanwhile) {
      scheduleLibrarySave();
    } else {
      setStatus('Restored ' + countLabel(restored.length, 'track') + ' from this browser.');
    }

    for (index = 0; index < restored.length; index += 1) {
      if (!(restored[index].duration > 0)) {
        queueDurationProbe(restored[index]);
      }
    }

    refreshStorageMeter();
    return restored.length;
  }

  /**
   * loadLibrary() — open the database, restore the saved tracks and render
   * them. Runs once (a later call returns the same promise) and resolves with
   * the number of restored tracks; it never rejects.
   */
  function loadLibrary() {
    if (libraryLoadPromise) {
      return libraryLoadPromise;
    }

    var generation = libraryGeneration;
    // A merged import or a clear can happen while the read is running; the
    // generation check in restoreLibrary decides whether the records still
    // belong to this session.
    var restore = function (records) {
      return restoreLibrary(records, generation);
    };

    libraryLoadPromise = openLibraryDb().then(function (db) {
      if (!db) {
        libraryLoaded = true; // no IndexedDB: the session starts empty
        return 0;
      }
      return readLibraryRecords(db).then(restore, function () {
        libraryLoaded = true;
        return 0;
      });
    }, function () {
      libraryLoaded = true;
      return 0;
    });

    return libraryLoadPromise;
  }

  function isLibraryLoaded() {
    return libraryLoaded;
  }

  /* --- Storage meter ---------------------------------------------------- */

  function storageManagerApi() {
    try {
      if (typeof navigator === 'undefined' || !navigator || !navigator.storage) {
        return null;
      }
      return navigator.storage;
    } catch (error) {
      return null;
    }
  }

  /** formatBytes(1536) -> '1.5 KB' (1024-based, one decimal from KB upwards). */
  function formatBytes(bytes) {
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var value = numberOr(bytes, 0);
    if (value <= 0) {
      return '0 B';
    }
    var unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value = value / 1024;
      unit += 1;
    }
    var rounded = unit === 0 ? Math.round(value) : Math.round(value * 10) / 10;
    if (rounded >= 1024 && unit < units.length - 1) {
      rounded = Math.round((rounded / 1024) * 10) / 10;
      unit += 1;
    }
    return rounded + ' ' + units[unit];
  }

  /** The stored size of the in-memory library (audio + cover art). */
  function sumTrackBytes() {
    var total = 0;
    for (var i = 0; i < state.tracks.length; i += 1) {
      var track = state.tracks[i] || {};
      var blob = track.blob || track.file;
      if (blob && typeof blob.size === 'number' && isFinite(blob.size)) {
        total += blob.size;
      }
      if (track.coverBlob && typeof track.coverBlob.size === 'number' && isFinite(track.coverBlob.size)) {
        total += track.coverBlob.size;
      }
    }
    return total;
  }

  /** Paint the meter (percentage + text) and expose it to assistive tech. */
  function renderStorageMeter(percent, text) {
    var value = clampPercent(percent);
    if (refs.storageMeter && typeof refs.storageMeter.setAttribute === 'function') {
      refs.storageMeter.setAttribute('aria-valuenow', String(Math.round(value)));
    }
    if (refs.storageFill && refs.storageFill.style) {
      refs.storageFill.style.width = value + '%';
    }
    if (refs.storageText) {
      refs.storageText.textContent = text;
    }
    return { percent: value, text: text };
  }

  /** Fallback figure: the blob sizes we can see, against the v1 expectation. */
  function renderStoredBytesEstimate() {
    var bytes = sumTrackBytes();
    var percent = (bytes / LIBRARY_FALLBACK_QUOTA_BYTES) * SEEK_PERCENT_MAX;
    return renderStorageMeter(percent, formatBytes(bytes) + ' stored (estimate unavailable)');
  }

  /** Render a navigator.storage.estimate() result (or fall back when empty). */
  function renderStorageEstimate(estimate) {
    var usage = estimate ? numberOr(estimate.usage, -1) : -1;
    if (usage < 0) {
      return renderStoredBytesEstimate();
    }
    var quota = numberOr(estimate.quota, 0);
    if (quota > 0) {
      return renderStorageMeter(
        (usage / quota) * SEEK_PERCENT_MAX,
        'Used ' + formatBytes(usage) + ' of ' + formatBytes(quota)
      );
    }
    return renderStorageMeter(0, formatBytes(usage) + ' used');
  }

  /**
   * refreshStorageMeter() — best effort and asynchronous: asks
   * navigator.storage.estimate() when the browser has it and falls back to the
   * sizes of the stored blobs. Never throws, never blocks import or playback.
   */
  function refreshStorageMeter() {
    var manager = storageManagerApi();
    if (manager && typeof manager.estimate === 'function') {
      var pending = null;
      try {
        pending = manager.estimate();
      } catch (error) {
        pending = null;
      }
      if (pending && typeof pending.then === 'function') {
        return pending.then(function (estimate) {
          return renderStorageEstimate(estimate);
        }, function () {
          return renderStoredBytesEstimate();
        });
      }
    }
    return Promise.resolve(renderStoredBytesEstimate());
  }

  /* --- Clearing the library and the site data --------------------------- */

  /** Drop the object URLs a track owns (audio + cover art). */
  function releaseTrackUrls(track) {
    if (!track) {
      return;
    }
    if (track.url) {
      revokeObjectUrl(track.url);
      track.url = null;
    }
    if (track.coverUrl) {
      revokeObjectUrl(track.coverUrl);
      track.coverUrl = null;
    }
  }

  /**
   * abortCrossfade() — tear the in-flight crossfade down WITHOUT promoting the
   * incoming element. Used when playback itself is being stopped or released
   * mid-fade (clearing the library, removing the current track, clear-site-data):
   * the incoming element is paused, unloaded, unbound and silenced, the ramp is
   * cancelled, and `currentAudio` falls back to the outgoing element (restored
   * to the user's volume) so the caller releases that one too. Nothing is left
   * playing and no ramp frame survives.
   */
  function abortCrossfade() {
    var x = activeCrossfade;
    if (!x) {
      return false;
    }
    x.finished = true;
    activeCrossfade = null;
    cancelCrossfadeFrame(x.frameId);

    if (x.incoming) {
      unbindAudioEvents(x.incoming);
      disconnectVisualizerSource(x.incoming);
      releaseTemporaryAudio(x.incoming);
      try {
        x.incoming.volume = 0; // if it is ever resumed, it stays silent
      } catch (error) {
        /* leave the volume where it was */
      }
    }
    if (x.outgoing) {
      currentAudio = x.outgoing;
      // The ramp may already have turned the outgoing element down. Aborting is
      // not a fade, so put the fallback element back on the user's volume:
      // an aborted fade must never leave the track that keeps playing quiet.
      setElementVolume(x.outgoing, x.targetVolume, state.muted);
    }
    retainSpareAudio(x.incoming);
    return true;
  }

  /** Pause the primary element and release the media it is holding. */
  function releaseAudioSource() {
    // A fade in flight means a second element is audible: stop it too, or the
    // music would keep playing after the library it belongs to is gone.
    abortCrossfade();
    state.isPlaying = false;
    if (!currentAudio) {
      return;
    }
    try {
      currentAudio.pause();
    } catch (error) {
      /* already stopped */
    }
    try {
      currentAudio.removeAttribute('src');
      if (typeof currentAudio.load === 'function') {
        currentAudio.load();
      }
    } catch (error) {
      /* nothing to release */
    }
  }

  /**
   * clearLibrary() — empty the in-memory playlist and park the transport:
   * stops the element, revokes every object URL, drops the queue, history and
   * shuffle order and re-renders the empty state. Storage is the caller's
   * business (see onClearClick / clearSiteData). Returns the released count.
   */
  function clearLibrary() {
    var removed = state.tracks.length;
    releaseAudioSource();
    for (var i = 0; i < state.tracks.length; i += 1) {
      releaseTrackUrls(state.tracks[i]);
    }

    state.tracks = [];
    state.currentIndex = -1;
    state.isPlaying = false;
    state.isSeeking = false;
    state.upNext = [];
    state.history = [];
    state.shuffledOrder = [];
    state.sort = { key: null, direction: 'none' };
    state.sortBaseline = null;
    activeTrackId = null;
    failedTrackIds = {};
    probeQueue = []; // in-flight probes finish quietly against a detached track
    coverQueue = []; // ditto for cover scans: they find the track removed

    rebuildShuffledOrder();
    syncSortUi();
    renderPlaylist();
    renderQueuePanel();
    updateNowPlaying(null);
    updatePlayStateUi();
    resetSeekUi(null);
    return removed;
  }

  /**
   * deleteLibraryDb() — close our connection and delete the database. Resolves
   * true/false and never rejects; while it runs, new opens wait for it.
   */
  function deleteLibraryDb() {
    var factory = indexedDbFactory();
    closeLibraryDb(); // deleteDatabase is blocked while a connection is open

    if (!factory) {
      return Promise.resolve(false);
    }

    var request = null;
    try {
      request = factory.deleteDatabase(core.DB_NAME);
    } catch (error) {
      return Promise.resolve(false);
    }

    var deletion = new Promise(function (resolve) {
      request.onsuccess = function () {
        resolve(true);
      };
      request.onerror = function (event) {
        reportLibraryFailure(storageEventError(event), 'The saved library could not be deleted.');
        resolve(false);
      };
      request.onblocked = function () {
        setStatus('Waiting for another tab to release the music library\u2026');
      };
    });

    pendingDelete = deletion.then(function (deleted) {
      pendingDelete = null;
      return deleted;
    }, function () {
      pendingDelete = null;
      return false;
    });
    return pendingDelete;
  }

  /**
   * clearSiteData() — the #clear-site-data behaviour: discard every queued
   * write, empty the library (revoking its object URLs), remove the persisted
   * settings and delete the database. Returns a promise resolving with
   * {removed, deleted}; it never rejects and never blocks the UI.
   */
  function clearSiteData() {
    libraryGeneration += 1; // queued writes of the old library are now stale
    libraryDirty = false;
    saveQueued = false;

    var removed = clearLibrary();
    clearStoredSettings();
    refreshStorageMeter();

    return deleteLibraryDb().then(function (deleted) {
      refreshStorageMeter(); // the browser frees the bytes a moment later
      return { removed: removed, deleted: deleted };
    }, function () {
      return { removed: removed, deleted: false };
    });
  }

  /** #clear: empty the playlist and persist the (now empty) library. */
  function onClearClick() {
    if (!state.tracks.length) {
      setStatus('The playlist is already empty.');
      return 0;
    }
    var removed = clearLibrary();
    refreshStorageMeter();
    scheduleLibrarySave(); // the cleared library is the new saved state
    setStatus('Removed ' + countLabel(removed, 'track') + ' from the playlist.');
    return removed;
  }

  /** #clear-site-data: the library, the settings and the database. */
  function onClearSiteDataClick() {
    var removed = state.tracks.length;
    clearSiteData();
    setStatus(
      removed > 0
        ? 'Cleared ' + countLabel(removed, 'track') + ' and reset your saved settings.'
        : 'Site data cleared.'
    );
    return removed;
  }

  /** Wire the storage meter, #clear and #clear-site-data (best effort). */
  function initLibrary() {
    refs.storageMeter = byId('storage-meter');
    refs.storageFill = queryOrNull('[data-meter-fill]');
    refs.storageText = queryOrNull('[data-meter-text]');

    if (refs.clear) {
      refs.clear.addEventListener('click', function () {
        onClearClick();
      });
    }
    if (refs.clearSiteData) {
      refs.clearSiteData.addEventListener('click', function () {
        onClearSiteDataClick();
      });
    }

    // Deliberately not awaited: measuring storage may not delay the first paint.
    refreshStorageMeter();
  }

  /* --- Audio element events (only the active element drives the UI) ------ */

  function onAudioTimeUpdate(audioEl) {
    if (!isActiveAudio(audioEl) || state.isSeeking) {
      return; // never fight the slider while it is being dragged
    }
    syncSeekUi(audioEl);
  }

  function onAudioMetadata(audioEl) {
    if (!isActiveAudio(audioEl)) {
      return;
    }
    var visible = knownDuration(audioEl);
    if (refs.duration) {
      refs.duration.textContent = core.formatTime(visible);
    }
    if (refs.currentTime) {
      refs.currentTime.textContent = core.formatTime(numberOr(audioEl.currentTime, 0));
    }
  }

  function onAudioPlay(audioEl) {
    if (!isActiveAudio(audioEl)) {
      return;
    }
    state.isPlaying = deriveIsPlaying(audioEl);
    updatePlayStateUi();
  }

  function onAudioPause(audioEl) {
    if (!isActiveAudio(audioEl)) {
      return;
    }
    state.isPlaying = deriveIsPlaying(audioEl);
    updatePlayStateUi();
  }

  /**
   * The track ended. Natural advance: remember what just played, drain the
   * play queue, then let repeat/shuffle resolution pick the next track
   * (repeat-one restarts the same track, repeat-all wraps, otherwise stop).
   */
  function onAudioEnded(audioEl) {
    if (!isActiveAudio(audioEl)) {
      return;
    }
    if (isCrossfadeIncoming(audioEl)) {
      // The selected track ended before the fade finished. Complete the switch
      // first so the transport advances from the selected track, not the old one.
      completeCrossfade();
    }
    state.isPlaying = false;
    updatePlayStateUi();
    advanceToNext('ended');
  }

  /**
   * A media error is final for this track: mark the row failed, reset the
   * transport, report it and stop. No auto-advance — an unplayable file must
   * not cascade through the library.
   */
  function onAudioError(audioEl) {
    if (isCrossfadeIncoming(audioEl)) {
      completeCrossfade();
      handleAudioError(audioEl);
      return;
    }
    if (!isActiveAudio(audioEl)) {
      return;
    }
    handleAudioError(audioEl);
  }

  function handleAudioError(audioEl) {
    state.isPlaying = false;
    updatePlayStateUi();

    var track = currentTrack();
    if (!track) {
      // Nothing is selected (e.g. the source was released by clear-site-data):
      // an error here is not worth a message.
      return;
    }
    failedTrackIds[track.id] = true;
    setRowFailed(track.id, true);
    setStatus('Cannot play "' + displayTitle(track) + '" \u2014 the file may be unsupported or corrupt.', true);
  }

  /* --- Transport -------------------------------------------------------- */

  function resolveNextIndex(manual) {
    return core.resolveNext({
      index: state.currentIndex,
      length: state.tracks.length,
      repeatMode: state.repeatMode,
      shuffle: state.shuffle,
      shuffledOrder: shuffledOrderForUse(),
      // Manual next never replays the current track, even with repeat-one.
      allowRepeatOne: manual !== true
    });
  }

  function resolvePrevIndex() {
    return core.resolvePrev({
      index: state.currentIndex,
      length: state.tracks.length,
      repeatMode: state.repeatMode,
      shuffle: state.shuffle,
      shuffledOrder: shuffledOrderForUse()
    });
  }

  /**
   * advanceToNext(source) — the one place that decides what plays next.
   *
   * source is 'ended' (natural end: repeat-one restarts the track) or
   * 'manual' (#next: repeat-one is bypassed). The current track is recorded in
   * history first, then the play queue is drained; only when it is empty does
   * repeat/shuffle resolution get a say.
   */
  function advanceToNext(source) {
    if (!state.tracks.length) {
      setStatus(EMPTY_LIBRARY);
      return false;
    }

    var current = currentTrack();
    recordPlayedTrack(current ? current.id : null);

    if (playFromUpNext()) {
      return true;
    }

    var index = resolveNextIndex(source !== 'ended');
    if (index < 0) {
      setStatus('End of playlist.', false);
      return false;
    }
    transitionTo(state.tracks[index], { crossfade: true });
    return true;
  }

  function goToNext(manual) {
    return advanceToNext(manual === true ? 'manual' : 'ended');
  }

  /**
   * Manual previous: history first (the track we came from), then the
   * playlist order via resolvePrev. Repeat-one never replays here.
   */
  function goToPrevious() {
    if (!state.tracks.length) {
      setStatus(EMPTY_LIBRARY);
      return false;
    }

    if (playFromHistory()) {
      return true;
    }

    var index = resolvePrevIndex();
    if (index < 0) {
      setStatus('Start of playlist.');
      return false;
    }
    transitionTo(state.tracks[index], { crossfade: true });
    return true;
  }

  /** Start from the head of the playlist (or the head of the shuffled run). */
  function startPlayback() {
    var index = resolveNextIndex(false);
    if (index < 0) {
      setStatus(EMPTY_LIBRARY);
      return false;
    }
    transitionTo(state.tracks[index], { crossfade: true });
    return true;
  }

  function togglePlayPause() {
    if (!state.tracks.length) {
      setStatus(EMPTY_LIBRARY);
      return;
    }
    var playing = currentAudio ? deriveIsPlaying(getUiAudio()) : state.isPlaying;
    if (playing) {
      pausePlayback();
      return;
    }
    if (!currentTrack()) {
      startPlayback();
      return;
    }
    playAudio(getUiAudio());
  }

  /* --- Transport wiring ------------------------------------------------- */

  /** Row selection lives on the list (delegation) so re-renders keep working. */
  function onPlaylistClick(event) {
    var target = event ? event.target : null;
    if (!target || typeof target.closest !== 'function') {
      return;
    }
    // Ignore clicks on the row actions added by later tasks.
    if (target.closest('button, a, input, .play-next, .remove-track')) {
      return;
    }
    var row = target.closest('.track-row');
    if (!row) {
      return;
    }

    var trackId = row.getAttribute('data-track-id');
    var index = indexOfTrackId(trackId);
    if (index < 0) {
      index = numberOr(row.getAttribute('data-index'), -1);
    }
    var track = state.tracks[index];
    if (!track) {
      return;
    }

    if (activeTrackId === track.id) {
      // Re-selecting the current row resumes / restarts it, it does not fade.
      clearTrackFailure(track);
      var uiAudio = getUiAudio();
      if (uiAudio && uiAudio.src && !deriveIsPlaying(uiAudio)) {
        playAudio(uiAudio);
      }
      return;
    }
    transitionTo(track, { crossfade: true });
  }

  function initPlayback() {
    if (refs.playPause) {
      refs.playPause.addEventListener('click', function () {
        togglePlayPause();
      });
    }
    if (refs.prev) {
      refs.prev.addEventListener('click', function () {
        goToPrevious();
      });
    }
    if (refs.next) {
      refs.next.addEventListener('click', function () {
        goToNext(true);
      });
    }
    if (refs.seek) {
      refs.seek.addEventListener('input', onSeekInput);
      refs.seek.addEventListener('change', onSeekChange);
    }
    if (refs.volume) {
      refs.volume.addEventListener('input', onVolumeInput);
    }
    if (refs.mute) {
      refs.mute.addEventListener('click', function () {
        toggleMute();
      });
    }
    if (refs.playlist) {
      refs.playlist.addEventListener('click', onPlaylistClick);
    }

    // Reflect the initial state without touching the audio element: no
    // element, no playback and no status message until the user asks.
    state.volume = core.clampVolume(state.volume);
    syncVolumeUi();
    updatePlayStateUi();
    resetSeekUi(null);
  }

  /** Shuffle and repeat toggles (state is refreshed silently on boot). */
  function initShuffleRepeat() {
    if (refs.shuffle) {
      refs.shuffle.addEventListener('click', function () {
        toggleShuffle();
      });
    }
    if (refs.repeat) {
      refs.repeat.addEventListener('click', function () {
        cycleRepeatMode();
      });
    }

    state.shuffle = state.shuffle === true;
    state.repeatMode = normaliseRepeatMode(state.repeatMode);
    rebuildShuffledOrder();
    syncShuffleUi();
    syncRepeatUi();
  }

  /* --- Import wiring ---------------------------------------------------- */

  function onFileInputChange(event) {
    var input = event && event.target ? event.target : null;
    importFiles(input ? input.files : null);
    // Reset the input so picking the same file again fires another change.
    if (input) {
      try {
        input.value = '';
      } catch (error) {
        /* some browsers refuse; harmless */
      }
    }
  }

  /** True when this drag carries OS files (and not, say, a playlist row). */
  function eventHasFiles(event) {
    var transfer = event ? event.dataTransfer : null;
    if (!transfer || !transfer.types) {
      return false;
    }
    var types = transfer.types;
    if (typeof types.indexOf === 'function' && types.indexOf('Files') >= 0) {
      return true;
    }
    if (typeof types.contains === 'function' && types.contains('Files')) {
      return true;
    }
    for (var i = 0; i < types.length; i += 1) {
      if (types[i] === 'Files') {
        return true;
      }
    }
    return false;
  }

  function setDragActive(active) {
    var root = document.documentElement;
    if (!root || !root.classList) {
      return;
    }
    root.classList.toggle('is-dragging-files', !!active);
  }

  function onDragEnter(event) {
    if (!eventHasFiles(event)) {
      return;
    }
    if (event.preventDefault) {
      event.preventDefault();
    }
    dragDepth += 1;
    setDragActive(true);
  }

  function onDragOver(event) {
    if (!eventHasFiles(event)) {
      return;
    }
    // Without preventDefault the browser navigates to the dropped file.
    if (event.preventDefault) {
      event.preventDefault();
    }
    if (event.dataTransfer) {
      try {
        event.dataTransfer.dropEffect = 'copy';
      } catch (error) {
        /* read-only in some browsers */
      }
    }
  }

  function onDragLeave(event) {
    if (!eventHasFiles(event)) {
      return;
    }
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      setDragActive(false);
    }
  }

  function onDrop(event) {
    if (!eventHasFiles(event)) {
      return; // e.g. a row dragged for reordering
    }
    if (event.preventDefault) {
      event.preventDefault();
    }
    dragDepth = 0;
    setDragActive(false);

    var files = event.dataTransfer ? event.dataTransfer.files : null;
    if (!files || !files.length) {
      // A dropped folder arrives as a directory here, which we cannot read.
      setStatus('No supported audio files found.', true);
      return;
    }
    importFiles(files);
  }

  function initImport() {
    if (refs.fileInput) {
      refs.fileInput.addEventListener('change', onFileInputChange);
    }
    if (refs.folderInput) {
      refs.folderInput.addEventListener('change', onFileInputChange);
    }

    document.addEventListener('dragenter', onDragEnter);
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('dragleave', onDragLeave);
    document.addEventListener('drop', onDrop);
  }

  /* --- Queue panel ------------------------------------------------------ */

  /**
   * The play queue panel is a pure view of state.upNext / state.history: every
   * mutation of either array (enqueue, dequeue, history record/pop, prune,
   * clear) repaints the two lists through renderQueuePanel(). Nothing in the
   * panel is persisted — both arrays start empty on every page load.
   */

  function isQueuePanelOpen() {
    return !!refs.queuePanel && !refs.queuePanel.hidden;
  }

  function setQueuePanelOpen(open) {
    if (!refs.queuePanel || !refs.queueToggle) {
      return;
    }
    refs.queuePanel.hidden = !open;
    refs.queueToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (refs.queueToggle.classList) {
      refs.queueToggle.classList.toggle('is-active', open);
    }
  }

  /** One list item: the track title over its artist (both ellipsised by CSS). */
  function buildQueueItem(track) {
    var item = document.createElement('li');
    item.className = 'queue-item';
    item.setAttribute('data-track-id', track.id);
    item.title = track.name || displayTitle(track);

    var titleEl = document.createElement('span');
    titleEl.className = 'queue-item-title';
    titleEl.textContent = displayTitle(track);

    var artistEl = document.createElement('span');
    artistEl.className = 'queue-item-artist';
    artistEl.textContent = displayArtist(track);

    item.appendChild(titleEl);
    item.appendChild(artistEl);
    return item;
  }

  /**
   * renderQueueList(list, ids, emptyNote) -> visible item count
   *
   * Rebuilds one list from a snapshot of ids. Ids whose track has left the
   * library are skipped rather than rendered as ghosts (removal prunes them,
   * but a stale id must never break the render), and the placeholder note is
   * hidden as soon as the list has something in it.
   */
  function renderQueueList(list, ids, emptyNote) {
    if (!list) {
      return 0;
    }
    var source = Array.isArray(ids) ? ids.slice() : [];
    var nodes = [];
    for (var i = 0; i < source.length; i += 1) {
      var track = trackById(source[i]);
      if (track) {
        nodes.push(buildQueueItem(track));
      }
    }
    replaceChildren(list, nodes);
    if (typeof list.setAttribute === 'function') {
      list.setAttribute('data-count', String(nodes.length));
    }
    if (emptyNote) {
      emptyNote.hidden = nodes.length > 0;
    }
    return nodes.length;
  }

  /** The queue toggle carries the queued count ("Queue (2)"). */
  function updateQueueToggle() {
    if (!refs.queueToggle) {
      return;
    }
    var queued = state.upNext.length;
    refs.queueToggle.textContent = queued ? QUEUE_TOGGLE_LABEL + ' (' + queued + ')' : QUEUE_TOGGLE_LABEL;
  }

  /**
   * renderQueuePanel() — repaint #up-next-list and #history-list from the
   * in-memory queue state. Cheap (a handful of <li>s) and safe to call often:
   * it never touches playback, the library or storage.
   */
  function renderQueuePanel() {
    renderQueueList(refs.upNextList, state.upNext, refs.queueEmptyUpNext);
    renderQueueList(refs.historyList, state.history, refs.queueEmptyHistory);
    updateQueueToggle();
  }

  function onDocumentKeydown(event) {
    if (event.key !== 'Escape' || !isQueuePanelOpen()) {
      return;
    }
    setQueuePanelOpen(false);
    if (refs.queueToggle) {
      refs.queueToggle.focus();
    }
  }

  function initQueuePanel() {
    if (!refs.queueToggle || !refs.queuePanel) {
      return;
    }

    setQueuePanelOpen(false);

    refs.queueToggle.addEventListener('click', function () {
      setQueuePanelOpen(!isQueuePanelOpen());
    });

    if (refs.clearQueue) {
      refs.clearQueue.addEventListener('click', function () {
        clearPlayQueue();
      });
    }

    document.addEventListener('keydown', onDocumentKeydown);
    renderQueuePanel(); // both lists start empty
  }

  /* --- Media Session (best effort, optional) ---------------------------- */

  // The OS / lock-screen / headset controls. Everything here is optional: a
  // browser without navigator.mediaSession (or with a partial implementation
  // that refuses an action) simply keeps working, so every call is guarded and
  // every failure is swallowed.

  function mediaSession() {
    try {
      if (typeof navigator === 'undefined' || !navigator) {
        return null;
      }
      var session = navigator.mediaSession;
      return session && typeof session === 'object' ? session : null;
    } catch (error) {
      return null;
    }
  }

  /** setActionHandler with the "unsupported action" rejection handled. */
  function setMediaSessionHandler(session, action, handler) {
    if (!session || typeof session.setActionHandler !== 'function') {
      return false;
    }
    try {
      session.setActionHandler(action, handler);
      return true;
    } catch (error) {
      return false;
    }
  }

  /**
   * updateMediaSessionMetadata(track) — the current track for the lock screen.
   * `album` is empty because v1 does not read album tags.
   */
  function updateMediaSessionMetadata(track) {
    var session = mediaSession();
    if (!session) {
      return;
    }
    try {
      if (!track) {
        session.metadata = null;
        return;
      }
      if (typeof MediaMetadata !== 'function') {
        return; // mediaSession without the metadata constructor
      }
      var data = {
        title: displayTitle(track),
        artist: track.artist || '',
        album: ''
      };
      // Artwork is optional: T10 fills track.coverUrl and only has to call this
      // function again, so the lock screen picks the cover up for free.
      if (track.coverUrl) {
        data.artwork = [{ src: track.coverUrl, sizes: '512x512' }];
      }
      session.metadata = new MediaMetadata(data);
    } catch (error) {
      /* metadata is a nicety, never a requirement */
    }
  }

  /** Keep the OS play/pause button in step with the element. */
  function updateMediaSessionPlaybackState() {
    var session = mediaSession();
    if (!session) {
      return;
    }
    try {
      session.playbackState = state.isPlaying ? 'playing' : (currentTrack() ? 'paused' : 'none');
    } catch (error) {
      /* read-only in some implementations */
    }
  }

  /**
   * initMediaSession() — register play/pause/previous/next once at boot.
   * Returns the number of handlers that were installed (0 when unsupported).
   */
  function initMediaSession() {
    var session = mediaSession();
    if (!session || typeof session.setActionHandler !== 'function') {
      return 0;
    }

    var handlers = {
      play: function () {
        if (!currentTrack()) {
          startPlayback();
          return;
        }
        // The element the user hears: during a crossfade that is the incoming
        // one, so a lock-screen play resumes the new track, not the old one.
        playAudio(getUiAudio());
      },
      pause: function () {
        pausePlayback();
      },
      previoustrack: function () {
        goToPrevious();
      },
      nexttrack: function () {
        goToNext(true);
      }
    };

    var installed = 0;
    var actions = Object.keys(handlers);
    for (var i = 0; i < actions.length; i += 1) {
      if (setMediaSessionHandler(session, actions[i], handlers[actions[i]])) {
        installed += 1;
      }
    }

    // Start from a clean slate: nothing is playing on load.
    updateMediaSessionMetadata(currentTrack());
    updateMediaSessionPlaybackState();
    return installed;
  }

  /* --- Keyboard shortcuts ----------------------------------------------- */

  /**
   * Targets whose keydown must never reach the player: the core helper already
   * ignores form controls and contenteditable regions, and this second check
   * also covers a target nested inside one (an <svg> inside a button).
   */
  function isShortcutBlocked(target) {
    if (!target || typeof target.closest !== 'function') {
      return false;
    }
    return !!target.closest('input, textarea, select, button, [contenteditable]');
  }

  /**
   * Seek by `delta` seconds from the current position (keyboard arrows). Like
   * the slider, it scrubs the element the user is hearing, which during a
   * crossfade is the incoming one (getUiAudio), not the fading-out `currentAudio`.
   */
  function seekBy(delta) {
    var audio = getUiAudio();
    if (!audio) {
      return false;
    }
    var duration = knownDuration(audio);
    if (!(duration > 0)) {
      return false; // nothing to seek within (unknown duration, no metadata)
    }
    var target = numberOr(audio.currentTime, 0) + numberOr(delta, 0);
    if (target < 0) {
      target = 0;
    } else if (target > duration) {
      target = duration;
    }
    try {
      audio.currentTime = target;
    } catch (error) {
      return false;
    }
    syncSeekUi(audio);
    return true;
  }

  /** Raise/lower the volume from the keyboard (ArrowUp/ArrowDown). */
  function nudgeVolume(delta) {
    state.volume = core.clampVolume(state.volume + numberOr(delta, 0), state.volume);
    if (state.volume > 0) {
      state.muted = false; // same rule as the slider: volume > 0 is audible
    }
    applyVolume();
    syncVolumeUi();
    saveSettings();
    return true;
  }

  /**
   * runShortcutAction(action) — one place that turns a mapKeyToAction() result
   * into a real transport/media command. Returns whether anything ran.
   */
  function runShortcutAction(action) {
    switch (action) {
      case 'play-pause':
        togglePlayPause();
        return true;
      case 'next':
        return goToNext(true);
      case 'prev':
        return goToPrevious();
      case 'seek-forward':
        return seekBy(SEEK_STEP_SECONDS);
      case 'seek-backward':
        return seekBy(-SEEK_STEP_SECONDS);
      case 'volume-up':
        return nudgeVolume(VOLUME_KEY_STEP);
      case 'volume-down':
        return nudgeVolume(-VOLUME_KEY_STEP);
      case 'mute':
        toggleMute();
        return true;
      case 'shuffle':
        toggleShuffle();
        return true;
      case 'repeat':
        cycleRepeatMode();
        return true;
      default:
        return false;
    }
  }

  /**
   * Document-level shortcuts. The mapping (and the decision to ignore form
   * controls, modifier chords and auto-repeat) lives in core.mapKeyToAction so
   * it is unit tested; this handler only performs the resulting action.
   */
  function onShortcutKeydown(event) {
    if (!event || event.defaultPrevented === true) {
      return;
    }
    if (isShortcutBlocked(event.target)) {
      return;
    }
    var action = core.mapKeyToAction(event);
    if (!action) {
      return;
    }
    // Space and the arrows scroll the page when nobody handles them.
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    runShortcutAction(action);
  }

  function initKeyboard() {
    document.addEventListener('keydown', onShortcutKeydown);
  }

  /* --- Boot ------------------------------------------------------------- */

  function cacheRefs() {
    refs.fileInput = byId('file-input');
    refs.folderInput = byId('folder-input');
    refs.playlist = byId('playlist');
    refs.emptyState = byId('empty-state');
    refs.status = byId('status');
    refs.queueToggle = byId('queue-toggle');
    refs.queuePanel = byId('queue-panel');
    refs.upNextList = byId('up-next-list');
    refs.historyList = byId('history-list');
    refs.clearQueue = byId('clear-queue');
    // The two placeholders are the only panel nodes without ids.
    refs.queueEmptyUpNext = queryOrNull('[data-queue-empty="up-next"]');
    refs.queueEmptyHistory = queryOrNull('[data-queue-empty="history"]');
    // Header actions
    refs.clear = byId('clear');
    refs.clearSiteData = byId('clear-site-data');
    refs.search = byId('search');
    refs.exportM3u = byId('export-m3u');
    refs.importM3u = byId('import-m3u');
    refs.m3uInput = byId('m3u-input');
    // Playlist toolbar: sortable columns + the compact density toggle
    refs.sortButtons = sortButtonEntries();
    refs.densityToggle = byId('density-toggle');
    // Player bar
    refs.nowTitle = byId('now-title');
    refs.nowArtist = byId('now-artist');
    refs.coverArt = byId('cover-art');
    refs.playPause = byId('play-pause');
    refs.prev = byId('prev');
    refs.next = byId('next');
    refs.shuffle = byId('shuffle');
    refs.repeat = byId('repeat');
    refs.seek = byId('seek');
    refs.currentTime = byId('current-time');
    refs.duration = byId('duration');
    refs.volume = byId('volume');
    refs.mute = byId('mute');
    refs.visualizer = byId('visualizer');
  }

  /**
   * Small internal API. The tests in test/app-contract.test.js drive the app
   * through DOM events, and the later feature tasks (shuffle/repeat,
   * persistence, cover art, .m3u, queue) share this one state object instead of
   * keeping their own copies.
   *
   * Playback hooks for the next tasks:
   *   - transitionTo(track, {crossfade:true}) is the ONLY track-change entry
   *     point; it runs the fixed 3-second two-element crossfade ramp and swaps
   *     `currentAudio` when the fade completes.
   *   - bindAudioEvents(el) / unbindAudioEvents(el) attach/remove the transport
   *     listeners, so a temporary second element can be bound safely.
   *   - getCurrentAudio() creates the primary element lazily on first use.
   *
   * Shuffle/repeat/queue hooks:
   *   - state.shuffle / state.repeatMode are the source of truth; change them
   *     through setShuffle()/setRepeatMode() so the UI and shuffledOrder follow
   *     (T6 restores the persisted values through the same two functions, then
   *     calls rebuildShuffledOrder() once the library has loaded).
   *   - rebuildShuffledOrder() must run after every library mutation
   *     (import/clear/load/remove/reorder); resolve-time sanitization makes it
   *     a safety net rather than the only defence against stale indices.
   *   - state.upNext / state.history are plain arrays of track ids (both reset
   *     on reload — nothing in the queue panel is persisted). The panel is a
   *     pure view: renderQueuePanel() repaints #up-next-list and #history-list
   *     and is called by every mutation (enqueueUpNext, recordPlayedTrack,
   *     playFromUpNext, playFromHistory, pruneTrackFromQueue, clearPlayQueue,
   *     clearLibrary). playNextTrack(id) is the row's .play-next action and
   *     never starts playback or changes the current track.
   *
   * Settings/persistence hooks:
   *   - saveSettings() is called by every control that changes a persisted value
   *     (volume, mute, shuffle, repeat). It is a no-op until restoreSettings()
   *     ran, so booting never writes defaults back.
   *   - #clear-site-data calls clearStoredSettings(): it removes the key and
   *     resets the controls to the defaults without writing them back.
   *   - Media Session artwork comes from track.coverUrl; applyExtractedCover()
   *     calls updateMediaSessionMetadata(track) when a late cover lands.
   *
   * Library persistence hooks (T9):
   *   - state.tracks is the library; the IndexedDB copy is a mirror. Every
   *     mutation (import/remove/reorder/sort/clear/cover art) must call
   *     scheduleLibrarySave(); it is async and collapses bursts, so it never
   *     blocks playback.
   *   - loadLibrary() fills state.tracks on boot (fresh object URLs, saved
   *     order) and re-probes durations that were never known. It never plays.
   *   - clearLibrary() empties everything in memory and revokes every object
   *     URL; releaseTrackUrls(track) does the same for a single track (T11).
   *   - refreshStorageMeter() is best effort and never blocks.
   *
   * Cover art (best effort, never blocks import or playback):
   *   - importFiles() queues a scan per file (queueCoverExtraction); extraction
   *     uses file.arrayBuffer() + PlayerCore.extractCoverArtFromBytes and
   *     stores coverBlob/coverUrl on the track, so saveLibrary() persists it.
   *   - updateCoverArt(track) paints #cover-art (no src = the placeholder) and
   *     updateMediaSessionMetadata(track) forwards the artwork. A late cover
   *     for the current track refreshes both by itself.
   *   - Scans run COVER_CONCURRENCY at a time and a track that left the library
   *     (or a library wiped by clear-site-data) drops its late result.
   *
   * Visualizer (one graph for the whole page):
   *   - setupVisualizerFor(audioEl) routes an element through the one analyser
   *     (fftSize 256, connected to the destination) and disconnects the sources
   *     of every other element; call it with {keepPrevious: true} to keep the
   *     outgoing element audible during a crossfade and
   *     disconnectVisualizerSource(oldEl) when the fade ends. Calling it again
   *     for the element that is already connected is a no-op.
   *   - playAudio() only calls ensureVisualizerFor(), which never disconnects
   *     the element it is about to play.
   *   - The AudioContext and AnalyserNode are created once and reused;
   *     mediaSources is a Map (one source per element, ever) and
   *     connectedSourceElements tracks what actually feeds the analyser, so a
   *     closed context simply turns the visualizer off instead of building a
   *     second context.
   *   - The bars are drawn on requestAnimationFrame while audio plays and as a
   *     flat idle baseline when it does not (syncVisualizer()).
   *
   * Playlist editing hooks (T11):
   *   - state.tracks is the library and its array order is the persisted order;
   *     moveTrackTo(from, before) and removeTrackById(id) are the only mutators
   *     besides importFiles/clearLibrary/replaceLibrary. Each of them renumbers
   *     `order`, rebuilds the shuffle permutation, re-renders and schedules a
   *     library save.
   *   - Rows are draggable and carry a .remove-track action; both are handled by
   *     delegated listeners on #playlist (initPlaylistEditing).
   *   - #search is a *visual* filter (state.search + applySearchFilter), never a
   *     mutation of state.tracks.
   *   - exportM3U() serialises the playlist (core.serializeM3U) and downloads
   *     it; importM3U(text) parses it (core.parseM3U) and REPLACES the playlist
   *     with the tracks whose file names match the library, case-insensitively.
   *
   * Sortable columns + density (T13):
   *   - state.sort = {key, direction} is the header state; drive it through
   *     setSort(key, 'asc'|'desc'|'none') or cycleSort(key) so the array order,
   *     every track's `order`, shuffledOrder, the rows and the headers stay in
   *     step. 'none' restores state.sortBaseline, the manual order captured
   *     when the sort started.
   *   - The sorted array order IS the persisted order (each track's `order`
   *     value), so a sorted view survives a reload; the sort state itself is
   *     session-only. clearSort() drops it without restoring the baseline.
   *   - state.compact + `.compact` on #playlist is the session-only density
   *     toggle (setCompact/toggleDensity); it is deliberately not persisted.
   */
  var appApi = {
    state: state,
    refs: refs,
    importFiles: importFiles,
    renderPlaylist: renderPlaylist,
    updateEmptyState: updateEmptyState,
    renumberOrders: renumberOrders,
    setStatus: setStatus,
    // playback
    getCurrentAudio: getCurrentAudio,
    bindAudioEvents: bindAudioEvents,
    unbindAudioEvents: unbindAudioEvents,
    transitionTo: transitionTo,
    playAudio: playAudio,
    pausePlayback: pausePlayback,
    togglePlayPause: togglePlayPause,
    getCrossfadeState: function () {
      return activeCrossfade;
    },
    completeCrossfade: completeCrossfade,
    abortCrossfade: abortCrossfade,
    getUiAudio: getUiAudio,
    isActiveAudio: isActiveAudio,
    releaseAudioSource: releaseAudioSource,
    nextTrack: function () {
      return goToNext(true);
    },
    prevTrack: goToPrevious,
    selectTrack: function (index) {
      var track = state.tracks[index];
      if (!track) {
        return false;
      }
      transitionTo(track, { crossfade: true });
      return true;
    },
    updateActiveRow: updateActiveRow,
    // shuffle / repeat
    setShuffle: setShuffle,
    toggleShuffle: toggleShuffle,
    setRepeatMode: setRepeatMode,
    cycleRepeatMode: cycleRepeatMode,
    syncShuffleUi: syncShuffleUi,
    syncRepeatUi: syncRepeatUi,
    rebuildShuffledOrder: rebuildShuffledOrder,
    shuffledOrderForUse: shuffledOrderForUse,
    sanitizeShuffledOrder: sanitizeShuffledOrder,
    // queue / history
    enqueueUpNext: enqueueUpNext,
    playNextTrack: playNextTrack,
    clearPlayQueue: clearPlayQueue,
    recordPlayedTrack: recordPlayedTrack,
    playFromUpNext: playFromUpNext,
    playFromHistory: playFromHistory,
    advanceToNext: advanceToNext,
    trackById: trackById,
    // queue panel (a view of state.upNext / state.history)
    renderQueuePanel: renderQueuePanel,
    buildQueueItem: buildQueueItem,
    isQueuePanelOpen: isQueuePanelOpen,
    setQueuePanelOpen: setQueuePanelOpen,
    // settings persistence
    readStoredSettings: readStoredSettings,
    currentSettings: currentSettings,
    applySettings: applySettings,
    restoreSettings: restoreSettings,
    saveSettings: saveSettings,
    clearStoredSettings: clearStoredSettings,
    isSettingsLoaded: function () {
      return settingsLoaded;
    },
    // library persistence (IndexedDB)
    loadLibrary: loadLibrary,
    saveLibrary: saveLibrary,
    scheduleLibrarySave: scheduleLibrarySave,
    libraryRecords: libraryRecords,
    openLibraryDb: openLibraryDb,
    closeLibraryDb: closeLibraryDb,
    deleteLibraryDb: deleteLibraryDb,
    clearLibrary: clearLibrary,
    clearSiteData: clearSiteData,
    releaseTrackUrls: releaseTrackUrls,
    revokeObjectUrl: revokeObjectUrl,
    isLibraryLoaded: isLibraryLoaded,
    isLibraryStorageAvailable: isLibraryStorageAvailable,
    // storage meter
    refreshStorageMeter: refreshStorageMeter,
    formatBytes: formatBytes,
    sumTrackBytes: sumTrackBytes,
    // playlist editing: reorder, remove, search and .m3u
    moveTrackTo: moveTrackTo,
    removeTrackById: removeTrackById,
    deleteStoredTrack: deleteStoredTrack,
    replaceLibrary: replaceLibrary,
    pruneTrackFromQueue: pruneTrackFromQueue,
    detachCurrentTrack: detachCurrentTrack,
    setSearchQuery: setSearchQuery,
    applySearchFilter: applySearchFilter,
    exportM3U: exportM3U,
    importM3U: importM3U,
    importM3UFile: importM3UFile,
    readPlaylistText: readPlaylistText,
    openM3UPicker: openM3UPicker,
    exportFileName: exportFileName,
    matchPlaylistEntries: matchPlaylistEntries,
    // sortable columns + list density
    setSort: setSort,
    cycleSort: cycleSort,
    nextSortDirection: nextSortDirection,
    clearSort: clearSort,
    syncSortUi: syncSortUi,
    isSortActive: isSortActive,
    sortButtonEntries: sortButtonEntries,
    refreshSortAfterImport: refreshSortAfterImport,
    refreshSortAfterProbes: refreshSortAfterProbes,
    setCompact: setCompact,
    toggleDensity: toggleDensity,
    syncDensityUi: syncDensityUi,
    // media session
    initMediaSession: initMediaSession,
    updateMediaSessionMetadata: updateMediaSessionMetadata,
    updateMediaSessionPlaybackState: updateMediaSessionPlaybackState,
    // keyboard shortcuts
    onShortcutKeydown: onShortcutKeydown,
    runShortcutAction: runShortcutAction,
    seekBy: seekBy,
    nudgeVolume: nudgeVolume,
    // cover art (best effort)
    queueCoverExtraction: queueCoverExtraction,
    extractCoverForTrack: extractCoverForTrack,
    applyExtractedCover: applyExtractedCover,
    readTrackBytes: readTrackBytes,
    getCoverQueueLength: function () {
      return coverQueue.length + coverScansRunning;
    },
    // visualizer
    setupVisualizerFor: setupVisualizerFor,
    ensureVisualizerFor: ensureVisualizerFor,
    disconnectVisualizerSource: disconnectVisualizerSource,
    syncVisualizer: syncVisualizer,
    getAudioGraph: function () {
      return audioGraph;
    },
    getMediaSourceCount: function () {
      return mediaSources.size;
    },
    getActiveSourceElement: function () {
      return activeSourceElement;
    }
  };

  function init() {
    document.documentElement.classList.add('js-ready');
    cacheRefs();
    initQueuePanel();
    initPlayback();
    initShuffleRepeat();
    // Settings land after the controls exist (so a restored volume/mute/shuffle/
    // repeat reaches the elements) and before the library is loaded (so the
    // restored shuffle flag is already on when the first tracks arrive).
    initSettings();
    initKeyboard();
    initMediaSession();
    initImport();
    initLibrary(); // storage meter + #clear / #clear-site-data
    initPlaylistEditing(); // drag reordering + .remove-track
    initSearch(); // #search (visual filter only)
    initSort(); // #sort-title / #sort-artist / #sort-duration (asc/desc/none)
    initDensity(); // #density-toggle (session-only .compact on #playlist)
    initM3U(); // #export-m3u / #import-m3u
    renderPlaylist();
    if (typeof window !== 'undefined') {
      window.MusicPlayerApp = appApi;
    }
    // Restore the saved library last and without awaiting it: the page is
    // already usable while IndexedDB is opening, and nothing auto-plays.
    loadLibrary();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
