'use strict';

const store = require('../mysql-store');
const api = require('../gpt-api-client');
const {
    REGION_CONFIG,
    GEMINI_SUPPORTED_REGIONS,
    isGeminiSupportedRegion,
    checkGeminiPriceCap
} = require('../region-config');
const {
    GEMINI_AI_PRO,
    GEMINI_ULTRA_5X,
    GEMINI_ULTRA_20X,
    GEMINI_AI_ULTRA,
    resolveGeminiPlan,
    resolvePaymentPlan
} = require('../plan-config');
const {
    isTrustedGoogleDomain,
    parseGeminiSessionInput,
    validateGeminiSessionInput,
    toGooglePlaywrightCookie,
    extractGeminiSessionPreview
} = require('../gemini-session-auth');
const {
    parseGoogleOnePriceText,
    inspectGoogleOneEligibility
} = require('../gemini-checkout');
const {
    isGooglePayDeclined,
    isGooglePaySuccessText
} = require('../gemini-payment');
const {
    CANCELLED_STATE_RE,
    isRenewalAlreadyCancelled,
    cancelGeminiRenewalInBrowser
} = require('../gemini-cancel-renewal');
const {
    handleActivationRequest,
    evaluateGeminiRunOutcome,
    activeForegroundJobs,
    updater
} = require('../server');

describe('Gemini regions and price-cap guardrails (PH / ID / US)', () => {
    it('registers Indonesia (ID) region and restricts Gemini to PH / ID / US', () => {
        expect(REGION_CONFIG.ID).toEqual({
            currency: 'IDR',
            label: '印尼',
            locale: 'en-ID',
            timezone: 'Asia/Jakarta'
        });
        expect(GEMINI_SUPPORTED_REGIONS).toEqual(['PH', 'ID', 'US']);
        expect(isGeminiSupportedRegion('PH')).toBe(true);
        expect(isGeminiSupportedRegion('id')).toBe(true);
        expect(isGeminiSupportedRegion('US')).toBe(true);
        expect(isGeminiSupportedRegion('TR')).toBe(false);
        expect(resolveGeminiPlan(GEMINI_AI_PRO).defaultRegion).toBe('PH');
        expect(resolveGeminiPlan(GEMINI_ULTRA_5X).defaultRegion).toBe('ID');
        expect(resolveGeminiPlan(GEMINI_ULTRA_20X).defaultRegion).toBe('ID');
        expect(resolveGeminiPlan(GEMINI_AI_ULTRA).defaultRegion).toBe('ID');
        // Ensure all Gemini plan_type IDs fit in MySQL cdk_codes.plan_type VARCHAR(16)
        for (const id of [GEMINI_AI_PRO, GEMINI_ULTRA_5X, GEMINI_ULTRA_20X, GEMINI_AI_ULTRA]) {
            expect(id.length).toBeLessThanOrEqual(16);
        }
    });

    it('enforces per-plan currency spending caps and rejects out-of-range prices', () => {
        expect(checkGeminiPriceCap(GEMINI_AI_PRO, 'PHP', 1100)).toEqual({ ok: true, cap: 1350 });
        expect(checkGeminiPriceCap(GEMINI_AI_PRO, 'IDR', 309000)).toEqual({ ok: true, cap: 360000 });
        expect(checkGeminiPriceCap(GEMINI_AI_PRO, 'USD', 19.99)).toEqual({ ok: true, cap: 25 });
        expect(checkGeminiPriceCap(GEMINI_AI_PRO, 'USD', 199.99).ok).toBe(false);

        expect(checkGeminiPriceCap(GEMINI_ULTRA_5X, 'USD', 99.99)).toEqual({ ok: true, cap: 125 });
        expect(checkGeminiPriceCap(GEMINI_ULTRA_5X, 'USD', 199.99).ok).toBe(false);
        expect(checkGeminiPriceCap(GEMINI_ULTRA_5X, 'IDR', 1500000)).toEqual({ ok: true, cap: 1850000 });

        expect(checkGeminiPriceCap(GEMINI_ULTRA_20X, 'USD', 199.99)).toEqual({ ok: true, cap: 260 });
        expect(checkGeminiPriceCap(GEMINI_ULTRA_20X, 'IDR', 2749000)).toEqual({ ok: true, cap: 3100000 });

        expect(checkGeminiPriceCap(GEMINI_AI_ULTRA, 'IDR', 2749000)).toEqual({ ok: true, cap: 3100000 });
        expect(checkGeminiPriceCap(GEMINI_AI_ULTRA, 'PHP', 11900)).toEqual({ ok: true, cap: 14000 });
        expect(checkGeminiPriceCap(GEMINI_AI_ULTRA, 'USD', 199.99)).toEqual({ ok: true, cap: 260 });
        expect(checkGeminiPriceCap(GEMINI_AI_ULTRA, 'IDR', 4500000).ok).toBe(false);
        expect(checkGeminiPriceCap(GEMINI_AI_PRO, 'TRY', 999).ok).toBe(false);
    });

    it('resolves Gemini plans cleanly for card-pool activation', async () => {
        const pro = await resolvePaymentPlan(api, GEMINI_AI_PRO, {});
        const u5 = await resolvePaymentPlan(api, GEMINI_ULTRA_5X, {});
        const u20 = await resolvePaymentPlan(api, GEMINI_ULTRA_20X, {});
        const ultra = await resolvePaymentPlan(api, GEMINI_AI_ULTRA, {});
        expect(pro).toMatchObject({ platform: 'gemini', planType: GEMINI_AI_PRO, planName: 'google_ai_pro' });
        expect(u5).toMatchObject({ platform: 'gemini', planType: GEMINI_ULTRA_5X, planName: 'google_ai_ultra_5x' });
        expect(u20).toMatchObject({ platform: 'gemini', planType: GEMINI_ULTRA_20X, planName: 'google_ai_ultra_20x' });
        expect(ultra).toMatchObject({ platform: 'gemini', planType: GEMINI_AI_ULTRA, planName: 'google_ai_ultra' });
    });
});

