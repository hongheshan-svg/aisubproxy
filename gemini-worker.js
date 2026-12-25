'use strict';

/**
 * Gemini (Google AI Pro / Google AI Ultra) 浏览器自动化任务入口（Phase 1-3 完整闭环）
 *
 * 流程：
 * 1. 配置代理并探测出口地区（支持 PH / ID / US）
 * 2. 连接浏览器池或独立 Chromium，安装环境指纹
 * 3. 注入 Google Cookies 并验证 one.google.com 登录态
 * 4. 执行前置资格预检（是否已订阅 / 是否属于他人家庭组 / Re-auth / 人机验证）
 * 5. 打开 Google One 套餐页，校验价格上限并进入 Google Pay 结算弹窗
 * 6. 调试模式（CHECKOUT_DEBUG_ONLY=1）：截图保存 Google Pay 结算界面并安全退出（不扣款）
 * 7. 正式模式：从 card_assets 卡池取卡直付（拒付自动换卡），支付成功后自动关闭下期续费
 */

const fs = require('fs');
const path = require('path');
const { getRegionConfig, getRegionBrowserProfile, isGeminiSupportedRegion } = require('./region-config');
const { resolveGeminiPlan } = require('./plan-config');
const { connectTaskBrowser, applyCdpEnv, closeTaskBrowser } = require('./browser-runtime');
const { preparePlaywrightProxy } = require('./playwright-proxy');
const { lookupIpGeo, localeForCountry, maskIp } = require('./ip-geo');
const { buildBrowserEnvironment, installBrowserEnvironment, prepareBrowserPage } = require('./browser-environment');
const { installGoogleSession, verifyGoogleLogin, parseGeminiSessionInput } = require('./gemini-session-auth');
const { inspectGoogleOneEligibility, openGeminiCheckout } = require('./gemini-checkout');
const { ensureGooglePayNewCardForm, executeGeminiPaymentWithRetry } = require('./gemini-payment');
const { cancelGeminiRenewalInBrowser } = require('./gemini-cancel-renewal');

const CONFIG = {
    sessionRaw: process.env.GEMINI_SESSION_RAW || '',
    cdkCode: process.env.CDK_CODE || '',
    planType: process.env.CDK_PLAN_TYPE || 'gemini_ai_pro',
    paymentRegionOverride: process.env.PAYMENT_REGION_OVERRIDE || '',
    proxy: process.env.PROXY || '',
    debugOnly: process.env.CHECKOUT_DEBUG_ONLY === '1'
};

