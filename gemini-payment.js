'use strict';

/**
 * Gemini (Google Pay) 银行卡池直付 + 拒付换卡重试模块（Phase 3）
 *
 * 复用现有：
 * - card_assets（store.reserveCard / markCardInvalid / recordCardUsage / releaseCard）
 * - billing_records（store.createBillingRecord）
 * - tax_free_addresses（pickBillingAddressForRegion / markAddressBound）
 * - region-config.js（checkGeminiPriceCap 硬性扣款上限保护）
 *
 * 安全原则：
 * - 绝不自动扣用户账号原本已绑定的个人银行卡，必须切换到 Add credit or debit card 新卡表单
 * - 提交扣款前再次校验页面金额是否超出 checkGeminiPriceCap 上限
 * - 遇到 Google Re-auth / 2FA / 人机验证立即停止，绝不绕过
 */

const fs = require('fs');
const path = require('path');
const store = require('./mysql-store');
const { getRegionConfig, checkGeminiPriceCap } = require('./region-config');
const { pickBillingAddressForRegion, markAddressBound } = require('./tax-free-address');
const { generateRandomName, normalizeCardExpiry, normalizeCardNumber } = require('./stripe-payment');
const {
    GOOGLE_CHECKOUT_FRAME_RE,
    readFrameVisibleText,
    parseGoogleOnePriceText,
    detectGoogleReauthOrCaptcha,
    locateGooglePayCheckoutFrame
} = require('./gemini-checkout');

const MAX_CARD_ATTEMPTS = Number(process.env.PAYMENT_MAX_CARD_ATTEMPTS) || 3;

const GOOGLE_PAY_DECLINE_PATTERNS = [
    /card\s+was\s+declined/i,
    /transaction\s+(?:was\s+)?declined/i,
    /payment\s+(?:was\s+)?declined/i,
    /insufficient\s+funds/i,
    /try\s+a\s+different\s+payment\s+method/i,
    /correct\s+this\s+card\s+info/i,
    /card\s+number\s+is\s+(?:not\s+valid|invalid)/i,
    /OR-(?:CCSEH|CAC|HDT|IEH|PMR|RWE)-[0-9]+/i,
    /卡被拒|交易被拒绝|余额不足|更换.*付款方式|无效.*卡号/i
];