describe('Gemini Google Cookie auth parsing and validation', () => {
    it('accepts trusted Google domains and filters out untrusted domains', () => {
        expect(isTrustedGoogleDomain('.google.com')).toBe(true);
        expect(isTrustedGoogleDomain('one.google.com')).toBe(true);
        expect(isTrustedGoogleDomain('payments.google.com')).toBe(true);
        expect(isTrustedGoogleDomain('evilgoogle.com')).toBe(false);
        expect(isTrustedGoogleDomain('google.com.evil.example')).toBe(false);
    });

    it('parses cookies[], wrapped object, and cookieHeader formats', () => {
        const arrCheck = validateGeminiSessionInput(JSON.stringify([
            { name: '__Secure-1PSID', value: 'sid-val', domain: '.google.com', secure: true, httpOnly: true },
            { name: 'evil', value: 'x', domain: 'evilgoogle.com' }
        ]));
        expect(arrCheck).toMatchObject({ valid: true, cookieCount: 1 });

        const headerCheck = validateGeminiSessionInput('SID=abc123; HSID=def456; SAPISID=ghi789');
        expect(headerCheck).toMatchObject({ valid: true, cookieCount: 3 });

        const objParsed = parseGeminiSessionInput({
            email: 'user@gmail.com',
            cookies: [{ name: '__Secure-3PSID', value: 'val3', domain: '.google.com' }]
        });
        expect(objParsed.hasStrongAuth).toBe(true);
        expect(extractGeminiSessionPreview(objParsed)).toBe('user@gmail.com');

        const missingCore = validateGeminiSessionInput(JSON.stringify([{ name: 'NID', value: 'only-nid', domain: '.google.com' }]));
        expect(missingCore.valid).toBe(false);
    });

    it('maps __Host- cookies to host-only URL and __Secure- cookies to .google.com', () => {
        const hostCookie = toGooglePlaywrightCookie({ name: '__Host-GAPS', value: 'gaps', domain: 'accounts.google.com' });
        expect(hostCookie).toMatchObject({ url: 'https://accounts.google.com', secure: true });
        expect(hostCookie.domain).toBeUndefined();

        const secureCookie = toGooglePlaywrightCookie({ name: '__Secure-1PSID', value: 'psid', domain: '.google.com', httpOnly: true });
        expect(secureCookie).toMatchObject({ domain: '.google.com', path: '/', secure: true, httpOnly: true });
    });
});

