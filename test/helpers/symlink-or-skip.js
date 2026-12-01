'use strict';

const fs = require('node:fs');

const SKIP_MESSAGE = 'Skipped on Windows: making a symlink needs Developer Mode or an administrator (EPERM).';

/**
 * Make a symlink, skipping only when Windows refuses it with EPERM.
 * `options` lets this narrow platform behaviour be tested on every system.
 */
function symlinkOrSkip(t, target, linkPath, type, options) {
  let linkType = type;
  let choices = options || {};
  if (type && typeof type === 'object') {
    choices = type;
    linkType = undefined;
  }
  const platform = choices.platform || process.platform;
  const symlink = choices.symlink || fs.symlinkSync;
  try {
    symlink(target, linkPath, linkType);
    return true;
  } catch (error) {
    if (platform === 'win32' && error && error.code === 'EPERM') {
      if (t && typeof t.skip === 'function') {
        t.skip(SKIP_MESSAGE);
      }
      return false;
    }
    throw error;
  }
}

module.exports = { SKIP_MESSAGE, symlinkOrSkip };
