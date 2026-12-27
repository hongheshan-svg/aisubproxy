'use strict';

/**
 * Claude (Pro / Max 5x / Max 20x) 浏览器自动化任务入口
 *
 * 流程：
 * 1. 配置代理并探测出口地区（默认 US，支持 US / SG / PH / ID / MY）
 * 2. 连接浏览器池或独立 Chromium，安装环境指纹
 * 3. 注入 Claude Cookies / sessionKey 并验证 claude.ai 登录态
 * 4. 执行前置资格预检（是否已订阅同档或更高档 / Team 账号 / 封禁 / Cloudflare 挑战）
 * 5. 打开 claude.ai/upgrade，强制月付、校验价格上限并进入 Stripe Checkout
 * 6. 调试模式（CHECKOUT_DEBUG_ONLY=1）：截图保存 Stripe Checkout 并安全退出（不扣款）
 * 7. 正式模式：复用 card_assets 卡池与 Stripe 极速填卡直付（拒付自动换卡），支付成功后自动关闭下期续费
 */

const fs = require('fs');
const path = require('path');
const { getRegionConfig, getRegionBrowserProfile, isClaudeSupportedRegion, checkClaudePriceCap } = require('./region-config');
const { resolveClaudePlan } = require('./plan-config');
const { connectTaskBrowser, applyCdpEnv, closeTaskBrowser } = require('./browser-runtime');
const { preparePlaywrightProxy } = require('./playwright-proxy');
const { lookupIpGeo, localeForCountry, maskIp } = require('./ip-geo');
const { buildBrowserEnvironment, installBrowserEnvironment, prepareBrowserPage } = require('./browser-environment');
const { installClaudeSession, verifyClaudeLogin, parseClaudeSessionInput } = require('./claude-session-auth');
const { inspectClaudeEligibility, openClaudeCheckout } = require('./claude-checkout');
const { executePaymentWithRetry } = require('./payment-retry');
const { cancelClaudeRenewalInBrowser } = require('./claude-cancel-renewal');

const CONFIG = {
    sessionRaw: process.env.CLAUDE_SESSION_RAW || '',
    cdkCode: process.env.CDK_CODE || '',
    planType: process.env.CDK_PLAN_TYPE || 'claude_pro',
    paymentRegionOverride: process.env.PAYMENT_REGION_OVERRIDE || '',
    proxy: process.env.PROXY || '',
    debugOnly: process.env.CHECKOUT_DEBUG_ONLY === '1'
};

