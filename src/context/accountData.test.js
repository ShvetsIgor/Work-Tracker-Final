import { beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultSettings } from '@/config/defaults';
import { createPaySettings } from '@/utils/calculations';
import { arePaySettingsValid, createShiftRecord, hasPaySettingsChanged, mergeSettingsPatch, pinLegacyShiftPaySettings, subscribeToAccountData, updateFinancialSettings, updateShiftRecord } from './accountData';

const firestore = vi.hoisted(() => ({
  getDoc: vi.fn(),
  setDoc: vi.fn(),
  getDocsFromServer: vi.fn(),
  onSnapshot: vi.fn(),
  runTransaction: vi.fn()
}));

vi.mock('firebase/firestore', () => ({
  ...firestore,
  collection: (_db, ...path) => path.join('/'),
  doc: (_db, ...path) => path.join('/'),
  query: (collection) => collection,
  orderBy: vi.fn()
}));

const document = (id, data) => ({ id, ref: `users/u/shifts/${id}`, exists: () => true, data: () => data });
const missingDocument = { exists: () => false };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  vi.resetAllMocks();
  firestore.setDoc.mockResolvedValue(undefined);
});

describe('payment preference validation', () => {
  it.each([
    { hourlyRate: -1 }, { hourlyRate: NaN }, { hourlyRate: Infinity },
    { lunchDuration: -1 }, { lunchDuration: 2.5 }, { lunchDuration: 1441 },
    { tipsCardPercent: -0.1 }, { tipsCardPercent: 100.1 }, { tipsCardPercent: NaN }
  ])('rejects invalid financial values: %o', (changes) => {
    expect(arePaySettingsValid({ ...defaultSettings, ...changes })).toBe(false);
  });

  it('allows zero rates and valid boundary values', () => {
    expect(arePaySettingsValid({ ...defaultSettings, hourlyRate: 0, lunchDuration: 0, tipsCardPercent: 0 })).toBe(true);
    expect(arePaySettingsValid({ ...defaultSettings, lunchDuration: 1440, tipsCardPercent: 100 })).toBe(true);
  });

  it('requires history pinning only when financial conditions actually change', () => {
    expect(hasPaySettingsChanged(defaultSettings, { ...defaultSettings, language: 'en', theme: 'light' })).toBe(false);
    expect(hasPaySettingsChanged(defaultSettings, { ...defaultSettings, hourlyRate: 40 })).toBe(true);
    expect(hasPaySettingsChanged(defaultSettings, { ...defaultSettings, tipsCardPercent: 0 })).toBe(true);
  });
});

describe('queued nested preferences', () => {
  it.each(['enabledFields', 'statisticsFields'])('preserves independent rapid changes to %s', (key) => {
    const keys = Object.keys(defaultSettings[key]);
    const firstPatch = mergeSettingsPatch(defaultSettings, { [key]: { [keys[0]]: false } });
    const afterFirstSave = { ...defaultSettings, ...firstPatch };
    const secondPatch = mergeSettingsPatch(afterFirstSave, { [key]: { [keys[1]]: false } });

    expect(secondPatch[key][keys[0]]).toBe(false);
    expect(secondPatch[key][keys[1]]).toBe(false);
    expect(Object.keys(secondPatch[key])).toEqual(keys);
  });
});

