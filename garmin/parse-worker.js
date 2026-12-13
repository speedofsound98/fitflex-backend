// garmin/parse-worker.js — runs fit.js parsers off the main thread so a hostile file can be
// killed by a timeout (see createParser in fit.js). Replies with fixed error messages only.

const { parentPort } = require('worker_threads');
const { parseTrackFile, FileError } = require('./fit');

parentPort.on('message', async ({ id, name, buf }) => {
  try {
    const activities = await parseTrackFile(name, Buffer.from(buf));
    parentPort.postMessage({ id, ok: true, activities });
  } catch (e) {
    const known = e instanceof FileError;
    parentPort.postMessage({ id, ok: false, code: known ? e.code : 'PARSE_FAILED', message: known ? e.message : 'The file could not be read' });
  }
});
