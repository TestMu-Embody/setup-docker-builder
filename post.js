// Stops the BuildKit container the main step started, so BuildKit closes its database before Embody saves the
// builder disk. The runner would otherwise kill it at job end, and a killed BuildKit can leave its cache unreadable.
'use strict';

const STOP_SECONDS = '30';

function stop({env = process.env, exec = require('./index.js').docker, log = console.log} = {}) {
  const container = env.STATE_container;
  if (!container) {
    return false;
  }
  try {
    exec(['stop', '--time', STOP_SECONDS, container]);
    log(`Stopped ${container}.`);
    return true;
  } catch (err) {
    log(`::warning::Stopping ${container} failed: ${String(err.stderr || err.message).trim()}`);
    return false;
  }
}

if (require.main === module) {
  stop();
}

module.exports = {stop};
