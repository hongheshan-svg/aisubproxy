'use strict';

/**
 * 支付地区配置映射
 * 每个地区包含对应的币种和中文标签
 */
const REGION_CONFIG = {
    PH: { currency: 'PHP', label: '菲律宾', locale: 'en-PH', timezone: 'Asia/Manila' },
    ID: { currency: 'IDR', label: '印尼', locale: 'en-ID', timezone: 'Asia/Jakarta' },
    US: { currency: 'USD', label: '美国', locale: 'en-US', timezone: 'America/New_York' },
    SG: { currency: 'SGD', label: '新加坡', locale: 'en-SG', timezone: 'Asia/Singapore' },
    MY: { currency: 'MYR', label: '马来西亚', locale: 'en-MY', timezone: 'Asia/Kuala_Lumpur' }
};

/** 支持的地区代码列表 */
const SUPPORTED_REGIONS = Object.keys(REGION_CONFIG);

/** Gemini 银行卡池直付支持的地区（按优先性价比排序） */
const GEMINI_SUPPORTED_REGIONS = Object.freeze(['PH', 'ID', 'US']);

/** Claude 银行卡池直付支持的地区（US 默认免税直付美元） */
const CLAUDE_SUPPORTED_REGIONS = Object.freeze(['US', 'SG', 'PH', 'ID', 'MY']);

/**
 * Gemini 各套餐按币种设置的硬性扣款上限（防止账号原付款资料为高价区导致误扣）
 */
const GEMINI_PRICE_CAPS = Object.freeze({
    gemini_ai_pro: Object.freeze({
        PHP: 1350,
        IDR: 360000,
        USD: 25
    }),
    gemini_ultra_5x: Object.freeze({
        PHP: 7500,
        IDR: 1850000,
        USD: 125
    }),
    gemini_ultra_20x: Object.freeze({
        PHP: 14000,
        IDR: 3100000,
        USD: 260
    }),
    gemini_ai_ultra: Object.freeze({
        PHP: 14000,
        IDR: 3100000,
        USD: 260
    })
});

/**
 * Claude 各套餐按币种设置的硬性扣款上限（防止误选年付或错档导致超额扣款）
 */
const CLAUDE_PRICE_CAPS = Object.freeze({
    claude_pro: Object.freeze({
        USD: 25,
        PHP: 1450,
        IDR: 400000,
        SGD: 35,
        MYR: 115
    }),
    claude_max_5x: Object.freeze({
        USD: 115,
        PHP: 6800,
        IDR: 2150000,
        SGD: 155,
        MYR: 520
    }),
    claude_max_20x: Object.freeze({
        USD: 225,
        PHP: 13500,
        IDR: 4200000,
        SGD: 310,
        MYR: 1050
    })
});

function isGeminiSupportedRegion(regionCode) {
    return GEMINI_SUPPORTED_REGIONS.includes(String(regionCode || '').trim().toUpperCase());
}

function isClaudeSupportedRegion(regionCode) {
    return CLAUDE_SUPPORTED_REGIONS.includes(String(regionCode || '').trim().toUpperCase());
}

function getGeminiPriceCap(planType, currency) {
    const planCaps = GEMINI_PRICE_CAPS[String(planType || '').trim()];
    if (!planCaps) return null;
    const cur = String(currency || '').trim().toUpperCase();
    return Object.hasOwn(planCaps, cur) ? planCaps[cur] : null;
}

function getClaudePriceCap(planType, currency) {
    const planCaps = CLAUDE_PRICE_CAPS[String(planType || '').trim()];
    if (!planCaps) return null;
    const cur = String(currency || '').trim().toUpperCase();
    return Object.hasOwn(planCaps, cur) ? planCaps[cur] : null;
}

