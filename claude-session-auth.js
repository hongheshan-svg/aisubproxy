'use strict';

/**
 * Claude (claude.ai) Cookies / sessionKey 鉴权解析与浏览器注入模块
 *
 * 支持四种零密码凭证格式：
 * 1. Cookie-Editor / EditThisCookie 导出的 cookies[] JSON 数组
 * 2. 包装对象 { cookies: [...], sessionKey?, email?, userAgent?, locale?, timezone? }
 * 3. 原始 Cookie 请求头（包含 sessionKey=...）
 * 4. 直接粘贴的 sessionKey 字符串（sk-ant-sid01-...）
 *
 * 安全约束：
 * - 仅接受 *.claude.ai / *.claude.com / *.anthropic.com 可信域名
 * - 遇 Cloudflare 人机验证或登录页跳转时立即中止并返回明确提示，绝不绕过
 */

const CLAUDE_ORIGIN = 'https://claude.ai';
const CLAUDE_TRUSTED_ROOTS = ['claude.ai', 'claude.com', 'anthropic.com'];
const CLAUDE_CORE_COOKIE_NAMES = new Set(['sessionKey']);
const CLAUDE_SESSION_KEY_RE = /^sk-ant-sid[a-zA-Z0-9_-]{20,}$/;

function isTrustedClaudeDomain(domain) {
    const clean = String(domain || '').trim().toLowerCase().replace(/^\./, '');
    if (!clean) return false;
    return CLAUDE_TRUSTED_ROOTS.some((root) => clean === root || clean.endsWith(`.${root}`));
}

function normalizeSameSite(value) {
    const raw = String(value || '').trim().toLowerCase();
    if (raw === 'strict') return 'Strict';
    if (raw === 'lax') return 'Lax';
    if (raw === 'none' || raw === 'no_restriction') return 'None';
    return undefined;
}

function parseCookieHeaderString(headerStr, defaultDomain = '.claude.ai') {
    const text = String(headerStr || '').trim();
    if (!text) return [];
    const cleaned = text.replace(/^cookie\s*:\s*/i, '');
    const items = [];
    for (const part of cleaned.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (!name || !value) continue;
        items.push({
            name,
            value,
            domain: defaultDomain,
            path: '/',
            secure: true,
            httpOnly: name === 'sessionKey'
        });
    }
    return items;
}

function normalizeCookieEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const name = String(raw.name || '').trim();
    const value = String(raw.value ?? '').trim();
    if (!name || !value) return null;

    const domain = String(raw.domain || '.claude.ai').trim();
    if (!isTrustedClaudeDomain(domain)) return null;

    const path = String(raw.path || '/').trim() || '/';
    const secure = raw.secure !== undefined
        ? Boolean(raw.secure)
        : (name.startsWith('__Secure-') || name.startsWith('__Host-') || name === 'sessionKey');
    const httpOnly = raw.httpOnly !== undefined ? Boolean(raw.httpOnly) : (name === 'sessionKey');
    const sameSite = normalizeSameSite(raw.sameSite);
    const expiresRaw = raw.expires !== undefined ? raw.expires : raw.expirationDate;
    const expiresNum = Number(expiresRaw);
    const expires = Number.isFinite(expiresNum) && expiresNum > 0
        ? (expiresNum > 1e12 ? Math.floor(expiresNum / 1000) : Math.floor(expiresNum))
        : undefined;

    return {
        name,
        value,
        domain,
        path,
        secure,
        httpOnly,
        ...(sameSite ? { sameSite } : {}),
        ...(expires ? { expires } : {})
    };
}

/**
 * 解析用户提交的 Claude 凭证输入
 */
