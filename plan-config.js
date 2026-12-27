'use strict';
// Existing CDK identifiers remain valid; checkout plan names match ChatGPT's live PlanName enum.
const PLAN_NAME_MAP = Object.freeze({ plus: 'chatgptplusplan', pro_5x: 'chatgptprolite', pro_20x: 'chatgptpro', pro_500: 'chatgptpromax' });
const API_PLAN_MAP = Object.freeze({ plus: 'plus', pro_5x: 'pro5x', pro_20x: 'pro20x' });
const PRO_500_PROVIDER_NAMES = new Set(['chatgptpromax', 'chatgptpro500']);
const GEMINI_AI_PRO = 'gemini_ai_pro';
const GEMINI_ULTRA_5X = 'gemini_ultra_5x';
const GEMINI_ULTRA_20X = 'gemini_ultra_20x';
const GEMINI_AI_ULTRA = 'gemini_ai_ultra';
const GEMINI_PLAN_CONFIG = Object.freeze({
    [GEMINI_AI_PRO]: Object.freeze({
        planType: GEMINI_AI_PRO,
        planName: 'google_ai_pro',
        label: 'Google AI Pro',
        defaultRegion: 'PH',
        regions: Object.freeze(['PH', 'ID', 'US']),
        isUltra: false,
        tierOptionPattern: null,
        titlePatterns: Object.freeze([/Google\s+AI\s+Pro/i, /AI\s+Premium/i, /Gemini\s+Advanced/i]),
        excludePatterns: Object.freeze([/Google\s+AI\s+Ultra/i])
    }),
    [GEMINI_ULTRA_5X]: Object.freeze({
        planType: GEMINI_ULTRA_5X,
        planName: 'google_ai_ultra_5x',
        label: 'Google AI Ultra 5x',
        defaultRegion: 'PH',
        regions: Object.freeze(['PH', 'ID', 'US']),
        isUltra: true,
        tierOptionPattern: /5x\s*limits|\b5x\b/i,
        titlePatterns: Object.freeze([/Google\s+AI\s+Ultra/i, /AI\s+Ultra/i]),
        excludePatterns: Object.freeze([])
    }),
    [GEMINI_ULTRA_20X]: Object.freeze({
        planType: GEMINI_ULTRA_20X,
        planName: 'google_ai_ultra_20x',
        label: 'Google AI Ultra 20x',
        defaultRegion: 'PH',
        regions: Object.freeze(['PH', 'ID', 'US']),
        isUltra: true,
        tierOptionPattern: /20x\s*limits|\b20x\b/i,
        titlePatterns: Object.freeze([/Google\s+AI\s+Ultra/i, /AI\s+Ultra/i]),
        excludePatterns: Object.freeze([])
    }),
    [GEMINI_AI_ULTRA]: Object.freeze({
        planType: GEMINI_AI_ULTRA,
        planName: 'google_ai_ultra',
        label: 'Google AI Ultra',
        defaultRegion: 'PH',
        regions: Object.freeze(['PH', 'ID', 'US']),
        isUltra: true,
        tierOptionPattern: /20x\s*limits|\b20x\b/i,
        titlePatterns: Object.freeze([/Google\s+AI\s+Ultra/i, /AI\s+Ultra/i]),
        excludePatterns: Object.freeze([])
    })
});
const CLAUDE_PRO = 'claude_pro';
const CLAUDE_MAX_5X = 'claude_max_5x';
const CLAUDE_MAX_20X = 'claude_max_20x';
const CLAUDE_PLAN_CONFIG = Object.freeze({
    [CLAUDE_PRO]: Object.freeze({
        planType: CLAUDE_PRO,
        planName: 'claude_pro',
        label: 'Claude Pro',
        defaultRegion: 'US',
        regions: Object.freeze(['US', 'SG', 'PH', 'ID', 'MY']),
        tierRank: 1,
        isMax: false,
        tierOptionPattern: null,
        expectedUsd: 20,
        titlePatterns: Object.freeze([/\bPro\b/i, /Claude\s+Pro/i])
    }),
    [CLAUDE_MAX_5X]: Object.freeze({
        planType: CLAUDE_MAX_5X,
        planName: 'claude_max_5x',
        label: 'Claude Max 5x',
        defaultRegion: 'US',
        regions: Object.freeze(['US', 'SG', 'PH', 'ID', 'MY']),
        tierRank: 2,
        isMax: true,
        tierOptionPattern: /5x|\$100|100\s*\/\s*m/i,
        expectedUsd: 100,
        titlePatterns: Object.freeze([/\bMax\b/i, /Claude\s+Max/i])
    }),
    [CLAUDE_MAX_20X]: Object.freeze({
        planType: CLAUDE_MAX_20X,
        planName: 'claude_max_20x',
        label: 'Claude Max 20x',
        defaultRegion: 'US',
        regions: Object.freeze(['US', 'SG', 'PH', 'ID', 'MY']),
        tierRank: 3,
        isMax: true,
        tierOptionPattern: /20x|\$200|200\s*\/\s*m|10x/i,
        expectedUsd: 200,
        titlePatterns: Object.freeze([/\bMax\b/i, /Claude\s+Max/i, /Claude\s+Ultra/i])
    })
});
const isGeminiPlan = type => Object.hasOwn(GEMINI_PLAN_CONFIG, type);
const isClaudePlan = type => Object.hasOwn(CLAUDE_PLAN_CONFIG, type);
const invalid = message => Object.assign(new Error(message), { status: 400 });
const unavailable = message => Object.assign(new Error(message), { status: 503 });
function planType(value = 'plus') {
    if (!isGeminiPlan(value) && !isClaudePlan(value) && !Object.hasOwn(PLAN_NAME_MAP, value)) throw invalid('不支持的套餐类型');
    return value;
}
function resolveGeminiPlan(type) {
    const key = planType(type);
    if (!isGeminiPlan(key)) throw invalid('非 Gemini 套餐类型');
    return GEMINI_PLAN_CONFIG[key];
}
function resolveClaudePlan(type) {
    const key = planType(type);
    if (!isClaudePlan(key)) throw invalid('非 Claude 套餐类型');
    return CLAUDE_PLAN_CONFIG[key];
}
function resolvePlanName(type) {
    const key = planType(type);
    if (isGeminiPlan(key)) return GEMINI_PLAN_CONFIG[key].planName;
    if (isClaudePlan(key)) return CLAUDE_PLAN_CONFIG[key].planName;
    return PLAN_NAME_MAP[key];
}
function resolveCheckoutPlan(type, override) {
    const expected = resolvePlanName(type);
    const value = String(override || '').trim();
    if (isGeminiPlan(type) && value && value !== expected) throw invalid(`Gemini 套餐必须使用 ${expected}`);
    if (isClaudePlan(type) && value && value !== expected) throw invalid(`Claude 套餐必须使用 ${expected}`);
    if (type === 'pro_500' && value && value !== expected) throw invalid(`Pro 500 必须使用 ${expected} 套餐`);
    return value || expected;
}
async function resolvePaymentPlan(api, type, apiConfig) {
    type = planType(type);
    if (isGeminiPlan(type)) {
        const cfg = GEMINI_PLAN_CONFIG[type];
        return { platform: 'gemini', planType: type, planName: cfg.planName, apiPlanKey: '', regions: cfg.regions };
    }
    if (isClaudePlan(type)) {
        const cfg = CLAUDE_PLAN_CONFIG[type];
        return { platform: 'claude', planType: type, planName: cfg.planName, apiPlanKey: '', regions: cfg.regions };
    }
    const planName = resolvePlanName(type);
    if (type !== 'pro_500') return { planName, apiPlanKey: API_PLAN_MAP[type] };
    if (apiConfig?.enabled && apiConfig.api_key) {
        const result = await api.fetchPlans(apiConfig);
        if (!result.success) throw unavailable('无法确认 Pro 500 上游套餐，请稍后重试');
        // API plan keys belong to the configured provider; never guess a purchase key.
        const matches = result.plans.filter(item => PRO_500_PROVIDER_NAMES.has(item.plan_name) && typeof item.key === 'string' && item.key.trim() && (item.enabled === true || Number(item.enabled) === 1));
        if (matches.length !== 1) throw unavailable('上游未提供唯一且已启用的 Pro 500 套餐，请联系管理员');
        return { apiPlanKey: matches[0].key, planName };
    }
    return { planName, apiPlanKey: '' };
}
module.exports = { PLAN_NAME_MAP, GEMINI_AI_PRO, GEMINI_ULTRA_5X, GEMINI_ULTRA_20X, GEMINI_AI_ULTRA, GEMINI_PLAN_CONFIG, CLAUDE_PRO, CLAUDE_MAX_5X, CLAUDE_MAX_20X, CLAUDE_PLAN_CONFIG, isGeminiPlan, isClaudePlan, planType, resolveGeminiPlan, resolveClaudePlan, resolvePlanName, resolveCheckoutPlan, resolvePaymentPlan };
