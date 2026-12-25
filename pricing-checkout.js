'use strict';

const { getRegionConfig } = require('./region-config');
const { assertChatGptLoggedIn } = require('./session-auth');
const { clearHumanVerification } = require('./human-verification');

const PRICING_URL = 'https://chatgpt.com/#pricing';

const REGION_UI_LABELS = {
    PH: ['菲律宾', 'Philippines', 'Pilipinas'],
    US: ['美国', 'United States'],
    SG: ['新加坡', 'Singapore'],
    MY: ['马来西亚', 'Malaysia']
};

const REGION_CURRENCY_HINTS = {
    PH: ['₱', 'PHP'],
    US: ['$20', '$ 20'],
    SG: ['S$', 'SGD'],
    MY: ['RM', 'MYR']
};

const REGION_PRICE_PATTERNS = {
    PH: [/₱\s*[\d,.]+/, /[\d,.]+\s*₱/, /PHP\s*[\d,.]+/i, /[\d,.]+\s*PHP/i],
    US: [/\$\s*20(?:\.00)?/, /USD\s*20/i, /\$\s*[\d,.]+(?:\s*\/)?\s*(?:month|mo)/i],
    SG: [/S\$\s*[\d,.]+/, /[\d,.]+\s*SGD/i],
    MY: [/RM\s*[\d,.]+/, /[\d,.]+\s*MYR/i]
};

const REGION_WRONG_CURRENCY = {
    PH: [/£\s*[\d,.]+/, /[\d,.]+\s*£/, /\bGBP\b/i, /United Kingdom/i, /Great Britain/i, /€\s*[\d,.]+/, /[\d,.]+\s*€/, /\bEUR\b/i, /US\$\s*[\d,.]+/, /\bUSD\b/i],
    US: [/£\s*[\d,.]+/, /₱\s*[\d,.]+/, /\bGBP\b/i, /\bPHP\b/i, /S\$\s*[\d,.]+/, /RM\s*[\d,.]+/],
    SG: [/£\s*[\d,.]+/, /₱\s*[\d,.]+/, /\$\s*20(?:\.00)?\s*(?:USD|\/)/i, /RM\s*[\d,.]+/],
    MY: [/£\s*[\d,.]+/, /₱\s*[\d,.]+/, /S\$\s*[\d,.]+/, /\$\s*20(?:\.00)?/]
};

const REGION_CURRENT_COUNTRY_HINTS = {
    PH: [/菲律宾|Philippines|Pilipinas/i],
    US: [/United States|美国(?!地区)/i],
    SG: [/Singapore|新加坡/i],
    MY: [/Malaysia|马来西亚/i]
};

const SKIP_REGION_BUTTON_TEXT = /^(Upgrade|Personal|Business|Free|Go|Plus|Pro|Pro\s*100|Pro\s*200|Pro\s*500|Start now|See all plans|Subscribe|Close|Your current plan|升级|订阅|关闭)$/i;

const PLAN_ACTION_BUTTON_RE = /^(?:Start now|Buy now|Upgrade to (?:Plus|Pro)|Get (?:Plus|Pro)|Subscribe to (?:Plus|Pro)|Upgrade|升级至\s*(?:Plus|Pro)|立即购买|立即升级|订阅)$/i;

const PRO_TIER_RADIO_PATTERNS = {
    pro_5x: /^Pro\s*100$/i,
    pro_20x: /^Pro\s*200$/i,
    pro_500: /^Pro\s*500$/i
};

const PRO_PLAN_TYPES = new Set(['pro_5x', 'pro_20x', 'pro_500']);

const PLAN_UPGRADE_PATTERNS = {
    // 不把通用 Start now / Buy now 放全局匹配，防止展开 See all plans 后误点 Go (₱300) 卡片；
    // Start now 统一走卡片内范围匹配。
    plus: [/升级至\s*Plus/i, /Upgrade to Plus/i, /Get Plus/i, /Subscribe to Plus/i, /^Buy now$/i, /^Upgrade$/i, /^立即购买$/, /^立即升级$/, /^订阅$/],
    pro_5x: [/升级至\s*Pro/i, /Upgrade to Pro/i, /Get Pro/i, /^Upgrade$/i],
    pro_20x: [/升级至\s*Pro/i, /Upgrade to Pro/i, /Get Pro/i, /^Upgrade$/i],
    pro_500: []
};

function normalizeOptionText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
}

function matchesCountryLabel(text, labels) {
    const normalized = normalizeOptionText(text).toLowerCase();
    return labels.some((label) => normalized === String(label).toLowerCase());
}

async function isBusinessTabActive(page) {
    for (const role of ['radio', 'tab']) {
        const businessControl = page.getByRole(role, { name: /^Business$/i }).first();
        if (await businessControl.isVisible({ timeout: 600 }).catch(() => false)) {
            const checked = await businessControl.getAttribute('aria-checked').catch(() => null);
            const selected = await businessControl.getAttribute('aria-selected').catch(() => null);
            const state = await businessControl.getAttribute('data-state').catch(() => null);
            if (checked === 'true' || selected === 'true' || state === 'active') {
                return true;
            }
        }
    }

    const businessCard = await page.getByText(/ChatGPT Business/i).first().isVisible({ timeout: 800 }).catch(() => false);
    const plusCard = await page.getByText(/^(?:ChatGPT )?Plus$/i).first().isVisible({ timeout: 500 }).catch(() => false);
    return businessCard && !plusCard;
}

