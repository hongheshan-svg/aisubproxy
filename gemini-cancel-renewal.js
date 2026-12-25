'use strict';

/**
 * Gemini (Google One) 支付成功后自动关闭下期续费模块（Phase 3）
 *
 * 在当前已登录浏览器会话内直接访问 https://one.google.com/settings，
 * 找到「Cancel membership / 取消会员资格」并完成二次确认，
 * 复核页面已显示到期不续费，避免下月继续扣自家银行卡池。
 * 绝不抛出异常影响已确认成功的支付状态。
 */

const { GOOGLE_ONE_ORIGIN } = require('./gemini-session-auth');
const { detectGoogleReauthOrCaptcha } = require('./gemini-checkout');

const GOOGLE_PLAY_SUBSCRIPTIONS_URL = 'https://play.google.com/store/account/subscriptions';
const CANCELLED_STATE_RE = /membership\s+(?:has\s+been\s+)?cancel(?:led|ed)|subscription\s+(?:has\s+been\s+)?cancel(?:led|ed)|won['’]t\s+renew|will\s+not\s+renew|ends\s+on|cancels\s+on|expires\s+on|已取消|不会自动续费|将于[\s\S]{0,30}(?:到期|结束|终止)/i;

async function isRenewalAlreadyCancelled(page) {
    const text = String(await page.textContent('body', { timeout: 2500 }).catch(() => '') || '');
    return CANCELLED_STATE_RE.test(text);
}

async function tryCancelOnCurrentPage(page, log) {
    if (await isRenewalAlreadyCancelled(page)) {
        log('订阅已处于到期不续费状态');
        return { ok: true, alreadyCancelled: true };
    }

    const cancelTrigger = page.getByRole('button', { name: /Cancel membership|Cancel subscription|取消会员|取消订阅/i }).first();
    const cancelLink = page.getByRole('link', { name: /Cancel membership|Cancel subscription|取消会员|取消订阅/i }).first();

    let trigger = null;
    if ((await cancelTrigger.count()) > 0 && await cancelTrigger.isVisible({ timeout: 1000 }).catch(() => false)) {
        trigger = cancelTrigger;
    } else if ((await cancelLink.count()) > 0 && await cancelLink.isVisible({ timeout: 800 }).catch(() => false)) {
        trigger = cancelLink;
    } else {
        const manageBtn = page.getByRole('button', { name: /Manage membership|^Manage$|管理会员|^管理$/i }).first();
        if ((await manageBtn.count()) > 0 && await manageBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
            await manageBtn.click({ timeout: 3000 }).catch(() => {});
            await page.waitForTimeout(1500);
            if ((await cancelTrigger.count()) > 0 && await cancelTrigger.isVisible({ timeout: 1200 }).catch(() => false)) {
                trigger = cancelTrigger;
            }
        }
    }

    if (!trigger) {
        return { ok: false, notFound: true };
    }

    log('点击取消自动续费入口...');
    await trigger.click({ timeout: 4000 });
    await page.waitForTimeout(1500);

    const afterTriggerBlocked = await detectGoogleReauthOrCaptcha(page);
    if (afterTriggerBlocked.blocked) {
        return { ok: false, error: afterTriggerBlocked.reason };
    }

    // 处理取消原因单选与二次确认弹窗（最多 3 步：选原因 / Continue → Cancel subscription）
    for (let step = 0; step < 3; step += 1) {
        const reasonRadio = page.locator('[role="radio"], input[type="radio"]').first();
        if ((await reasonRadio.count()) > 0 && await reasonRadio.isVisible({ timeout: 600 }).catch(() => false)) {
            await reasonRadio.click({ timeout: 2000 }).catch(() => {});
            await page.waitForTimeout(400);
        }
        const confirmBtn = page.getByRole('button', {
            name: /^Cancel membership$|^Cancel subscription$|^Confirm$|^Continue$|^No thanks$|^确认取消|^取消会员|^取消订阅|^继续$/i
        }).last();
        if ((await confirmBtn.count()) > 0 && await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
            await confirmBtn.click({ timeout: 4000 }).catch(() => {});
            await page.waitForTimeout(1500);
        }
        if (await isRenewalAlreadyCancelled(page)) {
            log('已确认 Google One 下期自动续费关闭');
            return { ok: true };
        }
    }

    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1500);
    if (await isRenewalAlreadyCancelled(page)) {
        log('刷新复核通过：Google One 下期自动续费已关闭');
        return { ok: true };
    }

    return { ok: false, error: '已尝试提交取消续费，但未能确认页面显示到期不续费，请手动核对' };
}

/**
 * 在浏览器上下文内关闭 Google One / Google Play 下期自动续费
 * @param {import('playwright').Page} page
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, alreadyCancelled?: boolean, error?: string }>}
 */
async function cancelGeminiRenewalInBrowser(page, options = {}) {
    const log = typeof options.log === 'function' ? options.log : (m) => console.log(`[Gemini/AutoCancel] ${m}`);
    const targets = [`${GOOGLE_ONE_ORIGIN}/settings`, GOOGLE_PLAY_SUBSCRIPTIONS_URL];

    try {
        for (const targetUrl of targets) {
            await page.goto(targetUrl, {
                waitUntil: 'domcontentloaded',
                timeout: 45000
            });
            await page.waitForTimeout(2000);

            const blocked = await detectGoogleReauthOrCaptcha(page);
            if (blocked.blocked) {
                return { ok: false, error: blocked.reason };
            }

            const attempt = await tryCancelOnCurrentPage(page, log);
            if (attempt.ok) return attempt;
            if (!attempt.notFound) return attempt;
            log(`${targetUrl} 未直接找到取消入口，尝试下一管理页...`);
        }

        return { ok: false, error: '未在 Google One / Google Play 订阅页找到「取消会员/续费」入口，请手动取消' };
    } catch (error) {
        return { ok: false, error: `关闭 Gemini 自动续费异常: ${error.message}` };
    }
}

module.exports = {
    CANCELLED_STATE_RE,
    isRenewalAlreadyCancelled,
    cancelGeminiRenewalInBrowser
};
