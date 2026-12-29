// Embody Docker Builder: BuildKit in a container whose state is the repository's builder disk, and a buildx builder on
// it, so build cache comes back in the repository's next job with no cache-from or cache-to. The runner removes every
// Docker volume at job end, so the state can't live in one. post.js stops BuildKit before the job ends, so its database
// is closed when Embody saves the disk. BuildKit's own garbage collection keeps the cache under max-cache-gb.
// On a Mac, Docker runs in a Linux VM that sees none of the Mac's folders but the workspace, so the state is a folder of
// that VM's Docker disk, which comes back like the builder disk, and BuildKit gets its settings as flags, not a file.
'use strict';

const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const BUILDER = 'embody';
const DEFAULT_BUILDER = 'default'; // Docker's own
const CONTAINER = 'embody-buildkitd';
const AGENT_SOCKET = '/run/ci-agent/disks.sock'; // only Embody's runners have it
const ANSWER_TIMEOUT_MS = 60_000; // the agent answers within 50 s
const DISK_NAME = 'buildkit';
const STATE_DIR = path.join(os.homedir(), '.cache', 'embody-buildkit');
const MAC_STATE_FOLDER = 'embody-buildkit'; // in Docker's data root
const EMPTY_CACHE = /^Total:\s+0B$/m; // buildctl du's last line
const DEFAULT_BUILDKIT_IMAGE = 'moby/buildkit:buildx-stable-1';
const CACHE_SHARE = 0.8; // of the builder disk, leaving BuildKit room while it builds
const BYTES_PER_GB = 1e9;
const MB_PER_GB = 1000;
const READY_TRIES = 30; // BuildKit answers within a few seconds of starting
const READY_POLL_MS = 1000;

function readInputs(env) {
  const input = name => (env[`INPUT_${name.toUpperCase()}`] || '').trim();
  const maxCache = input('max-cache-gb') || '0';
  if (!/^\d+$/.test(maxCache)) {
    throw new Error(`max-cache-gb must be a whole number, not "${maxCache}"`);
  }
  return {platforms: input('platforms'), image: input('buildkit-image') || DEFAULT_BUILDKIT_IMAGE, maxCacheGB: Number(maxCache),
    fallback: input('fallback') !== 'false'};
}

// askAgent posts body to the agent's socket and returns its JSON answer.
function askAgent(socketPath, route, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const request = http.request({socketPath, path: route, method: 'POST', timeout: timeoutMs,
      headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload)}}, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => {
        if (response.statusCode !== 200) {
          reject(new Error(`the agent answered HTTP ${response.statusCode}: ${text.trim()}`));
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`the agent answered no JSON: ${text.trim()}`));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error(`no answer within ${timeoutMs / 1000} s`)));
    request.on('error', reject);
    request.end(payload);
  });
}

// discardDisk has the agent never save the builder disk, so the repository keeps its last save. It warns on failure.
async function discardDisk(socketPath, requestID, log) {
  try {
    await askAgent(socketPath, `/v1/disks/${encodeURIComponent(requestID)}/discard`, {}, ANSWER_TIMEOUT_MS);
    log('This job\'s builder cache is not saved: the next job gets the last saved one.');
  } catch (err) {
    log(`::warning::Discarding the builder disk failed: ${err.message}`);
  }
}

// cacheGB is how much cache BuildKit keeps: CACHE_SHARE of the disk its state is on, at least 1 GB.
function cacheGB(stateDir, statfs = fs.statfsSync) {
  const disk = statfs(stateDir);
  return Math.max(1, Math.floor(disk.bsize * disk.blocks * CACHE_SHARE / BYTES_PER_GB));
}

function buildkitdConfig(maxCacheGB) {
  return `[worker.oci]\n  gc = true\n  gckeepstorage = "${maxCacheGB}GB"\n`;
}

function runArgs(image, stateDir, configPath) {
  return ['run', '--detach', '--name', CONTAINER, '--privileged', '--volume', `${stateDir}:/var/lib/buildkit`,
    '--volume', `${configPath}:/etc/buildkit/buildkitd.toml:ro`, image];
}

// macRunArgs leaves the cache's size to BuildKit's own limits, a share of the disk, when maxCacheGB is 0.
function macRunArgs(image, dockerRoot, maxCacheGB) {
  const args = ['run', '--detach', '--name', CONTAINER, '--privileged', '--volume', `${dockerRoot}/${MAC_STATE_FOLDER}:/var/lib/buildkit`, image];
  if (maxCacheGB) {
    args.push('--oci-worker-gc', `--oci-worker-gc-keepstorage=${maxCacheGB * MB_PER_GB}`);
  }
  return args;
}

function createArgs(platforms) {
  const args = ['buildx', 'create', '--name', BUILDER, '--driver', 'remote', '--use', '--bootstrap'];
  if (platforms) {
    args.push('--platform', platforms);
  }
  args.push(`docker-container://${CONTAINER}`);
  return args;
}

// waitForBuildkit waits until BuildKit in the container answers, so buildx doesn't connect before it listens.
async function waitForBuildkit(exec, tries = READY_TRIES, pollMs = READY_POLL_MS) {
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (succeeds(exec, ['exec', CONTAINER, 'buildctl', 'debug', 'workers'])) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error(`BuildKit did not answer within ${tries * pollMs / 1000} s`);
}

