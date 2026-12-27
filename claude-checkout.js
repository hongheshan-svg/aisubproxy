'use strict';

/**
 * Claude (claude.ai / Stripe Checkout) 资格预检、价格上限保护与结算页进入模块
 *
 * 职责：
 * 1. 前置资格预检：拦截已订阅同档/更高档、Team/Enterprise 组织、封禁/受限地区、Cloudflare 人机验证
 * 2. 解析页面真实币种与金额（支持 USD / PHP / IDR / SGD / MYR）并执行 checkClaudePriceCap 硬上限校验
 * 3. 打开 https://claude.ai/upgrade，强制切换到「Monthly 月付」（绝不误买年付），定位目标档位（Pro / Max 5x / Max 20x）
 * 4. 点击升级并等待进入 Stripe Checkout 页面，二次核验 Stripe 应付金额上限后返回
 */

const { checkClaudePriceCap } = require('./region-config');
const { resolveClaudePlan, CLAUDE_PRO, CLAUDE_MAX_5X, CLAUDE_MAX_20X } = require('./plan-config');
const { CLAUDE_ORIGIN, isClaudeLoginUrl } = require('./claude-session-auth');

const CLAUDE_CTA_RE = /Get\s+(?:Pro|Max|Max\s+or\s+Ultra|Claude\s+Pro|Claude\s+Max)(?:\s+plan)?|Upgrade(?:\s+to\s+(?:Pro|Max))?|Subscribe|Choose\s+(?:Pro|Max)|Select|Continue|升级|订阅|立即开通/i;

/**
 * 解析 Claude 套餐页或 Stripe 结算页价格文本
 */
function parseClaudePriceText(text) {
    const raw = String(text || '').replace(/\u00a0/g, ' ').trim();
    if (!raw) return null;

    const parseAmount = (numStr, currency) => {
        let cleaned = String(numStr || '').trim();
        if (!cleaned) return NaN;
        if (currency === 'IDR') {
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
        { currency: 'USD', re: /(?:US\$|\bUSD)\s*([\d,.]+)/i },
        { currency: 'SGD', re: /(?:\bS\$|\bSGD)\s*([\d,.]+)/i },
        { currency: 'USD', re: /\$\s*([\d,.]+)/i },
        { currency: 'USD', re: /([\d,.]+)\s*USD\b/i },
        { currency: 'PHP', re: /(?:\bPHP|₱)\s*([\d,.]+)/i },
        { currency: 'IDR', re: /(?:\bIDR|\bRp\.?)\s*([\d,.]+)/i },
        { currency: 'MYR', re: /(?:\bRM|\bMYR)\s*([\d,.]+)/i },
        { currency: 'EUR', re: /(?:\bEUR|€)\s*([\d,.]+)/i },
        { currency: 'GBP', re: /(?:\bGBP|£)\s*([\d,.]+)/i }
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
 * 检测 Cloudflare 人机验证、封禁、地区不支持或登录失效（绝不绕过）
 */
async function detectClaudeChallengeOrBlock(page) {
    const url = String(page.url() || '');
    if (isClaudeLoginUrl(url)) {
        return {
            blocked: true,
            code: 'login_required',
            reason: 'Claude 登录状态失效（页面已跳转登录页），请重新导出 claude.ai Cookies'
        };
    }

    const frames = [page.mainFrame(), ...page.frames().filter((f) => f !== page.mainFrame())];
    for (const frame of frames) {
        const fUrl = String(frame.url() || '').toLowerCase();
        if (fUrl.includes('challenges.cloudflare.com')) {
            return {
                blocked: true,
                code: 'captcha_required',
                reason: 'Claude 触发人机验证（Cloudflare / Turnstile），自动化不绕过验证；请更换干净住宅代理后重试'
            };
        }
    }

    const bodyText = String(await page.textContent('body', { timeout: 2500 }).catch(() => '') || '');
    if (/just a moment|performing security verification|verify you are human|checking your browser|enable javascript and cookies to continue/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'captcha_required',
            reason: 'Claude 触发 Cloudflare 安全验证，自动化不绕过验证；请更换干净住宅代理后重试'
        };
    }
    if (/existing subscription through the app store|manage with apple|existing subscription through google play|manage with google play/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'store_managed_subscription',
            reason: '该 Claude 账号已存在 App Store / Google Play 托管订阅，无法在网页端开通；请先在原应用商店取消或更换账号'
        };
    }
    if (/your account has been disabled|account suspended|violated our usage policy|账号已被停用|封禁/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'account_disabled',
            reason: '该 Claude 账号已被官方停用或封禁，无法开通订阅'
        };
    }
    if (/claude is not available in your|app unavailable|not currently available in your country|地区不支持/i.test(bodyText)) {
        return {
            blocked: true,
            code: 'region_unavailable',
            reason: '当前代理出口地区不支持 Claude 服务，请在后台切换 US / SG 等受支持地区的住宅代理'
        };
    }

    return { blocked: false };
}

