'use strict';

/**
 * Linux HEADFUL=1 场景下确保 Xvfb 虚拟显示可用：
 * - 实际探测 X11 Unix socket 是否可连接（而非仅判断文件存在，防止容器重启残留的 stale socket 造成误判）；
 * - 不可用时加跨进程锁、清理残留 .X<N>-lock 与 .X11-unix/X<N>、拉起 detached Xvfb 并验证可连接。
 */

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const DEFAULT_DISPLAY_NUM = '99';
const DEFAULT_XVFB_SCREEN = '1920x1080x24';
const DEFAULT_LOCK_STALE_MS = 15000;
const DEFAULT_READY_TIMEOUT_MS = 4000;

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLocalDisplayNum(displayValue) {
    const raw = String(displayValue || '').trim();
    if (!raw) {
        return { displayNum: DEFAULT_DISPLAY_NUM, isLocal: true, wasEmpty: true };
    }
    const match = raw.match(/^:(\d+)(?:\.\d+)?$/);
    if (!match) {
        return { displayNum: null, isLocal: false, wasEmpty: false };
    }
    return { displayNum: match[1], isLocal: true, wasEmpty: false };
}

function probeUnixSocket(socketPath, timeoutMs = 400) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch (_) { /* ignore */ }
            resolve(ok);
        };

        const socket = net.createConnection({ path: socketPath });
        const timer = setTimeout(() => finish(false), timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('error', () => finish(false));
    });
}

function readLogTail(logPath, maxBytes = 1024) {
    try {
        const content = fs.readFileSync(logPath, 'utf8').trim();
        if (content.length <= maxBytes) return content;
        return content.slice(-maxBytes);
    } catch (_) {
        return '';
    }
}

async function acquireLock(lockDir, socketPath, { timeoutMs = 6000, staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            fs.mkdirSync(lockDir);
            return { acquired: true };
        } catch (err) {
            if (err.code !== 'EEXIST') {
                throw err;
            }
            // 其他进程可能刚完成 Xvfb 恢复
            if (await probeUnixSocket(socketPath)) {
                return { acquired: false, alreadyReady: true };
            }
            try {
                const stat = fs.statSync(lockDir);
                if (Date.now() - stat.mtimeMs > staleMs) {
                    fs.rmSync(lockDir, { recursive: true, force: true });
                    continue;
                }
            } catch (_) {
                continue;
            }
            await sleep(100);
        }
    }
    return { acquired: false, alreadyReady: await probeUnixSocket(socketPath) };
}

/**
 * 在 Linux 有头模式下确保 Xvfb 可用。
 *
 * @param {object} [options]
 * @param {boolean} [options.headful]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.platform]
 * @param {string} [options.x11TmpDir]
 * @param {string} [options.xvfbBin]
 * @param {number} [options.readyTimeoutMs]
 * @param {number} [options.lockStaleMs]
 * @param {typeof console} [options.logger]
 */