describe('legacy payment snapshots', () => {
  const transactions = (docs, { serverSettings = defaultSettings, afterCommit } = {}) => {
    const created = [];
    const documents = new Map(docs.map(shift => [shift.ref, shift]));
    firestore.getDocsFromServer.mockResolvedValue({ docs });
    firestore.runTransaction.mockImplementation(async (_db, operation) => {
      const transaction = {
        get: vi.fn(async ref => ref.endsWith('settings/preferences')
          ? document('preferences', serverSettings)
          : documents.get(ref) || missingDocument),
        update: vi.fn()
      };
      created.push(transaction);
      const result = await operation(transaction);
      afterCommit?.();
      return result;
    });
    return { created, documents };
  };
  const pinHistory = (changes = {}) => pinLegacyShiftPaySettings({
    db: {}, userId: 'u', settings: defaultSettings, isCurrent: () => true, ...changes
  });

  it('pins fresh server history while preserving legacy rates and existing snapshots', async () => {
    const { created } = transactions([
      document('legacy', { hourlyRate: 22 }),
      document('zero', { hourlyRate: 0 }),
      document('new', { hourlyRate: 30, paySettings: createPaySettings({ ...defaultSettings, hourlyRate: 50 }) })
    ]);

    await pinHistory();

    expect(firestore.getDocsFromServer).toHaveBeenCalledWith('users/u/shifts');
    expect(created).toHaveLength(1);
    expect(created[0].update.mock.calls).toEqual([
      ['users/u/shifts/legacy', { paySettings: { ...createPaySettings(defaultSettings), hourlyRate: 22 } }],
      ['users/u/shifts/zero', { paySettings: { ...createPaySettings(defaultSettings), hourlyRate: 0 } }]
    ]);
  });

  it('writes large histories in bounded transactions', async () => {
    const { created } = transactions(Array.from({ length: 801 }, (_, index) => document(String(index), {})));

    await pinHistory();

    expect(created.map(transaction => transaction.update.mock.calls.length)).toEqual([400, 400, 1]);
  });

  it('fails instead of using potentially incomplete cached history', async () => {
    const networkError = new Error('unavailable');
    firestore.getDocsFromServer.mockRejectedValue(networkError);

    await expect(pinHistory()).rejects.toBe(networkError);
    expect(firestore.runTransaction).not.toHaveBeenCalled();
  });

  it('propagates a failed transaction and does not continue with later transactions', async () => {
    const failure = new Error('permission-denied');
    transactions(Array.from({ length: 401 }, (_, index) => document(String(index), {})));
    firestore.runTransaction.mockRejectedValue(failure);

    await expect(pinHistory()).rejects.toBe(failure);
    expect(firestore.runTransaction).toHaveBeenCalledTimes(1);
  });

  it('does not write after the account changes during the server read', async () => {
    const history = deferred();
    let current = true;
    firestore.getDocsFromServer.mockReturnValue(history.promise);
    const pending = pinHistory({ isCurrent: () => current });
    current = false;
    history.resolve({ docs: [document('old-account-shift', {})] });

    await expect(pending).rejects.toThrow('errorDataNotReady');
    expect(firestore.runTransaction).not.toHaveBeenCalled();
  });

  it('stops subsequent transactions when the account changes during a commit', async () => {
    let current = true;
    transactions(Array.from({ length: 401 }, (_, index) => document(String(index), {})), {
      afterCommit: () => { current = false; }
    });

    await expect(pinHistory({ isCurrent: () => current })).rejects.toThrow('errorDataNotReady');
    expect(firestore.runTransaction).toHaveBeenCalledTimes(1);
  });

  it('keeps a snapshot another device added after the initial history query', async () => {
    const { created, documents } = transactions([document('legacy', { hourlyRate: 22 })]);
    const remoteSnapshot = createPaySettings({ ...defaultSettings, hourlyRate: 44 });
    documents.set('users/u/shifts/legacy', document('legacy', { hourlyRate: 44, paySettings: remoteSnapshot }));

    await pinHistory();

    expect(created[0].update).not.toHaveBeenCalled();
  });

  it('rejects a stale financial baseline before pinning any shift', async () => {
    const { created } = transactions([document('legacy', {})], {
      serverSettings: { ...defaultSettings, workType: 'pieceWork' }
    });

    await expect(pinHistory()).rejects.toThrow('errorSettingsConflict');
    expect(created[0].update).not.toHaveBeenCalled();
  });

  it('checks server conditions again when saving financial preferences', async () => {
    const { created } = transactions([], { serverSettings: { ...defaultSettings, tipsCardPercent: 10 } });

    await expect(updateFinancialSettings({
      db: {}, userId: 'u', settings: defaultSettings, newSettings: { hourlyRate: 50 }, isCurrent: () => true
    })).rejects.toThrow('errorSettingsConflict');
    expect(created[0].update).not.toHaveBeenCalled();
  });

  it('saves the requested patch when the financial baseline still matches', async () => {
    const { created } = transactions([], { serverSettings: { ...defaultSettings, language: 'en' } });

    await updateFinancialSettings({
      db: {}, userId: 'u', settings: defaultSettings, newSettings: { hourlyRate: 50 }, isCurrent: () => true
    });

    expect(created[0].update).toHaveBeenCalledWith('users/u/settings/preferences', { hourlyRate: 50 });
  });

  it('retains an existing shift snapshot while editing other shift fields', async () => {
    const originalPay = createPaySettings({ ...defaultSettings, hourlyRate: 22, tipsCardPercent: 5 });
    const { created } = transactions([document('edited', { paySettings: originalPay })]);

    await updateShiftRecord({
      db: {}, userId: 'u', shiftId: 'edited', settings: defaultSettings, isCurrent: () => true,
      shiftData: { tipsCash: 40, hourlyRate: 999, paySettings: createPaySettings(defaultSettings) }
    });

    expect(created[0].update).toHaveBeenCalledWith('users/u/shifts/edited', expect.objectContaining({
      tipsCash: 40, hourlyRate: 22, paySettings: originalPay
    }));
  });

  it('pins the saved legacy rate when editing a shift without a snapshot', async () => {
    const { created } = transactions([document('edited', { hourlyRate: 22 })]);

    await updateShiftRecord({
      db: {}, userId: 'u', shiftId: 'edited', settings: defaultSettings, isCurrent: () => true,
      shiftData: { tipsCash: 40 }
    });

    expect(created[0].update).toHaveBeenCalledWith('users/u/shifts/edited', expect.objectContaining({
      paySettings: { ...createPaySettings(defaultSettings), hourlyRate: 22 }
    }));
  });

  it('rejects editing a legacy shift under a stale local financial baseline', async () => {
    const { created } = transactions([document('edited', { hourlyRate: 22 })], {
      serverSettings: { ...defaultSettings, workType: 'pieceWork' }
    });

    await expect(updateShiftRecord({
      db: {}, userId: 'u', shiftId: 'edited', settings: defaultSettings, isCurrent: () => true,
      shiftData: { tipsCash: 40 }
    })).rejects.toThrow('errorSettingsConflict');
    expect(created[0].update).not.toHaveBeenCalled();
  });
});