function docker(args) {
  return execFileSync('docker', args, {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
}

function succeeds(exec, args) {
  try {
    exec(args);
    return true;
  } catch {
    return false;
  }
}

function fail(what, err) {
  return new Error(`${what} failed: ${String(err.stderr || err.message).trim()}`);
}

// stateDisk mounts the builder disk on stateDir and returns its cache (warm, cold) and request ID, or cache none with a
// plain folder.
async function stateDisk(stateDir, socketPath, timeoutMs, log) {
  if (!fs.existsSync(socketPath)) {
    fs.mkdirSync(stateDir, {recursive: true});
    log(`::notice::No Embody disk on this runner: builder ${BUILDER}'s cache stays on this machine.`);
    return {cache: 'none'};
  }
  let answer = {};
  try {
    answer = await askAgent(socketPath, '/v1/disks', {name: DISK_NAME, path: stateDir, size_gb: 0, kind: 'builder', commit: 'true'}, timeoutMs);
  } catch (err) {
    log(`::warning::Asking for the builder disk failed: ${err.message}`);
  }
  if (answer.result === 'mounted') {
    return {cache: answer.cache || 'none', requestID: answer.request_id};
  }
  fs.mkdirSync(stateDir, {recursive: true});
  log(`::warning::No builder disk (${answer.result || 'failed'}): builder ${BUILDER} starts with no cache, and keeps none.`);
  return {cache: 'none'};
}

// startBuilder starts BuildKit and makes it buildx's current builder.
async function startBuilder(exec, startArgs, platforms, readyPollMs) {
  try {
    exec(startArgs);
  } catch (err) {
    throw fail('starting BuildKit', err);
  }
  await waitForBuildkit(exec, READY_TRIES, readyPollMs);
  try {
    exec(createArgs(platforms));
  } catch (err) {
    throw fail('docker buildx create', err);
  }
}

// escape keeps a message on the one line a workflow command has.
function escape(message) {
  return String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

async function run({env = process.env, exec = docker, socketPath = AGENT_SOCKET, stateDir = STATE_DIR, timeoutMs = ANSWER_TIMEOUT_MS,
  statfs = fs.statfsSync, readyPollMs = READY_POLL_MS, platform = process.platform, log = console.log} = {}) {
  const inputs = readInputs(env);
  if (!succeeds(exec, ['version'])) {
    throw new Error('Docker is not installed or not running on this runner, so there is no builder to set up');
  }
  if (succeeds(exec, ['buildx', 'inspect', BUILDER])) { // a second setup in the same job
    exec(['buildx', 'use', BUILDER]);
    return {name: BUILDER, cache: 'none'};
  }
  const onMac = platform === 'darwin';
  let cache = 'none', requestID, maxCacheGB = inputs.maxCacheGB, startArgs;
  if (onMac) {
    startArgs = macRunArgs(inputs.image, exec(['info', '--format', '{{.DockerRootDir}}']).trim(), maxCacheGB);
  } else {
    ({cache, requestID} = await stateDisk(stateDir, socketPath, timeoutMs, log));
    maxCacheGB = maxCacheGB || cacheGB(stateDir, statfs);
    const configPath = path.join(env.RUNNER_TEMP || os.tmpdir(), 'embody-buildkitd.toml');
    fs.writeFileSync(configPath, buildkitdConfig(maxCacheGB));
    startArgs = runArgs(inputs.image, stateDir, configPath);
  }
  let name = BUILDER;
  try {
    await startBuilder(exec, startArgs, inputs.platforms, readyPollMs);
    if (env.GITHUB_STATE) { // post.js stops it
      fs.appendFileSync(env.GITHUB_STATE, `container=${CONTAINER}\ndisk=${requestID || ''}\n`);
    }
    if (onMac) {
      cache = EMPTY_CACHE.test(exec(['exec', CONTAINER, 'buildctl', 'du'])) ? 'cold' : 'warm';
    }
    log(`Builder ${BUILDER} is ready, its cache ${cache}, keeping up to ${maxCacheGB ? `${maxCacheGB} GB` : "BuildKit's own limit"}.`);
  } catch (err) {
    succeeds(exec, ['buildx', 'rm', BUILDER]);
    succeeds(exec, ['rm', '--force', CONTAINER]);
    if (requestID) { // BuildKit may have been cut off while it wrote
      await discardDisk(socketPath, requestID, log);
    }
    if (!inputs.fallback) {
      throw err;
    }
    log(`::warning::${escape(err.message)}. Builds use Docker's default builder, without this action's cache.`);
    [name, cache] = [DEFAULT_BUILDER, 'none'];
  }
  if (env.GITHUB_OUTPUT) {
    fs.appendFileSync(env.GITHUB_OUTPUT, `name=${name}\ncache=${cache}\n`);
  }
  return {name, cache};
}

if (require.main === module) {
  run().catch(err => {
    console.log(`::error::${escape(err.message)}`);
    process.exitCode = 1;
  });
}

module.exports = {AGENT_SOCKET, CONTAINER, discardDisk, readInputs, cacheGB, buildkitdConfig, runArgs, macRunArgs, createArgs, run, docker};
