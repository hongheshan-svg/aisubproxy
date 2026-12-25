'use strict';

const {
    selectNativeOptionFast,
    matchesTargetBillingCountry,
    getBillingFieldStatus
} = require('../stripe-payment');

describe('stripe billing fast option matching and country detection', () => {
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
    });
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('matches a native <select> option via options metadata in one selectOption call with explicit timeout', async () => {
        const fakeOptions = [
            { value: 'US', textContent: 'United States', disabled: false },
            { value: 'PH', textContent: 'Pilipinas / Philippines', disabled: false },
            { value: 'SG', textContent: 'Singapore', disabled: false }
        ];
        const selectOption = vi.fn().mockResolvedValue();
        const el = {
            evaluate: vi.fn(async (fn) => fn({ options: fakeOptions })),
            selectOption
        };

        const ok = await selectNativeOptionFast(el, ['Philippines', '菲律宾', 'PH'], '国家', 2000);
        expect(ok).toBe(true);
        expect(selectOption).toHaveBeenCalledTimes(1);
        expect(selectOption).toHaveBeenCalledWith({ value: 'PH' }, { timeout: 2000 });
    });

    it('returns false immediately without slow fallback when option does not exist in native <select>', async () => {
        const selectOption = vi.fn();
        const el = {
            evaluate: vi.fn(async (fn) => fn({ options: [{ value: 'US', textContent: 'United States', disabled: false }] })),
            selectOption
        };

        const ok = await selectNativeOptionFast(el, ['Philippines', '菲律宾', 'PH'], '国家', 2000);
        expect(ok).toBe(false);
        expect(selectOption).not.toHaveBeenCalled();
    });

    it('recognizes PH and other non-US countries in billing field status', () => {
        expect(matchesTargetBillingCountry('Philippines', 'PH')).toBe(true);
        expect(matchesTargetBillingCountry('PH', 'PH')).toBe(true);
        expect(matchesTargetBillingCountry('United States', 'PH')).toBe(false);
        expect(matchesTargetBillingCountry('United States', 'US')).toBe(true);

        const status = getBillingFieldStatus(
            { name: 'Jane', line1: '32nd St', city: 'Taguig', postal: '1634', state: 'Metro Manila', country: 'Philippines' },
            {},
            'PH'
        );
        expect(status.country).toBe(true);
    });
});
