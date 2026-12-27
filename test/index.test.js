'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {test} = require('node:test');

const {readInputs, cacheGB, buildkitdConfig, runArgs, macRunArgs, createArgs, run: runOn} = require('../index.js');
const {stop} = require('../post.js');

const run = options => runOn({platform: 'linux', ...options});
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'docker-builder-'));
const disk = () => ({bsize: 4096, blocks: 20e9 / 4096}); // a 20 GB builder disk

// fakeDocker records docker commands; one in failing (by its first word) throws with failing's stderr.
function fakeDocker({builderExists = false, failing = {}} = {}) {
  const calls = [];
  const exec = args => {
    calls.push(args.join(' '));
    if (args[0] === 'buildx' && args[1] === 'inspect' && !builderExists) {
      throw new Error('no such builder');
    }
    if (failing[args[0]]) {
      throw Object.assign(new Error('exit 1'), {stderr: failing[args[0]]});
    }
    return '';
  };
  return {exec, calls};
}

// fakeAgent answers each disk request with answer, and keeps the bodies it got.
async function fakeAgent(t, answer) {
  const socketPath = path.join(scratch(), 'disks.sock'), bodies = [];
  const server = http.createServer((request, response) => {
    let text = '';
    request.on('data', chunk => { text += chunk; });
    request.on('end', () => {
      bodies.push(JSON.parse(text));
      response.writeHead(200, {'Content-Type': 'application/json'}).end(JSON.stringify(answer));
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return {socketPath, bodies};
}

function job(inputs = {}) {
  const dir = scratch(), env = {RUNNER_TEMP: dir, GITHUB_OUTPUT: path.join(dir, 'output'), GITHUB_STATE: path.join(dir, 'state')};
  for (const [name, value] of Object.entries(inputs)) {
    env[`INPUT_${name.toUpperCase()}`] = value;
  }
  return {env, stateDir: path.join(dir, 'buildkit')};
}

test('readInputs refuses a bad size', () => {
  assert.deepEqual(readInputs(job({platforms: 'linux/amd64,linux/arm64'}).env),
    {platforms: 'linux/amd64,linux/arm64', image: 'moby/buildkit:buildx-stable-1', maxCacheGB: 0});
  assert.throws(() => readInputs(job({'max-cache-gb': 'lots'}).env), /max-cache-gb must be a whole number/);
});

test('BuildKit keeps 80% of its disk and runs with its state on it', () => {
  assert.equal(cacheGB('/x', disk), 16);
  assert.equal(cacheGB('/x', () => ({bsize: 4096, blocks: 100})), 1);
  assert.equal(buildkitdConfig(16), '[worker.oci]\n  gc = true\n  gckeepstorage = "16GB"\n');
  assert.deepEqual(runArgs('moby/buildkit:v0.26.2', '/home/runner/.cache/embody-buildkit', '/tmp/b.toml'),
    ['run', '--detach', '--name', 'embody-buildkitd', '--privileged', '--volume', '/home/runner/.cache/embody-buildkit:/var/lib/buildkit',
      '--volume', '/tmp/b.toml:/etc/buildkit/buildkitd.toml:ro', 'moby/buildkit:v0.26.2']);
  assert.deepEqual(createArgs('linux/arm64'), ['buildx', 'create', '--name', 'embody', '--driver', 'remote', '--use', '--bootstrap',
    '--platform', 'linux/arm64', 'docker-container://embody-buildkitd']);
});

test('on Embody the builder disk is asked for, BuildKit starts on it, and post stops it', async t => {
  const agent = await fakeAgent(t, {request_id: 'R1', result: 'mounted', cache: 'warm'});
  const {env, stateDir} = job(), docker = fakeDocker();
  fs.mkdirSync(stateDir);
  const outputs = await run({env, exec: docker.exec, socketPath: agent.socketPath, stateDir, statfs: disk, log: () => {}});
  assert.deepEqual(outputs, {name: 'embody', cache: 'warm'});
  assert.deepEqual(agent.bodies, [{name: 'buildkit', path: stateDir, size_gb: 0, kind: 'builder', commit: 'true'}]);
  assert.ok(docker.calls.some(call => call.startsWith(`run --detach --name embody-buildkitd --privileged --volume ${stateDir}:/var/lib/buildkit`)));
  assert.ok(docker.calls.includes('buildx create --name embody --driver remote --use --bootstrap docker-container://embody-buildkitd'));
  assert.equal(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'name=embody\ncache=warm\n');
  assert.equal(fs.readFileSync(env.GITHUB_STATE, 'utf8'), 'container=embody-buildkitd\n');

  const post = fakeDocker();
  assert.equal(stop({env: {STATE_container: 'embody-buildkitd'}, exec: post.exec, log: () => {}}), true);
  assert.deepEqual(post.calls, ['stop --time 30 embody-buildkitd']);
  assert.equal(stop({env: {}, exec: post.exec, log: () => {}}), false, 'nothing to stop when main never started it');
});

test('without a builder disk the builder still works, with no cache to keep', async t => {
  const agent = await fakeAgent(t, {request_id: 'R2', result: 'no_drive', cache: 'none'});
  const {env, stateDir} = job(), logs = [];
  const outputs = await run({env, exec: fakeDocker().exec, socketPath: agent.socketPath, stateDir, statfs: disk, log: line => logs.push(line)});
  assert.equal(outputs.cache, 'none');
  assert.ok(fs.statSync(stateDir).isDirectory());
  assert.match(logs.join('\n'), /::warning::No builder disk \(no_drive\)/);
});

test('off Embody the builder is made and its cache is none', async () => {
  const {env, stateDir} = job(), logs = [];
  const outputs = await run({env, exec: fakeDocker().exec, socketPath: '/nonexistent/disks.sock', stateDir, statfs: disk,
    log: line => logs.push(line)});
  assert.deepEqual(outputs, {name: 'embody', cache: 'none'});
  assert.match(logs.join('\n'), /::notice::No Embody disk on this runner/);
});

test('on a Mac the state is on the Docker disk, and nothing of the Mac is mounted', async () => {
  const {env, stateDir} = job();
  for (const [total, cache] of [['Reclaimable:\t0B\nTotal:\t\t0B\n', 'cold'], ['Reclaimable:\t10B\nTotal:\t\t10B\n', 'warm']]) {
    const docker = fakeDocker(), exec = args => {
      docker.exec(args);
      return {info: '/var/lib/agent-docker/data\n', exec: total}[args[0]] || '';
    };
    const outputs = await runOn({env, exec, platform: 'darwin', socketPath: '/nonexistent/disks.sock', stateDir, log: () => {}});
    assert.deepEqual(outputs, {name: 'embody', cache});
    assert.ok(docker.calls.includes('run --detach --name embody-buildkitd --privileged ' +
      '--volume /var/lib/agent-docker/data/embody-buildkit:/var/lib/buildkit moby/buildkit:buildx-stable-1'));
  }
  assert.ok(!fs.existsSync(stateDir), 'no state folder on the Mac');
  assert.deepEqual(macRunArgs('b', '/data', 5).slice(-3), ['b', '--oci-worker-gc', '--oci-worker-gc-keepstorage=5000']);
});

test('a second setup in the same job reuses the builder', async () => {
  const docker = fakeDocker({builderExists: true});
  await run({env: job().env, exec: docker.exec, socketPath: '/nonexistent/disks.sock', log: () => {}});
  assert.deepEqual(docker.calls, ['version', 'buildx inspect embody', 'buildx use embody']);
});

test('buildx waits for BuildKit to answer, and gives up after its tries', async () => {
  let answers = 0;
  const slow = fakeDocker(), exec = args => {
    if (args[0] === 'exec' && ++answers < 3) {
      throw new Error('connection refused');
    }
    return slow.exec(args);
  };
  const {env, stateDir} = job();
  await run({env, exec, socketPath: '/nonexistent/disks.sock', stateDir, statfs: disk, readyPollMs: 1, log: () => {}});
  assert.equal(answers, 3);
  assert.ok(slow.calls.some(call => call.startsWith('buildx create')), 'buildx connects once BuildKit answers');

  const never = args => {
    if (args[0] === 'exec') {
      throw new Error('connection refused');
    }
    return fakeDocker().exec(args);
  };
  await assert.rejects(run({env: job().env, exec: never, socketPath: '/nonexistent/disks.sock', stateDir: job().stateDir, statfs: disk,
    readyPollMs: 1, log: () => {}}), /BuildKit did not answer within 0.03 s/);
});

test('a runner without Docker fails the step and says so', async () => {
  const exec = () => { throw Object.assign(new Error('spawnSync docker ENOENT'), {code: 'ENOENT'}); };
  await assert.rejects(run({env: job().env, exec, socketPath: '/nonexistent/disks.sock', log: () => {}}),
    /Docker is not installed or not running on this runner/);
});

test('BuildKit that cannot start fails the step with docker\'s error', async () => {
  const {env, stateDir} = job();
  await assert.rejects(run({env, exec: fakeDocker({failing: {run: 'Unable to find image\n'}}).exec, socketPath: '/nonexistent/disks.sock',
    stateDir, statfs: disk, log: () => {}}), /starting BuildKit failed: Unable to find image/);
});
