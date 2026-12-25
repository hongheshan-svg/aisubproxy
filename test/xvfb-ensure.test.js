'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');
const { ensureXvfbDisplay, parseLocalDisplayNum, probeUnixSocket } = require('../xvfb-ensure');
const { allowedFile } = require('../ota/common');

let tmpDir;
let x11Dir;
let activeServers = [];
let spawnedPids = [];

function createListeningSocket(socketPath) {
    return new Promise((resolve, reject) => {
        fs.mkdirSync(path.dirname(socketPath), { recursive: true });
        const server = net.createServer();
        server.once('error', reject);
        server.listen(socketPath, () => {
            activeServers.push(server);
            resolve(server);
        });
    });
}

function createStaleSocketFile(socketPath) {
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    // Bind in a short-lived child and exit without unlinking so the socket file remains stale on disk
    const code = `require('net').createServer().listen(${JSON.stringify(socketPath)}, () => process.exit(0));`;
    const res = spawnSync(process.execPath, ['-e', code], { stdio: 'ignore' });
    if (res.status !== 0 || !fs.existsSync(socketPath)) {
        throw new Error('Failed to create stale unix socket fixture');
    }
}

function writeFakeXvfb(name, nodeScriptBody) {
    const jsPath = path.join(tmpDir, `${name}.js`);
    const shPath = path.join(tmpDir, `${name}.sh`);
    fs.writeFileSync(jsPath, nodeScriptBody);
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`, { mode: 0o755 });
    return shPath;
}

beforeEach(() => {
    tmpDir = fs.mkdtempSync('/tmp/xvfb-test-');
    x11Dir = path.join(tmpDir, 'x11');
    fs.mkdirSync(path.join(x11Dir, '.X11-unix'), { recursive: true });
    activeServers = [];
    spawnedPids = [];
});

afterEach(async () => {
    for (const pid of spawnedPids) {
        if (pid > 0) {
            try { process.kill(pid, 'SIGKILL'); } catch (_) { /* ignore */ }
        }
    }
    for (const srv of activeServers) {
        await new Promise((resolve) => srv.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

it('parses local vs remote DISPLAY values', () => {
    expect(parseLocalDisplayNum('')).toEqual({ displayNum: '99', isLocal: true, wasEmpty: true });
    expect(parseLocalDisplayNum(':99')).toEqual({ displayNum: '99', isLocal: true, wasEmpty: false });
    expect(parseLocalDisplayNum(':99.0')).toEqual({ displayNum: '99', isLocal: true, wasEmpty: false });
    expect(parseLocalDisplayNum('10.0.0.1:0')).toEqual({ displayNum: null, isLocal: false, wasEmpty: false });
});

it('skips on non-linux or headless mode', async () => {
    const nonLinux = await ensureXvfbDisplay({ headful: true, platform: 'darwin', env: { DISPLAY: ':99' } });
    expect(nonLinux).toMatchObject({ ok: true, skipped: true, reason: 'non_linux' });

    const headless = await ensureXvfbDisplay({ headful: false, platform: 'linux', env: { DISPLAY: ':99' } });
    expect(headless).toMatchObject({ ok: true, skipped: true, reason: 'headless' });
});

it('reuses an already-live X11 socket without spawning Xvfb', async () => {
    const socketPath = path.join(x11Dir, '.X11-unix', 'X99');
    await createListeningSocket(socketPath);

    const env = { HEADFUL: '1', DISPLAY: ':99' };
    const res = await ensureXvfbDisplay({
        headful: true,
        platform: 'linux',
        env,
        x11TmpDir: x11Dir,
        xvfbBin: '/nonexistent/should-not-run'
    });

    expect(res).toEqual({ ok: true, started: false, display: ':99' });
    expect(env.DISPLAY).toBe(':99');
});

it('cleans stale .X99-lock and stale socket, then starts a healthy Xvfb', async () => {
    const lockFile = path.join(x11Dir, '.X99-lock');
    const socketPath = path.join(x11Dir, '.X11-unix', 'X99');
    fs.writeFileSync(lockFile, '         8\n');
    createStaleSocketFile(socketPath);
    expect(await probeUnixSocket(socketPath)).toBe(false);

    const fakeXvfb = writeFakeXvfb('healthy-xvfb', `
        const fs = require('fs');
        const net = require('net');
        const lockFile = ${JSON.stringify(lockFile)};
        const socketPath = ${JSON.stringify(socketPath)};
        if (fs.existsSync(lockFile)) {
            console.error('Fatal server error: Server is already active for display 99');
            process.exit(1);
        }
        fs.writeFileSync(lockFile, String(process.pid) + '\\n');
        net.createServer().listen(socketPath, () => {});
        setTimeout(() => process.exit(0), 10000);
    `);

    const env = { HEADFUL: '1', DISPLAY: '' };
    const logger = { log: vi.fn(), warn: vi.fn() };
    const res = await ensureXvfbDisplay({
        headful: true,
        platform: 'linux',
        env,
        x11TmpDir: x11Dir,
        xvfbBin: fakeXvfb,
        logger
    });
    spawnedPids.push(res.pid);

    expect(res.ok).toBe(true);
    expect(res.started).toBe(true);
    expect(res.display).toBe(':99');
    expect(env.DISPLAY).toBe(':99');
    expect(await probeUnixSocket(socketPath)).toBe(true);
    expect(logger.log).toHaveBeenCalledTimes(1);
});

it('serializes concurrent recovery attempts and spawns Xvfb only once', async () => {
    const lockFile = path.join(x11Dir, '.X99-lock');
    const socketPath = path.join(x11Dir, '.X11-unix', 'X99');
    const countFile = path.join(tmpDir, 'spawn-count.txt');

    const fakeXvfb = writeFakeXvfb('once-xvfb', `
        const fs = require('fs');
        const net = require('net');
        fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
        fs.writeFileSync(${JSON.stringify(lockFile)}, String(process.pid) + '\\n');
        setTimeout(() => {
            net.createServer().listen(${JSON.stringify(socketPath)}, () => {});
        }, 120);
        setTimeout(() => process.exit(0), 10000);
    `);

    const logger = { log: vi.fn(), warn: vi.fn() };
    const [r1, r2] = await Promise.all([
        ensureXvfbDisplay({ headful: true, platform: 'linux', env: { DISPLAY: ':99' }, x11TmpDir: x11Dir, xvfbBin: fakeXvfb, logger }),
        ensureXvfbDisplay({ headful: true, platform: 'linux', env: { DISPLAY: ':99' }, x11TmpDir: x11Dir, xvfbBin: fakeXvfb, logger })
    ]);
    if (r1.pid) spawnedPids.push(r1.pid);
    if (r2.pid) spawnedPids.push(r2.pid);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect([r1.started, r2.started].filter(Boolean)).toHaveLength(1);
    const lines = fs.readFileSync(countFile, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(1);
});

it('rejects with Xvfb log tail when Xvfb crashes on startup', async () => {
    const fakeXvfb = writeFakeXvfb('crash-xvfb', `
        console.error('Fatal server error: simulated xvfb failure');
        process.exit(1);
    `);

    await expect(ensureXvfbDisplay({
        headful: true,
        platform: 'linux',
        env: { DISPLAY: ':99' },
        x11TmpDir: x11Dir,
        xvfbBin: fakeXvfb,
        readyTimeoutMs: 1500
    })).rejects.toThrow(/simulated xvfb failure/);
});

it('skips gracefully when Xvfb binary is not installed', async () => {
    const logger = { log: vi.fn(), warn: vi.fn() };
    const res = await ensureXvfbDisplay({
        headful: true,
        platform: 'linux',
        env: { DISPLAY: ':99' },
        x11TmpDir: x11Dir,
        xvfbBin: '/nonexistent/xvfb-binary-for-test',
        logger
    });

    expect(res).toMatchObject({ ok: false, skipped: true, reason: 'xvfb_missing', display: ':99' });
    expect(logger.warn).toHaveBeenCalledTimes(1);
});

it('is included in OTA whitelist', () => {
    expect(allowedFile('xvfb-ensure.js')).toBe(true);
});