function checkGeminiPriceCap(planType, currency, amount) {
    const cur = String(currency || '').trim().toUpperCase();
    const num = Number(amount);
    if (!cur || !Number.isFinite(num) || num <= 0) {
        return { ok: false, cap: null, reason: '未能识别页面扣款金额或币种，已拒绝继续支付' };
    }
    const cap = getGeminiPriceCap(planType, cur);
    if (cap == null) {
        return { ok: false, cap: null, reason: `不支持的 Gemini 结算币种 ${cur}（仅允许 PHP / IDR / USD）` };
    }
    if (num > cap) {
        return {
            ok: false,
            cap,
            reason: `页面金额 ${cur} ${num} 超过该套餐上限 ${cur} ${cap}（账号付款资料地区可能与目标地区不符）`
        };
    }
    return { ok: true, cap };
}

function checkClaudePriceCap(planType, currency, amount) {
    const cur = String(currency || '').trim().toUpperCase();
    const num = Number(amount);
    if (!cur || !Number.isFinite(num) || num <= 0) {
        return { ok: false, cap: null, reason: '未能识别 Claude 页面扣款金额或币种，已拒绝继续支付' };
    }
    const cap = getClaudePriceCap(planType, cur);
    if (cap == null) {
        return { ok: false, cap: null, reason: `不支持的 Claude 结算币种 ${cur}（仅允许 USD / PHP / IDR / SGD / MYR）` };
    }
    if (num > cap) {
        return {
            ok: false,
            cap,
            reason: `Claude 页面金额 ${cur} ${num} 超过该套餐月付上限 ${cur} ${cap}（可能误选年付或错档，已拦截）`
        };
    }
    return { ok: true, cap };
}

/** 默认支付地区 */
const DEFAULT_REGION = 'PH';

const PLAN_TYPE_LABELS = {
    plus: 'ChatGPT Plus',
    pro_5x: 'ChatGPT Pro 100',
    pro_20x: 'ChatGPT Pro 200',
    pro_500: 'ChatGPT Pro 500',
    gemini_ai_pro: 'Google AI Pro（Gemini）',
    gemini_ultra_5x: 'Google AI Ultra 5x（Gemini）',
    gemini_ultra_20x: 'Google AI Ultra 20x（Gemini）',
    gemini_ai_ultra: 'Google AI Ultra（Gemini）',
    claude_pro: 'Claude Pro',
    claude_max_5x: 'Claude Max 5x',
    claude_max_20x: 'Claude Max 20x'
};

/**
 * 检查地区代码是否在支持列表中
 * @param {string} regionCode - 地区代码
 * @returns {boolean}
 */
function isSupportedRegion(regionCode) {
    return SUPPORTED_REGIONS.includes(String(regionCode || '').toUpperCase());
}

/**
 * 获取指定地区的配置（currency, label）
 * @param {string} regionCode - 地区代码
 * @returns {{ currency: string, label: string, locale: string, timezone: string } | null}
 */
function getRegionConfig(regionCode) {
    const code = String(regionCode || '').toUpperCase();
    return REGION_CONFIG[code] || null;
}

function getRegionBilling(regionCode) {
    const cfg = getRegionConfig(regionCode);
    if (!cfg) {
        return null;
    }
    const code = String(regionCode || '').toUpperCase();
    return {
        country: code,
        currency: cfg.currency,
        label: cfg.label
    };
}

function getRegionBrowserProfile(regionCode) {
    const cfg = getRegionConfig(regionCode) || REGION_CONFIG[DEFAULT_REGION];
    return {
        locale: cfg.locale,
        timezoneId: cfg.timezone
    };
}

function getPlanTypeLabel(planType) {
    return PLAN_TYPE_LABELS[planType] || PLAN_TYPE_LABELS.plus;
}

module.exports = {
    REGION_CONFIG,
    SUPPORTED_REGIONS,
    GEMINI_SUPPORTED_REGIONS,
    CLAUDE_SUPPORTED_REGIONS,
    GEMINI_PRICE_CAPS,
    CLAUDE_PRICE_CAPS,
    DEFAULT_REGION,
    PLAN_TYPE_LABELS,
    isSupportedRegion,
    isGeminiSupportedRegion,
    isClaudeSupportedRegion,
    getGeminiPriceCap,
    getClaudePriceCap,
    checkGeminiPriceCap,
    checkClaudePriceCap,
    getRegionConfig,
    getRegionBilling,
    getRegionBrowserProfile,
    getPlanTypeLabel
};
