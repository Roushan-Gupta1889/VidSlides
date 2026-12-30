/**
 * Writable storage root for downloaded videos, frames, exports and cookies.
 * Defaults to server/tmp; the desktop app points it at the OS user-data folder.
 */

const path = require('path');

const DATA_DIR = process.env.VIDSLIDES_DATA_DIR
  ? path.resolve(process.env.VIDSLIDES_DATA_DIR)
  : path.join(__dirname, '..', 'tmp');

function dataPath(...parts) {
  return path.join(DATA_DIR, ...parts);
}

module.exports = { DATA_DIR, dataPath };