describe('new shift payment snapshots', () => {
  it('keeps the conditions shown in the preview when current preferences differ', () => {
    const preview = createPaySettings({ ...defaultSettings, hourlyRate: 22, tipsCardPercent: 10 });
    const record = createShiftRecord({ date: '2026-11-01', hourlyRate: 999, paySettings: preview }, {
      ...defaultSettings, hourlyRate: 50, tipsCardPercent: 35
    });

    expect(record.paySettings).toEqual(preview);
    expect(record.hourlyRate).toBe(22);
    expect(record.date).toBe('2026-11-01');
  });

  it('captures an independent snapshot before queued writes can change settings or draft state', () => {
    const settings = { ...defaultSettings, hourlyRate: 25 };
    const record = createShiftRecord({ date: '2026-11-01' }, settings);
    settings.hourlyRate = 90;

    expect(record.paySettings.hourlyRate).toBe(25);
    expect(record.hourlyRate).toBe(25);
  });
});

describe('account initialization', () => {
  const account = (changes = {}) => ({
    db: {}, userId: 'u', isCurrent: () => true,
    onProfile: vi.fn(), onSettings: vi.fn(), onShifts: vi.fn(), onError: vi.fn(), ...changes
  });

  it.each(['profile/info', 'settings/preferences'])('propagates failed %s loading before subscribing to incomplete data', async (failedPath) => {
    const failure = new Error('permission-denied');
    firestore.getDoc.mockImplementation(path => path.endsWith(failedPath)
      ? Promise.reject(failure)
      : Promise.resolve(document('info', {})));
    const callbacks = account();

    await expect(subscribeToAccountData(callbacks)).rejects.toBe(failure);
    expect(firestore.onSnapshot).not.toHaveBeenCalled();
    expect(callbacks.onSettings).not.toHaveBeenCalled();
    expect(callbacks.onProfile).not.toHaveBeenCalled();
  });

  it('ignores pending reads when the account has changed', async () => {
    const profile = deferred();
    let current = true;
    firestore.getDoc.mockImplementation(path => path.endsWith('profile/info')
      ? profile.promise
      : Promise.resolve(missingDocument));
    const callbacks = account({ isCurrent: () => current });
    const pending = subscribeToAccountData(callbacks);
    current = false;
    profile.resolve(document('info', { name: 'Previous account' }));

    await expect(pending).resolves.toBeNull();
    expect(callbacks.onProfile).not.toHaveBeenCalled();
    expect(callbacks.onSettings).not.toHaveBeenCalled();
    expect(firestore.setDoc).not.toHaveBeenCalled();
    expect(firestore.onSnapshot).not.toHaveBeenCalled();
  });

  it('initializes defaults once and exposes subscription data and errors', async () => {
    firestore.getDoc.mockImplementation(path => Promise.resolve(path.endsWith('profile/info')
      ? document('info', { name: 'Sofia' })
      : missingDocument));
    const unsubscribe = vi.fn();
    firestore.onSnapshot.mockReturnValue(unsubscribe);
    const callbacks = account();

    await expect(subscribeToAccountData(callbacks)).resolves.toBe(unsubscribe);
    expect(firestore.setDoc).toHaveBeenCalledWith('users/u/settings/preferences', defaultSettings);
    expect(callbacks.onProfile).toHaveBeenCalledWith({ name: 'Sofia' });
    expect(callbacks.onSettings).toHaveBeenCalledWith(defaultSettings);
    const [, next, error] = firestore.onSnapshot.mock.calls[0];
    next({ docs: [document('shift', { date: '2026-11-01' })] });
    expect(callbacks.onShifts).toHaveBeenCalledWith([{ id: 'shift', date: '2026-11-01' }]);
    const failure = new Error('unavailable');
    error(failure);
    expect(callbacks.onError).toHaveBeenCalledWith(failure);
  });

  it('rejects failed default creation without presenting defaults as saved data', async () => {
    firestore.getDoc.mockResolvedValue(missingDocument);
    const failure = new Error('unavailable');
    firestore.setDoc.mockRejectedValue(failure);
    const callbacks = account();

    await expect(subscribeToAccountData(callbacks)).rejects.toBe(failure);
    expect(callbacks.onSettings).not.toHaveBeenCalled();
    expect(firestore.onSnapshot).not.toHaveBeenCalled();
  });

  it('ignores late subscription snapshots and failures after logout', async () => {
    firestore.getDoc.mockResolvedValue(document('info', {}));
    let current = true;
    const callbacks = account({ isCurrent: () => current });
    await subscribeToAccountData(callbacks);
    const [, next, error] = firestore.onSnapshot.mock.calls[0];
    current = false;
    next({ docs: [document('old-account-shift', {})] });
    error(new Error('late failure'));

    expect(callbacks.onShifts).not.toHaveBeenCalled();
    expect(callbacks.onError).not.toHaveBeenCalled();
  });
});