/**
 * 推断账号当前订阅等级（0=Free, 1=Pro, 2=Max 5x, 3=Max 20x, 99=Team/Enterprise）
 */
function detectCurrentClaudeTier(loginInfo = {}, bodyText = '') {
    const caps = (loginInfo.capabilities || []).map((c) => String(c).toLowerCase());
    const billingType = String(loginInfo.billingType || '').toLowerCase();
    const text = String(bodyText || '');

    if (caps.some((c) => c.includes('raven') || c.includes('team') || c.includes('enterprise'))
        || /team\s+plan|enterprise\s+plan/i.test(billingType)) {
        return { rank: 99, label: 'Team / Enterprise' };
    }
    if (caps.some((c) => c.includes('max_20x') || c.includes('20x'))
        || /max_20x|20x|ultra/i.test(billingType)
        || /current plan[\s\S]{0,60}(?:max\s*20x|20x|\$200)/i.test(text)) {
        return { rank: 3, label: 'Claude Max 20x' };
    }
    if (caps.some((c) => c.includes('max_5x') || c.includes('claude_max'))
        || /claude_max|max_5x/i.test(billingType)
        || /current plan[\s\S]{0,60}(?:claude\s*max|max\s*5x|\$100)/i.test(text)) {
        return { rank: 2, label: 'Claude Max 5x' };
    }
    if (caps.some((c) => c === 'claude_pro' || c.includes('pro'))
        || /stripe_subscription|claude_pro/i.test(billingType)
        || /current plan[\s\S]{0,60}claude\s+pro|you['’]re\s+on\s+the\s+pro\s+plan/i.test(text)) {
        return { rank: 1, label: 'Claude Pro' };
    }
    return { rank: 0, label: 'Free' };
}

/**
 * 前置资格预检
 */
async function inspectClaudeEligibility(page, planType, loginInfo = {}) {
    const blocked = await detectClaudeChallengeOrBlock(page);
    if (blocked.blocked) {
        return { eligible: false, code: blocked.code, reason: blocked.reason };
    }

    const planCfg = resolveClaudePlan(planType);
    const bodyText = String(await page.textContent('body', { timeout: 3000 }).catch(() => '') || '');
    const current = detectCurrentClaudeTier(loginInfo, bodyText);

    if (current.rank >= 99) {
        return {
            eligible: false,
            code: 'team_account',
            reason: '该 Claude 账号属于 Team / Enterprise 组织，无法直接开通个人 Pro / Max 订阅'
        };
    }

    if (current.rank >= planCfg.tierRank) {
        return {
            eligible: false,
            code: 'already_subscribed',
            reason: `该账号当前已是 ${current.label} 订阅，无需重复开通 ${planCfg.label}`
        };
    }

    return { eligible: true, code: 'ok', currentTier: current.label };
}

/**
 * 确保 Claude 升级页选中「Monthly 月付」（避免默认年付导致超额扣款）
 */
async function ensureMonthlyBillingSelected(page) {
    const monthlySelectors = [
        page.getByRole('tab', { name: /^Monthly$|月付|按月/i }).first(),
        page.getByRole('radio', { name: /^Monthly$|月付|按月/i }).first(),
        page.getByRole('button', { name: /^Monthly$|Pay monthly|月付|按月/i }).first()
    ];
    for (const toggle of monthlySelectors) {
        if ((await toggle.count()) === 0) continue;
        if (!(await toggle.isVisible({ timeout: 500 }).catch(() => false))) continue;
        const selected = (await toggle.getAttribute('aria-selected').catch(() => '')) === 'true'
            || (await toggle.getAttribute('aria-checked').catch(() => '')) === 'true'
            || (await toggle.getAttribute('data-state').catch(() => '')) === 'active';
        if (!selected) {
            console.log('🗓️ [Claude] 切换计费周期为 Monthly（月付）...');
            await toggle.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(800);
        }
        return true;
    }
    return false;
}

/**
 * 检测是否已到达 Stripe Checkout（hosted checkout.stripe.com 或嵌入式 Stripe iframe）
 */
async function waitForClaudeStripeCheckout(page, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const blocked = await detectClaudeChallengeOrBlock(page);
        if (blocked.blocked) {
            return { ready: false, blocked: true, code: blocked.code, reason: blocked.reason };
        }

        const url = String(page.url() || '');
        const isStripeHosted = /checkout\.stripe\.com/i.test(url);
        const hasStripeFrame = page.frames().some((f) => /js\.stripe\.com|checkout\.stripe\.com|hooks\.stripe\.com/i.test(f.url() || ''));

        if (isStripeHosted || hasStripeFrame) {
            const hasCardInput = await page.locator([
                'input[name="cardNumber"]',
                'input[autocomplete="cc-number"]',
                'iframe[src*="elements-inner-card"]',
                'iframe[src*="elements-inner-payment"]',
                'iframe[title*="Secure payment" i]',
                'iframe[title*="Secure card" i]'
            ].join(', ')).first().isVisible({ timeout: 400 }).catch(() => false);

            if (hasCardInput || isStripeHosted) {
                const bodyText = String(await page.textContent('body', { timeout: 2000 }).catch(() => '') || '');
                const price = parseClaudePriceText(bodyText);
                const sidMatch = url.match(/(cs_(?:live|test)_[a-zA-Z0-9]+)/);
                return {
                    ready: true,
                    checkoutUrl: url,
                    stripeSessionId: sidMatch ? sidMatch[1] : null,
                    detectedPrice: price
                };
            }
        }

        await page.waitForTimeout(500);
    }

    return {
        ready: false,
        code: 'checkout_not_ready',
        reason: '点击升级后等待 Stripe Checkout 页面超时，未检测到付款表单'
    };
}