const GOOGLE_PAY_SUCCESS_PATTERNS = [
    /welcome\s+to\s+google\s+(?:one|ai)/i,
    /you['’]re\s+(?:now\s+)?subscribed/i,
    /subscription\s+(?:is\s+)?active/i,
    /payment\s+successful/i,
    /thank\s+you\s+for\s+subscribing/i,
    /订阅成功|欢迎使用\s*Google|已开通/i
];

function isGooglePayDeclined(text) {
    const raw = String(text || '');
    for (const re of GOOGLE_PAY_DECLINE_PATTERNS) {
        const m = raw.match(re);
        if (m) return m[0];
    }
    return null;
}

function isGooglePaySuccessText(text) {
    const raw = String(text || '');
    return GOOGLE_PAY_SUCCESS_PATTERNS.some((re) => re.test(raw));
}

async function saveGeminiScreenshot(page, prefix) {
    try {
        const dir = path.join(__dirname, 'debug_screenshots', 'gemini_payment');
        fs.mkdirSync(dir, { recursive: true });
        const filePath = path.join(dir, `${prefix}_${Date.now()}.png`);
        await page.screenshot({ path: filePath, fullPage: true });
        console.log(`📸 [Gemini/Pay] 截图已保存: ${filePath}`);
        return filePath;
    } catch (_) {
        return null;
    }
}

/**
 * 在单个 iframe 中定位卡号输入框（兼容 Google Play instrumentmanager 无 name/autocomplete 场景）
 */
async function findCardNumberInputInFrame(frame) {
    const isInstrumentManager = /payments\.google\.com\/.*instrumentmanager/i.test(frame.url() || '');
    if (isInstrumentManager) {
        // 等待加载遮罩结束、Save card 按钮可见后再返回，避免与加载动画竞争
        const saveVisible = await frame.getByRole('button', { name: /^Save card$|^Save$|^保存卡片$|^保存$/i }).first()
            .isVisible({ timeout: 250 }).catch(() => false);
        if (!saveVisible) return null;
    }

    const labelInput = frame.getByLabel(/Card number|卡号/i).first();
    if ((await labelInput.count()) > 0 && await labelInput.isVisible({ timeout: 250 }).catch(() => false)) {
        return labelInput;
    }

    const selectors = [
        'input[autocomplete="cc-number"]',
        'input[name="cardnumber"]',
        'input[name*="card" i][inputmode="numeric"]',
        'input[aria-label*="Card number" i]',
        'input[aria-label*="卡号" i]',
        'input[placeholder*="Card number" i]'
    ];
    for (const sel of selectors) {
        const el = frame.locator(sel).first();
        if ((await el.count()) > 0 && await el.isVisible({ timeout: 250 }).catch(() => false)) {
            return el;
        }
    }

    // Google Payments instrumentmanager（payments.google.com/gp/w/u/0/instrumentmanager）
    // 的卡号输入框常为无 name / autocomplete="off" 的第 1 个可见文本输入框，紧邻 "Card number" / "Expire Date"
    if (isInstrumentManager) {
        const visibleInputs = frame.locator('input[type="text"], input[type="tel"], input:not([type])');
        const count = await visibleInputs.count();
        const visible = [];
        for (let i = 0; i < Math.min(count, 10); i += 1) {
            const item = visibleInputs.nth(i);
            if (await item.isVisible({ timeout: 200 }).catch(() => false)) {
                visible.push(item);
            }
        }
        if (visible.length >= 3) {
            const text = await readFrameVisibleText(frame, 1000);
            if (/Card number|Expire Date|Add credit or debit card|卡号|有效期|添加信用卡/i.test(text)) {
                return visible[0];
            }
        }
    }

    return null;
}

async function scanAllCheckoutFramesForCardInput(page, preferredFrame = null) {
    if (preferredFrame) {
        const direct = await findCardNumberInputInFrame(preferredFrame);
        if (direct) return { frame: preferredFrame, cardInput: direct };
    }
    for (const f of page.frames()) {
        if (!GOOGLE_CHECKOUT_FRAME_RE.test(f.url() || '')) continue;
        const found = await findCardNumberInputInFrame(f);
        if (found) return { frame: f, cardInput: found };
    }
    return null;
}

/**
 * 在 Google Play / Google Pay 结算 iframe 内确保进入「添加新卡」表单，绝不误用用户原账号已保存卡片
 */
async function ensureGooglePayNewCardForm(page, payFrame) {
    const immediate = await scanAllCheckoutFramesForCardInput(page, payFrame);
    if (immediate) {
        return { ok: true, frame: immediate.frame, cardInput: immediate.cardInput };
    }

    // Step 1: 如果在结算汇总页，先点击「更改付款方式」按钮（aria-label="Change payment method"）
    const switchers = [
        payFrame.locator('button[aria-label*="Change payment method" i], button[aria-label*="更改付款方式" i]').first(),
        payFrame.getByRole('button', { name: /^Add card$|Add credit or debit card|添加信用卡|添加银行卡/i }).first(),
        payFrame.locator('button, [role="button"]').filter({ hasText: /navigate_next|Visa|Mastercard|Payment method|付款方式|Change/i }).first()
    ];

    for (const btn of switchers) {
        if ((await btn.count()) === 0) continue;
        if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) continue;
        await btn.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(1500);

        const afterSwitch = await scanAllCheckoutFramesForCardInput(page, payFrame);
        if (afterSwitch) {
            return { ok: true, frame: afterSwitch.frame, cardInput: afterSwitch.cardInput };
        }

        // Step 2: 在支付方式列表点击 "Add card" / "Add credit or debit card"
        for (const f of page.frames()) {
            if (!GOOGLE_CHECKOUT_FRAME_RE.test(f.url() || '')) continue;
            const addCardBtn = f.getByRole('button', { name: /^Add card$|Add credit or debit card|添加信用卡或借记卡|添加信用卡|添加银行卡/i }).first();
            const addCardText = f.getByText(/^Add card$|Add credit or debit card|添加信用卡或借记卡/i).first();
            const target = (await addCardBtn.count()) > 0 && await addCardBtn.isVisible({ timeout: 800 }).catch(() => false)
                ? addCardBtn
                : ((await addCardText.count()) > 0 && await addCardText.isVisible({ timeout: 600 }).catch(() => false) ? addCardText : null);
            if (!target) continue;

            console.log('[Gemini/Pay] 点击 Add card 打开新卡填写表单...');
            await target.click({ timeout: 4000 }).catch(() => {});

            // 等待 nested iframe (payments.google.com/.../instrumentmanager) 渲染就绪（最多 10 秒）
            const waitDeadline = Date.now() + 10000;
            while (Date.now() < waitDeadline) {
                const blocked = await detectGoogleReauthOrCaptcha(page);
                if (blocked.blocked) {
                    return { ok: false, blocked: true, error: blocked.reason };
                }
                const found = await scanAllCheckoutFramesForCardInput(page);
                if (found) {
                    return { ok: true, frame: found.frame, cardInput: found.cardInput };
                }
                await page.waitForTimeout(500);
            }
        }
    }

    return { ok: false, error: '未能打开 Google Pay / Play 新卡填写表单（禁止误扣用户原有卡片）' };
}