describe('Gemini checkout price parser and eligibility checks', () => {
    it('parses PHP, IDR (including dot thousands), and USD prices accurately', () => {
        expect(parseGoogleOnePriceText('₱1,100.00/month')).toMatchObject({ currency: 'PHP', amount: 1100 });
        expect(parseGoogleOnePriceText('PHP 11,900')).toMatchObject({ currency: 'PHP', amount: 11900 });
        expect(parseGoogleOnePriceText('Rp 309.000/bulan')).toMatchObject({ currency: 'IDR', amount: 309000 });
        expect(parseGoogleOnePriceText('Rp 2.749.000')).toMatchObject({ currency: 'IDR', amount: 2749000 });
        expect(parseGoogleOnePriceText('IDR 2,749,000')).toMatchObject({ currency: 'IDR', amount: 2749000 });
        expect(parseGoogleOnePriceText('US$19.99/mo')).toMatchObject({ currency: 'USD', amount: 19.99 });
        expect(parseGoogleOnePriceText('$199.99')).toMatchObject({ currency: 'USD', amount: 199.99 });
    });

    it('blocks already subscribed, family-managed, and re-auth accounts before checkout', async () => {
        const makePage = (url, text) => ({
            url: () => url,
            mainFrame: () => ({ url: () => url }),
            frames: () => [{ url: () => url }],
            textContent: async () => text
        });

        expect(await inspectGoogleOneEligibility(makePage('https://one.google.com/settings', 'Current plan: Google AI Pro'), GEMINI_AI_PRO))
            .toMatchObject({ eligible: false, code: 'already_subscribed' });
        expect(await inspectGoogleOneEligibility(makePage('https://one.google.com/settings', 'Managed by your family manager'), GEMINI_AI_PRO))
            .toMatchObject({ eligible: false, code: 'family_member' });
        expect(await inspectGoogleOneEligibility(makePage('https://accounts.google.com/v3/signin/challenge/pwd', 'Confirm your password'), GEMINI_AI_PRO))
            .toMatchObject({ eligible: false, code: 'reauth_required' });
        expect(await inspectGoogleOneEligibility(makePage('https://one.google.com/settings', 'Free plan 15 GB storage'), GEMINI_AI_PRO))
            .toEqual({ eligible: true, code: 'ok' });
    });
});

