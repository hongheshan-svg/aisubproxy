'use strict';

/**
 * Gemini (Google One / Google Pay) 资格预检、价格上限保护与结算弹窗模块（Phase 2）
 *
 * 职责：
 * 1. 前置资格预检：检测是否已订阅、是否属于他人家庭组、是否被二次验密/人机验证阻断
 * 2. 解析页面真实币种与金额（支持 PHP / IDR / USD，兼容印尼千分位小数点如 Rp 309.000）
 * 3. 执行硬性金额上限校验（checkGeminiPriceCap），防止账号原付款资料为高价区导致误扣
 * 4. 定位目标套餐（Google AI Pro / Google AI Ultra），唤起 Google Pay 结算弹窗并等待新卡入口就绪
 * 5. 遇二次验密/2FA/人机验证时立即停止并返回明确原因，绝不尝试绕过
 */

const { checkGeminiPriceCap } = require('./region-config');
const { resolveGeminiPlan } = require('./plan-config');
const { GOOGLE_ONE_ORIGIN, isGoogleLoginUrl, isGoogleReauthUrl } = require('./gemini-session-auth');

const GOOGLE_CHECKOUT_FRAME_RE = /tokenized\.play\.google\.com|play\.google\.com\/.*(?:eacquire|checkout|store\/payment)|payments\.google\.com|pay\.google\.com/i;
const GEMINI_CTA_RE = /Get\s+Google\s+AI(?:\s+(?:Pro|Ultra))?|Get\s+offer|Get\s+started|Get\s+discount|Upgrade|Subscribe|Continue|升级|订阅|立即开通|获取|选择/i;

async function readFrameVisibleText(frame, timeout = 1500) {
    const inner = await frame.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    if (inner && inner.trim()) return inner;
    return String(await frame.textContent('body', { timeout }).catch(() => '') || '');
}

/**
 * 解析 Google One 页面价格文本，返回 { currency, amount, raw }
 * 支持格式示例：
 * - "₱1,100.00/month", "PHP 1,100", "PHP 11,900.00"
 * - "Rp 309.000", "Rp 2.749.000/bulan", "IDR 309,000"
 * - "$19.99/mo", "US$199.99", "USD 19.99"
 */
function parseGoogleOnePriceText(text) {
    const raw = String(text || '').replace(/\u00a0/g, ' ').trim();
    if (!raw) return null;

    const parseAmount = (numStr, currency) => {
        let cleaned = String(numStr || '').trim();
        if (!cleaned) return NaN;
        if (currency === 'IDR') {
            // 印尼盾常见千分位点号（Rp 309.000 / Rp 2.749.000）或逗号（IDR 2,749,000）
            if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(cleaned)) {
                cleaned = cleaned.replace(/\./g, '').replace(',', '.');
            } else {
                cleaned = cleaned.replace(/,/g, '');
            }
        } else {
            cleaned = cleaned.replace(/,/g, '');
        }
        return Number(cleaned);
    };

    const patterns = [
        { currency: 'PHP', re: /(?:PHP|₱)\s*([\d,.]+)/i },
        { currency: 'PHP', re: /([\d,.]+)\s*(?:PHP|₱)/i },
        { currency: 'IDR', re: /(?:IDR|Rp\.?)\s*([\d,.]+)/i },
        { currency: 'IDR', re: /([\d,.]+)\s*(?:IDR|Rp\.?)/i },
        { currency: 'USD', re: /(?:US\$|USD|\$)\s*([\d,.]+)/i },
        { currency: 'USD', re: /([\d,.]+)\s*USD/i },
        { currency: 'SGD', re: /(?:S\$|SGD)\s*([\d,.]+)/i },
        { currency: 'MYR', re: /(?:RM|MYR)\s*([\d,.]+)/i },
        { currency: 'TRY', re: /(?:TRY|₺)\s*([\d,.]+)/i },
        { currency: 'INR', re: /(?:INR|₹)\s*([\d,.]+)/i }
    ];

    for (const { currency, re } of patterns) {
        const match = raw.match(re);
        if (!match) continue;
        const amount = parseAmount(match[1], currency);
        if (Number.isFinite(amount) && amount > 0) {
            return { currency, amount, raw: match[0] };
        }
    }

    return null;
}

/**
 * 检测页面是否出现 Google 二次验密 / 2FA / 人机验证（绝不绕过，立即中止并提示）
 */
