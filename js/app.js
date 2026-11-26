/*!
 * app.js — UI shell for the Music Player.
 *
 * Classic script (no ES modules), loaded after js/player-core.js. This file
 * currently owns the static shell behaviours only:
 *   - the collapsible play queue panel
 *   - progressive-enhancement bookkeeping for the document
 * Playback, import, persistence and the rest of the features hang off the
 * elements already present in index.html.
 */
(function () {
  'use strict';

  var queueToggle = null;
  var queuePanel = null;

  function byId(id) {
    return document.getElementById(id);
  }

  /* --- Queue panel ------------------------------------------------------ */

  function isQueuePanelOpen() {
    return !!queuePanel && !queuePanel.hidden;
  }

  function setQueuePanelOpen(open) {
    if (!queuePanel || !queueToggle) {
      return;
    }
    queuePanel.hidden = !open;
    queueToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    queueToggle.classList.toggle('is-active', open);
  }

  function onDocumentKeydown(event) {
    if (event.key !== 'Escape' || !isQueuePanelOpen()) {
      return;
    }
    setQueuePanelOpen(false);
    if (queueToggle) {
      queueToggle.focus();
    }
  }

  function initQueuePanel() {
    queueToggle = byId('queue-toggle');
    queuePanel = byId('queue-panel');

    if (!queueToggle || !queuePanel) {
      return;
    }

    setQueuePanelOpen(false);

    queueToggle.addEventListener('click', function () {
      setQueuePanelOpen(!isQueuePanelOpen());
    });

    document.addEventListener('keydown', onDocumentKeydown);
  }

  /* --- Boot ------------------------------------------------------------- */

  function init() {
    document.documentElement.classList.add('js-ready');
    initQueuePanel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
