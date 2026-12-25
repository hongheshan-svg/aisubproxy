'use strict';

const subscription = require('./subscription-check');

// A new subscription can take a while to show up in the account check.
const RETRY_DELAYS_MS = [0, 10000, 20000, 30000, 60000];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Turns off auto-renewal after a confirmed payment. Never throws, and reports
 * success only once the account itself says it will not renew.
 */
async function cancelRenewalAfterActivation(token, {
    email = '',
    accountId = '',
    requestContext = null,
    clientEnv = null,
    refreshToken = null,
    log = () => {},
    delays = RETRY_DELAYS_MS
} = {}) {
    let activeToken = String(token || '').trim();
    let refreshedOn401 = false;
    let error = '';
    for (let attempt = 1; attempt <= delays.length; attempt += 1) {
        await sleep(delays[attempt - 1]);
        let result;
        const callOptions = { email };
        if (accountId) callOptions.accountId = accountId;
        if (requestContext) callOptions.requestContext = requestContext;
        if (clientEnv) callOptions.clientEnv = clientEnv;
        try {
            result = await subscription.cancelAutoRenew(activeToken, callOptions);
        } catch (cause) {
            result = { ok: false, statusCode: 502, error: cause.message };
        }

        if (!result.ok && result.statusCode === 401 && typeof refreshToken === 'function' && !refreshedOn401) {
            refreshedOn401 = true;
            try {
                const nextToken = String(await refreshToken() || '').trim();
                if (nextToken && nextToken !== activeToken) {
                    activeToken = nextToken;
                    result = await subscription.cancelAutoRenew(activeToken, callOptions);
                }
            } catch (_) { /* keep original 401 error */ }
        }

        if (result.ok && result.data?.autoRenewRaw === false) {
            // Right after an upgrade, the first check may still describe the previous, already cancelled plan.
            if (!result.data.alreadyCancelled || attempt > 1) return { ok: true };
            error = '等待订阅状态同步';
        } else {
            error = result.ok ? '已提交取消请求，但续费状态尚未确认' : (result.error || '未知错误');
        }
        log(`关闭自动续费第 ${attempt}/${delays.length} 次未确认: ${error}`);
        if (!result.ok && !result.retryable && [400, 401].includes(result.statusCode)) break;
    }
    return { ok: false, error };
}

module.exports = { cancelRenewalAfterActivation };