function parseClaudeSessionInput(rawInput) {
    if (!rawInput) return null;

    let parsedObj = null;
    let rawStr = '';

    if (typeof rawInput === 'object') {
        parsedObj = rawInput;
    } else {
        rawStr = String(rawInput).trim();
        if (!rawStr) return null;
        if (rawStr.startsWith('{') || rawStr.startsWith('[')) {
            try {
                parsedObj = JSON.parse(rawStr);
            } catch (_) {
                return null;
            }
        }
    }

    let rawCookies = [];
    let email = '';
    const meta = {};

    if (Array.isArray(parsedObj)) {
        rawCookies = parsedObj;
    } else if (parsedObj && typeof parsedObj === 'object') {
        email = String(parsedObj.email || parsedObj.meta?.email || parsedObj.account?.email_address || '').trim();
        if (parsedObj.userAgent) meta.userAgent = String(parsedObj.userAgent).trim();
        if (parsedObj.locale) meta.locale = String(parsedObj.locale).trim();
        if (parsedObj.timezone) meta.timezone = String(parsedObj.timezone).trim();
        if (Array.isArray(parsedObj.cookies)) {
            rawCookies = parsedObj.cookies;
        } else if (typeof parsedObj.cookieHeader === 'string') {
            rawCookies = parseCookieHeaderString(parsedObj.cookieHeader);
        }
        if (typeof parsedObj.sessionKey === 'string' && parsedObj.sessionKey.trim()) {
            const hasKey = rawCookies.some((c) => c && c.name === 'sessionKey');
            if (!hasKey) {
                rawCookies.push({
                    name: 'sessionKey',
                    value: parsedObj.sessionKey.trim(),
                    domain: '.claude.ai',
                    path: '/',
                    secure: true,
                    httpOnly: true
                });
            }
        }
    } else if (rawStr) {
        if (CLAUDE_SESSION_KEY_RE.test(rawStr)) {
            rawCookies = [{
                name: 'sessionKey',
                value: rawStr,
                domain: '.claude.ai',
                path: '/',
                secure: true,
                httpOnly: true
            }];
        } else if (rawStr.includes('=')) {
            rawCookies = parseCookieHeaderString(rawStr);
        }
    }

    const dedup = new Map();
    for (const item of rawCookies) {
        const normalized = normalizeCookieEntry(item);
        if (!normalized) continue;
        dedup.set(`${normalized.domain}|${normalized.path}|${normalized.name}`, normalized);
    }

    const cookies = Array.from(dedup.values());
    if (!cookies.length) return null;

    const sessionCookie = cookies.find((c) => CLAUDE_CORE_COOKIE_NAMES.has(c.name));
    const sessionKey = sessionCookie ? sessionCookie.value : '';
    const hasCoreAuth = Boolean(sessionKey && sessionKey.length >= 20);
    const hasPrefixMatch = CLAUDE_SESSION_KEY_RE.test(sessionKey);

    return {
        cookies,
        cookieCount: cookies.length,
        sessionKey,
        hasCoreAuth,
        hasPrefixMatch,
        email,
        meta
    };
}

function validateClaudeSessionInput(rawInput) {
    const parsed = parseClaudeSessionInput(rawInput);
    if (!parsed) {
        return {
            valid: false,
            message: '请粘贴有效的 Claude Cookies JSON（从 claude.ai 使用 Cookie-Editor 导出）或 sessionKey（sk-ant-sid...）'
        };
    }
    if (!parsed.hasCoreAuth) {
        return {
            valid: false,
            message: '未检测到有效的 Claude 登录凭证（缺少 sessionKey Cookie），请先登录 claude.ai 后重新导出 Cookies'
        };
    }
    return {
        valid: true,
        cookieCount: parsed.cookieCount,
        email: parsed.email || '',
        hasPrefixMatch: parsed.hasPrefixMatch,
        parsed
    };
}

function toClaudePlaywrightCookie(entry) {
    const cleanDomain = String(entry.domain || '.claude.ai').trim();
    const isHostPrefix = entry.name.startsWith('__Host-');
    const cookie = {
        name: entry.name,
        value: entry.value,
        secure: Boolean(entry.secure || isHostPrefix || entry.name.startsWith('__Secure-') || entry.name === 'sessionKey'),
        httpOnly: Boolean(entry.httpOnly)
    };
    if (isHostPrefix) {
        const host = cleanDomain.replace(/^\./, '') || 'claude.ai';
        cookie.url = `https://${host}`;
    } else {
        cookie.domain = cleanDomain;
        cookie.path = entry.path || '/';
    }
    if (entry.sameSite) {
        cookie.sameSite = entry.sameSite;
        if (cookie.sameSite === 'None') cookie.secure = true;
    }
    if (entry.expires && Number.isFinite(entry.expires)) {
        cookie.expires = entry.expires;
    }
    return cookie;
}

function extractClaudeSessionPreview(rawInput) {
    const parsed = parseClaudeSessionInput(rawInput);
    if (!parsed) return 'Claude Session';
    if (parsed.email) return parsed.email.slice(0, 64);
    return `Claude Cookies (${parsed.cookieCount})`;
}

function extractClaudeEmail(rawInput) {
    const parsed = parseClaudeSessionInput(rawInput);
    return parsed?.email || '';
}

function isClaudeLoginUrl(url) {
    const u = String(url || '').toLowerCase();
    return u.includes('claude.ai/login')
        || u.includes('claude.com/login')
        || u.includes('/magic-link')
        || u.includes('accounts.google.com');
}

/**
 * 将 Claude Cookies 注入 Playwright BrowserContext
 */
