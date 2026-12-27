'use strict';

const store = require('../mysql-store');
const api = require('../gpt-api-client');
const {
    CLAUDE_SUPPORTED_REGIONS,
    isClaudeSupportedRegion,
    checkClaudePriceCap,
    getPlanTypeLabel
} = require('../region-config');
const {
    CLAUDE_PRO,
    CLAUDE_MAX_5X,
    CLAUDE_MAX_20X,
    resolveClaudePlan,
    resolveCheckoutPlan,
    resolvePaymentPlan
} = require('../plan-config');
const {
    isTrustedClaudeDomain,
    parseClaudeSessionInput,
    validateClaudeSessionInput,
    toClaudePlaywrightCookie,
    extractClaudeSessionPreview
} = require('../claude-session-auth');
const {
    parseClaudePriceText,
    detectCurrentClaudeTier,
    inspectClaudeEligibility
} = require('../claude-checkout');
const {
    CLAUDE_CANCELLED_STATE_RE,
    isClaudeRenewalAlreadyCancelled,
    cancelClaudeRenewalInBrowser
} = require('../claude-cancel-renewal');
const {
    isStripeRedirectSuccessUrl,
    focusOpenAiBillingSection,
    dismissAddressAutocomplete,
    fillBillingAddress,
    uncheckSavePaymentDetails,
    ensureCheckoutAgreementChecked,
    clickCheckoutSubmitButton
} = require('../stripe-payment');
const {
    handleActivationRequest,
    evaluateClaudeRunOutcome,
    activeForegroundJobs,
    updater
} = require('../server');

describe('Claude plans, regions, and monthly price-cap guardrails', () => {
    it('configures Pro / Max 5x / Max 20x with VARCHAR(16)-safe IDs and US default', () => {
        expect(CLAUDE_SUPPORTED_REGIONS).toEqual(['US', 'SG', 'PH', 'ID', 'MY']);
        expect(isClaudeSupportedRegion('US')).toBe(true);
        expect(isClaudeSupportedRegion('sg')).toBe(true);
        expect(isClaudeSupportedRegion('TR')).toBe(false);

        for (const id of [CLAUDE_PRO, CLAUDE_MAX_5X, CLAUDE_MAX_20X]) {
            expect(id.length).toBeLessThanOrEqual(16);
            expect(resolveClaudePlan(id).defaultRegion).toBe('US');
        }
        expect(getPlanTypeLabel(CLAUDE_PRO)).toBe('Claude Pro');
        expect(getPlanTypeLabel(CLAUDE_MAX_5X)).toBe('Claude Max 5x');
        expect(getPlanTypeLabel(CLAUDE_MAX_20X)).toBe('Claude Max 20x');
        expect(() => resolveCheckoutPlan(CLAUDE_PRO, 'chatgptplusplan')).toThrow('claude_pro');
    });

    it('enforces monthly spending caps and blocks accidental annual ($200) charge on Pro', () => {
        expect(checkClaudePriceCap(CLAUDE_PRO, 'USD', 20)).toEqual({ ok: true, cap: 25 });
        expect(checkClaudePriceCap(CLAUDE_PRO, 'USD', 200).ok).toBe(false);
        expect(checkClaudePriceCap(CLAUDE_MAX_5X, 'USD', 100)).toEqual({ ok: true, cap: 115 });
        expect(checkClaudePriceCap(CLAUDE_MAX_5X, 'USD', 200).ok).toBe(false);
        expect(checkClaudePriceCap(CLAUDE_MAX_20X, 'USD', 200)).toEqual({ ok: true, cap: 225 });
        expect(checkClaudePriceCap(CLAUDE_MAX_20X, 'USD', 300).ok).toBe(false);
        expect(checkClaudePriceCap(CLAUDE_PRO, 'EUR', 20).ok).toBe(false);
    });

    it('resolves Claude plans cleanly without touching GPT provider API', async () => {
        const pro = await resolvePaymentPlan(api, CLAUDE_PRO, { enabled: true, api_key: 'k' });
        const max5 = await resolvePaymentPlan(api, CLAUDE_MAX_5X, { enabled: true, api_key: 'k' });
        const max20 = await resolvePaymentPlan(api, CLAUDE_MAX_20X, { enabled: true, api_key: 'k' });
        expect(pro).toMatchObject({ platform: 'claude', planType: CLAUDE_PRO, planName: 'claude_pro' });
        expect(max5).toMatchObject({ platform: 'claude', planType: CLAUDE_MAX_5X, planName: 'claude_max_5x' });
        expect(max20).toMatchObject({ platform: 'claude', planType: CLAUDE_MAX_20X, planName: 'claude_max_20x' });
    });
});