/**
 * 填写 Google Pay 新卡表单（卡号 / 有效期 / CVC / 可选账单地址与持卡人）
 */
async function fillGooglePayCardForm(page, frame, cardInput, cardInfo, address, holderName) {
    const number = normalizeCardNumber(cardInfo.number);
    const expiry = normalizeCardExpiry(cardInfo.expiry);
    const cvc = String(cardInfo.cvc || '').trim();

    await cardInput.click({ timeout: 3000 });
    await cardInput.fill('');
    await cardInput.type(number, { delay: 35 });
    console.log('  [Gemini/Pay] ✅ 已填写卡号');

    const getVisibleTextInputs = async () => {
        const all = frame.locator('input[type="text"], input[type="tel"], input:not([type])');
        const count = await all.count();
        const visible = [];
        for (let i = 0; i < Math.min(count, 10); i += 1) {
            const el = all.nth(i);
            if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
                visible.push(el);
            }
        }
        return visible;
    };

    const fillLocator = async (el, value, label) => {
        await el.click({ timeout: 2000 }).catch(() => {});
        await el.fill('');
        await el.type(String(value), { delay: 30 });
        console.log(`  [Gemini/Pay] ✅ 已填写 ${label}`);
        return true;
    };

    const fillFirst = async (selectors, value, label, labelRe = null, fallbackIndex = -1) => {
        if (!value) return false;
        if (labelRe) {
            const byLabel = frame.getByLabel(labelRe).first();
            if ((await byLabel.count()) > 0 && await byLabel.isVisible({ timeout: 250 }).catch(() => false)) {
                return fillLocator(byLabel, value, label);
            }
        }
        for (const sel of selectors) {
            const el = frame.locator(sel).first();
            if ((await el.count()) === 0) continue;
            if (!(await el.isVisible({ timeout: 250 }).catch(() => false))) continue;
            return fillLocator(el, value, label);
        }
        if (fallbackIndex >= 0) {
            const visibleInputs = await getVisibleTextInputs();
            if (visibleInputs.length > fallbackIndex) {
                return fillLocator(visibleInputs[fallbackIndex], value, label);
            }
        }
        return false;
    };

    const expFilled = await fillFirst([
        'input[aria-label*="Expiration date" i]',
        'input[autocomplete="cc-exp"]',
        'input[name*="exp" i]',
        'input[aria-label*="MM/YY" i]',
        'input[aria-label*="Expiry" i]',
        'input[aria-label*="有效期" i]',
        'input[placeholder*="MM/YY" i]'
    ], expiry, '有效期', /Expiration date|Expire Date|Expiry|MM\/YY|有效期/i, 1);
    if (!expFilled) {
        return { ok: false, error: '未找到 Google Pay 卡片有效期输入框' };
    }

    const cvcFilled = await fillFirst([
        'input[autocomplete="cc-csc"]',
        'input[name*="cvc" i]',
        'input[name*="cvv" i]',
        'input[aria-label*="CVV" i]',
        'input[aria-label*="CVC" i]',
        'input[aria-label*="Security code" i]',
        'input[aria-label*="安全码" i]'
    ], cvc, '安全码', /CVV|CVC|Security code|安全码/i, 2);
    if (!cvcFilled) {
        return { ok: false, error: '未找到 Google Pay 卡片安全码输入框' };
    }

    await fillFirst([
        'input[autocomplete="cc-name"]',
        'input[name*="holder" i]',
        'input[aria-label*="Cardholder name" i]',
        'input[aria-label*="持卡人" i]'
    ], holderName, '持卡人姓名', /Cardholder name|持卡人/i);

    if (address) {
        await fillFirst([
            'input[autocomplete="billing postal-code"]',
            'input[autocomplete="postal-code"]',
            'input[name*="zip" i]',
            'input[name*="postal" i]',
            'input[aria-label*="ZIP" i]',
            'input[aria-label*="Postal" i]',
            'input[aria-label*="邮编" i]'
        ], address.postal_code, '邮编', /ZIP|Postal code|邮编/i);

        await fillFirst([
            'input[autocomplete="billing address-line1"]',
            'input[autocomplete="address-line1"]',
            'input[name*="addressLine1" i]',
            'input[aria-label*="Street address" i]',
            'input[aria-label*="Address line 1" i]'
        ], address.line1, '街道地址', /Street address|Address line 1|街道地址/i);

        await fillFirst([
            'input[autocomplete="billing address-level2"]',
            'input[autocomplete="address-level2"]',
            'input[name*="city" i]',
            'input[name*="locality" i]',
            'input[aria-label*="City" i]'
        ], address.city, '城市', /^City$|城市/i);
    }

    return { ok: true };
}