async function isPersonalPlanView(page) {
    if (await isBusinessTabActive(page)) {
        return false;
    }

    // 新版定价页 Personal/Business 为 role="radio" (aria-checked)，旧版为 role="tab" (aria-selected)
    for (const role of ['radio', 'tab']) {
        const personalControl = page.getByRole(role, { name: /^(?:Personal|个人)$/i }).first();
        if (await personalControl.isVisible({ timeout: 600 }).catch(() => false)) {
            const checked = await personalControl.getAttribute('aria-checked').catch(() => null);
            const selected = await personalControl.getAttribute('aria-selected').catch(() => null);
            const state = await personalControl.getAttribute('data-state').catch(() => null);
            if (checked === 'true' || selected === 'true' || state === 'active') {
                return true;
            }
        }
    }

    const plusCard = await page.locator('div').filter({
        hasText: /ChatGPT Plus|^Plus$/
    }).filter({
        has: page.getByRole('button', { name: /Start now|Buy now|Upgrade|升级|Subscribe|Get|立即购买/i })
    }).first().isVisible({ timeout: 800 }).catch(() => false);

    if (plusCard) {
        return true;
    }

    const plusTitle = await page.getByText(/^ChatGPT Plus$/i).first().isVisible({ timeout: 600 }).catch(() => false);
    const plusBtn = await page.getByRole('button', { name: /Start now|Upgrade to Plus|升级至\s*Plus|Get Plus|Subscribe to Plus|Buy now/i })
        .first()
        .isVisible({ timeout: 600 })
        .catch(() => false);
    return plusTitle || plusBtn;
}

async function isBusinessPlanView(page) {
    const businessTitle = await page.getByText(/ChatGPT Business/i).first().isVisible({ timeout: 800 }).catch(() => false);
    const onPersonal = await isPersonalPlanView(page);
    return businessTitle && !onPersonal;
}

/**
 * 定价页顶部 Personal / Business 切换（Plus/Pro 都在 Personal 下）
 */
async function switchToPersonalPlans(page) {
    if (await isPersonalPlanView(page)) {
        console.log('✅ [步骤] 已在个人套餐 (Personal) 视图');
        return;
    }

    if (await isBusinessTabActive(page)) {
        console.log('🔄 [步骤] 检测到 Business 标签，正在切换到 Personal...');
    } else {
        console.log('🔄 [步骤] 正在切换到「个人 / Personal」套餐...');
    }

    const personalCandidates = [
        () => page.getByRole('radio', { name: /^Personal$/i }).first(),
        () => page.getByRole('radio', { name: /^个人$/ }).first(),
        () => page.getByRole('tab', { name: /^Personal$/i }).first(),
        () => page.getByRole('tab', { name: /^个人$/ }).first(),
        () => page.getByRole('button', { name: /^Personal$/i }).first(),
        () => page.getByRole('button', { name: /^个人$/ }).first(),
        () => page.locator('[role="tablist"] [role="tab"]').filter({ hasText: /^Personal$/i }).first(),
        () => page.locator('button').filter({ hasText: /^Personal$/ }).first(),
        () => page.locator('[role="dialog"]').getByText('Personal', { exact: true }).first(),
        () => page.getByText('Personal', { exact: true }).first()
    ];

    for (const getLocator of personalCandidates) {
        try {
            const el = getLocator();
            if (await el.isVisible({ timeout: 1200 })) {
                const checked = await el.getAttribute('aria-checked').catch(() => null);
                const selected = await el.getAttribute('aria-selected').catch(() => null);
                const pressed = await el.getAttribute('aria-pressed').catch(() => null);
                if (checked === 'true' || selected === 'true' || pressed === 'true') {
                    console.log('✅ [步骤] Personal 标签已选中');
                    return;
                }
                await el.scrollIntoViewIfNeeded().catch(() => {});
                await el.click({ timeout: 8000 });
                await page.waitForTimeout(1800);
                if (await isPersonalPlanView(page)) {
                    console.log('✅ [步骤] 已切换到个人套餐 (Personal)');
                    return;
                }
            }
        } catch (_) { /* try next */ }
    }

    if (await isBusinessPlanView(page)) {
        throw new Error('定价页停留在 Business 套餐，未能切换到 Personal，无法购买 Plus/Pro');
    }

    console.warn('[Warn] 未能确认 Personal 切换，将继续查找升级按钮');
}

async function getPricingSurface(page) {
    const dialog = page.locator('[role="dialog"]').first();
    if (await dialog.isVisible({ timeout: 2000 }).catch(() => false)) {
        return dialog;
    }
    return page.locator('main').first();
}