describe('Gemini CDK admission in handleActivationRequest', () => {
    const validGoogleCookies = JSON.stringify([
        { name: '__Secure-1PSID', value: 'test-psid', domain: '.google.com', secure: true, httpOnly: true },
        { name: 'SAPISID', value: 'test-sapisid', domain: '.google.com', secure: true }
    ]);
    const makeRes = () => ({ code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

    beforeEach(() => {
        updater.gate = false;
        activeForegroundJobs.clear();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(store, 'ensureReady').mockResolvedValue();
        vi.spyOn(store, 'getMaintenanceModeState').mockResolvedValue({ enabled: false });
        vi.spyOn(store, 'getMaxConcurrentActivations').mockResolvedValue(2);
        vi.spyOn(store, 'verifyCdkDetails').mockResolvedValue({ type: '自助', plan_type: GEMINI_AI_ULTRA });
        vi.spyOn(store, 'getRunningTaskByCdk').mockResolvedValue(null);
        vi.spyOn(store, 'getActivationAttemptLimit').mockResolvedValue(null);
        vi.spyOn(store, 'hasAvailableCard').mockResolvedValue(true);
        vi.spyOn(store, 'createActivationTask').mockResolvedValue(null);
        vi.spyOn(store, 'getTelegramConfig').mockResolvedValue({ enabled: false });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        activeForegroundJobs.clear();
    });

    it('rejects non-Google credentials on a Gemini CDK with 400 and never calls GPT provider', async () => {
        const submit = vi.spyOn(api, 'submitPay');
        const res = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-GEM-1', session: '{"accessToken":"not-google"}' }, headers: {}, socket: {}, path: '/api/run-process' }, res);
        expect(res.code).toBe(400);
        expect(store.createActivationTask).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
    });

    it('rejects unsupported Gemini regions (only PH / ID / US allowed)', async () => {
        const res = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-GEM-1', session: validGoogleCookies, region: 'TR' }, headers: {}, socket: {}, path: '/api/run-process' }, res);
        expect(res.code).toBe(400);
        expect(store.createActivationTask).not.toHaveBeenCalled();
    });

    it('rejects with 503 when card pool has no available cards', async () => {
        store.hasAvailableCard.mockResolvedValue(false);
        const res = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-GEM-1', session: validGoogleCookies, region: 'ID' }, headers: {}, socket: {}, path: '/api/run-process' }, res);
        expect(res.code).toBe(503);
        expect(store.createActivationTask).not.toHaveBeenCalled();
    });

    it('accepts valid Google Cookies for Gemini Ultra and creates an activation task without calling GPT API', async () => {
        const submit = vi.spyOn(api, 'submitPay');
        const res = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-GEM-1', session: validGoogleCookies, region: 'ID' }, headers: {}, socket: {}, path: '/api/run-process' }, res);
        expect(store.createActivationTask).toHaveBeenCalledWith(expect.objectContaining({
            cdkCode: 'GW-GEM-1',
            tokenPreview: 'Google Cookies (2)'
        }));
        expect(submit).not.toHaveBeenCalled();
    });
});

describe('Gemini Phase 3 payment detection, auto-cancel renewal, and outcome evaluation', () => {
    it('detects Google Pay decline errors and success confirmations', () => {
        expect(isGooglePayDeclined('Your card was declined. [OR-CCSEH-21]')).toBeTruthy();
        expect(isGooglePayDeclined('Transaction declined due to insufficient funds')).toBeTruthy();
        expect(isGooglePayDeclined('错误代码 OR-PMR-05')).toBeTruthy();
        expect(isGooglePayDeclined('Google AI Pro ₱1,100/month')).toBeNull();

        expect(isGooglePaySuccessText('Welcome to Google AI Pro')).toBe(true);
        expect(isGooglePaySuccessText("You're now subscribed to Google One")).toBe(true);
        expect(isGooglePaySuccessText('订阅成功，欢迎使用 Google One')).toBe(true);
        expect(isGooglePaySuccessText('Add credit or debit card')).toBe(false);
    });

    it('cancels Google One auto-renewal in-browser and handles re-auth safely without throwing', async () => {
        expect(CANCELLED_STATE_RE.test('Your membership has been cancelled and ends on May 20')).toBe(true);
        expect(CANCELLED_STATE_RE.test('Active monthly renewal')).toBe(false);

        let stateText = 'Google AI Pro monthly plan';
        let confirmed = false;
        const makeButton = (onClick) => ({
            count: async () => 1,
            isVisible: async () => true,
            click: async () => { onClick(); },
            first() { return this; },
            last() { return this; }
        });

        const page = {
            url: () => 'https://one.google.com/settings',
            mainFrame: () => ({ url: () => 'https://one.google.com/settings' }),
            frames: () => [{ url: () => 'https://one.google.com/settings' }],
            goto: async () => {},
            reload: async () => {},
            waitForTimeout: async () => {},
            textContent: async () => stateText,
            locator: () => ({
                count: async () => 0,
                isVisible: async () => false,
                first() { return this; }
            }),
            getByRole: (role, opts = {}) => {
                if (role === 'button' && /Cancel membership/i.test(String(opts.name))) {
                    return makeButton(() => {
                        if (!confirmed) {
                            confirmed = true;
                        } else {
                            stateText = 'Membership has been cancelled. Won’t renew.';
                        }
                    });
                }
                return {
                    count: async () => 0,
                    isVisible: async () => false,
                    first() { return this; },
                    last() { return this; }
                };
            }
        };

        expect(await isRenewalAlreadyCancelled(page)).toBe(false);
        const res = await cancelGeminiRenewalInBrowser(page, { log: () => {} });
        expect(res).toEqual({ ok: true });
        expect(await isRenewalAlreadyCancelled(page)).toBe(true);

        const reauthPage = {
            ...page,
            url: () => 'https://accounts.google.com/v3/signin/challenge/pwd',
            mainFrame: () => ({ url: () => 'https://accounts.google.com/v3/signin/challenge/pwd' }),
            frames: () => [{ url: () => 'https://accounts.google.com/v3/signin/challenge/pwd' }],
            textContent: async () => 'Verify it is you'
        };
        const blockedRes = await cancelGeminiRenewalInBrowser(reauthPage, { log: () => {} });
        expect(blockedRes.ok).toBe(false);
        expect(blockedRes.error).toContain('Google');
    });

    it('evaluates Gemini run outcomes and CDK rollback rules accurately', () => {
        const okCancelled = evaluateGeminiRunOutcome({
            output: 'GEMINI_PAYMENT_SUBMITTED\nPAYMENT_SUCCESS\nAUTO_RENEWAL_CANCELLED\n',
            analysis: { status: 'success', message: '激活成功' }
        });
        expect(okCancelled).toMatchObject({
            finalStatus: 'success',
            shouldRollbackCdk: false,
            renewalCancelFailedDetail: null
        });
        expect(okCancelled.finalMessage).toContain('已关闭自动续费');

        const okCancelFailed = evaluateGeminiRunOutcome({
            output: 'GEMINI_PAYMENT_SUBMITTED\nPAYMENT_SUCCESS\nAUTO_RENEWAL_CANCEL_FAILED: 未找到取消入口\n',
            analysis: { status: 'success', message: '激活成功' }
        });
        expect(okCancelFailed).toMatchObject({
            finalStatus: 'success',
            shouldRollbackCdk: false,
            renewalCancelFailedDetail: '未找到取消入口'
        });
        expect(okCancelFailed.finalMessage).toContain('自动续费未能关闭');

        const manualAfterSubmit = evaluateGeminiRunOutcome({
            output: 'GEMINI_PAYMENT_SUBMITTED\n等待 Google Pay 扣款结果超时 (manual_intervention)\n',
            analysis: { status: 'manual', message: '等待 Google Pay 扣款结果超时' }
        });
        expect(manualAfterSubmit).toMatchObject({
            finalStatus: 'manual',
            shouldRollbackCdk: false,
            paymentSubmitted: true
        });

        const prePaymentCaptcha = evaluateGeminiRunOutcome({
            output: '检测到人机验证，未点击付款\n',
            analysis: { status: 'manual', message: '检测到人机验证，未点击付款' }
        });
        expect(prePaymentCaptcha).toMatchObject({
            finalStatus: 'failed',
            shouldRollbackCdk: true,
            paymentSubmitted: false
        });

        const allDeclined = evaluateGeminiRunOutcome({
            output: 'GEMINI_PAYMENT_SUBMITTED\n连续 3 张卡支付被拒\n',
            analysis: { status: 'failed', message: '连续 3 张卡支付被拒' }
        });
        expect(allDeclined).toMatchObject({
            finalStatus: 'failed',
            shouldRollbackCdk: true
        });
    });
});