/**
 * 点击保存卡片（instrumentmanager 两步流）并回到结算确认页点击 Subscribe 提交扣款
 */
async function submitGooglePayCheckout(page, frame, planType) {
    // 若当前在 instrumentmanager 添加新卡表单内，先点击 "Save card" 保存新卡返回 Google Play 结算确认页
    const saveBtn = frame.getByRole('button', { name: /^Save card$|^Save$|^保存卡片$|^保存$/i }).first();
    if ((await saveBtn.count()) > 0 && await saveBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
        console.log('[Gemini/Pay] 点击 Save card 保存新卡并返回订阅确认页...');
        await saveBtn.click({ timeout: 5000 });
        await page.waitForTimeout(3000);
    }

    const blocked = await detectGoogleReauthOrCaptcha(page);
    if (blocked.blocked) {
        return { ok: false, blocked: true, error: blocked.reason };
    }

    // 扫描所有 Google Play / Pay 结算 frame，找到带可见 Subscribe 按钮的确认页
    let activeFrame = null;
    let subscribeBtn = null;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
        const reauth = await detectGoogleReauthOrCaptcha(page);
        if (reauth.blocked) {
            return { ok: false, blocked: true, error: reauth.reason };
        }
        for (const f of page.frames()) {
            if (!GOOGLE_CHECKOUT_FRAME_RE.test(f.url() || '')) continue;
            const text = await readFrameVisibleText(f, 800);
            const declined = isGooglePayDeclined(text);
            if (declined) {
                return { ok: false, declined: true, error: `保存新卡被拒: ${declined}` };
            }
            const btn = f.getByRole('button', {
                name: /^Subscribe$|^Buy$|^Confirm$|^Pay now$|^订阅$|^购买$|^确认订阅$/i
            }).first();
            if ((await btn.count()) > 0 && await btn.isVisible({ timeout: 300 }).catch(() => false)) {
                activeFrame = f;
                subscribeBtn = btn;
                break;
            }
        }
        if (subscribeBtn) break;
        await page.waitForTimeout(500);
    }

    if (!subscribeBtn || !activeFrame) {
        return { ok: false, error: '保存新卡后未回到 Google Play / Pay 最终确认订阅按钮（Subscribe）' };
    }

    // 最终点击 Subscribe 前二次核验金额上限
    const frameText = await readFrameVisibleText(activeFrame, 1500);
    const finalPrice = parseGoogleOnePriceText(frameText);
    if (finalPrice) {
        const cap = checkGeminiPriceCap(planType, finalPrice.currency, finalPrice.amount);
        if (!cap.ok) {
            return { ok: false, error: `提交前金额风控拦截: ${cap.reason}` };
        }
        console.log(`[Gemini/Pay] 提交前确认应付: ${finalPrice.currency} ${finalPrice.amount}（上限 ${cap.cap}）`);
    }

    console.log('[Gemini/Pay] Step 9: 点击 Subscribe 提交扣款...');
    console.log('GEMINI_PAYMENT_SUBMITTED');
    await subscribeBtn.click({ timeout: 5000 });
    return { ok: true, frame: activeFrame, finalPrice };
}