async function detectGoogleReauthOrCaptcha(page) {
    const url = page.url();
    if (isGoogleReauthUrl(url)) {
        return {
            blocked: true,
            code: 'reauth_required',
            reason: 'Google 要求重新验证身份或登录，请先在本地浏览器打开 pay.google.com 确认身份后重新导出 Cookies 再试'
        };
    }

    const frames = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
    for (const frame of frames) {
        const frameUrl = String(frame.url() || '').toLowerCase();
        if (frameUrl.includes('google.com/recaptcha') || frameUrl.includes('accounts.google.com/v3/signin/challenge')) {
            const isCaptcha = frameUrl.includes('recaptcha');
            return {
                blocked: true,
                code: isCaptcha ? 'captcha_required' : 'reauth_required',
                reason: isCaptcha
                    ? 'Google 触发人机验证，自动化不绕过验证；请更换干净住宅代理或在本地完成验证后重试'
                    : 'Google 触发二次身份验证（密码/2FA），请先在本地浏览器完成身份确认后重新导出 Cookies'
            };
        }
    }

    const bodyText = String(await page.textContent('body', { timeout: 2500 }).catch(() => '') || '');
    if (/verify it['’]s you|confirm your password|enter your password|2-step verification|验证您的身份|确认您的密码|两步验证/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'reauth_required',
            reason: 'Google 要求二次身份验证（密码或 2FA），请先在本地浏览器访问 pay.google.com 验证一次后重新导出 Cookies'
        };
    }
    if (/unusual traffic|not a robot|人机身份验证/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'captcha_required',
            reason: 'Google 触发人机验证拦截，请更换干净住宅代理后重试'
        };
    }

    return { blocked: false };
}

/**
 * 前置资格预检（在 one.google.com/settings 页面上检查）
 */
async function inspectGoogleOneEligibility(page, planType) {
    const blocked = await detectGoogleReauthOrCaptcha(page);
    if (blocked.blocked) {
        return { eligible: false, code: blocked.code, reason: blocked.reason };
    }

    const bodyText = String(await page.textContent('body', { timeout: 4000 }).catch(() => '') || '');

    if (/managed by (?:your )?family manager|part of a family group|由家庭管理员管理|家庭群组成员/i.test(bodyText)) {
        return {
            eligible: false,
            code: 'family_member',
            reason: '该 Google 账号当前属于他人家庭组，无法单独开通 Google AI 订阅，请退出家庭组或更换账号'
        };
    }

    const isUltraActive = /Google\s+AI\s+Ultra[\s\S]{0,80}(?:Current plan|Active|当前套餐|已生效)/i.test(bodyText)
        || /(?:Current plan|当前套餐)[\s\S]{0,80}Google\s+AI\s+Ultra/i.test(bodyText);
    if (isUltraActive) {
        return {
            eligible: false,
            code: 'already_subscribed',
            reason: '该账号已开通 Google AI Ultra 订阅，无需重复开通'
        };
    }

    const planCfg = resolveGeminiPlan(planType);
    if (!planCfg.isUltra) {
        const isProActive = /(?:Google\s+AI\s+Pro|AI\s+Premium)[\s\S]{0,80}(?:Current plan|Active|当前套餐|已生效)/i.test(bodyText)
            || /(?:Current plan|当前套餐)[\s\S]{0,80}(?:Google\s+AI\s+Pro|AI\s+Premium)/i.test(bodyText);
        if (isProActive) {
            return {
                eligible: false,
                code: 'already_subscribed',
                reason: '该账号已开通 Google AI Pro 订阅，无需重复开通'
            };
        }
    }

    return { eligible: true, code: 'ok' };
}

/**
 * 定位 Google Play / Google Pay 结算弹窗/iframe（tokenized.play.google.com 或 payments.google.com）
 */