describe('Claude Cookies / sessionKey parsing and validation', () => {
    const sampleKey = 'sk-ant-sid01-abcdefghijklmnopqrstuvwxyz0123456789';

    it('accepts trusted claude.ai/claude.com/anthropic.com domains only', () => {
        expect(isTrustedClaudeDomain('.claude.ai')).toBe(true);
        expect(isTrustedClaudeDomain('claude.ai')).toBe(true);
        expect(isTrustedClaudeDomain('api.anthropic.com')).toBe(true);
        expect(isTrustedClaudeDomain('evilclaude.ai')).toBe(false);
        expect(isTrustedClaudeDomain('claude.ai.evil.com')).toBe(false);
    });

    it('parses cookies[], wrapped object, cookieHeader, and raw sk-ant-sid sessionKey', () => {
        const arrCheck = validateClaudeSessionInput(JSON.stringify([
            { name: 'sessionKey', value: sampleKey, domain: '.claude.ai', secure: true, httpOnly: true },
            { name: 'lastActiveOrg', value: 'org-123', domain: '.claude.ai' },
            { name: 'evil', value: 'bad', domain: 'evil.example' }
        ]));
        expect(arrCheck).toMatchObject({ valid: true, cookieCount: 2, hasPrefixMatch: true });

        const rawKeyCheck = validateClaudeSessionInput(sampleKey);
        expect(rawKeyCheck).toMatchObject({ valid: true, cookieCount: 1, hasPrefixMatch: true });

        const headerCheck = validateClaudeSessionInput(`Cookie: sessionKey=${sampleKey}; lastActiveOrg=org-1`);
        expect(headerCheck).toMatchObject({ valid: true, cookieCount: 2 });

        const wrapped = parseClaudeSessionInput({ email: 'dev@example.com', sessionKey: sampleKey });
        expect(extractClaudeSessionPreview(wrapped)).toBe('dev@example.com');

        const missingKey = validateClaudeSessionInput(JSON.stringify([{ name: 'lastActiveOrg', value: 'org-1', domain: '.claude.ai' }]));
        expect(missingKey.valid).toBe(false);
    });

    it('maps Playwright cookies cleanly with secure/httpOnly flags', () => {
        const pw = toClaudePlaywrightCookie({ name: 'sessionKey', value: sampleKey, domain: '.claude.ai', httpOnly: true });
        expect(pw).toMatchObject({ name: 'sessionKey', domain: '.claude.ai', path: '/', secure: true, httpOnly: true });
    });
});