/**
 * 等待 Google Pay 扣款结果（最多 45s）
 */
async function waitForGeminiPaymentResult(page, timeoutMs = 45000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const blocked = await detectGoogleReauthOrCaptcha(page);
        if (blocked.blocked) {
            return { status: 'reauth', error: blocked.reason };
        }

        const mainText = String(await page.textContent('body', { timeout: 1500 }).catch(() => '') || '');
        if (isGooglePaySuccessText(mainText)) {
            return { status: 'success' };
        }
        const mainDecline = isGooglePayDeclined(mainText);
        if (mainDecline) {
            return { status: 'declined', error: mainDecline };
        }

        for (const f of page.frames()) {
            if (!GOOGLE_CHECKOUT_FRAME_RE.test(f.url() || '')) continue;
            const text = await readFrameVisibleText(f, 1000);
            if (isGooglePaySuccessText(text)) {
                return { status: 'success' };
            }
            const decline = isGooglePayDeclined(text);
            if (decline) {
                return { status: 'declined', error: decline };
            }
        }

        await page.waitForTimeout(800);
    }

    return { status: 'timeout', error: '等待 Google Pay 扣款结果超时，请人工核对截图与账单' };
}

/**
 * 执行 Gemini 卡池支付（拒付时自动换卡，最多 MAX_CARD_ATTEMPTS 张）
 */