async function locateGooglePayCheckoutFrame(page, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const blocked = await detectGoogleReauthOrCaptcha(page);
        if (blocked.blocked) {
            return { ready: false, blocked: true, code: blocked.code, reason: blocked.reason };
        }

        for (const frame of page.frames()) {
            const url = String(frame.url() || '');
            if (!GOOGLE_CHECKOUT_FRAME_RE.test(url)) continue;

            const hasCardControl = await frame.locator([
                'input[name*="card" i]',
                'input[autocomplete="cc-number"]',
                'input[aria-label*="Expiration date" i]',
                'button[aria-label*="Change payment method" i]',
                'button[aria-label*="更改付款方式" i]',
                'button:has-text("Add card")',
                'button:has-text("Add credit or debit card")',
                'button:has-text("添加信用卡")',
                'button:has-text("Save card")',
                'button:has-text("保存")',
                'button:has-text("Subscribe")',
                'button:has-text("订阅")'
            ].join(', ')).first().isVisible({ timeout: 300 }).catch(() => false);

            if (hasCardControl) {
                const frameText = await readFrameVisibleText(frame, 1500);
                const price = parseGoogleOnePriceText(frameText);
                return {
                    ready: true,
                    frame,
                    frameUrl: url,
                    detectedPrice: price
                };
            }
        }

        await page.waitForTimeout(500);
    }

    return {
        ready: false,
        code: 'checkout_not_ready',
        reason: '等待 Google Pay / Google Play 结算弹窗超时，未能检测到付款表单'
    };
}

/**
 * 打开 Google One 套餐页，校验目标套餐与价格上限，点击升级并进入 Google Pay 结算弹窗
 */