async function ensureXvfbDisplay(options = {}) {
    const env = options.env || process.env;
    const platform = options.platform || process.platform;
    const headful = typeof options.headful === 'boolean' ? options.headful : env.HEADFUL === '1';
    const logger = options.logger || console;

    if (platform !== 'linux' || !headful) {
        return { ok: true, skipped: true, reason: platform !== 'linux' ? 'non_linux' : 'headless' };
    }

    const parsed = parseLocalDisplayNum(env.DISPLAY);
    if (!parsed.isLocal) {
        return { ok: true, skipped: true, reason: 'remote_display', display: env.DISPLAY };
    }
    if (parsed.wasEmpty && env.WAYLAND_DISPLAY) {
        return { ok: true, skipped: true, reason: 'wayland_display' };
    }

    const displayNum = parsed.displayNum;
    const display = `:${displayNum}`;
    const x11TmpDir = options.x11TmpDir || env.X11_TMP_DIR || '/tmp';
    const socketPath = path.join(x11TmpDir, '.X11-unix', `X${displayNum}`);
    const lockFile = path.join(x11TmpDir, `.X${displayNum}-lock`);
    const xvfbLogPath = path.join(x11TmpDir, 'xvfb.log');
    const ensureLockDir = path.join(x11TmpDir, `.xvfb-ensure-${displayNum}.lock`);
    const xvfbBin = options.xvfbBin || 'Xvfb';
    const xvfbScreen = String(env.XVFB_SCREEN || DEFAULT_XVFB_SCREEN).trim() || DEFAULT_XVFB_SCREEN;
    const readyTimeoutMs = Number(options.readyTimeoutMs || DEFAULT_READY_TIMEOUT_MS);
    const lockStaleMs = Number(options.lockStaleMs || DEFAULT_LOCK_STALE_MS);

    // 快速路径：现有 X Server socket 可正常连接，直接返回
    if (await probeUnixSocket(socketPath)) {
        env.DISPLAY = display;
        return { ok: true, started: false, display };
    }

    const lockResult = await acquireLock(ensureLockDir, socketPath, {
        timeoutMs: Math.max(readyTimeoutMs + 2000, 6000),
        staleMs: lockStaleMs
    });
    if (!lockResult.acquired) {
        if (lockResult.alreadyReady) {
            env.DISPLAY = display;
            return { ok: true, started: false, display };
        }
        throw new Error(`等待 Xvfb (${display}) 恢复锁超时`);
    }

    try {
        // 拿到锁后二次确认，避免并发重复拉起
        if (await probeUnixSocket(socketPath)) {
            env.DISPLAY = display;
            return { ok: true, started: false, display };
        }

        // 清理容器重启残留的死锁与旧 socket
        fs.rmSync(lockFile, { force: true });
        fs.rmSync(socketPath, { force: true });

        let logFd = null;
        let child = null;
        let spawnError = null;
        let exited = false;
        let exitInfo = '';

        try {
            logFd = fs.openSync(xvfbLogPath, 'w');
            child = spawn(xvfbBin, [display, '-screen', '0', xvfbScreen, '-nolisten', 'tcp'], {
                detached: true,
                stdio: ['ignore', logFd, logFd],
                env
            });
        } catch (err) {
            spawnError = err;
        } finally {
            if (logFd !== null) {
                try { fs.closeSync(logFd); } catch (_) { /* ignore */ }
            }
        }

        if (spawnError) {
            if (spawnError.code === 'ENOENT') {
                logger.warn?.(`⚠️ [Xvfb] 未找到 ${xvfbBin} 可执行文件，跳过自动拉起 (${display})`);
                return { ok: false, skipped: true, reason: 'xvfb_missing', display };
            }
            throw spawnError;
        }

        child.once('error', (err) => {
            spawnError = err;
            exited = true;
            exitInfo = err.message;
        });
        child.once('exit', (code, signal) => {
            exited = true;
            exitInfo = `code=${code ?? 'null'} signal=${signal ?? 'none'}`;
        });
        child.unref();

        const deadline = Date.now() + readyTimeoutMs;
        let ready = false;
        while (Date.now() < deadline) {
            if (exited) break;
            if (await probeUnixSocket(socketPath)) {
                await sleep(100);
                if (!exited && await probeUnixSocket(socketPath)) {
                    ready = true;
                }
                break;
            }
            await sleep(100);
        }

        if (spawnError && spawnError.code === 'ENOENT') {
            logger.warn?.(`⚠️ [Xvfb] 未找到 ${xvfbBin} 可执行文件，跳过自动拉起 (${display})`);
            return { ok: false, skipped: true, reason: 'xvfb_missing', display };
        }

        if (!ready || exited) {
            try { child.kill('SIGKILL'); } catch (_) { /* ignore */ }
            const logTail = readLogTail(xvfbLogPath);
            throw new Error(
                `Xvfb (${display}) 自动拉起失败${exitInfo ? ` (${exitInfo})` : ''}`
                + (logTail ? `: ${logTail}` : '')
            );
        }

        env.DISPLAY = display;
        logger.log?.(`🖥️ [Xvfb] 检测到 ${display} 不可用，已自动清理残留锁并拉起 Xvfb (${xvfbScreen})`);
        return { ok: true, started: true, display, pid: child.pid };
    } finally {
        fs.rmSync(ensureLockDir, { recursive: true, force: true });
    }
}

module.exports = {
    ensureXvfbDisplay,
    parseLocalDisplayNum,
    probeUnixSocket
};