const RECORD_VIDEO = String(process.env.RECORD_VIDEO || '1') !== '0';
const VIDEO_DIR = path.join(__dirname, 'debug_screenshots', 'videos');
const VIDEO_TAG = (process.env.JOB_KEY || process.env.CDK_CODE || `${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || `${Date.now()}`;

function buildDebugScreenshotPath(prefix) {
    const subdir = CONFIG.debugOnly ? 'checkout_debug' : 'gemini_activation';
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
    console.log(`📸 [Gemini] ${label}已保存: ${shotPath}`);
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
        const finalPath = path.join(VIDEO_DIR, `gemini_${VIDEO_TAG}_${Date.now()}.webm`);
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
        const planCfg = resolveGeminiPlan(CONFIG.planType);
        const requestedRegion = String(CONFIG.paymentRegionOverride || '').trim().toUpperCase();
        const paymentRegion = isGeminiSupportedRegion(requestedRegion) ? requestedRegion : planCfg.defaultRegion;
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

        const parsedSession = parseGeminiSessionInput(CONFIG.sessionRaw);
        const clientMeta = parsedSession?.meta || {};
        const locale = (proxyGeo ? localeForCountry(proxyGeo.countryCode) : '')
            || clientMeta.locale
            || browserProfile.locale
            || 'en-PH';
        const timezoneId = clientMeta.timezone
            || proxyGeo?.timezone
            || browserProfile.timezoneId
            || 'Asia/Manila';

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

        console.log(`[1] 准备 Gemini 自助充值流程: ${planCfg.label}, 目标地区: ${paymentRegion} (${regionCfg?.currency || 'USD'})`);
        await installGoogleSession(context, CONFIG.sessionRaw);

        page = await prepareBrowserPage(await context.newPage());
        const login = await verifyGoogleLogin(page);
        if (!login.loggedIn) {
            throw new Error(login.error || 'Google 登录验证失败');
        }
        if (login.email) {
            console.log(`[Info] 账号邮箱: ${login.email}`);
        }
        console.log(`✅ [步骤] Session 登录成功: ${login.email || 'Google Account'}`);

        const eligibility = await inspectGoogleOneEligibility(page, planCfg.planType);
        if (!eligibility.eligible) {
            throw new Error(`该账号无激活权限: ${eligibility.reason}`);
        }
        console.log('✅ [Gemini] 账号资格预检通过');

        const checkout = await openGeminiCheckout(page, {
            planType: planCfg.planType,
            region: paymentRegion,
            checkPriceCap: true
        });
        console.log('✅ [步骤] Checkout 页面已打开，Google Pay 结算弹窗就绪');

        const checkoutShot = await captureDebugScreenshot(context, page, 'gemini_checkout_ready', 'Google Pay 结算页截图');
        if (checkoutShot) {
            console.log(`SUCCESS_SCREENSHOT: ${checkoutShot}`);
        }

        if (CONFIG.debugOnly) {
            const newCardCheck = await ensureGooglePayNewCardForm(page, checkout.frame);
            if (!newCardCheck.ok) {
                throw new Error(newCardCheck.error || '未能打开新卡表单');
            }
            console.log(`✅ [Gemini] 新卡表单已就绪（安全退出，未填写卡片也未扣款）: ${newCardCheck.frame.url().slice(0, 100)}`);
            const newCardShot = await captureDebugScreenshot(context, page, 'gemini_newcard_ready', '新卡表单截图');
            if (newCardShot) {
                console.log(`SUCCESS_SCREENSHOT: ${newCardShot}`);
            }
            console.log(`CHECKOUT_URL: ${checkout.paymentFrameUrl}`);
            console.log('CHECKOUT_DEBUG_SUCCESS');
            succeeded = true;
            return;
        }

        const paymentResult = await executeGeminiPaymentWithRetry(page, {
            planType: planCfg.planType,
            region: paymentRegion,
            cdkCode: CONFIG.cdkCode,
            email: login.email || null,
            detectedPrice: checkout.detectedPrice || null
        });

        if (paymentResult.success) {
            console.log(`🎉 [Gemini] 扣款成功！卡片尾号: ${paymentResult.cardLast4 || '-'}，金额: ${paymentResult.billedCurrency || ''} ${paymentResult.billedAmount || ''}`);
            for (const shot of (paymentResult.screenshots || [])) {
                console.log(`SUCCESS_SCREENSHOT: ${shot}`);
            }
            console.log('PAYMENT_SUCCESS');
            succeeded = true;

            // 支付成功后在当前浏览器上下文直接关闭下期自动续费，失败绝不影响已确认成功的支付状态
            try {
                const cancelRes = await cancelGeminiRenewalInBrowser(page);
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
        throw new Error(`${paymentResult.error || 'Gemini 支付失败'}${suffix}`);
    } catch (error) {
        console.error('❌ [运行时错误]:', error.message);
        try {
            const errorShot = await captureDebugScreenshot(context, page, 'gemini_error', '异常截图');
            if (errorShot) {
                console.log(`FAILURE_SCREENSHOT: ${errorShot}`);
            }
        } catch (_) { /* ignore */ }
        process.exitCode = 1;
    } finally {
        console.log('👋 [Gemini] 流程结束，正在关闭浏览器...');
        await finalizeVideo(context, page, succeeded).catch(() => {});
        await context?.close().catch(() => {});
        await closeTaskBrowser(browserSession, browser);
        await proxyCleanup();
    }
}

run().finally(() => {
    setTimeout(() => process.exit(process.exitCode || 0), 800).unref();
});