async function executeGeminiPaymentWithRetry(page, { planType, region = 'PH', cdkCode = null, email = null, detectedPrice = null }) {
    const regionConfig = getRegionConfig(region);
    if (!regionConfig) {
        return { success: false, error: `不支持的 Gemini 支付地区: ${region}` };
    }

    const lastUsedIdRaw = await store.getAppConfigValue('last_used_address_id', null).catch(() => null);
    let address = null;
    try {
        address = await pickBillingAddressForRegion(region, lastUsedIdRaw ? Number(lastUsedIdRaw) : null);
    } catch (err) {
        console.warn(`[Gemini/Pay] 地区 ${region} 地址池未命中，将仅填基础邮编/卡片字段: ${err.message}`);
    }

    const screenshots = [];
    const triedCards = [];
    let lastError = '所有尝试均失败';

    console.log(`[Gemini/Pay] 开始 Google Pay 卡池支付（地区: ${region}, 最多尝试 ${MAX_CARD_ATTEMPTS} 张卡）...`);

    for (let attempt = 1; attempt <= MAX_CARD_ATTEMPTS; attempt += 1) {
        const card = await store.reserveCard(cdkCode || `gemini_${Date.now()}`);
        if (!card) {
            const msg = triedCards.length > 0
                ? `已尝试 ${triedCards.length} 张卡，卡池暂无更多可用卡片`
                : '卡池暂无可用银行卡 (card_pool_exhausted)';
            return { success: false, error: msg, screenshots };
        }

        const last4 = String(card.card_number || '').slice(-4);
        triedCards.push(last4);
        console.log(`[Gemini/Pay] 已预留卡片 #${attempt}: ...${last4}`);

        const holderName = (card.payment_holder_name && card.payment_holder_name.trim())
            || (card.card_holder && card.card_holder.trim())
            || generateRandomName();

        let submittedThisAttempt = false;
        try {
            const payLocate = await locateGooglePayCheckoutFrame(page, 15000);
            if (!payLocate.ready) {
                await store.releaseCard(card.id).catch(() => {});
                return { success: false, error: payLocate.reason || 'Google Pay 结算弹窗丢失', screenshots };
            }

            const newCard = await ensureGooglePayNewCardForm(page, payLocate.frame);
            if (!newCard.ok) {
                const shot = await saveGeminiScreenshot(page, 'gemini_newcard_missing');
                if (shot) screenshots.push(shot);
                await store.releaseCard(card.id).catch(() => {});
                return { success: false, error: newCard.error, screenshots };
            }

            const fillRes = await fillGooglePayCardForm(page, newCard.frame, newCard.cardInput, {
                number: card.card_number,
                expiry: card.card_expiry,
                cvc: card.card_cvc
            }, address, holderName);
            if (!fillRes.ok) {
                const shot = await saveGeminiScreenshot(page, 'gemini_card_fill_failed');
                if (shot) screenshots.push(shot);
                await store.releaseCard(card.id).catch(() => {});
                return { success: false, error: fillRes.error, screenshots };
            }

            const submitRes = await submitGooglePayCheckout(page, newCard.frame, planType);
            if (!submitRes.ok) {
                const shot = await saveGeminiScreenshot(page, 'gemini_submit_blocked');
                if (shot) screenshots.push(shot);
                if (submitRes.declined) {
                    lastError = `卡片 ...${last4} 保存/核验被拒: ${submitRes.error}`;
                    await store.markCardExhausted(card.id).catch(() => {});
                    await store.createBillingRecord({
                        card_number: card.card_number,
                        card_last4: last4,
                        plan_type: planType,
                        currency: regionConfig.currency,
                        amount: detectedPrice?.amount || 0,
                        cdk_code: cdkCode,
                        email,
                        status: 'failed',
                        error_code: 'google_pay_declined',
                        error_message: submitRes.error
                    }).catch(() => {});
                    console.warn(`[Gemini/Pay] ${lastError}，换下一张卡 (${attempt}/${MAX_CARD_ATTEMPTS})`);
                    continue;
                }
                await store.releaseCard(card.id).catch(() => {});
                return { success: false, error: submitRes.error, reauthRequired: Boolean(submitRes.blocked), screenshots };
            }
            submittedThisAttempt = true;

            const outcome = await waitForGeminiPaymentResult(page, 45000);
            if (outcome.status === 'success') {
                const shot = await saveGeminiScreenshot(page, 'gemini_payment_success');
                if (shot) screenshots.push(shot);

                const billed = submitRes.finalPrice || detectedPrice || {
                    currency: regionConfig.currency,
                    amount: 0
                };
                try {
                    await store.createBillingRecord({
                        card_number: card.card_number,
                        card_last4: last4,
                        plan_type: planType,
                        currency: billed.currency || regionConfig.currency,
                        amount: billed.amount || 0,
                        cdk_code: cdkCode,
                        email,
                        status: 'success'
                    });
                    await store.recordCardUsage(card.id);
                    if (address?.id && !address.generated) {
                        await markAddressBound(address.id, card.id).catch(() => {});
                    }
                } catch (recErr) {
                    console.warn(`[Gemini/Pay] 记账记录写入异常（已扣款成功）: ${recErr.message}`);
                } finally {
                    await store.releaseCard(card.id).catch(() => {});
                }

                return {
                    success: true,
                    cardLast4: last4,
                    billedAmount: billed.amount,
                    billedCurrency: billed.currency,
                    screenshots
                };
            }

            const failShot = await saveGeminiScreenshot(page, `gemini_${outcome.status}`);
            if (failShot) screenshots.push(failShot);

            if (outcome.status === 'declined') {
                lastError = `卡片 ...${last4} 被拒: ${outcome.error}`;
                await store.markCardExhausted(card.id).catch(() => {});
                await store.createBillingRecord({
                    card_number: card.card_number,
                    card_last4: last4,
                    plan_type: planType,
                    currency: regionConfig.currency,
                    amount: detectedPrice?.amount || 0,
                    cdk_code: cdkCode,
                    email,
                    status: 'failed',
                    error_code: 'google_pay_declined',
                    error_message: outcome.error
                }).catch(() => {});
                console.warn(`[Gemini/Pay] ${lastError}，换下一张卡 (${attempt}/${MAX_CARD_ATTEMPTS})`);
                continue;
            }

            await store.releaseCard(card.id).catch(() => {});
            return {
                success: false,
                error: outcome.error,
                manualIntervention: outcome.status === 'timeout',
                reauthRequired: outcome.status === 'reauth',
                screenshots
            };
        } catch (err) {
            await store.releaseCard(card.id).catch(() => {});
            lastError = err.message;
            return { success: false, error: lastError, manualIntervention: submittedThisAttempt, screenshots };
        }
    }

    return {
        success: false,
        error: `连续 ${triedCards.length} 张卡支付被拒 (${lastError})`,
        manualIntervention: false,
        screenshots
    };
}

module.exports = {
    isGooglePayDeclined,
    isGooglePaySuccessText,
    ensureGooglePayNewCardForm,
    executeGeminiPaymentWithRetry
};
