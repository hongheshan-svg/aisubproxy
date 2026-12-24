'use strict';
const subscription = require('../subscription-check');
const { cancelRenewalAfterActivation } = require('../auto-cancel-renewal');

const delays = [0, 0, 0];
const off = { ok: true, data: { autoRenewRaw: false, cancelled: true } };
let cancel;
beforeEach(() => { cancel = vi.spyOn(subscription, 'cancelAutoRenew'); });
afterEach(() => vi.restoreAllMocks());

describe('cancelRenewalAfterActivation', () => {
    it('waits for a new subscription to appear', async () => {
        cancel.mockResolvedValueOnce({ ok: false, statusCode: 400, retryable: true, error: 'none' }).mockResolvedValue(off);
        expect(await cancelRenewalAfterActivation('t', { delays })).toEqual({ ok: true });
        expect(cancel).toHaveBeenCalledTimes(2);
    });
    it('does not trust an accepted request until renewal is off', async () => {
        cancel.mockResolvedValue({ ok: true, data: { autoRenewRaw: true, cancelled: true } });
        expect((await cancelRenewalAfterActivation('t', { delays })).ok).toBe(false);
        expect(cancel).toHaveBeenCalledTimes(3);
    });
    it('rechecks when the first result may describe the previous plan', async () => {
        cancel.mockResolvedValueOnce({ ok: true, data: { autoRenewRaw: false, alreadyCancelled: true } }).mockResolvedValue(off);
        expect((await cancelRenewalAfterActivation('t', { delays })).ok).toBe(true);
        expect(cancel).toHaveBeenCalledTimes(2);
    });
    it('stops on an expired session', async () => {
        cancel.mockResolvedValue({ ok: false, statusCode: 401, error: 'expired' });
        expect(await cancelRenewalAfterActivation('t', { delays })).toEqual({ ok: false, error: 'expired' });
        expect(cancel).toHaveBeenCalledTimes(1);
    });
    it('retries thrown errors without throwing', async () => {
        cancel.mockRejectedValue(new Error('network'));
        expect(await cancelRenewalAfterActivation('t', { delays })).toEqual({ ok: false, error: 'network' });
        expect(cancel).toHaveBeenCalledTimes(3);
    });
});