async function installClaudeSession(context, rawInput) {
    const check = validateClaudeSessionInput(rawInput);
    if (!check.valid) {
        throw new Error(check.message);
    }
    const pwCookies = check.parsed.cookies.map(toClaudePlaywrightCookie);
    let injected = 0;
    for (const cookie of pwCookies) {
        try {
            await context.addCookies([cookie]);
            injected += 1;
        } catch (err) {
            console.warn(`[Claude/Session] 跳过 Cookie ${cookie.name}: ${err.message}`);
        }
    }
    if (injected === 0) {
        throw new Error('无法向浏览器注入 Claude Cookies，请重新导出后重试');
    }
    console.log(`[Claude/Session] 已注入 ${injected}/${pwCookies.length} 个 Claude Cookie（含 sessionKey）`);
    return { injected, total: pwCookies.length, email: check.email };
}

/**
 * 在浏览器内访问 claude.ai/settings/billing 并通过同源 API 校验登录态、邮箱和当前套餐
 */
async function verifyClaudeLogin(page, options = {}) {
    const timeoutMs = Number(options.timeoutMs) || 45000;
    console.log('🔐 [Claude] 正在验证 Claude 登录状态...');

    await page.goto(`${CLAUDE_ORIGIN}/settings/billing`, {
        waitUntil: 'domcontentloaded',
        timeout: timeoutMs
    });
    await page.waitForTimeout(2500);

    const currentUrl = page.url();
    const bodyText = String(await page.textContent('body', { timeout: 3000 }).catch(() => '') || '');

    if (/just a moment|performing security verification|verify you are human|checking your browser|cf-challenge|challenges\.cloudflare\.com/i.test(bodyText)
        || page.frames().some((f) => /challenges\.cloudflare\.com/i.test(f.url() || ''))) {
        return {
            loggedIn: false,
            challengeBlocked: true,
            url: currentUrl,
            error: '触发 Cloudflare 人机验证，自动化不绕过验证；请更换干净住宅代理后重试'
        };
    }

    if (isClaudeLoginUrl(currentUrl) || /continue with google|continue with email|sign in to claude/i.test(bodyText)) {
        return {
            loggedIn: false,
            url: currentUrl,
            error: 'Claude Cookie / sessionKey 已失效或未登录，请先在浏览器登录 claude.ai 后重新导出 Cookies'
        };
    }

    // 通过同源 API 获取准确的账号邮箱、组织与当前订阅档位
    const apiSnapshot = await page.evaluate(async () => {
        const readJson = async (url) => {
            try {
                const res = await fetch(url, { credentials: 'include' });
                if (!res.ok) return { status: res.status, data: null };
                return { status: res.status, data: await res.json().catch(() => null) };
            } catch (e) {
                return { status: 0, error: e.message, data: null };
            }
        };
        const [orgs, account] = await Promise.all([
            readJson('/api/organizations'),
            readJson('/api/account')
        ]);
        return { orgs, account };
    }).catch(() => null);

    if (apiSnapshot?.orgs?.status === 401 || apiSnapshot?.orgs?.status === 403) {
        return {
            loggedIn: false,
            url: currentUrl,
            error: `Claude 登录态未被接受 (HTTP ${apiSnapshot.orgs.status})，请重新登录 claude.ai 后导出完整 Cookies`
        };
    }

    const orgList = Array.isArray(apiSnapshot?.orgs?.data) ? apiSnapshot.orgs.data : [];
    const primaryOrg = orgList.find((o) => Array.isArray(o?.capabilities) && o.capabilities.includes('chat')) || orgList[0] || null;
    const email = String(
        apiSnapshot?.account?.data?.email_address
        || primaryOrg?.name?.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0]
        || bodyText.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0]
        || ''
    ).trim();

    if (!primaryOrg && !email && !/billing|subscription|plan|upgrade/i.test(bodyText)) {
        return {
            loggedIn: false,
            url: currentUrl,
            error: '未能确认 Claude 账号登录状态，请重新导出 claude.ai 全部 Cookies 后重试'
        };
    }

    const capabilities = Array.isArray(primaryOrg?.capabilities) ? primaryOrg.capabilities : [];
    const billingType = String(primaryOrg?.billing_type || primaryOrg?.rate_limit_tier || '').toLowerCase();

    console.log(`✅ [Claude] 登录校验通过: ${email || primaryOrg?.uuid || 'Claude Account'} (capabilities=${capabilities.join(',') || '-'})`);
    return {
        loggedIn: true,
        email,
        orgId: primaryOrg?.uuid || '',
        capabilities,
        billingType,
        url: currentUrl
    };
}

module.exports = {
    CLAUDE_ORIGIN,
    CLAUDE_TRUSTED_ROOTS,
    CLAUDE_SESSION_KEY_RE,
    isTrustedClaudeDomain,
    parseClaudeSessionInput,
    validateClaudeSessionInput,
    toClaudePlaywrightCookie,
    extractClaudeSessionPreview,
    extractClaudeEmail,
    isClaudeLoginUrl,
    installClaudeSession,
    verifyClaudeLogin
};
