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
 * Later tasks add playback, persistence, cover art, .m3u and the play queue.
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

  /* --- State ------------------------------------------------------------ */

  /**
   * The in-memory playlist. `tracks` holds track records:
   *   {id, file, name, title, artist, url, duration, coverUrl, coverBlob, order}
   */
  var state = {
    tracks: [],
    currentIndex: -1 // nothing is selected on load — playback never auto-starts
  };

  var refs = {}; // cached elements, filled in by init()
  var rowByTrackId = {}; // track id -> {row, titleEl, artistEl, durationEl}
  var probeQueue = []; // tracks waiting for a duration probe
  var probesRunning = 0;
  var dragDepth = 0;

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
    if (!refs.playlist) {
      return;
    }

    var nodes = [];
    for (var i = 0; i < state.tracks.length; i += 1) {
      var record = buildTrackRow(state.tracks[i], i);
      rowByTrackId[state.tracks[i].id] = record;
      nodes.push(record.row);
    }

    replaceChildren(refs.playlist, nodes);
    updateEmptyState();
  }

  function updateEmptyState() {
    if (refs.emptyState) {
      refs.emptyState.hidden = state.tracks.length > 0;
    }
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

  /* --- Boot ------------------------------------------------------------- */

  function cacheRefs() {
    refs.fileInput = byId('file-input');
    refs.folderInput = byId('folder-input');
    refs.playlist = byId('playlist');
    refs.emptyState = byId('empty-state');
    refs.status = byId('status');
    refs.queueToggle = byId('queue-toggle');
    refs.queuePanel = byId('queue-panel');
  }

  /**
   * Small internal API. The tests in test/app-contract.test.js drive the app
   * through DOM events, and the later feature tasks (playback, persistence,
   * cover art, .m3u, queue) share this one state object instead of keeping
   * their own copies.
   */
  var appApi = {
    state: state,
    refs: refs,
    importFiles: importFiles,
    renderPlaylist: renderPlaylist,
    updateEmptyState: updateEmptyState,
    renumberOrders: renumberOrders,
    setStatus: setStatus
  };

  function init() {
    document.documentElement.classList.add('js-ready');
    cacheRefs();
    initQueuePanel();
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
