/*!
 * player-core.js — shared constants and pure helpers for the Music Player.
 *
 * Loaded as a classic script (no ES modules) before js/app.js. In the browser
 * the API is exposed as window.PlayerCore; under Node the same object is
 * returned from module.exports so the helpers can be unit tested directly.
 *
 * Everything in this file is pure: no DOM, no timers, no storage, no network.
 * The app owns the side effects (elements, object URLs, IndexedDB) and calls
 * into these helpers so the risky logic stays testable.
 */
(function (root, factory) {
  'use strict';

  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PlayerCore = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* --- Persistence keys and limits (shared by app.js and the tests) ------ */

  var SETTINGS_KEY = 'music-player-settings.v1';
  var DB_NAME = 'music-player-library';
  var DB_VERSION = 1;
  var DB_STORE = 'tracks';
  var HISTORY_LIMIT = 50;

  /* --- Enumerations ----------------------------------------------------- */

  var REPEAT_MODES = ['off', 'all', 'one'];
  var SORT_KEYS = ['title', 'artist', 'duration', 'order'];
  var SORT_DIRECTIONS = ['asc', 'desc', 'none'];

  /** File extensions the player accepts (lower case, no dot). */
  var AUDIO_EXTENSIONS = [
    'mp3', 'm4a', 'm4b', 'mp4', 'aac', 'wav', 'wave',
    'ogg', 'oga', 'opus', 'flac', 'weba'
  ];

  /** v1 crossfade is always on and always this long (volume-ramp only). */
  var CROSSFADE_SECONDS = 3;

  /** The volume slider steps in hundredths. */
  var VOLUME_STEP = 0.01;

  /* --- Small shared utilities ------------------------------------------- */

  /**
   * Coerce a value to a finite number, or null when it is not a usable number.
   * Strings are trimmed first so '' and '   ' are rejected (Number('') === 0).
   */
  function toFiniteNumber(value) {
    if (typeof value === 'number') {
      return isFinite(value) ? value : null;
    }
    if (typeof value === 'string') {
      var trimmed = value.trim();
      if (!trimmed) {
        return null;
      }
      var parsed = Number(trimmed);
      return isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  function toInteger(value, fallback) {
    var numeric = toFiniteNumber(value);
    if (numeric === null) {
      return fallback;
    }
    return Math.trunc(numeric);
  }

  function clamp(value, min, max) {
    if (value < min) {
      return min;
    }
    if (value > max) {
      return max;
    }
    return value;
  }

  function padTwo(value) {
    return value < 10 ? '0' + value : String(value);
  }

  function asText(value) {
    return typeof value === 'string' ? value : '';
  }

  function collapseWhitespace(value) {
    return value.replace(/\s+/g, ' ').trim();
  }

  function basename(path) {
    var text = asText(path).trim();
    if (!text) {
      return '';
    }
    var parts = text.split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function fileExtension(name) {
    var match = /\.([a-z0-9]{1,6})$/i.exec(asText(name).trim());
    return match ? match[1].toLowerCase() : '';
  }

  /* --- Time formatting -------------------------------------------------- */

  /**
   * formatTime(seconds) -> 'm:ss' (or 'h:mm:ss' past an hour).
   * Anything that is not a finite, non-negative number renders as '0:00'.
   */
  function formatTime(seconds) {
    var total = toFiniteNumber(seconds);
    if (total === null || total < 0) {
      total = 0;
    }
    total = Math.floor(total);

    var hours = Math.floor(total / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var secs = total % 60;

    if (hours > 0) {
      return hours + ':' + padTwo(minutes) + ':' + padTwo(secs);
    }
    return minutes + ':' + padTwo(secs);
  }

  /* --- File names ------------------------------------------------------- */

  /** Only strip extensions we recognise, so 'song.2024' keeps its suffix. */
  function stripAudioExtension(name) {
    var text = asText(name);
    var ext = fileExtension(text);
    if (ext && AUDIO_EXTENSIONS.indexOf(ext) >= 0) {
      return text.slice(0, text.length - ext.length - 1);
    }
    return text;
  }

  /**
   * Strip a leading track number: '01 - ', '01. ', '01 ', '07) ' ...
   * Only 1-3 digits followed by a separator are treated as a track number, so
   * '1979 - Smashing Pumpkins' stays intact.
   */
  function stripTrackNumber(text) {
    return text.replace(/^\s*\d{1,3}\s*(?:[-.)\]]\s*|\s+)/, '');
  }

  /**
   * parseTrackName('01 - Artist - Title.mp3') -> {title: 'Title', artist: 'Artist'}
   *
   * Heuristics, in order: take the base name, drop a known audio extension,
   * turn underscores into spaces, drop a leading track number, then treat
   * 'Artist - Title' as artist/title. With several dashes the first segment is
   * the artist and the rest is the title. Without a dash everything is title.
   */
  function parseTrackName(name) {
    var base = stripAudioExtension(basename(name));
    if (!base) {
      return { title: '', artist: '' };
    }

    var cleaned = collapseWhitespace(stripTrackNumber(base.replace(/_/g, ' ')));
    if (!cleaned) {
      return { title: '', artist: '' };
    }

    var parts = cleaned.split(/\s+[-\u2013\u2014]\s+/);
    if (parts.length >= 2) {
      var artist = collapseWhitespace(parts[0]);
      var title = collapseWhitespace(parts.slice(1).join(' - '));
      if (artist && title) {
        return { title: title, artist: artist };
      }
      if (title && !artist) {
        return { title: title, artist: '' };
      }
    }

    return { title: cleaned, artist: '' };
  }

  /* --- Supported files -------------------------------------------------- */

  /**
   * isSupportedAudioFile(fileOrName) -> boolean
   * Accepts a File/Blob-like object ({name, type}) or a plain file name.
   * The extension whitelist wins; otherwise any 'audio/*' MIME type is fine.
   */
  function isSupportedAudioFile(fileOrName) {
    if (!fileOrName) {
      return false;
    }

    var name = '';
    var mime = '';

    if (typeof fileOrName === 'string') {
      name = fileOrName;
    } else if (typeof fileOrName === 'object') {
      name = asText(fileOrName.name);
      mime = asText(fileOrName.type);
    } else {
      return false;
    }

    var ext = fileExtension(name);
    if (ext && AUDIO_EXTENSIONS.indexOf(ext) >= 0) {
      return true;
    }

    return /^audio\//i.test(mime);
  }

  /* --- Shuffle ---------------------------------------------------------- */

  /**
   * buildShuffledOrder(countOrItems, random) -> new array
   *
   * Given a track count returns the permutation [0..count-1] (indices into the
   * tracks array); given an array returns a shuffled copy of its values.
   * Fisher-Yates, optionally with an injected random function for tests.
   * shuffledOrder always remains a permutation of the ORIGINAL positions, which
   * is what preserves the original order when shuffle is switched back off.
   */
  function buildShuffledOrder(countOrItems, random) {
    var values;
    if (Array.isArray(countOrItems)) {
      values = countOrItems.slice();
    } else {
      var count = toInteger(countOrItems, 0);
      if (count <= 0) {
        return [];
      }
      values = [];
      for (var i = 0; i < count; i += 1) {
        values.push(i);
      }
    }

    var rand = typeof random === 'function' ? random : Math.random;
    for (var index = values.length - 1; index > 0; index -= 1) {
      var raw = toFiniteNumber(rand());
      var unit = raw === null ? 0 : clamp(raw, 0, 0.999999999);
      var swapIndex = Math.floor(unit * (index + 1));
      var swap = values[index];
      values[index] = values[swapIndex];
      values[swapIndex] = swap;
    }
    return values;
  }

  /* --- Next / previous resolution --------------------------------------- */

  function toTrackCount(value) {
    var count = toInteger(value, 0);
    return count > 0 ? count : 0;
  }

  function toTrackIndex(value) {
    // No truncation here: isValidIndex() rejects fractional indices on purpose.
    var numeric = toFiniteNumber(value);
    return numeric === null ? -1 : numeric;
  }

  function isValidIndex(value, length) {
    return typeof value === 'number' && isFinite(value) && value >= 0 && value < length &&
      Math.trunc(value) === value;
  }

  /**
   * Scan shuffledOrder in [start, end) and return the first position that is a
   * valid track index and not `exclude`. Returns -1 when nothing qualifies.
   */
  function findInOrder(order, length, start, end, exclude) {
    var from = Math.max(0, toInteger(start, 0));
    var to = Math.min(order.length, toInteger(end, order.length));
    for (var i = from; i < to; i += 1) {
      var candidate = order[i];
      if (isValidIndex(candidate, length) && candidate !== exclude) {
        return candidate;
      }
    }
    return -1;
  }

  /**
   * Scan shuffledOrder backwards from `start` down to `end` (inclusive) and
   * return the first valid track index that is not `exclude`. Returns -1 when
   * nothing qualifies.
   */
  function findInOrderBackwards(order, length, start, end, exclude) {
    var from = Math.min(order.length - 1, toInteger(start, order.length - 1));
    var to = Math.max(0, toInteger(end, 0));
    for (var i = from; i >= to; i -= 1) {
      var candidate = order[i];
      if (isValidIndex(candidate, length) && candidate !== exclude) {
        return candidate;
      }
    }
    return -1;
  }

  function normaliseRepeatMode(value) {
    return REPEAT_MODES.indexOf(value) >= 0 ? value : 'off';
  }

  function usesShuffle(options) {
    return options.shuffle === true && Array.isArray(options.shuffledOrder) &&
      options.shuffledOrder.length > 0;
  }

  /**
   * resolveNext({index, length, repeatMode, shuffle, shuffledOrder, allowRepeatOne})
   *   -> index to play, or -1 when playback should stop.
   *
   * Pure: the caller owns upNext/history and only calls this when the queue is
   * empty. Repeat semantics on track end: 'one' replays the same track,
   * 'all' wraps around, 'off' stops. Manual next passes allowRepeatOne: false,
   * so repeat-one never replays but repeat-all still wraps.
   * Invalid indices and stale shuffledOrder entries are ignored.
   */
  function resolveNext(options) {
    var opts = options || {};
    var length = toTrackCount(opts.length);
    if (length <= 0) {
      return -1;
    }

    var index = toTrackIndex(opts.index);
    var repeatMode = normaliseRepeatMode(opts.repeatMode);
    var allowRepeatOne = opts.allowRepeatOne !== false;
    var shuffling = usesShuffle(opts);
    var order = shuffling ? opts.shuffledOrder : null;
    // 'one' means "repeat is on", so wrapping still happens for manual moves.
    var wraps = repeatMode === 'all' || repeatMode === 'one';

    if (!isValidIndex(index, length)) {
      // Nothing valid is playing: start at the head of the resolved order.
      if (shuffling) {
        var head = findInOrder(order, length, 0, order.length, -1);
        return head >= 0 ? head : 0;
      }
      return 0;
    }

    if (repeatMode === 'one' && allowRepeatOne) {
      return index;
    }

    if (shuffling) {
      var position = order.indexOf(index);
      if (position < 0) {
        var start = findInOrder(order, length, 0, order.length, -1);
        return start >= 0 ? start : -1;
      }
      var ahead = findInOrder(order, length, position + 1, order.length, index);
      if (ahead >= 0) {
        return ahead;
      }
      if (wraps) {
        var wrapped = findInOrder(order, length, 0, order.length, index);
        if (wrapped >= 0) {
          return wrapped;
        }
        // Only the current track is playable: repeat-all replays it.
        return index;
      }
      return -1;
    }

    if (index + 1 < length) {
      return index + 1;
    }
    if (wraps) {
      return 0;
    }
    return -1;
  }

  /**
   * resolvePrev({index, length, repeatMode, shuffle, shuffledOrder})
   *   -> index to play, or -1 when there is nothing before the current track.
   *
   * Previous is only ever triggered manually, so repeat-one never replays the
   * same track here; repeat being on ('all' or 'one') still wraps around.
   * The app checks history before falling back to this.
   */
  function resolvePrev(options) {
    var opts = options || {};
    var length = toTrackCount(opts.length);
    if (length <= 0) {
      return -1;
    }

    var index = toTrackIndex(opts.index);
    var repeatMode = normaliseRepeatMode(opts.repeatMode);
    var shuffling = usesShuffle(opts);
    var order = shuffling ? opts.shuffledOrder : null;
    var wraps = repeatMode === 'all' || repeatMode === 'one';

    if (!isValidIndex(index, length)) {
      if (shuffling) {
        // Nothing playing: the "previous" track is the last of the shuffled run.
        var last = findInOrderBackwards(order, length, order.length - 1, 0, -1);
        if (last >= 0) {
          return last;
        }
      }
      return length - 1;
    }

    if (shuffling) {
      var position = order.indexOf(index);
      if (position < 0) {
        return -1;
      }
      var behind = findInOrderBackwards(order, length, position - 1, 0, index);
      if (behind >= 0) {
        return behind;
      }
      if (wraps) {
        // Wrapping backwards lands on the tail of the shuffled run.
        var wrapped = findInOrderBackwards(order, length, order.length - 1, 0, index);
        if (wrapped >= 0) {
          return wrapped;
        }
        // Only the current track is playable: repeat-all replays it.
        return index;
      }
      return -1;
    }

    if (index > 0) {
      return index - 1;
    }
    if (wraps) {
      return length - 1;
    }
    return -1;
  }

  /* --- Volume ----------------------------------------------------------- */

  /**
   * clampVolume(value, fallback) -> number in [0, 1] rounded to 0.01.
   * Unusable input falls back to `fallback` (default 1).
   */
  function clampVolume(value, fallback) {
    var fallbackValue = toFiniteNumber(fallback);
    if (fallbackValue === null) {
      fallbackValue = 1;
    }
    fallbackValue = clamp(fallbackValue, 0, 1);

    var numeric = toFiniteNumber(value);
    if (numeric === null) {
      numeric = fallbackValue;
    }
    numeric = clamp(numeric, 0, 1);
    return Math.round(numeric * 100) / 100;
  }

  /* --- Settings --------------------------------------------------------- */

  var DEFAULT_SETTINGS = {
    volume: 1,
    muted: false,
    shuffle: false,
    repeatMode: 'off'
  };

  /**
   * parseSettings(raw) -> {volume, muted, shuffle, repeatMode}
   * `raw` may be the JSON string from localStorage, an already parsed object,
   * null or garbage. Always returns a complete, valid settings object.
   */
  function parseSettings(raw) {
    var source = null;

    if (typeof raw === 'string') {
      var text = raw.trim();
      if (text) {
        try {
          source = JSON.parse(text);
        } catch (error) {
          source = null;
        }
      }
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      source = raw;
    }

    if (!source || typeof source !== 'object') {
      source = {};
    }

    return {
      volume: clampVolume(source.volume, DEFAULT_SETTINGS.volume),
      muted: source.muted === true,
      shuffle: source.shuffle === true,
      repeatMode: normaliseRepeatMode(source.repeatMode)
    };
  }

  /**
   * serializeSettings(settings) -> JSON string with a stable key order.
   * Values are normalised first, so a round-trip through parseSettings is lossless.
   */
  function serializeSettings(settings) {
    var normalized = parseSettings(settings);
    return JSON.stringify({
      volume: normalized.volume,
      muted: normalized.muted,
      shuffle: normalized.shuffle,
      repeatMode: normalized.repeatMode
    });
  }

  /* --- Keyboard shortcuts ----------------------------------------------- */

  var KEY_ACTIONS = {
    ' ': 'play-pause',
    'space': 'play-pause',
    'spacebar': 'play-pause',
    'k': 'play-pause',
    'mediaplaypause': 'play-pause',
    'arrowright': 'seek-forward',
    'l': 'seek-forward',
    'arrowleft': 'seek-backward',
    'j': 'seek-backward',
    'arrowup': 'volume-up',
    'arrowdown': 'volume-down',
    'm': 'mute',
    'n': 'next',
    'mediatracknext': 'next',
    'p': 'prev',
    'mediatrackprevious': 'prev',
    's': 'shuffle',
    'r': 'repeat'
  };

  /** Keys that are safe (and useful) to auto-repeat while held down. */
  var REPEATABLE_ACTIONS = ['seek-forward', 'seek-backward', 'volume-up', 'volume-down'];

  /**
   * True when the key event belongs to a form control or editable region, where
   * the browser already has a sensible behaviour (typing, moving a slider,
   * activating a button) and the player should stay out of the way.
   */
  function isInteractiveTarget(target) {
    if (!target || typeof target !== 'object') {
      return false;
    }
    if (target.isContentEditable === true) {
      return true;
    }
    var tag = typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
    return ['input', 'textarea', 'select', 'button', 'option'].indexOf(tag) >= 0;
  }

  /**
   * mapKeyToAction(input, modifiers) -> action string or null
   *
   * `input` may be a KeyboardEvent (uses .key, .ctrlKey, .metaKey, .altKey,
   * .repeat and .target) or a plain key string. Modifier chords, typing inside
   * text fields and auto-repeat of one-shot actions all return null.
   *
   * Actions: play-pause, next, prev, seek-forward, seek-backward, volume-up,
   * volume-down, mute, shuffle, repeat.
   */
  function mapKeyToAction(input, modifiers) {
    var key = '';
    var hasModifier = false;
    var autoRepeat = false;
    var target = null;
    var extra = modifiers || {};

    if (input && typeof input === 'object') {
      key = asText(input.key);
      hasModifier = input.ctrlKey === true || input.metaKey === true || input.altKey === true;
      autoRepeat = input.repeat === true;
      target = input.target || null;
    } else {
      key = asText(input);
    }

    if (extra.ctrlKey === true || extra.metaKey === true || extra.altKey === true) {
      hasModifier = true;
    }
    if (extra.repeat === true) {
      autoRepeat = true;
    }
    if (extra.target) {
      target = extra.target;
    }

    if (!key || hasModifier || isInteractiveTarget(target)) {
      return null;
    }

    var action = KEY_ACTIONS[key.toLowerCase()];
    if (!action) {
      return null;
    }
    if (autoRepeat && REPEATABLE_ACTIONS.indexOf(action) < 0) {
      return null;
    }
    return action;
  }

  /* --- Filtering, sorting, reordering ----------------------------------- */

  /** Case-insensitive substring match over title, artist and file name. */
  function filterTracks(tracks, query) {
    var list = Array.isArray(tracks) ? tracks.slice() : [];
    var needle = typeof query === 'string' ? query.trim().toLowerCase() : '';
    if (!needle) {
      return list;
    }
    return list.filter(function (track) {
      if (!track || typeof track !== 'object') {
        return false;
      }
      var haystack = [asText(track.title), asText(track.artist), asText(track.name)]
        .join('\u0000')
        .toLowerCase();
      return haystack.indexOf(needle) >= 0;
    });
  }

  function sortValue(track, key) {
    var source = track && typeof track === 'object' ? track : {};
    if (key === 'duration' || key === 'order') {
      var numeric = toFiniteNumber(source[key]);
      return numeric === null ? 0 : numeric;
    }
    if (key === 'artist') {
      return asText(source.artist);
    }
    // title falls back to the file name so unnamed tracks still sort sensibly.
    return asText(source.title) || asText(source.name);
  }

  function compareSortValues(a, b) {
    if (typeof a === 'number' && typeof b === 'number') {
      if (a === b) {
        return 0;
      }
      return a < b ? -1 : 1;
    }
    var left = String(a);
    var right = String(b);
    if (left === right) {
      return 0;
    }
    if (typeof left.localeCompare === 'function') {
      var compared = left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
      if (compared !== 0) {
        return compared < 0 ? -1 : 1;
      }
      return 0;
    }
    return left < right ? -1 : 1;
  }

  /**
   * sortTracks(tracks, key, direction) -> new array
   *
   * key: 'title' | 'artist' | 'duration' | 'order'
   * direction: 'asc' | 'desc' | 'none' ('none' keeps the current array order)
   * Ties always keep their original relative order (stable in every engine).
   * An unknown key or direction returns an unchanged copy.
   */
  function sortTracks(tracks, key, direction) {
    var list = Array.isArray(tracks) ? tracks.slice() : [];
    var dir = SORT_DIRECTIONS.indexOf(direction) >= 0 ? direction : 'none';
    if (SORT_KEYS.indexOf(key) < 0 || dir === 'none') {
      return list;
    }

    var factor = dir === 'desc' ? -1 : 1;
    var decorated = list.map(function (track, index) {
      return { track: track, index: index, value: sortValue(track, key) };
    });

    decorated.sort(function (a, b) {
      var result = compareSortValues(a.value, b.value);
      if (result !== 0) {
        return result * factor;
      }
      return a.index - b.index;
    });

    return decorated.map(function (entry) {
      return entry.track;
    });
  }

  /**
   * moveTrack(tracks, from, to) -> new array with one element moved.
   * `from` must be a valid index; `to` is clamped into range.
   * Out-of-range or non-integer indices return an unchanged copy.
   * The caller is responsible for re-numbering `order` afterwards.
   */
  function moveTrack(tracks, from, to) {
    var list = Array.isArray(tracks) ? tracks.slice() : [];
    if (!isValidIndex(from, list.length)) {
      return list;
    }
    var target = toInteger(to, from);
    target = clamp(target, 0, list.length - 1);
    if (target === from) {
      return list;
    }
    var moved = list.splice(from, 1)[0];
    list.splice(target, 0, moved);
    return list;
  }

  /* --- .m3u playlists --------------------------------------------------- */

  /**
   * parseM3U(text) -> [{path, name, duration, title, artist}]
   *
   * Understands plain and extended .m3u: '#EXTM3U' is optional, '#EXTINF:<s>,<label>'
   * lines enrich the next entry, every other non-comment line is a path. The
   * original path is kept in `path`; `name` is its base name (what the importer
   * matches case-insensitively against the library).
   */
  function parseM3U(text) {
    if (typeof text !== 'string' || !text.trim()) {
      return [];
    }

    var lines = text.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
    var entries = [];
    var pending = null;

    for (var i = 0; i < lines.length; i += 1) {
      var line = lines[i].trim();
      if (!line) {
        continue;
      }
      if (/^#EXTINF:/i.test(line)) {
        var info = line.slice(line.indexOf(':') + 1);
        var comma = info.indexOf(',');
        var lengthText = comma >= 0 ? info.slice(0, comma) : info;
        var label = comma >= 0 ? info.slice(comma + 1).trim() : '';
        var seconds = toFiniteNumber(lengthText);
        var parsed = label ? parseTrackName(label) : { title: '', artist: '' };
        pending = {
          duration: seconds !== null && seconds >= 0 ? seconds : null,
          title: parsed.title,
          artist: parsed.artist
        };
        continue;
      }
      if (line.charAt(0) === '#') {
        continue;
      }

      var entry = pending || { duration: null, title: '', artist: '' };
      pending = null;
      entries.push({
        path: line,
        name: basename(line),
        duration: entry.duration,
        title: entry.title,
        artist: entry.artist
      });
    }

    return entries;
  }

  /**
   * serializeM3U(tracks) -> '#EXTM3U\n#EXTINF:<seconds>,<Artist> - <Title>\n<file name>\n...'
   * Uses the original file name for each track (that is what import matches on)
   * and -1 for an unknown duration, per the extended .m3u convention.
   */
  function serializeM3U(tracks) {
    var list = Array.isArray(tracks) ? tracks : [];
    var lines = ['#EXTM3U'];

    for (var i = 0; i < list.length; i += 1) {
      var track = list[i];
      if (!track || typeof track !== 'object') {
        continue;
      }
      var name = asText(track.name) || basename(track.path) || asText(track.title) || 'unknown';
      var duration = toFiniteNumber(track.duration);
      var seconds = duration !== null && duration > 0 ? Math.round(duration) : -1;
      var label = [asText(track.artist), asText(track.title)].filter(Boolean).join(' - ');
      if (!label) {
        label = name;
      }
      lines.push('#EXTINF:' + seconds + ',' + label);
      lines.push(name);
    }

    return lines.join('\n') + '\n';
  }

  /* --- Track identity and stored records -------------------------------- */

  var trackIdCounter = 0;

  /**
   * makeTrackId(timestamp?) -> unique-ish string id.
   * Combines a (millisecond) timestamp in base36 with a per-page counter and a
   * random suffix, so ids stay unique even for files imported in one tick.
   */
  function makeTrackId(timestamp) {
    trackIdCounter += 1;
    var stamp = toFiniteNumber(timestamp);
    if (stamp === null || stamp < 0) {
      stamp = Date.now();
    }
    var counter = trackIdCounter.toString(36);
    var random = Math.random().toString(36).slice(2, 8);
    return 't' + Math.floor(stamp).toString(36) + '-' + counter + random;
  }

  function isBlobLike(value) {
    return !!value && typeof value === 'object' &&
      typeof value.size === 'number' && typeof value.type === 'string';
  }

  /**
   * normalizeStoredTrack(record, fallbackOrder?) -> track object or null
   *
   * Turns an IndexedDB record {id, name, title, artist, duration, type, blob,
   * coverBlob, order} into the in-memory track shape. Object URLs cannot be
   * created here (no DOM), so `url`/`coverUrl` start as null and the app fills
   * them in. Records without an id or an audio blob are rejected (null).
   */
  function normalizeStoredTrack(record, fallbackOrder) {
    if (!record || typeof record !== 'object') {
      return null;
    }
    var id = asText(record.id).trim();
    if (!id || !isBlobLike(record.blob)) {
      return null;
    }

    var name = asText(record.name);
    var parsed = parseTrackName(name);
    var title = asText(record.title).trim() || parsed.title;
    var artist = asText(record.artist).trim() || parsed.artist;
    var duration = toFiniteNumber(record.duration);
    if (duration === null || duration < 0) {
      duration = 0;
    }

    var order = toInteger(record.order, toInteger(fallbackOrder, 0));
    if (order < 0) {
      order = 0;
    }

    return {
      id: id,
      file: null,
      name: name,
      title: title,
      artist: artist,
      duration: duration,
      type: asText(record.type) || asText(record.blob.type),
      blob: record.blob,
      coverBlob: isBlobLike(record.coverBlob) ? record.coverBlob : null,
      order: order,
      url: null,
      coverUrl: null
    };
  }

  /* --- Byte helpers (cover art) ----------------------------------------- */

  function toBytes(input) {
    if (!input) {
      return null;
    }
    if (typeof Uint8Array !== 'undefined' && input instanceof Uint8Array) {
      return input;
    }
    if (typeof ArrayBuffer !== 'undefined' && input instanceof ArrayBuffer) {
      return new Uint8Array(input);
    }
    if (input.buffer && typeof ArrayBuffer !== 'undefined' && input.buffer instanceof ArrayBuffer &&
      typeof input.byteLength === 'number') {
      // DataView / typed array over a buffer.
      return new Uint8Array(input.buffer, input.byteOffset || 0, input.byteLength);
    }
    return null;
  }

  function readUint32(bytes, offset) {
    return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
  }

  function readSynchsafe32(bytes, offset) {
    return ((bytes[offset] & 0x7f) << 21) | ((bytes[offset + 1] & 0x7f) << 14) |
      ((bytes[offset + 2] & 0x7f) << 7) | (bytes[offset + 3] & 0x7f);
  }

  function asciiAt(bytes, offset, length) {
    var text = '';
    for (var i = 0; i < length; i += 1) {
      text += String.fromCharCode(bytes[offset + i]);
    }
    return text;
  }

  function latin1At(bytes, start, end) {
    var text = '';
    for (var i = start; i < end; i += 1) {
      text += String.fromCharCode(bytes[i]);
    }
    return text;
  }

  function indexOfNul(bytes, start, end) {
    for (var i = start; i < end; i += 1) {
      if (bytes[i] === 0) {
        return i;
      }
    }
    return -1;
  }

  var MP4_COVER_MIME = {
    12: 'image/gif',
    13: 'image/jpeg',
    14: 'image/png',
    27: 'image/bmp'
  };

  /** Sniff the image type from its magic bytes; '' when it is not a known image. */
  function sniffImageMime(data) {
    if (!data || data.length < 2) {
      return '';
    }
    if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
      return 'image/jpeg';
    }
    if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e &&
      data[3] === 0x47) {
      return 'image/png';
    }
    if (data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
      return 'image/gif';
    }
    if (data.length >= 12 && asciiAt(data, 0, 4) === 'RIFF' && asciiAt(data, 8, 4) === 'WEBP') {
      return 'image/webp';
    }
    if (data.length >= 2 && data[0] === 0x42 && data[1] === 0x4d) {
      return 'image/bmp';
    }
    return '';
  }

  /** Normalise a declared MIME type; '' when it is not a usable image type. */
  function normalizeImageMime(mime) {
    var text = asText(mime).trim().toLowerCase();
    if (text === 'image/jpg') {
      return 'image/jpeg';
    }
    if (text === 'png') {
      return 'image/png';
    }
    return /^image\/[a-z0-9.+-]+$/.test(text) ? text : '';
  }

  /**
   * Build the {blob, mime} result for an embedded picture. The magic bytes win
   * over the declared MIME type when they disagree (some files lie). Returns
   * null when the payload is too small to be an image, or when neither the
   * bytes nor the declared type look like an image at all (that usually means
   * the frame was misparsed, and a junk blob would just break the cover art).
   */
  function buildCoverResult(data, declaredMime) {
    if (!data || data.length < 4) {
      return null;
    }
    var bytes = data.slice();
    var sniffed = sniffImageMime(bytes);
    var declared = normalizeImageMime(declaredMime);
    if (!sniffed && !declared) {
      return null;
    }
    var mime = sniffed || declared;

    var blob = null;
    if (typeof Blob === 'function') {
      try {
        blob = new Blob([bytes], { type: mime });
      } catch (error) {
        blob = null;
      }
    }
    return { blob: blob, mime: mime };
  }

  /** Undo ID3v2 unsynchronisation (0xFF 0x00 -> 0xFF) across the tag body. */
  function deUnsynchronise(bytes) {
    var out = new Uint8Array(bytes.length);
    var write = 0;
    for (var i = 0; i < bytes.length; i += 1) {
      out[write] = bytes[i];
      write += 1;
      if (bytes[i] === 0xff && i + 1 < bytes.length && bytes[i + 1] === 0x00) {
        i += 1;
      }
    }
    return out.subarray(0, write);
  }

  function parseApicFrame(frame) {
    if (!frame || frame.length < 4) {
      return null;
    }
    var encoding = frame[0];
    var offset = 1;
    var mimeEnd = indexOfNul(frame, offset, frame.length);
    if (mimeEnd < 0) {
      return null;
    }
    var declaredMime = latin1At(frame, offset, mimeEnd);
    offset = mimeEnd + 1;

    if (offset >= frame.length) {
      return null;
    }
    offset += 1; // picture type

    // The description is terminated by one or two NUL bytes depending on encoding.
    var wide = encoding === 1 || encoding === 2;
    var terminator = -1;
    if (wide) {
      for (var i = offset; i + 1 < frame.length; i += 2) {
        if (frame[i] === 0 && frame[i + 1] === 0) {
          terminator = i;
          break;
        }
      }
      if (terminator >= 0) {
        offset = terminator + 2;
      }
    } else {
      terminator = indexOfNul(frame, offset, frame.length);
      if (terminator >= 0) {
        offset = terminator + 1;
      }
    }

    if (offset >= frame.length) {
      return null;
    }
    // Tolerate stray NUL padding before the image (sloppy writers get this
    // wrong); no real image format starts with a 0x00 byte.
    var imageStart = offset;
    while (imageStart < frame.length && frame[imageStart] === 0) {
      imageStart += 1;
    }
    if (imageStart >= frame.length) {
      return null;
    }
    return buildCoverResult(frame.subarray(imageStart), declaredMime);
  }

  /**
   * Slice one frame's payload and apply its format flags.
   *
   * Compressed and encrypted frames cannot be read without extra libraries, so
   * they are skipped (null) instead of being parsed as garbage. The prefix
   * bytes a frame may carry are stripped in specification order: group
   * identifier (1 byte), then the v2.4 data length indicator (4 bytes).
   * Frame-level unsynchronisation (v2.4) is undone before the picture is read.
   */
  function readFramePayload(body, frameStart, size, major, flags) {
    var payload = body.subarray(frameStart, frameStart + size);

    if (major === 4) {
      if (flags & 0x0c) { // 0x08 compression, 0x04 encryption
        return null;
      }
      if (flags & 0x02) { // frame-level unsynchronisation
        payload = deUnsynchronise(payload);
      }
      if (flags & 0x40) { // grouping identity: 1 byte group id
        payload = payload.subarray(1);
      }
      if (flags & 0x01) { // data length indicator: 4 synchsafe bytes
        payload = payload.subarray(4);
      }
    } else {
      if (flags & 0xc0) { // 0x80 compression, 0x40 encryption
        return null;
      }
      if (flags & 0x20) { // grouping identity: 1 byte group id
        payload = payload.subarray(1);
      }
    }

    return payload.length ? payload : null;
  }

  /** Walk the ID3v2.3/2.4 frames and return the first APIC picture. */
  function readId3v2Apic(bytes) {
    if (bytes.length < 10) {
      return null;
    }
    var major = bytes[3];
    if (major !== 3 && major !== 4) {
      return null; // ID3v2.2 ('PIC') and ID3v1 are not supported in v1
    }
    var flags = bytes[5];
    var tagSize = readSynchsafe32(bytes, 6);
    var bodyEnd = Math.min(bytes.length, 10 + tagSize);
    var body = bytes.subarray(10, bodyEnd);

    if (flags & 0x80) {
      body = deUnsynchronise(body);
    }

    var offset = 0;
    if (flags & 0x40) {
      // Extended header: v2.4 stores a synchsafe size that includes itself,
      // v2.3 stores a plain size that does not include the size field.
      if (body.length >= 4) {
        offset = major === 4 ? readSynchsafe32(body, 0) : readUint32(body, 0) + 4;
      }
    }

    while (offset + 10 <= body.length) {
      var id = asciiAt(body, offset, 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) {
        break; // padding or garbage: stop scanning
      }
      var size = major === 4 ? readSynchsafe32(body, offset + 4) : readUint32(body, offset + 4);
      var frameStart = offset + 10;
      if (size <= 0 || frameStart + size > body.length) {
        break;
      }
      if (id === 'APIC') {
        var payload = readFramePayload(body, frameStart, size, major, body[offset + 9]);
        var result = payload ? parseApicFrame(payload) : null;
        if (result) {
          return result;
        }
      }
      offset = frameStart + size;
    }

    return null;
  }

  /** Read one MP4 atom header at `offset`; null when it does not fit. */
  function readAtom(bytes, offset, limit) {
    if (offset + 8 > limit) {
      return null;
    }
    var size = readUint32(bytes, offset);
    var type = asciiAt(bytes, offset + 4, 4);
    var headerSize = 8;
    if (size === 1) {
      if (offset + 16 > limit) {
        return null;
      }
      var high = readUint32(bytes, offset + 8);
      var low = readUint32(bytes, offset + 12);
      size = high * 4294967296 + low;
      headerSize = 16;
    } else if (size === 0) {
      size = limit - offset;
    }
    if (size < headerSize || offset + size > limit) {
      return null;
    }
    return {
      type: type,
      size: size,
      end: offset + size,
      dataStart: offset + headerSize,
      dataEnd: offset + size
    };
  }

  function findAtom(bytes, start, end, type) {
    var offset = start;
    var limit = Math.min(end, bytes.length);
    while (offset + 8 <= limit) {
      var atom = readAtom(bytes, offset, limit);
      if (!atom) {
        return null;
      }
      if (atom.type === type) {
        return atom;
      }
      offset = atom.end;
    }
    return null;
  }

  function firstImageData(bytes, container) {
    var offset = container.dataStart;
    while (offset + 8 <= container.dataEnd) {
      var atom = readAtom(bytes, offset, container.dataEnd);
      if (!atom) {
        return null;
      }
      if (atom.type === 'data' && atom.dataStart + 8 <= atom.dataEnd) {
        // 'data' payload: 1 byte version, 3 bytes type indicator, 4 bytes locale.
        var typeCode = readUint32(bytes, atom.dataStart) & 0x00ffffff;
        var payloadStart = atom.dataStart + 8;
        var payload = bytes.subarray(payloadStart, atom.dataEnd);
        var result = buildCoverResult(payload, MP4_COVER_MIME[typeCode] || '');
        if (result) {
          return result;
        }
      }
      offset = atom.end;
    }
    return null;
  }

  /** moov.udta.meta.ilst.covr (the common layout) with a moov.meta.ilst fallback. */
  function readMp4Covr(bytes) {
    var moov = findAtom(bytes, 0, bytes.length, 'moov');
    if (!moov) {
      return null;
    }

    var metas = [];
    var udta = findAtom(bytes, moov.dataStart, moov.dataEnd, 'udta');
    if (udta) {
      var udtaMeta = findAtom(bytes, udta.dataStart, udta.dataEnd, 'meta');
      if (udtaMeta) {
        metas.push(udtaMeta);
      }
    }
    var directMeta = findAtom(bytes, moov.dataStart, moov.dataEnd, 'meta');
    if (directMeta) {
      metas.push(directMeta);
    }

    for (var i = 0; i < metas.length; i += 1) {
      var meta = metas[i];
      // 'meta' is a FullBox: 4 bytes of version/flags before its children.
      var ilst = findAtom(bytes, meta.dataStart + 4, meta.dataEnd, 'ilst') ||
        findAtom(bytes, meta.dataStart, meta.dataEnd, 'ilst');
      if (!ilst) {
        continue;
      }
      var covr = findAtom(bytes, ilst.dataStart, ilst.dataEnd, 'covr');
      if (!covr) {
        continue;
      }
      var result = firstImageData(bytes, covr);
      if (result) {
        return result;
      }
    }

    return null;
  }

  /**
   * extractCoverArtFromBytes(bytes) -> {blob, mime} | null
   *
   * Best-effort, dependency-free cover reader for ID3v2.3/2.4 APIC frames and
   * MP4/M4A 'covr' atoms. Accepts an ArrayBuffer, DataView or Uint8Array.
   * Never throws: anything it cannot understand simply returns null.
   */
  function extractCoverArtFromBytes(input) {
    var bytes = null;
    try {
      bytes = toBytes(input);
    } catch (error) {
      return null;
    }
    if (!bytes || bytes.length < 12) {
      return null;
    }

    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      try {
        var id3 = readId3v2Apic(bytes);
        if (id3) {
          return id3;
        }
      } catch (error) {
        /* fall through to MP4 */
      }
    }

    try {
      return readMp4Covr(bytes);
    } catch (error) {
      return null;
    }
  }

  /* --- Play queue and history ------------------------------------------- */

  function queueInsertIndex(position, length) {
    if (position === 'front' || position === 'next') {
      return 0;
    }
    if (typeof position === 'number' && isFinite(position)) {
      return clamp(Math.trunc(position), 0, length);
    }
    return length;
  }

  /**
   * enqueueTrack(upNext, trackId, position?) -> new queue array
   *
   * position: 'end' (default) appends, 'next'/'front' puts it up next, or a
   * numeric insert index. Ids already queued are left untouched (no dupes).
   */
  function enqueueTrack(upNext, trackId, position) {
    var queue = Array.isArray(upNext) ? upNext.slice() : [];
    var id = asText(trackId).trim();
    if (!id || queue.indexOf(id) >= 0) {
      return queue;
    }
    queue.splice(queueInsertIndex(position, queue.length), 0, id);
    return queue;
  }

  /** dequeueTrack(upNext) -> {trackId, upNext}: pop the head of the queue. */
  function dequeueTrack(upNext) {
    var queue = Array.isArray(upNext) ? upNext.slice() : [];
    if (!queue.length) {
      return { trackId: null, upNext: queue };
    }
    return { trackId: queue.shift(), upNext: queue };
  }

  /**
   * recordHistory(history, trackId, limit?) -> new history array
   * Newest first, capped at `limit` (default HISTORY_LIMIT). Repeated plays are
   * recorded as separate entries; empty ids are ignored.
   */
  function recordHistory(history, trackId, limit) {
    var list = Array.isArray(history) ? history.slice() : [];
    var max = toInteger(limit, HISTORY_LIMIT);
    if (max <= 0) {
      max = HISTORY_LIMIT;
    }
    var id = asText(trackId).trim();
    if (!id) {
      return list;
    }
    list.unshift(id);
    if (list.length > max) {
      list.length = max;
    }
    return list;
  }

  /** popHistory(history) -> {trackId, history}: take the most recent entry. */
  function popHistory(history) {
    var list = Array.isArray(history) ? history.slice() : [];
    if (!list.length) {
      return { trackId: null, history: list };
    }
    return { trackId: list.shift(), history: list };
  }

  /* --- Public API ------------------------------------------------------- */

  var api = {
    /* constants */
    SETTINGS_KEY: SETTINGS_KEY,
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    DB_STORE: DB_STORE,
    HISTORY_LIMIT: HISTORY_LIMIT,
    REPEAT_MODES: REPEAT_MODES,
    SORT_KEYS: SORT_KEYS,
    SORT_DIRECTIONS: SORT_DIRECTIONS,
    AUDIO_EXTENSIONS: AUDIO_EXTENSIONS,
    CROSSFADE_SECONDS: CROSSFADE_SECONDS,
    VOLUME_STEP: VOLUME_STEP,

    /* helpers */
    formatTime: formatTime,
    parseTrackName: parseTrackName,
    isSupportedAudioFile: isSupportedAudioFile,
    buildShuffledOrder: buildShuffledOrder,
    resolveNext: resolveNext,
    resolvePrev: resolvePrev,
    clampVolume: clampVolume,
    parseSettings: parseSettings,
    serializeSettings: serializeSettings,
    mapKeyToAction: mapKeyToAction,
    filterTracks: filterTracks,
    sortTracks: sortTracks,
    moveTrack: moveTrack,
    parseM3U: parseM3U,
    serializeM3U: serializeM3U,
    makeTrackId: makeTrackId,
    normalizeStoredTrack: normalizeStoredTrack,
    extractCoverArtFromBytes: extractCoverArtFromBytes,
    enqueueTrack: enqueueTrack,
    dequeueTrack: dequeueTrack,
    recordHistory: recordHistory,
    popHistory: popHistory
  };

  return api;
});