describe('Claude price parser, eligibility, Stripe redirect, and auto-cancel renewal', () => {
    it('parses USD, PHP, IDR, SGD, and MYR prices accurately', () => {
        expect(parseClaudePriceText('$20/month')).toMatchObject({ currency: 'USD', amount: 20 });
        expect(parseClaudePriceText('US$100.00 / mo')).toMatchObject({ currency: 'USD', amount: 100 });
        expect(parseClaudePriceText('$200 per month')).toMatchObject({ currency: 'USD', amount: 200 });
        expect(parseClaudePriceText('S$28.00')).toMatchObject({ currency: 'SGD', amount: 28 });
        expect(parseClaudePriceText('Rp 349.000')).toMatchObject({ currency: 'IDR', amount: 349000 });
    });

    it('checks account tier eligibility and allows upgrading from Pro to Max 5x/20x', async () => {
        const makePage = (url, text) => ({
            url: () => url,
            mainFrame: () => ({ url: () => url }),
            frames: () => [{ url: () => url }],
            textContent: async () => text
        });

        expect(detectCurrentClaudeTier({ capabilities: ['chat'] }, 'Free plan').rank).toBe(0);
        expect(detectCurrentClaudeTier({ capabilities: ['chat', 'claude_pro'] }, '').rank).toBe(1);
        expect(detectCurrentClaudeTier({ capabilities: ['chat', 'claude_max'] }, '').rank).toBe(2);

        const freePage = makePage('https://claude.ai/settings/billing', 'Free plan');
        expect(await inspectClaudeEligibility(freePage, CLAUDE_PRO, { capabilities: ['chat'] })).toMatchObject({ eligible: true });

        // Already Pro: blocked for Pro, allowed for Max 5x
        expect(await inspectClaudeEligibility(freePage, CLAUDE_PRO, { capabilities: ['chat', 'claude_pro'] }))
            .toMatchObject({ eligible: false, code: 'already_subscribed' });
        expect(await inspectClaudeEligibility(freePage, CLAUDE_MAX_5X, { capabilities: ['chat', 'claude_pro'] }))
            .toMatchObject({ eligible: true });

        // Team org: blocked
        expect(await inspectClaudeEligibility(freePage, CLAUDE_PRO, { capabilities: ['chat', 'raven'] }))
            .toMatchObject({ eligible: false, code: 'team_account' });

        // Cloudflare challenge: blocked without bypass
        const cfPage = makePage('https://claude.ai/upgrade', 'Performing security verification - Just a moment');
        expect(await inspectClaudeEligibility(cfPage, CLAUDE_PRO, {})).toMatchObject({ eligible: false, code: 'captcha_required' });

        // Existing App Store managed subscription: blocked cleanly with clear reason
        const applePage = makePage('https://claude.ai/upgrade/max', 'You have an existing subscription through the App Store, please manage it in the app.');
        expect(await inspectClaudeEligibility(applePage, CLAUDE_MAX_5X, {})).toMatchObject({ eligible: false, code: 'store_managed_subscription' });
    });

    it('detects Stripe success redirect URLs for both ChatGPT and Claude accurately', () => {
        expect(isStripeRedirectSuccessUrl('https://checkout.stripe.com/c/pay/cs_123?redirect_status=succeeded', 'claude')).toBe(true);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/new', 'claude')).toBe(true);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/settings/billing', 'claude')).toBe(true);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/upgrade?success=true', 'claude')).toBe(true);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/upgrade?canceled=true', 'claude')).toBe(false);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/upgrade', 'claude')).toBe(false);
        expect(isStripeRedirectSuccessUrl('https://claude.ai/login', 'claude')).toBe(false);
        expect(isStripeRedirectSuccessUrl('https://checkout.stripe.com/c/pay/cs_123', 'claude')).toBe(false);
        expect(isStripeRedirectSuccessUrl('https://chatgpt.com/?refresh_account=true', 'chatgpt')).toBe(true);
        expect(isStripeRedirectSuccessUrl('https://chatgpt.com/checkout/openai_llc/cs_123', 'chatgpt')).toBe(false);
    });

    it('cancels Claude auto-renewal in-browser and verifies cancelled state safely', async () => {
        expect(CLAUDE_CANCELLED_STATE_RE.test('Your subscription will end on Jan 27, 2027')).toBe(true);
        expect(CLAUDE_CANCELLED_STATE_RE.test('Active monthly billing')).toBe(false);

        let bodyText = 'Claude Pro $20/month Active';
        let step = 0;
        const makeBtn = (onClick) => ({
            count: async () => 1,
            isVisible: async () => true,
            click: async () => { onClick(); },
            first() { return this; },
            last() { return this; }
        });

        const page = {
            url: () => 'https://claude.ai/settings/billing',
            mainFrame: () => ({ url: () => 'https://claude.ai/settings/billing' }),
            frames: () => [{ url: () => 'https://claude.ai/settings/billing' }],
            goto: async () => {},
            waitForTimeout: async () => {},
            textContent: async () => bodyText,
            getByRole: (role, opts = {}) => {
                if (role === 'button' && /Cancel/i.test(String(opts.name))) {
                    return makeBtn(() => {
                        step += 1;
                        if (step >= 2) bodyText = 'Your plan will end on Jan 27, 2027. Won’t renew.';
                    });
                }
                return { count: async () => 0, isVisible: async () => false, first() { return this; }, last() { return this; } };
            }
        };

        expect(await isClaudeRenewalAlreadyCancelled(page)).toBe(false);
        expect(await cancelClaudeRenewalInBrowser(page, { log: () => {} })).toEqual({ ok: true });
        expect(await isClaudeRenewalAlreadyCancelled(page)).toBe(true);
    });
});

