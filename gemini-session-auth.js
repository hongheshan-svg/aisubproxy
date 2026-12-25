'use strict';

/**
 * Gemini (Google One / Google Pay) 浏览器会话认证模块
 *
 * 支持多种用户/后台 Cookie 导出格式：
 * 1. Cookie-Editor / EditThisCookie 导出的 JSON 数组 cookies[]
 * 2. 包装对象 { cookies: [...], cookieHeader?, email?, userAgent?, locale?, country?, region? }
 * 3. 原始 Cookie 请求头字符串（SID=...; HSID=...; __Secure-1PSID=...）
 *
 * 安全原则：
 * - 仅允许向 *.google.com 域名注入 Cookie，拒绝无关/伪造域名
 * - 不收集、不落盘用户明文密码
 */

const GOOGLE_ONE_ORIGIN = 'https://one.google.com';
const GOOGLE_ACCOUNTS_ORIGIN = 'https://accounts.google.com';
const GOOGLE_PAY_ORIGIN = 'https://payments.google.com';

const GOOGLE_CORE_AUTH_COOKIES = new Set([
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    '__Secure-1PSID',
    '__Secure-3PSID',
    '__Secure-1PAPISID',
    '__Secure-3PAPISID'
]);

const GOOGLE_STRONG_SESSION_COOKIES = new Set([
    'SID',
    '__Secure-1PSID',
    '__Secure-3PSID',
    'SAPISID',
    '__Secure-1PAPISID'
]);

function isTrustedGoogleDomain(domain) {
    const raw = String(domain || '').trim().toLowerCase();
    if (!raw) return true; // 裸 cookieHeader 默认归属 .google.com
    const bare = raw.replace(/^\./, '');
    return bare === 'google.com' || bare.endsWith('.google.com');
}