async function openGeminiCheckout(page, { planType, region = 'PH', checkPriceCap = true } = {}) {
    const planCfg = resolveGeminiPlan(planType);
    const urls = [`${GOOGLE_ONE_ORIGIN}/plans`, `${GOOGLE_ONE_ORIGIN}/ai`];

    let matchedCard = null;
    let detectedPrice = null;

    for (const targetUrl of urls) {
        console.log(`🧭 [Gemini] 正在打开套餐页: ${targetUrl} (目标: ${planCfg.label}, 期望地区: ${region})`);
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

        // 等待 Google One 套餐卡片渲染就绪（适配 PH / ID 慢代理，最多 12 秒）
        const hydrateDeadline = Date.now() + 12000;
        while (Date.now() < hydrateDeadline) {
            if (isGoogleLoginUrl(page.url())) {
                throw new Error('Google 登录状态失效，页面跳转到登录页');
            }
            const blocked = await detectGoogleReauthOrCaptcha(page);
            if (blocked.blocked) {
                throw new Error(blocked.reason);
            }
            const readyBtn = page.getByRole('button', { name: GEMINI_CTA_RE }).first();
            if ((await readyBtn.count()) > 0 && await readyBtn.isVisible({ timeout: 300 }).catch(() => false)) {
                break;
            }
            await page.waitForTimeout(500);
        }

        for (const titlePattern of planCfg.titlePatterns) {
            const cards = page.locator('section, article, div').filter({ hasText: titlePattern });
            const count = Math.min(await cards.count(), 25);
            for (let i = count - 1; i >= 0; i -= 1) {
                const card = cards.nth(i);
                const btn = card.getByRole('button', { name: GEMINI_CTA_RE }).first();
                const link = card.getByRole('link', { name: GEMINI_CTA_RE }).first();
                const cta = (await btn.count()) > 0 && await btn.isVisible({ timeout: 250 }).catch(() => false)
                    ? btn
                    : ((await link.count()) > 0 && await link.isVisible({ timeout: 250 }).catch(() => false) ? link : null);
                if (!cta) continue;

                const cardText = String(await card.evaluate((el) => el.innerText || el.textContent || '').catch(() => '') || '');
                // 避免选到把多个套餐全包进去的外层大容器
                if (cardText.length > 2500) continue;
                if ((planCfg.excludePatterns || []).some((re) => re.test(cardText))) continue;

                // 针对 Ultra 5x / 20x 档位切换单选按钮并刷新价格
                let selectedTierText = null;
                if (planCfg.tierOptionPattern) {
                    const allRadios = card.locator('button[role="radio"], [role="radio"]');
                    const radioCount = await allRadios.count();
                    if (radioCount > 0) {
                        const targetRadio = allRadios.filter({ hasText: planCfg.tierOptionPattern }).first();
                        if ((await targetRadio.count()) === 0) {
                            throw new Error(`Google AI Ultra 卡片未找到 ${planCfg.label} 对应的档位切换按钮`);
                        }
                        const isChecked = (await targetRadio.getAttribute('aria-checked').catch(() => '')) === 'true';
                        if (!isChecked) {
                            console.log(`🎛️ [Gemini] 切换档位单选: ${planCfg.label}`);
                            await targetRadio.click({ timeout: 4000 });
                            await page.waitForTimeout(900);
                        }
                        const checkedAfter = (await targetRadio.getAttribute('aria-checked').catch(() => '')) === 'true';
                        if (!checkedAfter) {
                            throw new Error(`切换 ${planCfg.label} 档位失败，单选按钮未生效`);
                        }
                        selectedTierText = String(await targetRadio.textContent().catch(() => '') || '').trim();
                    }
                }

                const refreshedText = String(await card.evaluate((el) => el.innerText || el.textContent || '').catch(() => cardText) || cardText);
                const price = parseGoogleOnePriceText(refreshedText);
                matchedCard = { card, cta, cardText: refreshedText, price, selectedTierText };
                detectedPrice = price;
                break;
            }
            if (matchedCard) break;
        }

        if (matchedCard) break;
    }

    if (!matchedCard) {
        throw new Error(`未在 Google One 套餐页找到 ${planCfg.label} 的开通按钮（账号可能已订阅或当前地区暂不支持该档位）`);
    }

    if (detectedPrice) {
        console.log(`💰 [Gemini] 套餐页识别价格: ${detectedPrice.currency} ${detectedPrice.amount} (${detectedPrice.raw})`);
        if (checkPriceCap) {
            const capCheck = checkGeminiPriceCap(planType, detectedPrice.currency, detectedPrice.amount);
            if (!capCheck.ok) {
                throw new Error(`价格风控拦截: ${capCheck.reason}`);
            }
            console.log(`✅ [Gemini] 价格上限校验通过（上限 ${detectedPrice.currency} ${capCheck.cap}）`);
        }
    } else {
        console.warn('⚠️ [Gemini] 套餐卡片未解析出明确价格，将在 Google Pay 结算弹窗内二次核验金额');
    }

    console.log(`🖱️ [Gemini] 点击 ${planCfg.label} 开通按钮...`);
    await matchedCard.cta.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
    await matchedCard.cta.click({ timeout: 5000 });
    await page.waitForTimeout(1500);

    // 部分账号点升级后会先弹一次确认/条款弹窗（Continue / Agree）
    const agreeBtn = page.getByRole('button', { name: /^Agree$|^Continue$|^同意$|^继续$/i }).first();
    if ((await agreeBtn.count()) > 0 && await agreeBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
        console.log('🖱️ [Gemini] 确认 Google One 条款过渡弹窗...');
        await agreeBtn.click({ timeout: 4000 }).catch(() => {});
        await page.waitForTimeout(1500);
    }

    const payFrame = await locateGooglePayCheckoutFrame(page, 25000);
    if (!payFrame.ready) {
        throw new Error(payFrame.reason || '未能打开 Google Pay 结算弹窗');
    }

    const modalText = (await readFrameVisibleText(payFrame.frame, 1500)).replace(/\s+/g, ' ').trim();
    if (planCfg.isUltra && /Google\s+AI\s+Pro\b/i.test(modalText) && !/Google\s+AI\s+Ultra/i.test(modalText)) {
        throw new Error(`结算弹窗套餐不匹配：目标为 ${planCfg.label}，但弹窗显示 Google AI Pro`);
    }
    if (!planCfg.isUltra && /Google\s+AI\s+Ultra/i.test(modalText)) {
        throw new Error(`结算弹窗套餐不匹配：目标为 ${planCfg.label}，但弹窗显示 Google AI Ultra`);
    }

    const finalPrice = payFrame.detectedPrice || detectedPrice;
    if (checkPriceCap) {
        const capCheck = checkGeminiPriceCap(planType, finalPrice?.currency, finalPrice?.amount);
        if (!capCheck.ok) {
            throw new Error(`结算弹窗金额风控拦截: ${capCheck.reason}`);
        }
        console.log(`✅ [Gemini] 结算弹窗金额校验通过: ${finalPrice.currency} ${finalPrice.amount}（上限 ${capCheck.cap}）`);
    }

    console.log(`✅ [Gemini] Google Pay 结算弹窗已就绪: ${payFrame.frameUrl.slice(0, 100)}`);
    return {
        ok: true,
        checkoutReady: true,
        planType,
        planLabel: planCfg.label,
        selectedTier: matchedCard.selectedTierText || null,
        modalSummary: modalText.slice(0, 180),
        detectedPrice: finalPrice,
        paymentFrameUrl: payFrame.frameUrl,
        frame: payFrame.frame
    };
}

module.exports = {
    GOOGLE_CHECKOUT_FRAME_RE,
    readFrameVisibleText,
    parseGoogleOnePriceText,
    detectGoogleReauthOrCaptcha,
    inspectGoogleOneEligibility,
    locateGooglePayCheckoutFrame,
    openGeminiCheckout
};
