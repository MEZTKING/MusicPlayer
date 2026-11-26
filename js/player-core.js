/*!
 * player-core.js — shared constants and pure helpers for the Music Player.
 *
 * Loaded as a classic script (no ES modules) before js/app.js. In the browser
 * the API is exposed as window.PlayerCore; under Node the same object is
 * returned from module.exports so the helpers can be unit tested directly.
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

  var api = {
    SETTINGS_KEY: SETTINGS_KEY,
    DB_NAME: DB_NAME,
    DB_VERSION: DB_VERSION,
    DB_STORE: DB_STORE,
    HISTORY_LIMIT: HISTORY_LIMIT,
    REPEAT_MODES: REPEAT_MODES,
    SORT_KEYS: SORT_KEYS,
    SORT_DIRECTIONS: SORT_DIRECTIONS
  };

  return api;
});
