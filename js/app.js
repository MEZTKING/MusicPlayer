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
 * Later tasks add the IndexedDB library, cover art, .m3u, the queue panel UI
 * and the crossfade.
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

  /** ArrowLeft/ArrowRight jump this many seconds (see mapKeyToAction). */
  var SEEK_STEP_SECONDS = 5;

  /** ArrowUp/ArrowDown change the volume by this much. */
  var VOLUME_KEY_STEP = 0.05;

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
    history: []
  };

  var refs = {}; // cached elements, filled in by init()
  var rowByTrackId = {}; // track id -> {row, titleEl, artistEl, durationEl}
  var probeQueue = []; // tracks waiting for a duration probe
  var probesRunning = 0;
  var dragDepth = 0;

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

  /* --- Tiny helpers ----------------------------------------------------- */

  function byId(id) {
    return document.getElementById(id);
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
      // Probing is queued, not awaited: rendering must never wait for it.
      queueDurationProbe(track);
    }

    if (stats.added > 0) {
      renumberOrders();
      // The library changed: keep the shuffle order a valid permutation.
      rebuildShuffledOrder();
      renderPlaylist();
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
    track.duration = seconds;
    var record = rowByTrackId[track.id];
    if (record && record.durationEl) {
      record.durationEl.textContent = durationLabel(seconds);
    }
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
   * buildTrackRow(track, index) -> {row, titleEl, artistEl, durationEl}
   * Built with createElement + textContent (never innerHTML) so file names
   * cannot inject markup. Later tasks hook clicks, .play-next and .remove-track
   * onto this row.
   */
  function buildTrackRow(track, index) {
    var row = document.createElement('li');
    row.className = 'track-row';
    row.setAttribute('data-track-id', track.id);
    row.setAttribute('data-index', String(index));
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

    row.appendChild(indexEl);
    row.appendChild(textEl);
    row.appendChild(durationEl);

    return {
      row: row,
      titleEl: titleEl,
      artistEl: artistEl,
      durationEl: durationEl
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
  }

  function updateEmptyState() {
    if (refs.emptyState) {
      refs.emptyState.hidden = state.tracks.length > 0;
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
   */
  function recordPlayedTrack(trackId) {
    var id = trackId ? String(trackId) : '';
    if (!id || state.history[0] === id) {
      return state.history;
    }
    state.history = core.recordHistory(state.history, id, core.HISTORY_LIMIT);
    return state.history;
  }

  /**
   * enqueueUpNext(trackId, position?) — put a track at the head of the queue
   * ('next'), at the end (default) or at a numeric position. Ids that are
   * already queued are ignored. Returns true when the queue changed.
   */
  function enqueueUpNext(trackId, position) {
    var id = trackId && typeof trackId === 'object' ? trackId.id : trackId;
    var next = core.enqueueTrack(state.upNext, id, position);
    if (next.length === state.upNext.length) {
      return false;
    }
    state.upNext = next;
    return true;
  }

  /**
   * playFromUpNext() — drain the play queue. Entries whose track has left the
   * library are dropped instead of played. Returns true when a queued track
   * was started (it becomes the current track through transitionTo).
   */
  function playFromUpNext() {
    while (state.upNext.length > 0) {
      var step = core.dequeueTrack(state.upNext);
      state.upNext = step.upNext;
      var track = trackById(step.trackId);
      if (track) {
        transitionTo(track);
        return true;
      }
    }
    return false;
  }

  /**
   * playFromHistory() — manual previous is history-aware: the most recent
   * entry is the track we came from. Stale ids (removed tracks) and the
   * current track are skipped. Returns true when a track was started.
   */
  function playFromHistory() {
    while (state.history.length > 0) {
      var step = core.popHistory(state.history);
      state.history = step.history;
      var track = trackById(step.trackId);
      if (track && track.id !== activeTrackId) {
        transitionTo(track);
        return true;
      }
    }
    return false;
  }

  /* --- Playback: the primary audio element ------------------------------ */

  function isActiveAudio(audioEl) {
    return !!audioEl && audioEl === currentAudio;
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

  /** Push state.volume / state.muted onto the element (if it exists yet). */
  function applyVolume() {
    if (!currentAudio) {
      return; // getCurrentAudio() applies the stored values when it creates it
    }
    try {
      currentAudio.volume = core.clampVolume(state.volume);
      currentAudio.muted = state.muted === true;
    } catch (error) {
      /* A refused volume assignment must not break playback. */
    }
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

    var result = null;
    try {
      result = audio.play();
    } catch (error) {
      onPlayRejected(audio, error);
      return;
    }

    if (result && typeof result.catch === 'function') {
      result.catch(function (error) {
        onPlayRejected(audio, error);
      });
    }

    state.isPlaying = true;
    updatePlayStateUi();
  }

  function onPlayRejected(audioEl, error) {
    if (audioEl && !isActiveAudio(audioEl)) {
      return; // a superseded element: its failure is not the user's problem
    }
    state.isPlaying = false;
    updatePlayStateUi();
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

  /**
   * transitionTo(track) — the single track-change entry point.
   *
   * Loads `track.url` into the primary element, refreshes the player bar, the
   * row highlight and the seek UI, then starts playback with a handled play()
   * promise. A future crossfade adds its volume ramp in here; nothing else in
   * the app is allowed to assign currentAudio.src.
   */
  function transitionTo(track) {
    if (!track || !track.url) {
      setStatus('That track cannot be played.', true);
      return null;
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

    applyVolume();
    playAudio(audio);
    return audio;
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

  /** Cover art is best-effort: T10 fills track.coverUrl, we only display it. */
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
    var audio = audioEl || currentAudio;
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
    var duration = knownDuration(currentAudio);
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
    if (!currentAudio) {
      return;
    }
    var target = seekTargetSeconds();
    if (target === null) {
      return;
    }
    state.isSeeking = true;
    try {
      currentAudio.currentTime = target;
    } catch (error) {
      state.isSeeking = false;
      return;
    }
    if (refs.currentTime) {
      refs.currentTime.textContent = core.formatTime(target);
    }
  }

  function onSeekChange() {
    if (currentAudio) {
      var target = seekTargetSeconds();
      if (target !== null) {
        try {
          currentAudio.currentTime = target;
        } catch (error) {
          /* the element refused this position; keep the last known one */
        }
      }
    }
    state.isSeeking = false;
    syncSeekUi(currentAudio);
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
    if (!isActiveAudio(audioEl)) {
      return;
    }
    state.isPlaying = false;
    updatePlayStateUi();

    var track = currentTrack();
    if (!track) {
      setStatus('Playback error.', true);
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
    transitionTo(state.tracks[index]);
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
    transitionTo(state.tracks[index]);
    return true;
  }

  /** Start from the head of the playlist (or the head of the shuffled run). */
  function startPlayback() {
    var index = resolveNextIndex(false);
    if (index < 0) {
      setStatus(EMPTY_LIBRARY);
      return false;
    }
    transitionTo(state.tracks[index]);
    return true;
  }

  function togglePlayPause() {
    if (!state.tracks.length) {
      setStatus(EMPTY_LIBRARY);
      return;
    }
    var playing = currentAudio ? deriveIsPlaying(currentAudio) : state.isPlaying;
    if (playing) {
      pausePlayback();
      return;
    }
    if (!currentTrack()) {
      startPlayback();
      return;
    }
    playAudio(getCurrentAudio());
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

    if (index === state.currentIndex && currentAudio && currentAudio.src) {
      // Re-selecting the current row resumes / restarts it, it does not fade.
      clearTrackFailure(track);
      playAudio(currentAudio);
      return;
    }
    transitionTo(track);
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

    document.addEventListener('keydown', onDocumentKeydown);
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
        playAudio(getCurrentAudio());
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

  /** Seek by `delta` seconds from the current position (keyboard arrows). */
  function seekBy(delta) {
    var audio = currentAudio;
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
  }

  /**
   * Small internal API. The tests in test/app-contract.test.js drive the app
   * through DOM events, and the later feature tasks (shuffle/repeat,
   * persistence, cover art, .m3u, queue) share this one state object instead of
   * keeping their own copies.
   *
   * Playback hooks for the next tasks:
   *   - transitionTo(track) is the ONLY track-change entry point (T14 adds the
   *     crossfade ramp inside it and swaps `currentAudio` there).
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
   *   - state.upNext / state.history are plain arrays of track ids; T12 renders
   *     them, enqueueUpNext() feeds the queue and the transport drains it.
   *
   * Settings/persistence hooks:
   *   - saveSettings() is called by every control that changes a persisted value
   *     (volume, mute, shuffle, repeat). It is a no-op until restoreSettings()
   *     ran, so booting never writes defaults back.
   *   - T9 (IndexedDB load) must call rebuildShuffledOrder() after restoring the
   *     library: a persisted shuffle=true starts with an empty order.
   *   - #clear-site-data (T9) calls clearStoredSettings(): it removes the key
   *     and resets the controls to the defaults without writing them back.
   *   - Media Session artwork comes from track.coverUrl, so T10 only has to
   *     call updateMediaSessionMetadata(track) once a cover has been extracted.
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
    nextTrack: function () {
      return goToNext(true);
    },
    prevTrack: goToPrevious,
    selectTrack: function (index) {
      var track = state.tracks[index];
      if (!track) {
        return false;
      }
      transitionTo(track);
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
    recordPlayedTrack: recordPlayedTrack,
    playFromUpNext: playFromUpNext,
    playFromHistory: playFromHistory,
    advanceToNext: advanceToNext,
    trackById: trackById,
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
    // media session
    initMediaSession: initMediaSession,
    updateMediaSessionMetadata: updateMediaSessionMetadata,
    updateMediaSessionPlaybackState: updateMediaSessionPlaybackState,
    // keyboard shortcuts
    onShortcutKeydown: onShortcutKeydown,
    runShortcutAction: runShortcutAction,
    seekBy: seekBy,
    nudgeVolume: nudgeVolume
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
    renderPlaylist();
    if (typeof window !== 'undefined') {
      window.MusicPlayerApp = appApi;
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
