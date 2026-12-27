'use strict';

/**
 * Claude (claude.ai) 支付成功后自动关闭下期自动续费模块
 *
 * 在当前已登录浏览器上下文访问 https://claude.ai/settings/billing，
 * 点击 Cancel / Cancel plan（或跳转 Stripe Billing Portal 取消订阅）并确认，
 * 复核页面已显示到期不续费，避免下月继续扣自家银行卡池。
 * 绝不抛出异常影响已确认成功的支付状态。
 */

const { CLAUDE_ORIGIN } = require('./claude-session-auth');
const { detectClaudeChallengeOrBlock } = require('./claude-checkout');

const CLAUDE_CANCELLED_STATE_RE = /subscription\s+(?:will\s+end|ends|cancels|has\s+been\s+cancel(?:led|ed))|plan\s+(?:will\s+end|ends|cancels|has\s+been\s+cancel(?:led|ed))|won['’]t\s+renew|will\s+not\s+renew|canceled\s+on|cancels\s+on|renew\s+plan|reactivate|已取消|不会自动续费|将于[\s\S]{0,30}(?:到期|结束|终止)/i;

async function isClaudeRenewalAlreadyCancelled(page) {
    const text = String(await page.textContent('body', { timeout: 2500 }).catch(() => '') || '');
    return CLAUDE_CANCELLED_STATE_RE.test(text);
}

/**
 * 在浏览器上下文内关闭 Claude 下期自动续费
 * @param {import('playwright').Page} page
 * @param {object} [options]
 * @returns {Promise<{ ok: boolean, alreadyCancelled?: boolean, error?: string }>}
 */
async function cancelClaudeRenewalInBrowser(page, options = {}) {
    const log = typeof options.log === 'function' ? options.log : (m) => console.log(`[Claude/AutoCancel] ${m}`);
    try {
        await page.goto(`${CLAUDE_ORIGIN}/settings/billing`, {
            waitUntil: 'domcontentloaded',
            timeout: 45000
        });
        await page.waitForTimeout(2500);

        const blocked = await detectClaudeChallengeOrBlock(page);
        if (blocked.blocked) {
            return { ok: false, error: blocked.reason };
        }

        if (await isClaudeRenewalAlreadyCancelled(page)) {
            log('Claude 订阅已处于到期不续费状态');
            return { ok: true, alreadyCancelled: true };
        }

        // 查找「Cancel / Cancel plan / Manage subscription」入口
        const cancelTrigger = page.getByRole('button', { name: /Cancel(?:\s+(?:plan|subscription|renewal))?|取消订阅|取消续费/i }).first();
        const manageTrigger = page.getByRole('button', { name: /Manage(?:\s+(?:plan|subscription|billing))?|管理订阅/i }).first();
        const cancelLink = page.getByRole('link', { name: /Cancel(?:\s+(?:plan|subscription))?|Manage(?:\s+(?:plan|subscription))?/i }).first();

        let clickedPortal = false;
        if ((await cancelTrigger.count()) > 0 && await cancelTrigger.isVisible({ timeout: 1200 }).catch(() => false)) {
            log('点击 Cancel 入口...');
            await cancelTrigger.click({ timeout: 4000 });
            await page.waitForTimeout(1800);
        } else if ((await manageTrigger.count()) > 0 && await manageTrigger.isVisible({ timeout: 1200 }).catch(() => false)) {
            log('点击 Manage subscription 入口...');
            await manageTrigger.click({ timeout: 4000 });
            await page.waitForTimeout(2500);
            clickedPortal = true;
        } else if ((await cancelLink.count()) > 0 && await cancelLink.isVisible({ timeout: 1000 }).catch(() => false)) {
            await cancelLink.click({ timeout: 4000 });
            await page.waitForTimeout(2500);
            clickedPortal = true;
        } else {
            return { ok: false, error: '未在 claude.ai/settings/billing 找到取消续费按钮，请手动取消' };
        }

        // 若进入了 Stripe Billing Portal（billing.stripe.com）或二级管理页，再找一次 Cancel plan
        if (clickedPortal || /billing\.stripe\.com/i.test(page.url())) {
            const portalCancel = page.getByRole('button', { name: /Cancel\s+(?:plan|subscription)|取消套餐|取消订阅/i }).first();
            if ((await portalCancel.count()) > 0 && await portalCancel.isVisible({ timeout: 4000 }).catch(() => false)) {
                await portalCancel.click({ timeout: 4000 });
                await page.waitForTimeout(1500);
            }
        }

        // 处理确认取消弹窗（最多 3 步）
        for (let step = 0; step < 3; step += 1) {
            const confirmBtn = page.getByRole('button', {
                name: /^Cancel\s+(?:plan|subscription)$|^Confirm\s+cancel(?:lation)?$|^Confirm$|^Continue$|^Yes,\s*cancel|^确认取消|^取消订阅$/i
            }).last();
            if ((await confirmBtn.count()) > 0 && await confirmBtn.isVisible({ timeout: 1500 }).catch(() => false)) {
                await confirmBtn.click({ timeout: 4000 }).catch(() => {});
                await page.waitForTimeout(1800);
            }
            if (await isClaudeRenewalAlreadyCancelled(page)) {
                log('已确认 Claude 下期自动续费关闭');
                return { ok: true };
            }
        }

        // 回到 claude.ai/settings/billing 刷新复核
        await page.goto(`${CLAUDE_ORIGIN}/settings/billing`, {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        }).catch(() => {});
        await page.waitForTimeout(1800);
        if (await isClaudeRenewalAlreadyCancelled(page)) {
            log('刷新复核通过：Claude 下期自动续费已关闭');
            return { ok: true };
        }

        return { ok: false, error: '已尝试提交取消续费，但未能确认页面显示到期不续费，请手动核对' };
    } catch (error) {
        return { ok: false, error: `关闭 Claude 自动续费异常: ${error.message}` };
    }
}

module.exports = {
    CLAUDE_CANCELLED_STATE_RE,
    isClaudeRenewalAlreadyCancelled,
    cancelClaudeRenewalInBrowser
};