const RECORD_VIDEO = String(process.env.RECORD_VIDEO || '1') !== '0';
const VIDEO_DIR = path.join(__dirname, 'debug_screenshots', 'videos');
const VIDEO_TAG = (process.env.JOB_KEY || process.env.CDK_CODE || `${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || `${Date.now()}`;

function buildDebugScreenshotPath(prefix) {
    const subdir = CONFIG.debugOnly ? 'checkout_debug' : 'claude_activation';
    const screenshotDir = path.join(__dirname, 'debug_screenshots', subdir);
    fs.mkdirSync(screenshotDir, { recursive: true });
    return path.join(screenshotDir, `${prefix}_${Date.now()}.png`);
}

async function captureDebugScreenshot(context, preferredPage, prefix, label = '截图') {
    let targetPage = preferredPage && !preferredPage.isClosed() ? preferredPage : null;
    if (!targetPage && context && typeof context.pages === 'function') {
        const alive = context.pages().filter((p) => p && !p.isClosed());
        targetPage = alive.length ? alive[alive.length - 1] : null;
    }
    if (!targetPage) return null;
    const shotPath = buildDebugScreenshotPath(prefix);
    await targetPage.screenshot({ path: shotPath, fullPage: true });
    console.log(`📸 [Claude] ${label}已保存: ${shotPath}`);
    return shotPath;
}

async function finalizeVideo(context, page, deleteOnSuccess = false) {
    if (!RECORD_VIDEO || !context) return null;
    try {
        const pages = (typeof context.pages === 'function' ? context.pages() : []) || [];
        const target = (page && typeof page.video === 'function' && page.video()) ? page : pages.find((p) => p && p.video && p.video());
        const video = target && target.video ? target.video() : null;
        await context.close().catch(() => {});
        if (!video) return null;
        const rawPath = await video.path().catch(() => null);
        if (!rawPath) return null;
        const finalPath = path.join(VIDEO_DIR, `claude_${VIDEO_TAG}_${Date.now()}.webm`);
        try { fs.renameSync(rawPath, finalPath); }
        catch (_) {
            try { fs.copyFileSync(rawPath, finalPath); fs.unlinkSync(rawPath); } catch (_) { return rawPath; }
        }
        if (deleteOnSuccess) {
            fs.unlinkSync(finalPath);
            return null;
        }
        console.log(`VIDEO_FILE: ${finalPath}`);
        return finalPath;
    } catch (_) {
        return null;
    }
}

async function run() {
    const DEBUG_HEADFUL = process.env.HEADFUL === '1';
    const CHROMIUM_CHANNEL = (process.env.CHROMIUM_CHANNEL || '').trim();
    let proxyCleanup = async () => {};
    let browserSession = null;
    let browser = null;
    let context = null;
    let page = null;
    let succeeded = false;

    try {
        const planCfg = resolveClaudePlan(CONFIG.planType);
        const requestedRegion = String(CONFIG.paymentRegionOverride || '').trim().toUpperCase();
        const paymentRegion = isClaudeSupportedRegion(requestedRegion) ? requestedRegion : planCfg.defaultRegion;
        const regionCfg = getRegionConfig(paymentRegion);
        const browserProfile = getRegionBrowserProfile(paymentRegion);

        const preparedProxy = await preparePlaywrightProxy(CONFIG.proxy);
        proxyCleanup = preparedProxy.cleanup;
        const proxyConfig = preparedProxy.proxyConfig;

        browserSession = await connectTaskBrowser({
            proxyConfig,
            headful: DEBUG_HEADFUL,
            chromiumChannel: CHROMIUM_CHANNEL
        });
        applyCdpEnv(browserSession);
        browser = browserSession.browser;

        let proxyGeo = null;
        if (proxyConfig) {
            console.log('正在检查代理连通性...');
            const probeCtx = await browser.newContext({ proxy: proxyConfig });
            try {
                proxyGeo = await lookupIpGeo(probeCtx.request);
            } finally {
                await probeCtx.close().catch(() => {});
            }
            if (proxyGeo?.ip) {
                console.log(`✅ [系统] 代理连接成功! 代理公网 IP: ${maskIp(proxyGeo.ip)} (${proxyGeo.countryCode || '-'})`);
            }
        }

        const parsedSession = parseClaudeSessionInput(CONFIG.sessionRaw);
        const clientMeta = parsedSession?.meta || {};
        const locale = (proxyGeo ? localeForCountry(proxyGeo.countryCode) : '')
            || clientMeta.locale
            || browserProfile.locale
            || 'en-US';
        const timezoneId = clientMeta.timezone
            || proxyGeo?.timezone
            || browserProfile.timezoneId
            || 'America/New_York';

        const environment = buildBrowserEnvironment(
            { userAgent: clientMeta.userAgent || '' },
            { realUserAgent: browserSession.realUserAgent, locale, timezoneId }
        );
        const contextOptions = {
            ...environment.contextOptions,
            ...(proxyConfig ? { proxy: proxyConfig } : {}),
            ...(RECORD_VIDEO ? { recordVideo: { dir: VIDEO_DIR, size: { width: 1280, height: 720 } } } : {})
        };

        context = await browser.newContext(contextOptions);
        await installBrowserEnvironment(context, environment);

        console.log(`[1] 准备 Claude 自助充值流程: ${planCfg.label}, 目标地区: ${paymentRegion} (${regionCfg?.currency || 'USD'})`);
        await installClaudeSession(context, CONFIG.sessionRaw);

        page = await prepareBrowserPage(await context.newPage());
        const login = await verifyClaudeLogin(page);
        if (!login.loggedIn) {
            throw new Error(login.error || 'Claude 登录验证失败');
        }
        if (login.email) {
            console.log(`[Info] 账号邮箱: ${login.email}`);
        }
        console.log(`✅ [步骤] Session 登录成功: ${login.email || 'Claude Account'}`);

        const eligibility = await inspectClaudeEligibility(page, planCfg.planType, login);
        if (!eligibility.eligible) {
            throw new Error(`该账号无激活权限: ${eligibility.reason}`);
        }
        console.log('✅ [Claude] 账号资格预检通过');

        const checkout = await openClaudeCheckout(page, {
            planType: planCfg.planType,
            region: paymentRegion,
            checkPriceCap: true
        });
        console.log('✅ [步骤] Checkout 页面已打开，Stripe 结算页就绪');

        const checkoutShot = await captureDebugScreenshot(context, page, 'claude_checkout_ready', 'Stripe 结算页截图');
        if (checkoutShot) {
            console.log(`SUCCESS_SCREENSHOT: ${checkoutShot}`);
        }

        if (CONFIG.debugOnly) {
            console.log(`CHECKOUT_URL: ${checkout.checkoutUrl}`);
            console.log('CHECKOUT_DEBUG_SUCCESS');
            succeeded = true;
            return;
        }

        console.log('[Claude/Pay] 开始 Stripe 银行卡池支付流程...');
        const paymentResult = await executePaymentWithRetry(page, {
            platform: 'claude',
            planType: planCfg.planType,
            cdkCode: CONFIG.cdkCode,
            email: login.email || null,
            stripeSessionId: checkout.stripeSessionId || null,
            priceCapChecker: (currency, amount) => checkClaudePriceCap(planCfg.planType, currency, amount)
        });

        if (paymentResult.success) {
            console.log(`🎉 [Claude] 扣款成功！卡片尾号: ${paymentResult.cardLast4 || '-'}`);
            for (const shot of (paymentResult.screenshots || [])) {
                console.log(`SUCCESS_SCREENSHOT: ${shot}`);
            }
            console.log('PAYMENT_SUCCESS');
            succeeded = true;

            // 支付成功后在当前浏览器上下文直接关闭下期自动续费，失败绝不影响已确认成功的支付状态
            try {
                const cancelRes = await cancelClaudeRenewalInBrowser(page);
                if (cancelRes.ok) {
                    console.log('AUTO_RENEWAL_CANCELLED');
                } else {
                    console.log(`AUTO_RENEWAL_CANCEL_FAILED: ${cancelRes.error || 'unknown'}`);
                }
            } catch (cancelErr) {
                console.log(`AUTO_RENEWAL_CANCEL_FAILED: ${cancelErr.message}`);
            }
            return;
        }

        for (const shot of (paymentResult.screenshots || [])) {
            console.log(`FAILURE_SCREENSHOT: ${shot}`);
        }
        const suffix = paymentResult.manualIntervention ? ' (manual_intervention)' : '';
        throw new Error(`${paymentResult.error || 'Claude 支付失败'}${suffix}`);
    } catch (error) {
        console.error('❌ [运行时错误]:', error.message);
        try {
            const errorShot = await captureDebugScreenshot(context, page, 'claude_error', '异常截图');
            if (errorShot) {
                console.log(`FAILURE_SCREENSHOT: ${errorShot}`);
            }
        } catch (_) { /* ignore */ }
        process.exitCode = 1;
    } finally {
        console.log('👋 [Claude] 流程结束，正在关闭浏览器...');
        await finalizeVideo(context, page, succeeded).catch(() => {});
        await context?.close().catch(() => {});
        await closeTaskBrowser(browserSession, browser);
        await proxyCleanup();
    }
}

run().finally(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 800).unref();
});