describe('Claude CDK admission and outcome evaluation in server.js', () => {
    const validKey = 'sk-ant-sid01-abcdefghijklmnopqrstuvwxyz0123456789';
    const makeRes = () => ({ code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

    beforeEach(() => {
        updater.gate = false;
        activeForegroundJobs.clear();
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(store, 'ensureReady').mockResolvedValue();
        vi.spyOn(store, 'getMaintenanceModeState').mockResolvedValue({ enabled: false });
        vi.spyOn(store, 'getMaxConcurrentActivations').mockResolvedValue(2);
        vi.spyOn(store, 'verifyCdkDetails').mockResolvedValue({ type: '自助', plan_type: CLAUDE_MAX_5X });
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

    it('rejects non-Claude credentials and unsupported regions with 400', async () => {
        const res1 = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-CLD-1', session: '{"accessToken":"gpt"}' }, headers: {}, socket: {}, path: '/api/run-process' }, res1);
        expect(res1.code).toBe(400);

        const res2 = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-CLD-1', session: validKey, region: 'TR' }, headers: {}, socket: {}, path: '/api/run-process' }, res2);
        expect(res2.code).toBe(400);
        expect(store.createActivationTask).not.toHaveBeenCalled();
    });

    it('accepts valid Claude sessionKey and creates platform=claude task without calling GPT API', async () => {
        const submit = vi.spyOn(api, 'submitPay');
        const res = makeRes();
        await handleActivationRequest({ body: { cdk: 'GW-CLD-1', session: validKey, region: 'US' }, headers: {}, socket: {}, path: '/api/run-process' }, res);
        expect(store.createActivationTask).toHaveBeenCalledWith(expect.objectContaining({
            platform: 'claude',
            cdkCode: 'GW-CLD-1',
            tokenPreview: 'Claude Cookies (1)'
        }));
        expect(submit).not.toHaveBeenCalled();
    });

    it('evaluates Claude run outcomes and CDK rollback rules accurately', () => {
        const ok = evaluateClaudeRunOutcome({
            output: 'STRIPE_PAYMENT_SUBMITTED\nPAYMENT_SUCCESS\nAUTO_RENEWAL_CANCELLED\n',
            analysis: { status: 'success', message: '激活成功' }
        });
        expect(ok).toMatchObject({ finalStatus: 'success', shouldRollbackCdk: false, renewalCancelFailedDetail: null });
        expect(ok.finalMessage).toContain('已关闭自动续费');

        const preSubmitCf = evaluateClaudeRunOutcome({
            output: 'Claude 触发人机验证（Cloudflare）\n',
            analysis: { status: 'manual', message: '触发人机验证' }
        });
        expect(preSubmitCf).toMatchObject({ finalStatus: 'failed', shouldRollbackCdk: true, paymentSubmitted: false });

        const postSubmitTimeout = evaluateClaudeRunOutcome({
            output: 'STRIPE_PAYMENT_SUBMITTED\n支付结果等待超时 (manual_intervention)\n',
            analysis: { status: 'manual', message: '支付结果未确认' }
        });
        expect(postSubmitTimeout).toMatchObject({ finalStatus: 'manual', shouldRollbackCdk: false, paymentSubmitted: true });
    });
});

describe('Claude embedded Stripe checkout payment fixes (regression guards)', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('never clicks top-left (12, 12) in focusOpenAiBillingSection or dismissAddressAutocomplete', async () => {
        const bodyClick = vi.fn();
        const mouseClick = vi.fn();
        const escapePress = vi.fn().mockResolvedValue();
        const headingClick = vi.fn().mockResolvedValue();

        const page = {
            locator: (sel) => {
                if (sel === 'body') return { click: bodyClick };
                return { first: () => ({ count: async () => 0, isVisible: async () => false }) };
            },
            mouse: { click: mouseClick },
            keyboard: { press: escapePress },
            waitForTimeout: async () => {},
            evaluate: async () => true, // simulate visible autocomplete popup
            getByText: (re) => {
                if (/Billing address|Billing information/i.test(String(re))) {
                    return {
                        first: () => ({
                            count: async () => 1,
                            isVisible: async () => true,
                            scrollIntoViewIfNeeded: async () => {},
                            click: headingClick
                        })
                    };
                }
                return { first: () => ({ isVisible: async () => false }) };
            }
        };

        await focusOpenAiBillingSection(page);
        await dismissAddressAutocomplete(page);

        expect(bodyClick).not.toHaveBeenCalled();
        expect(mouseClick).not.toHaveBeenCalled();
        expect(escapePress).toHaveBeenCalledWith('Escape');
        expect(headingClick).toHaveBeenCalled();
    });

    it('fills Claude billing address inside Stripe Address Element iframe', async () => {
        const values = {
            '#billingAddress-countryInput': 'US',
            '#billingAddress-nameInput': '',
            '#billingAddress-addressLine1Input': '',
            '#billingAddress-localityInput': '',
            '#billingAddress-administrativeAreaInput': '',
            '#billingAddress-postalCodeInput': ''
        };
        const tags = {
            '#billingAddress-countryInput': 'select',
            '#billingAddress-administrativeAreaInput': 'select'
        };
        const keyPresses = [];

        const makeControl = (key) => ({
            count: async () => (key in values ? 1 : 0),
            isVisible: async () => key in values,
            scrollIntoViewIfNeeded: async () => {},
            click: async () => {},
            evaluate: async (fn) => fn({ tagName: (tags[key] || 'input').toUpperCase() }),
            inputValue: async () => values[key],
            fill: async (v) => { values[key] = v; },
            selectOption: async (opt) => {
                const picked = opt.value || opt.label;
                if (key === '#billingAddress-administrativeAreaInput' && picked === 'Alaska') {
                    values[key] = 'AK';
                    return;
                }
                if (picked === 'AK' || picked === 'US') {
                    values[key] = picked;
                    return;
                }
                throw new Error('no option');
            },
            first() { return this; }
        });

        const mainFrame = { url: () => 'https://claude.ai/upgrade/pro?interval=monthly' };
        const addressFrame = {
            url: () => 'https://js.stripe.com/v3/elements-inner-accessory-target.html',
            page: () => ({ keyboard: { press: async (k) => keyPresses.push(k) } }),
            waitForTimeout: async () => {},
            locator: (sel) => {
                const keys = sel.split(',').map((s) => s.trim());
                const matched = keys.find((k) => k in values);
                return matched ? makeControl(matched) : makeControl('__missing__');
            }
        };

        const page = {
            mainFrame: () => mainFrame,
            frames: () => [mainFrame, addressFrame]
        };

        const res = await fillBillingAddress(page, {
            country: 'US',
            line1: '527 Washington St',
            city: 'Anchorage',
            state: 'Alaska',
            postal_code: '99501'
        }, 'Jordan Miller');

        expect(res).toEqual({
            ok: true,
            inFrame: true,
            filled: { name: true, country: true, line1: true, city: true, state: true, postal: true }
        });
        expect(values['#billingAddress-nameInput']).toBe('Jordan Miller');
        expect(values['#billingAddress-addressLine1Input']).toBe('527 Washington St');
        expect(values['#billingAddress-localityInput']).toBe('Anchorage');
        expect(values['#billingAddress-administrativeAreaInput']).toBe('AK');
        expect(values['#billingAddress-postalCodeInput']).toBe('99501');
        expect(keyPresses).toContain('Escape');
        expect(keyPresses).toContain('Tab');
    });

    it('unchecks #payment-savePaymentInput inside Stripe payment iframe', async () => {
        let savedChecked = true;
        const mainFrame = { url: () => 'https://claude.ai/upgrade/pro' };
        const paymentFrame = {
            url: () => 'https://js.stripe.com/v3/elements-inner-payment.html',
            locator: (sel) => ({
                first: () => ({
                    count: async () => (sel.includes('payment-savePaymentInput') ? 1 : 0),
                    isVisible: async () => true,
                    isChecked: async () => savedChecked,
                    uncheck: async () => { savedChecked = false; },
                    click: async () => { savedChecked = false; }
                })
            })
        };
        const page = {
            mainFrame: () => mainFrame,
            frames: () => [mainFrame, paymentFrame],
            evaluateHandle: async () => null,
            waitForTimeout: async () => {}
        };

        const ok = await uncheckSavePaymentDetails(page, 500);
        expect(ok).toBe(true);
        expect(savedChecked).toBe(false);
    });

    it('checks Claude Base UI role="checkbox" consent while skipping invoice/save checkboxes, then enables Subscribe click', async () => {
        const boxState = [
            { text: 'Use a different name on invoices (optional)', checked: false },
            { text: 'You agree that Anthropic will charge your card $20.00/month recurring until you cancel.', checked: false }
        ];
        let subscribeClicked = false;

        const makeRoleBox = (idx) => ({
            isVisible: async () => true,
            evaluate: async () => boxState[idx].text,
            getAttribute: async (attr) => (attr === 'aria-checked' ? String(boxState[idx].checked) : null),
            scrollIntoViewIfNeeded: async () => {},
            click: async () => { boxState[idx].checked = true; }
        });

        const subscribeBtn = {
            first() { return this; },
            isVisible: async () => true,
            isDisabled: async () => !boxState[1].checked,
            isEnabled: async () => boxState[1].checked,
            scrollIntoViewIfNeeded: async () => {},
            click: async () => { subscribeClicked = true; }
        };

        const emptyLocator = {
            count: async () => 0,
            isVisible: async () => false,
            first() { return this; },
            filter() { return this; },
            locator() { return this; },
            getByRole() { return this; }
        };

        const page = {
            mainFrame: () => ({}),
            frames: () => [],
            evaluateHandle: async () => null,
            evaluate: async () => false,
            keyboard: { press: async () => {} },
            waitForTimeout: async () => {},
            locator: (sel) => {
                if (sel === '[role="checkbox"]') {
                    return {
                        count: async () => boxState.length,
                        nth: (i) => makeRoleBox(i)
                    };
                }
                return emptyLocator;
            },
            getByRole: (role, opts = {}) => {
                if (role === 'button' && /Subscribe/i.test(String(opts.name))) {
                    return subscribeBtn;
                }
                return emptyLocator;
            },
            getByText: () => emptyLocator
        };

        // First call: clickCheckoutSubmitButton sees Subscribe disabled -> calls ensureCheckoutAgreementChecked -> enables & clicks Subscribe
        const clicked = await clickCheckoutSubmitButton(page, { maxWaitMs: 3000 });
        expect(clicked).toBe(true);
        expect(boxState[0].checked).toBe(false);
        expect(boxState[1].checked).toBe(true);
        expect(subscribeClicked).toBe(true);

        // Direct agreement call confirms idempotent true
        const agreeRes = await ensureCheckoutAgreementChecked(page, { waitMs: 500 });
        expect(agreeRes).toEqual({ found: true, checked: true, via: 'role-checkbox' });
    });
});