function isValidCookieName(name) {
    return /^[!#$%&'*+\-.0-9A-Z^_`a-z|~]+$/.test(String(name || ''));
}

function sanitizeCookieValue(value) {
    return String(value || '')
        .replace(/^["']+|["']+$/g, '')
        .replace(/[\r\n\0]/g, '')
        .trim();
}

function normalizeSameSite(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (value === 'no_restriction' || value === 'none') return 'None';
    if (value === 'strict') return 'Strict';
    return 'Lax';
}

function parseCookieHeader(header) {
    const pairs = [];
    for (const part of String(header || '').split(';')) {
        const trimmed = part.trim();
        if (!trimmed || !trimmed.includes('=')) continue;
        const eq = trimmed.indexOf('=');
        const name = trimmed.slice(0, eq).trim();
        const value = sanitizeCookieValue(trimmed.slice(eq + 1));
        if (name && value && isValidCookieName(name)) {
            pairs.push({ name, value, domain: '.google.com', path: '/', secure: true, httpOnly: false });
        }
    }
    return pairs;
}

/**
 * 解析 Gemini Google Cookies 输入，统一为结构化对象
 */
function parseGeminiSessionInput(raw) {
    if (raw == null) return null;

    let parsed = null;
    let rawText = '';

    if (typeof raw === 'object') {
        parsed = raw;
        rawText = JSON.stringify(raw);
    } else {
        rawText = String(raw).trim();
        if (!rawText) return null;
        if (rawText.startsWith('[') || rawText.startsWith('{')) {
            try {
                parsed = JSON.parse(rawText);
            } catch (_) {
                return null;
            }
        }
    }

    const cookies = [];
    const seen = new Set();
    const pushCookie = (item) => {
        if (!item || typeof item !== 'object') return;
        const name = String(item.name || '').trim();
        const value = sanitizeCookieValue(item.value);
        if (!name || !value || !isValidCookieName(name)) return;
        if (!isTrustedGoogleDomain(item.domain)) return;
        const domainKey = String(item.domain || '.google.com').trim().toLowerCase();
        const dedupeKey = `${name}\0${domainKey}\0${value}`;
        if (seen.has(dedupeKey)) return;
        seen.add(dedupeKey);
        cookies.push({
            name,
            value,
            domain: item.domain || '.google.com',
            path: item.path || '/',
            secure: item.secure,
            httpOnly: item.httpOnly,
            sameSite: item.sameSite,
            hostOnly: item.hostOnly === true
        });
    };

    let meta = {};
    if (Array.isArray(parsed)) {
        for (const item of parsed) pushCookie(item);
    } else if (parsed && typeof parsed === 'object') {
        meta = {
            email: String(parsed.email || parsed.meta?.email || parsed.user?.email || '').trim(),
            userAgent: String(parsed.userAgent || parsed.meta?.userAgent || parsed.__env?.userAgent || '').trim(),
            locale: String(parsed.locale || parsed.meta?.locale || parsed.__env?.locale || '').trim(),
            country: String(parsed.country || parsed.region || parsed.meta?.country || parsed.__env?.country || '').trim().toUpperCase(),
            timezone: String(parsed.timezone || parsed.meta?.timezone || parsed.__env?.timezone || '').trim()
        };
        if (Array.isArray(parsed.cookies)) {
            for (const item of parsed.cookies) pushCookie(item);
        }
        for (const header of [parsed.cookieHeader, parsed.cookie_header, parsed.cookie]) {
            if (typeof header === 'string' && header.trim()) {
                for (const pair of parseCookieHeader(header)) pushCookie(pair);
            }
        }
    } else if (rawText.includes('=')) {
        for (const pair of parseCookieHeader(rawText)) pushCookie(pair);
    }

    const coreNames = [...new Set(cookies.map((c) => c.name).filter((n) => GOOGLE_CORE_AUTH_COOKIES.has(n)))];
    const hasStrongAuth = cookies.some((c) => GOOGLE_STRONG_SESSION_COOKIES.has(c.name));

    return {
        cookies,
        coreNames,
        hasStrongAuth,
        meta,
        rawText
    };
}

/**
 * 提交前置校验：在建单和启动浏览器前快速拦截缺失核心 Google 登录 Cookie 的输入
 */
function validateGeminiSessionInput(raw) {
    const parsed = parseGeminiSessionInput(raw);
    if (!parsed || parsed.cookies.length === 0) {
        return {
            valid: false,
            message: '请粘贴有效的 Google Cookies JSON（支持 Cookie-Editor / EditThisCookie 导出的 google.com cookies[] 或 Cookie 请求头）'
        };
    }
    if (!parsed.hasStrongAuth) {
        return {
            valid: false,
            message: '缺少 Google 核心登录 Cookie（如 SID / __Secure-1PSID / __Secure-3PSID / SAPISID），请先登录 one.google.com 后导出完整 google.com Cookies'
        };
    }
    return {
        valid: true,
        cookieCount: parsed.cookies.length,
        coreNames: parsed.coreNames,
        email: parsed.meta.email || ''
    };
}

/**
 * 转换为 Playwright addCookies 格式
 */
function toGooglePlaywrightCookie(spec) {
    if (!spec || typeof spec !== 'object') return null;
    const name = String(spec.name || '').trim();
    const value = sanitizeCookieValue(spec.value);
    if (!name || !value || !isValidCookieName(name)) return null;
    if (!isTrustedGoogleDomain(spec.domain)) return null;

    const sameSite = normalizeSameSite(spec.sameSite);
    const secure = sameSite === 'None' || name.startsWith('__Host-') || name.startsWith('__Secure-')
        ? true
        : spec.secure !== false;
    const httpOnly = spec.httpOnly === true;
    const base = { name, value, secure, httpOnly, sameSite };

    const rawDomain = String(spec.domain || '.google.com').trim().toLowerCase() || '.google.com';
    const bareDomain = rawDomain.replace(/^\./, '');

    if (name.startsWith('__Host-')) {
        return { ...base, url: `https://${bareDomain}` };
    }

    if (spec.hostOnly === true) {
        return { ...base, url: `https://${bareDomain}` };
    }

    const domain = rawDomain.startsWith('.') ? rawDomain : `.${bareDomain}`;
    const path = String(spec.path || '/').trim() || '/';
    return { ...base, domain, path };
}

/**
 * 向浏览器上下文注入 Google Cookies
 */
async function installGoogleSession(context, rawSession) {
    const parsed = parseGeminiSessionInput(rawSession);
    if (!parsed || !parsed.hasStrongAuth) {
        throw new Error('缺少 Google 核心登录 Cookie，请先登录 one.google.com 后导出完整 google.com Cookies');
    }

    const pwCookies = parsed.cookies.map(toGooglePlaywrightCookie).filter(Boolean);
    let injected = 0;
    const failed = [];

    for (const cookie of pwCookies) {
        try {
            await context.addCookies([cookie]);
            injected += 1;
        } catch (err) {
            failed.push({ name: cookie.name, error: err.message });
        }
    }

    const stored = await context.cookies([GOOGLE_ONE_ORIGIN, GOOGLE_ACCOUNTS_ORIGIN, GOOGLE_PAY_ORIGIN]);
    const hasCore = stored.some((c) => GOOGLE_STRONG_SESSION_COOKIES.has(c.name));
    if (!hasCore) {
        throw new Error('Google 登录 Cookie 注入未生效，请确认导出的 Cookie 未损坏');
    }

    console.log(`[Gemini/Session] 已注入 ${injected}/${pwCookies.length} 个 Google Cookie（核心凭证: ${parsed.coreNames.join(', ')}）`);
    return {
        injected,
        failedCount: failed.length,
        meta: parsed.meta,
        coreNames: parsed.coreNames
    };
}

function isGoogleLoginUrl(url) {
    const value = String(url || '').toLowerCase();
    return value.includes('accounts.google.com/v3/signin')
        || value.includes('accounts.google.com/servicelogin')
        || value.includes('accounts.google.com/signin')
        || value.includes('accounts.google.com/accountchooser');
}

function isGoogleReauthUrl(url) {
    const value = String(url || '').toLowerCase();
    return value.includes('accounts.google.com/v3/signin/challenge')
        || value.includes('accounts.google.com/signin/v2/challenge')
        || value.includes('accounts.google.com/o/oauth2')
        || isGoogleLoginUrl(value);
}

/**
 * 打开 one.google.com/settings 验证 Google 登录态并尝试读取真实 Gmail 邮箱
 */
async function verifyGoogleLogin(page) {
    console.log('🔐 [Gemini] 正在验证 Google 登录状态...');
    await page.goto(`${GOOGLE_ONE_ORIGIN}/settings`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000
    });
    await page.waitForTimeout(2000);

    const currentUrl = page.url();
    if (isGoogleLoginUrl(currentUrl)) {
        return {
            loggedIn: false,
            needsReauth: true,
            email: '',
            url: currentUrl,
            error: 'Google Cookie 已失效或未登录（页面跳转至登录页），请先在浏览器登录 one.google.com 后重新导出 Cookies'
        };
    }

    const pageInfo = await page.evaluate(() => {
        const bodyText = String(document.body?.innerText || '');
        const emailMatch = bodyText.match(/[A-Za-z0-9._%+-]+@(?:gmail\.com|googlemail\.com|[A-Za-z0-9.-]+\.[A-Za-z]{2,})/i);
        let ariaEmail = '';
        for (const el of document.querySelectorAll('[aria-label*="@"], [title*="@"]')) {
            const raw = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
            const m = raw.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
            if (m) {
                ariaEmail = m[0];
                break;
            }
        }
        const hasSignInCta = /\bSign in\b|登录 Google|Get started with Google One/i.test(bodyText)
            && !/Storage|存储空间|Manage membership|管理会员|Google AI/i.test(bodyText);
        return {
            email: ariaEmail || (emailMatch ? emailMatch[0] : ''),
            hasSignInCta,
            snippet: bodyText.replace(/\s+/g, ' ').slice(0, 200)
        };
    }).catch(() => ({ email: '', hasSignInCta: false, snippet: '' }));

    if (pageInfo.hasSignInCta) {
        return {
            loggedIn: false,
            needsReauth: true,
            email: '',
            url: currentUrl,
            error: 'Google One 显示未登录状态，请确认导出的 Cookies 包含 accounts.google.com 与 one.google.com 有效会话'
        };
    }

    console.log(`✅ [Gemini] Google 登录校验通过${pageInfo.email ? `: ${pageInfo.email}` : ''}`);
    return {
        loggedIn: true,
        needsReauth: false,
        email: pageInfo.email,
        url: currentUrl
    };
}

function extractGeminiEmail(raw) {
    const parsed = parseGeminiSessionInput(raw);
    return parsed?.meta?.email || '';
}

function extractGeminiSessionPreview(raw) {
    const parsed = parseGeminiSessionInput(raw);
    if (!parsed) return 'Google Session';
    if (parsed.meta.email) return parsed.meta.email;
    return `Google Cookies (${parsed.cookies.length})`;
}

module.exports = {
    GOOGLE_ONE_ORIGIN,
    GOOGLE_ACCOUNTS_ORIGIN,
    GOOGLE_PAY_ORIGIN,
    isTrustedGoogleDomain,
    parseGeminiSessionInput,
    validateGeminiSessionInput,
    toGooglePlaywrightCookie,
    installGoogleSession,
    isGoogleLoginUrl,
    isGoogleReauthUrl,
    verifyGoogleLogin,
    extractGeminiEmail,
    extractGeminiSessionPreview
};
