// Stops the BuildKit container the main step started, so BuildKit closes its database before Embody saves the
// builder disk. The runner would otherwise kill it at job end, and a killed BuildKit can leave its cache unreadable: then
// the disk is not saved.
'use strict';

const {AGENT_SOCKET, discardDisk, docker} = require('./index.js');

const STOP_SECONDS = '30';
const KILLED = '137'; // the exit code of a container that did not stop in time

async function stop({env = process.env, exec = docker, socketPath = AGENT_SOCKET, log = console.log} = {}) {
  const container = env.STATE_container;
  if (!container) {
    return false;
  }
  let stopped = false;
  try {
    exec(['stop', '--time', STOP_SECONDS, container]);
    stopped = exec(['inspect', '--format', '{{.State.ExitCode}}', container]).trim() !== KILLED;
    log(stopped ? `Stopped ${container}.` : `::warning::${container} did not stop within ${STOP_SECONDS} s and was killed.`);
  } catch (err) {
    log(`::warning::Stopping ${container} failed: ${String(err.stderr || err.message).trim()}`);
  }
  if (!stopped && env.STATE_disk) {
    await discardDisk(socketPath, env.STATE_disk, log);
  }
  return stopped;
}

if (require.main === module) {
  stop();
}

module.exports = {stop};