async function readPricingSurfaceText(page) {
    const surface = await getPricingSurface(page);
    let text = String(await surface.innerText({ timeout: 5000 }).catch(() => '') || '');
    // 某些布局下定价容器只包含左侧免费版，价格在右侧 Plus 卡片里；
    // 若容器文本里没有任何价格/货币符号，回退读取整页文本。
    if (!/(?:US\$|S\$|HK\$|RM|₱|\$\s*\d)/.test(text)) {
        const bodyText = String(await page.locator('body').innerText({ timeout: 5000 }).catch(() => '') || '');
        if (bodyText.length > text.length) {
            text = bodyText;
        }
    }
    return text;
}

async function scrollPricingSurface(page) {
    const surface = await getPricingSurface(page);
    await surface.evaluate((node) => {
        node.scrollTop = node.scrollHeight;
    }).catch(() => {});
    await page.evaluate(() => {
        window.scrollTo(0, document.body.scrollHeight);
    }).catch(() => {});
    await page.waitForTimeout(600);
}

async function pageShowsTargetRegionPricing(page, regionCode) {
    const code = String(regionCode || 'PH').toUpperCase();
    const normalize = (value) => String(value || '')
        .replace(/[\u00a0\u2009\u202f]/g, ' ')
        .replace(/(US\$|S\$|HK\$|RM|₱|\$)\s+(?=\d)/g, '$1');
    // 统一不同排版：US$ 20 / US$20 / 全角空格 / 窄空格，避免因空格导致误判
    let text = normalize(await readPricingSurfaceText(page));
    const positive = REGION_PRICE_PATTERNS[code] || [];
    // 定价容器可能只包含左侧免费版（US$0），右侧 Plus 卡片价格在容器外；
    // 表面文本匹配不到目标价格时，回退读取整页文本。
    if (!positive.some((pattern) => pattern.test(text))) {
        const bodyText = normalize(await page.locator('body').innerText({ timeout: 5000 }).catch(() => ''));
        if (bodyText.length > text.length) {
            text = bodyText;
        }
    }
    const negative = REGION_WRONG_CURRENCY[code] || [];
    const countryHints = REGION_CURRENT_COUNTRY_HINTS[code] || [];

    const hasPositivePrice = positive.some((pattern) => pattern.test(text));
    const hasWrongCurrency = negative.some((pattern) => pattern.test(text));
    const hasCountryLabel = countryHints.some((pattern) => pattern.test(text));

    if (hasWrongCurrency) {
        return false;
    }
    if (hasPositivePrice) {
        return true;
    }
    if (hasCountryLabel && !hasWrongCurrency) {
        const looseHints = REGION_CURRENCY_HINTS[code] || [];
        if (looseHints.some((hint) => text.includes(hint))) {
            return true;
        }
    }
    return false;
}

const ALL_COUNTRY_NAME_PATTERN = /^(United Kingdom|Philippines|United States|Singapore|Malaysia|Afghanistan|Algeria|Andorra|Albania|Australia|Canada|Japan|China|菲律宾)$/i;

async function isRegionMenuOpen(page) {
    const viewport = page.locator('[data-radix-scroll-area-viewport]').last();
    if (await viewport.isVisible({ timeout: 500 }).catch(() => false)) {
        return true;
    }
    const listbox = page.locator('[role="listbox"]').first();
    if (await listbox.isVisible({ timeout: 500 }).catch(() => false)) {
        return true;
    }
    return false;
}

async function closeRegionMenuIfOpen(page) {
    if (!(await isRegionMenuOpen(page))) {
        return;
    }
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);
}

async function openRegionPicker(page) {
    if (await isRegionMenuOpen(page)) {
        console.log('[Info] 地区选择器已打开');
        return true;
    }

    const surface = await getPricingSurface(page);
    await scrollPricingSurface(page);

    const triggerCandidates = [
        surface.locator('button[aria-haspopup="listbox"]').last(),
        surface.locator('button[aria-haspopup="listbox"]').first(),
        surface.locator('button[aria-haspopup="menu"]').last(),
        surface.locator('button[aria-expanded]').filter({ hasText: ALL_COUNTRY_NAME_PATTERN }).last(),
        surface.locator('[role="dialog"] button').filter({ hasText: ALL_COUNTRY_NAME_PATTERN }).last()
    ];

    for (const trigger of triggerCandidates) {
        try {
            if (!(await trigger.isVisible({ timeout: 1200 }).catch(() => false))) {
                continue;
            }
            const inListbox = await trigger.evaluate((node) => Boolean(node.closest('[role="listbox"]'))).catch(() => false);
            if (inListbox) {
                continue;
            }
            const text = normalizeOptionText(await trigger.innerText().catch(() => ''));
            if (!text || SKIP_REGION_BUTTON_TEXT.test(text)) {
                continue;
            }
            await trigger.scrollIntoViewIfNeeded().catch(() => {});
            await trigger.click({ timeout: 8000 });
            await page.waitForTimeout(900);
            if (await isRegionMenuOpen(page)) {
                console.log(`[Info] 已打开地区选择器 (${text.slice(0, 40)})`);
                return true;
            }
        } catch (_) { /* try next */ }
    }

    return false;
}