/**
 * 从当前已选中的套餐单选卡片或右侧账单摘要读取真实应付价格（避免误读未选中档位的价格）
 */
async function readSelectedClaudeCheckoutPrice(page) {
    // 1. 优先读右侧 Total due today / Subtotal 真实应付金额
    const summaryText = await page.evaluate(() => {
        const text = document.body?.innerText || '';
        const dueMatch = text.match(/Total due today[\s\S]{0,60}/i)
            || text.match(/Subtotal[\s\S]{0,60}/i);
        return dueMatch ? dueMatch[0] : '';
    }).catch(() => '');
    if (summaryText && !/Loading\.\.\./i.test(summaryText)) {
        const parsedDue = parseClaudePriceText(summaryText);
        if (parsedDue) return parsedDue;
    }

    // 2. 退回读取当前 aria-checked="true" 的套餐单选卡片价格
    const checkedRadio = page.locator('[role="radio"][aria-checked="true"]').first();
    if ((await checkedRadio.count()) > 0) {
        const radioText = String(await checkedRadio.innerText({ timeout: 1000 }).catch(() => '') || '');
        const parsedRadio = parseClaudePriceText(radioText);
        if (parsedRadio) return parsedRadio;
    }

    return null;
}

/**
 * 直接打开 Claude 嵌入式 Stripe Checkout 页（/upgrade/pro?interval=monthly 或 /upgrade/max），
 * 强制选中目标档位单选（Pro monthly / Max 5x / Ultra 20x）、核验右侧套餐标题与金额上限，等待 Stripe 表单就绪
 */