async function getCountryScrollViewport(page) {
    const viewport = page.locator('[data-radix-scroll-area-viewport]').last();
    if (await viewport.isVisible({ timeout: 1000 }).catch(() => false)) {
        return viewport;
    }

    const listbox = page.locator('[role="listbox"]').first();
    if (await listbox.isVisible({ timeout: 1000 }).catch(() => false)) {
        return listbox;
    }

    return null;
}

async function clickExactCountryInViewport(viewport, labels) {
    return viewport.evaluate((root, labelList) => {
        const normalize = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const wanted = labelList.map(normalize);
        const elements = Array.from(root.querySelectorAll('[role="option"], [data-index], button, li, div'));

        for (const el of elements) {
            if (!root.contains(el)) {
                continue;
            }
            const lines = String(el.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
            if (lines.length !== 1) {
                continue;
            }
            const text = normalize(lines[0]);
            if (!wanted.includes(text)) {
                continue;
            }
            const childHasSame = Array.from(el.children).some((child) => {
                const childLines = String(child.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
                return childLines.length === 1 && normalize(childLines[0]) === text;
            });
            if (childHasSame) {
                continue;
            }
            el.scrollIntoView({ block: 'center' });
            el.click();
            return lines[0];
        }
        return '';
    }, labels).catch(() => '');
}

async function scrollVirtualCountryList(page, labels) {
    const targets = (labels || []).map((item) => String(item || '').trim()).filter(Boolean);
    if (!targets.length) {
        return false;
    }

    const viewport = await getCountryScrollViewport(page);
    if (!viewport) {
        console.warn('[Warn] 未找到可滚动的国家列表容器');
        return false;
    }

    await viewport.evaluate((node) => {
        node.scrollTop = 0;
    }).catch(() => {});
    await page.waitForTimeout(250);

    const jumpRatio = targets.some((label) => /philippines|pilipinas|菲律宾/i.test(label)) ? 0.58 : 0.5;
    await viewport.evaluate((node, ratio) => {
        node.scrollTop = Math.floor(node.scrollHeight * ratio);
    }, jumpRatio).catch(() => {});
    await page.waitForTimeout(300);

    for (let step = 0; step < 160; step += 1) {
        for (const label of targets) {
            const opt = viewport.getByText(new RegExp(`^${escapeRegExp(label)}$`, 'i')).first();
            if ((await opt.count()) > 0) {
                try {
                    await opt.scrollIntoViewIfNeeded({ timeout: 4000 }).catch(() => {});
                    if (await opt.isVisible({ timeout: 300 }).catch(() => false)) {
                        await opt.click({ timeout: 8000 });
                        console.log(`✅ [步骤] Playwright 文本匹配选中: ${label}`);
                        return true;
                    }
                } catch (_) { /* continue scrolling */ }
            }
        }

        const picked = await clickExactCountryInViewport(viewport, targets);
        if (picked) {
            console.log(`✅ [步骤] 虚拟列表第 ${step + 1} 步选中: ${picked}`);
            return true;
        }

        const visibleTexts = await viewport.evaluate((root) => {
            return Array.from(root.querySelectorAll('[role="option"], button, li'))
                .map((el) => String(el.innerText || '').split('\n')[0].trim())
                .filter(Boolean)
                .slice(0, 8);
        }).catch(() => []);
        if (step === 0 || step % 15 === 0) {
            console.log(`[Info] 滚动第 ${step + 1} 步，可见: ${visibleTexts.join(' | ') || '(empty)'}`);
        }

        const atBottom = await viewport.evaluate((node) => {
            const before = node.scrollTop;
            node.scrollTop += Math.max(72, Math.floor(node.clientHeight * 0.32));
            return node.scrollTop <= before;
        }).catch(() => true);

        await page.waitForTimeout(90);
        if (atBottom) {
            break;
        }
    }

    await viewport.hover().catch(() => {});
    for (let wheel = 0; wheel < 80; wheel += 1) {
        const picked = await clickExactCountryInViewport(viewport, targets);
        if (picked) {
            console.log(`✅ [步骤] 滚轮后选中: ${picked}`);
            return true;
        }
        await page.mouse.wheel(0, 280);
        await page.waitForTimeout(60);
    }

    return false;
}

async function scrollAndSelectCountryOption(page, labels) {
    const targets = (labels || []).map((item) => String(item || '').trim()).filter(Boolean);
    if (!targets.length) {
        return false;
    }

    if (!(await isRegionMenuOpen(page))) {
        return false;
    }

    console.log(`[Info] 开始在虚拟列表中查找: ${targets.join(' / ')}`);

    if (await scrollVirtualCountryList(page, targets)) {
        return true;
    }

    for (const label of targets) {
        if (await tryKeyboardCountryFilter(page, label)) {
            return true;
        }
    }

    return false;
}

async function clickRegionOption(page, label) {
    if (await scrollAndSelectCountryOption(page, [label])) {
        return true;
    }

    const optionLocators = [
        page.getByRole('option', { name: new RegExp(`^${escapeRegExp(label)}$`, 'i') }),
        page.getByRole('menuitem', { name: new RegExp(escapeRegExp(label), 'i') }),
        page.getByRole('radio', { name: new RegExp(escapeRegExp(label), 'i') }),
        page.getByRole('button', { name: new RegExp(`^${escapeRegExp(label)}$`, 'i') }),
        page.locator(`[role="option"]:has-text("${label}")`),
        page.locator(`[role="menuitem"]:has-text("${label}")`),
        page.locator(`li:has-text("${label}")`)
    ];

    for (const locator of optionLocators) {
        try {
            const el = locator.first();
            if ((await el.count()) === 0) {
                continue;
            }
            await el.scrollIntoViewIfNeeded({ timeout: 8000 }).catch(() => {});
            if (await el.isVisible({ timeout: 1200 })) {
                await el.click({ timeout: 8000 });
                return true;
            }
        } catch (_) { /* try next */ }
    }
    return false;
}

function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function tryKeyboardCountryFilter(page, label) {
    const typeText = String(label || '').trim();
    if (!typeText) {
        return false;
    }

    const viewport = await getCountryScrollViewport(page);
    if (!viewport) {
        return false;
    }

    try {
        await viewport.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(150);
        await page.keyboard.press('Home').catch(() => {});
        await page.waitForTimeout(100);
        await page.keyboard.type(typeText, { delay: 60 });
        await page.waitForTimeout(500);

        const picked = await clickExactCountryInViewport(viewport, [label]);
        if (picked) {
            console.log(`✅ [步骤] 键盘筛选后已选择: ${picked}`);
            return true;
        }

        const option = page.getByRole('option', { name: new RegExp(`^${escapeRegExp(label)}$`, 'i') }).first();
        if (await option.isVisible({ timeout: 1200 }).catch(() => false)) {
            await option.click({ timeout: 8000 });
            console.log(`✅ [步骤] 键盘筛选后已选择: ${label}`);
            return true;
        }
    } catch (_) { /* ignore */ }

    return false;
}

async function readSelectedCountryLabel(page) {
    const surface = await getPricingSurface(page);
    const trigger = surface.locator('button').filter({
        hasText: /Philippines|United Kingdom|Algeria|United States|Singapore|Malaysia|Afghanistan|菲律宾/i
    }).last();
    if (await trigger.isVisible({ timeout: 1000 }).catch(() => false)) {
        return normalizeOptionText(await trigger.innerText().catch(() => ''));
    }
    return '';
}

async function selectRegionOption(page, regionCode) {
    const code = String(regionCode || 'PH').toUpperCase();
    const labels = REGION_UI_LABELS[code] || [];
    const preferredLabels = labels.filter((label) => label.length > 2);

    const search = page.locator('input[type="search"], input[placeholder*="Search" i], input[placeholder*="搜索" i]').first();
    if (await search.isVisible({ timeout: 1500 }).catch(() => false)) {
        for (const label of preferredLabels) {
            await search.fill('').catch(() => {});
            await search.fill(label).catch(() => {});
            await page.waitForTimeout(700);
            const viewport = await getCountryScrollViewport(page);
            const picked = viewport
                ? await clickExactCountryInViewport(viewport, [label])
                : '';
            if (picked) {
                console.log(`✅ [步骤] 已通过搜索框选择地区: ${picked}`);
                return verifySelectedCountry(page, preferredLabels);
            }
        }
    }

    if (await scrollAndSelectCountryOption(page, preferredLabels)) {
        return verifySelectedCountry(page, preferredLabels);
    }

    return false;
}

async function verifySelectedCountry(page, labels) {
    await page.waitForTimeout(800);
    const selected = await readSelectedCountryLabel(page);
    if (selected && matchesCountryLabel(selected, labels)) {
        console.log(`✅ [步骤] 地区选择已确认: ${selected}`);
        return true;
    }
    if (selected) {
        console.warn(`[Warn] 地区选择校验失败，当前显示: ${selected}，期望: ${labels.join(' / ')}`);
        return false;
    }
    return true;
}

/** @deprecated 使用 pageShowsTargetRegionPricing */
async function pageShowsCurrency(page, regionCode) {
    return pageShowsTargetRegionPricing(page, regionCode);
}

async function waitForPricingPage(page, timeout = 60000) {
    await page.goto(PRICING_URL, { waitUntil: 'domcontentloaded', timeout });
    await page.waitForLoadState('networkidle', { timeout: 30000 }).catch(() => {});
    await page.getByText(/Upgrade your plan|升级你的套餐|See all plans|Start now|Buy now/i)
        .first()
        .waitFor({ state: 'visible', timeout: 15000 })
        .catch(() => {});
    await page.waitForTimeout(1500);

    await clearHumanVerification(page, { phase: 'pricing-page', maxWaitMs: 120000 });

    await assertChatGptLoggedIn(page, '定价页');

    const url = page.url();
    if (!url.includes('chatgpt.com')) {
        throw new Error(`定价页打开失败，当前 URL: ${url}`);
    }
    console.log('✅ [步骤] 已打开 ChatGPT 定价页 (#pricing)');
}

/**
 * 新版 #pricing 默认只展示 Free 和 Plus，需要点击 "See all plans" 才会展开 Go 和 Pro 档位。
 */
async function expandAllPlansIfNeeded(page) {
    const seeAll = page.getByRole('button', { name: /See all plans|查看所有套餐|查看全部套餐/i }).first();
    const appeared = await seeAll.waitFor({ state: 'visible', timeout: 4000 }).then(() => true).catch(() => false);
    if (!appeared) {
        return false;
    }
    await seeAll.scrollIntoViewIfNeeded().catch(() => {});
    await seeAll.click({ timeout: 10000 });
    await page.getByRole('radio', { name: /^Pro\s*(?:100|200|500)$/i })
        .first()
        .waitFor({ state: 'visible', timeout: 8000 })
        .catch(() => {});
    await page.waitForTimeout(800);
    console.log('✅ [步骤] 已展开全部套餐 (See all plans)');
    return true;
}

/**
 * 从套餐卡片内锚点（如 Pro 100/200/500 单选或 Plus 标题）向上找到包含唯一升级按钮的卡片并点击，
 * 避免展开 See all plans 后误点 Go (₱300) 或其它档位卡片的同名 "Start now" 按钮。
 */
async function clickActionButtonNearAnchor(anchorLocator) {
    const handle = await anchorLocator.evaluateHandle((anchor, patternSource) => {
        const re = new RegExp(patternSource, 'i');
        let node = anchor;
        for (let depth = 0; depth < 12 && node; depth += 1) {
            const buttons = [...node.querySelectorAll('button')].filter((btn) => {
                if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
                if (btn.getAttribute('role') === 'radio' || btn.getAttribute('role') === 'tab') return false;
                const text = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
                return re.test(text);
            });
            if (buttons.length === 1) {
                return buttons[0];
            }
            if (buttons.length > 1) {
                return null;
            }
            node = node.parentElement;
        }
        return null;
    }, PLAN_ACTION_BUTTON_RE.source);

    const btnElement = handle.asElement();
    if (!btnElement) {
        await handle.dispose().catch(() => {});
        return false;
    }
    try {
        await btnElement.scrollIntoViewIfNeeded().catch(() => {});
        await btnElement.click({ timeout: 10000 });
        return true;
    } finally {
        await handle.dispose().catch(() => {});
    }
}

/**
 * 在新版 #pricing 页面选择 Pro 100 / Pro 200 / Pro 500 单选档位并点击 Pro 卡片内的 Start now 按钮。
 */
async function clickProTierUpgrade(page, plan) {
    const radioPattern = PRO_TIER_RADIO_PATTERNS[plan];
    if (!radioPattern) {
        return false;
    }
    await expandAllPlansIfNeeded(page);

    const radio = page.getByRole('radio', { name: radioPattern }).first();
    const visible = await radio.waitFor({ state: 'visible', timeout: 6000 }).then(() => true).catch(() => false);
    if (!visible) {
        return false;
    }

    await radio.scrollIntoViewIfNeeded().catch(() => {});
    await radio.click({ timeout: 10000 });
    await page.waitForTimeout(600);

    const checked = await radio.getAttribute('aria-checked').catch(() => null);
    if (checked !== 'true') {
        throw new Error(`未能确认选中 ${plan} 单选档位 (${radioPattern})`);
    }
    console.log(`✅ [步骤] 已选中 Pro 档位: ${radioPattern}`);

    if (await clickActionButtonNearAnchor(radio)) {
        console.log(`✅ [步骤] 已点击 Pro 卡片升级按钮 (${plan})`);
        return true;
    }
    throw new Error(`已选中 ${plan} 档位，但未找到对应的 Pro 卡片升级按钮`);
}

/**
 * 在新版 #pricing 页面精准点击 Plus 卡片内的 Start now / Buy now / Upgrade 按钮（避免误点 Go）。
 */
async function clickPlusCardUpgrade(page) {
    const headingCandidates = [
        page.getByText(/^ChatGPT Plus$/i).first(),
        page.getByText(/^Plus$/).first()
    ];
    for (const heading of headingCandidates) {
        if (await heading.isVisible({ timeout: 2000 }).catch(() => false)) {
            if (await clickActionButtonNearAnchor(heading)) {
                console.log('✅ [步骤] 已点击 Plus 卡片升级按钮');
                return true;
            }
        }
    }
    return false;
}

/**
 * 在定价页选择账单地区（Personal 视图下，右下角/弹窗内地区切换）
 */
async function selectPricingRegion(page, regionCode) {
    const code = String(regionCode || 'PH').toUpperCase();
    const regionConfig = getRegionConfig(code);
    console.log(`🌏 [步骤] 正在选择账单地区: ${regionConfig?.label || code}...`);

    if (await pageShowsTargetRegionPricing(page, code)) {
        console.log(`✅ [步骤] 定价页已显示目标地区价格 (${code})，跳过地区切换`);
        return;
    }

    const surfacePreview = (await readPricingSurfaceText(page)).replace(/\s+/g, ' ').slice(0, 120);
    console.log(`[Info] 当前定价页片段: ${surfacePreview}`);

    for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (await pageShowsTargetRegionPricing(page, code)) {
            console.log(`✅ [步骤] 定价页已显示目标地区价格 (${code})`);
            return;
        }

        if (attempt > 1) {
            console.log(`[Warn] 地区切换重试 ${attempt}/3...`);
            await closeRegionMenuIfOpen(page);
            await scrollPricingSurface(page);
        }

        let menuOpen = await isRegionMenuOpen(page);
        if (!menuOpen) {
            menuOpen = await openRegionPicker(page);
        }

        if (menuOpen || await isRegionMenuOpen(page)) {
            const selected = await selectRegionOption(page, code);
            if (!selected) {
                console.warn(`[Warn] 地区菜单已打开，但未找到 ${code} 对应选项（将尝试滚动列表）`);
            } else {
                await page.waitForTimeout(2500);
            }
        } else {
            console.warn('[Warn] 未能打开地区选择器，尝试直接滚动/点击目标地区');
            await selectRegionOption(page, code);
            await page.waitForTimeout(1500);
        }

        await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(1000);

        if (await pageShowsTargetRegionPricing(page, code)) {
            console.log(`✅ [步骤] 已切换到目标地区: ${regionConfig?.label || code}`);
            return;
        }
    }

    const finalText = (await readPricingSurfaceText(page)).replace(/\s+/g, ' ').slice(0, 160);
    throw new Error(`无法将定价页切换到目标地区 ${code}（${regionConfig?.label || code}），请检查后台支付地区设置。当前页面: ${finalText}`);
}

/**
 * 点击对应套餐的升级按钮
 */
async function clickPlanUpgrade(page, planType) {
    const plan = String(planType || 'plus').toLowerCase();
    const patterns = PLAN_UPGRADE_PATTERNS[plan] || PLAN_UPGRADE_PATTERNS.plus;
    console.log(`📦 [步骤] 正在点击升级按钮 (套餐: ${plan})...`);

    if (!page || typeof page.getByRole !== 'function') {
        if (plan === 'pro_500') {
            throw new Error('Pro 500 未找到独立 Pro 500 档位按钮，禁止通用 Pro 按钮回退');
        }
        throw new Error(`未找到 ${plan} 套餐的升级按钮，请确认账号可升级且 Session 已登录`);
    }

    await assertChatGptLoggedIn(page, '升级前');
    await switchToPersonalPlans(page);
    await page.waitForTimeout(800);

    // 1. 新版 #pricing：Pro 100 / Pro 200 / Pro 500 先展开 See all plans 再精准勾选单选档位
    if (PRO_PLAN_TYPES.has(plan)) {
        if (await clickProTierUpgrade(page, plan)) {
            return;
        }
        if (plan === 'pro_500') {
            throw new Error('Pro 500 未找到独立 Pro 500 档位按钮，禁止通用 Pro 按钮回退');
        }
    }

    // 2. 新版 #pricing：Plus 优先按 Plus 卡片范围精准点击（避免展开后误点 Go 的 Start now）
    if (plan === 'plus') {
        if (await clickPlusCardUpgrade(page)) {
            return;
        }
    }

    for (const pattern of patterns) {
        try {
            const btn = page.getByRole('button', { name: pattern }).first();
            if (await btn.isVisible({ timeout: 4000 })) {
                await btn.scrollIntoViewIfNeeded().catch(() => {});
                await btn.click({ timeout: 10000 });
                console.log(`✅ [步骤] 已点击升级按钮: ${pattern}`);
                return;
            }
        } catch (_) { /* try next */ }
    }

    const cardTitle = plan === 'plus' ? /ChatGPT Plus/i : /ChatGPT Pro/i;
    try {
        const card = page.locator('div').filter({ hasText: cardTitle }).filter({ has: page.getByRole('button') }).first();
        const btn = card.getByRole('button').filter({ hasText: /Start now|升级|Upgrade|Subscribe|Get|Buy now|购买/i }).first();
        if (await btn.isVisible({ timeout: 3000 })) {
            await btn.scrollIntoViewIfNeeded().catch(() => {});
            await btn.click({ timeout: 10000 });
            console.log('✅ [步骤] 已点击套餐卡片内的升级按钮');
            return;
        }
    } catch (_) { /* fall through */ }

    if (plan === 'plus') {
        try {
            const plusCard = page.locator('div').filter({ has: page.getByText(/ChatGPT Plus|^Plus$/i) }).filter({
                has: page.getByRole('button', { name: /^Start now$|^Upgrade$|^升级$|^Buy now$|^立即购买$/i })
            }).first();
            const upgradeBtn = plusCard.getByRole('button', { name: /^Start now$|^Upgrade$|^升级$|^Buy now$|^立即购买$/i }).first();
            if (await upgradeBtn.isVisible({ timeout: 3000 })) {
                await upgradeBtn.scrollIntoViewIfNeeded().catch(() => {});
                await upgradeBtn.click({ timeout: 10000 });
                console.log('✅ [步骤] 已点击 Plus 卡片升级按钮');
                return;
            }
        } catch (_) { /* fall through */ }
    }

    const fallbackSelectors = plan === 'plus'
        ? [
            'button:has-text("升级至 Plus")',
            'button:has-text("Upgrade to Plus")',
            'button:has-text("Buy now")',
            '[role="dialog"] >> text=ChatGPT Plus >> .. >> .. >> button:has-text("Upgrade")',
            'text=ChatGPT Plus >> xpath=ancestor::div[.//button[contains(., "Upgrade") or contains(., "升级")]][1] >> button'
        ]
        : [
            'button:has-text("升级至 Pro")',
            'button:has-text("Upgrade to Pro")',
            'text=ChatGPT Pro >> xpath=ancestor::div[.//button[contains(., "Buy now")]][1] >> button',
            'text=ChatGPT Pro >> xpath=ancestor::div[.//button[contains(., "Upgrade") or contains(., "升级")]][1] >> button'
        ];

    for (const sel of fallbackSelectors) {
        try {
            const btn = page.locator(sel).first();
            if (await btn.isVisible({ timeout: 3000 })) {
                await btn.scrollIntoViewIfNeeded().catch(() => {});
                await btn.click({ timeout: 10000 });
                console.log(`✅ [步骤] 已点击升级按钮 (${sel})`);
                return;
            }
        } catch (_) { /* try next */ }
    }

    const onLogin = await page.locator('text=Sign in with Google').isVisible({ timeout: 1000 }).catch(() => false);
    if (onLogin) {
        throw new Error('Session 未生效：定价页显示 Google 登录，无法点击升级按钮');
    }

    if (await isBusinessPlanView(page)) {
        throw new Error(`定价页仍在 Business 视图，未找到 ${plan} 套餐；请确认账号可升级 Plus/Pro`);
    }

    throw new Error(`未找到 ${plan} 套餐的升级按钮，请确认账号可升级且 Session 已登录`);
}

async function verifyCheckoutPlanMatches(page, planType) {
    const plan = String(planType || 'plus').toLowerCase();
    const text = String(await page.textContent('body', { timeout: 5000 }).catch(() => '') || '').replace(/\s+/g, ' ');
    if (!text) return;

    if (plan === 'plus') {
        if (/ChatGPT\s+Go\b/i.test(text) && !/ChatGPT\s+Plus\b/i.test(text)) {
            throw new Error('打开的 Checkout 页面为 ChatGPT Go，与目标套餐 Plus 不符，已中止付款');
        }
        if (/ChatGPT\s+Pro\b/i.test(text) && !/ChatGPT\s+Plus\b/i.test(text)) {
            throw new Error('打开的 Checkout 页面为 ChatGPT Pro，与目标套餐 Plus 不符，已中止付款');
        }
        return;
    }

    if (PRO_PLAN_TYPES.has(plan)) {
        if ((/ChatGPT\s+Plus\b/i.test(text) || /ChatGPT\s+Go\b/i.test(text)) && !/ChatGPT\s+Pro\b/i.test(text)) {
            throw new Error(`打开的 Checkout 页面不是 ChatGPT Pro，与目标套餐 ${plan} 不符，已中止付款`);
        }
    }
}

async function waitForCheckoutPage(page, timeout = 90000) {
    console.log('💳 [步骤] 等待跳转到 Checkout 配置套餐页...');
    const deadline = Date.now() + timeout;

    while (Date.now() < deadline) {
        const url = page.url();
        if (url.includes('/checkout/') || url.includes('chatgpt.com/checkout')) {
            await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
            await page.waitForTimeout(2000);
            await assertChatGptLoggedIn(page, 'Checkout');
            const { waitForCheckoutPaymentReady } = require('./human-verification');
            const ready = await waitForCheckoutPaymentReady(page, Number(process.env.CHECKOUT_READY_WAIT_MS || 60000));
            if (ready !== true) {
                throw new Error(ready === 'login_required' || ready === 'login_redirect'
                    ? 'Checkout 需要重新登录，请重新导出完整 Session'
                    : 'Checkout 地址已生成，但支付页面尚未加载完成，请稍后重试');
            }
            console.log(`✅ [步骤] Checkout 页面已打开: ${url.slice(0, 80)}...`);
            return url;
        }
        if (url.includes('accounts.google.com')) {
            throw new Error('Session 未生效：升级后跳转到 Google 登录页');
        }
        await page.waitForTimeout(1000);
    }

    throw new Error(`等待 Checkout 页面超时，当前 URL: ${page.url()}`);
}

async function openPricingCheckout(page, { region, planType }) {
    await waitForPricingPage(page);
    await switchToPersonalPlans(page);
    await selectPricingRegion(page, region);
    await clickPlanUpgrade(page, planType);
    const checkoutUrl = await waitForCheckoutPage(page);
    await verifyCheckoutPlanMatches(page, planType);
    return checkoutUrl;
}

module.exports = {
    PRICING_URL,
    PRO_TIER_RADIO_PATTERNS,
    openPricingCheckout,
    waitForPricingPage,
    selectPricingRegion,
    switchToPersonalPlans,
    expandAllPlansIfNeeded,
    clickPlanUpgrade,
    waitForCheckoutPage,
    verifyCheckoutPlanMatches,
    pageShowsTargetRegionPricing
};