async function openClaudeCheckout(page, { planType, region = 'US', checkPriceCap = true } = {}) {
    const planCfg = resolveClaudePlan(planType);
    const directUrl = planType === CLAUDE_PRO
        ? `${CLAUDE_ORIGIN}/upgrade/pro?interval=monthly`
        : `${CLAUDE_ORIGIN}/upgrade/max`;

    console.log(`🧭 [Claude] 正在打开结算页: ${directUrl} (目标: ${planCfg.label}, 期望地区: ${region})`);
    await page.goto(directUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // 等待页面单选卡片或 Stripe iframe 渲染就绪（最多 15 秒）
    const hydrateDeadline = Date.now() + 15000;
    while (Date.now() < hydrateDeadline) {
        const blocked = await detectClaudeChallengeOrBlock(page);
        if (blocked.blocked) throw new Error(blocked.reason);

        const radioCount = await page.locator('[role="radio"]').count().catch(() => 0);
        const hasStripe = page.frames().some((f) => /elements-inner-payment|elements-inner-card|checkout\.stripe\.com/i.test(f.url() || ''));
        if (radioCount > 0 || hasStripe) break;
        await page.waitForTimeout(500);
    }

    const blockedAfterLoad = await detectClaudeChallengeOrBlock(page);
    if (blockedAfterLoad.blocked) {
        throw new Error(blockedAfterLoad.reason);
    }

    // 精准锁定目标档位单选（Pro monthly / Max $100 / Ultra $200）
    const targetRadioRe = planType === CLAUDE_PRO
        ? /Pro\s+monthly|Billed\s+monthly|USD\s*20|\$20/i
        : (planType === CLAUDE_MAX_5X
            ? /\bMax\b[\s\S]*5x|\bMax\b[\s\S]*100/i
            : /\bUltra\b|20x|10x[\s\S]*200|USD\s*200|\$200/i);

    const targetRadio = page.locator('[role="radio"]').filter({ hasText: targetRadioRe }).first();
    if ((await targetRadio.count()) > 0 && await targetRadio.isVisible({ timeout: 2000 }).catch(() => false)) {
        const alreadyChecked = (await targetRadio.getAttribute('aria-checked').catch(() => '')) === 'true';
        if (!alreadyChecked) {
            console.log(`🎛️ [Claude] 切换结算档位单选: ${planCfg.label}`);
            await targetRadio.click({ timeout: 4000 });
            await page.waitForTimeout(1500);
        }
        const checkedAfter = (await targetRadio.getAttribute('aria-checked').catch(() => '')) === 'true';
        if (!checkedAfter) {
            throw new Error(`切换 ${planCfg.label} 档位失败，单选按钮未生效`);
        }
    } else {
        await ensureMonthlyBillingSelected(page);
    }

    // 等待 Stripe 支付表单就绪
    const stripe = await waitForClaudeStripeCheckout(page, 30000);
    if (!stripe.ready) {
        throw new Error(stripe.reason || '未能进入 Claude Stripe 结算页面');
    }

    // 验证右侧账单摘要套餐标题与请求档位一致（防错档）
    const pageText = String(await page.evaluate(() => document.body?.innerText || '').catch(() => '') || '');
    if (planType === CLAUDE_PRO && !/Pro\s+plan|Pro\s+monthly/i.test(pageText)) {
        throw new Error('结算摘要未显示 Pro monthly，已中止以防错档扣款');
    }
    if (planType === CLAUDE_MAX_5X && /Ultra\s+plan|Ultra\s+monthly/i.test(pageText) && !/Max\s+plan|Max\s+monthly/i.test(pageText)) {
        throw new Error('结算摘要显示 Ultra 而不是 Max 5x，已中止以防超额扣款');
    }
    if (planType === CLAUDE_MAX_20X && !/Ultra\s+plan|Ultra\s+monthly|Max\s+20x/i.test(pageText)) {
        throw new Error('结算摘要未切换到 Ultra / Max 20x，已中止以防错档');
    }

    const finalPrice = (await readSelectedClaudeCheckoutPrice(page)) || stripe.detectedPrice;
    if (finalPrice) {
        console.log(`💰 [Claude] 结算页识别价格: ${finalPrice.currency} ${finalPrice.amount} (${finalPrice.raw})`);
    }
    if (checkPriceCap) {
        const capCheck = checkClaudePriceCap(planType, finalPrice?.currency, finalPrice?.amount);
        if (!capCheck.ok) {
            throw new Error(`Stripe 结算页金额风控拦截: ${capCheck.reason}`);
        }
        console.log(`✅ [Claude] Stripe 结算页金额校验通过: ${finalPrice.currency} ${finalPrice.amount}（上限 ${capCheck.cap}）`);
    }

    console.log(`✅ [Claude] Stripe Checkout 已就绪: ${stripe.checkoutUrl.slice(0, 100)}`);
    return {
        ok: true,
        checkoutReady: true,
        planType,
        planLabel: planCfg.label,
        checkoutUrl: stripe.checkoutUrl,
        stripeSessionId: stripe.stripeSessionId,
        detectedPrice: finalPrice
    };
}

module.exports = {
    CLAUDE_CTA_RE,
    parseClaudePriceText,
    detectClaudeChallengeOrBlock,
    detectCurrentClaudeTier,
    inspectClaudeEligibility,
    ensureMonthlyBillingSelected,
    waitForClaudeStripeCheckout,
    openClaudeCheckout
};
