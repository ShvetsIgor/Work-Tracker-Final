import { collection, doc, getDoc, getDocsFromServer, onSnapshot, orderBy, query, runTransaction, setDoc } from 'firebase/firestore';
import { defaultSettings } from '@/config/defaults';
import { createPaySettings, getShiftPaySettings } from '@/utils/calculations';

export const hasPaySettingsChanged = (current, next) => {
  const currentPay = createPaySettings(current);
  const nextPay = createPaySettings(next);
  return Object.keys(currentPay).some(key => currentPay[key] !== nextPay[key]);
};

export const arePaySettingsValid = (settings) => (
  Number.isFinite(settings.hourlyRate) && settings.hourlyRate >= 0 &&
  Number.isInteger(settings.lunchDuration) && settings.lunchDuration >= 0 && settings.lunchDuration <= 1440 &&
  Number.isFinite(settings.tipsCardPercent) && settings.tipsCardPercent >= 0 && settings.tipsCardPercent <= 100
);

export const mergeSettingsPatch = (settings, changes) => {
  const patch = { ...changes };
  ['enabledFields', 'statisticsFields'].forEach(key => {
    if (Object.prototype.hasOwnProperty.call(changes, key)) {
      patch[key] = { ...defaultSettings[key], ...settings[key], ...changes[key] };
    }
  });
  return patch;
};

export const createShiftRecord = (shiftData, settings) => {
  const paySettings = createPaySettings(shiftData.paySettings || settings);
  return {
    ...shiftData,
    paySettings,
    hourlyRate: paySettings.hourlyRate,
    createdAt: new Date().toISOString()
  };
};

const requireUnchangedServerPaySettings = (snapshot, settings) => {
  if (!snapshot.exists() || hasPaySettingsChanged(settings, { ...defaultSettings, ...snapshot.data() })) {
    throw new Error('errorSettingsConflict');
  }
};

export const updateFinancialSettings = ({ db, userId, settings, newSettings, isCurrent }) => runTransaction(db, async transaction => {
  const settingsRef = doc(db, 'users', userId, 'settings', 'preferences');
  const snapshot = await transaction.get(settingsRef);
  if (!isCurrent()) throw new Error('errorDataNotReady');
  requireUnchangedServerPaySettings(snapshot, settings);
  transaction.update(settingsRef, newSettings);
});

export const updateShiftRecord = ({ db, userId, shiftId, shiftData, settings, isCurrent }) => runTransaction(db, async transaction => {
  const shiftRef = doc(db, 'users', userId, 'shifts', shiftId);
  const snapshot = await transaction.get(shiftRef);
  if (!isCurrent()) throw new Error('errorDataNotReady');
  if (!snapshot.exists()) throw new Error('errorShiftMissing');
  const shift = snapshot.data();
  if (!shift.paySettings) {
    const serverSettings = await transaction.get(doc(db, 'users', userId, 'settings', 'preferences'));
    if (!isCurrent()) throw new Error('errorDataNotReady');
    requireUnchangedServerPaySettings(serverSettings, settings);
  }
  const paySettings = getShiftPaySettings(shift, settings);
  transaction.update(shiftRef, {
    ...shiftData,
    paySettings,
    hourlyRate: paySettings.hourlyRate,
    updatedAt: new Date().toISOString()
  });
});

/** Read initialization data before accepting a usable shifts subscription. */
export const subscribeToAccountData = async ({ db, userId, isCurrent, onSettings, onProfile, onShifts, onError }) => {
  const profileRef = doc(db, 'users', userId, 'profile', 'info');
  const settingsRef = doc(db, 'users', userId, 'settings', 'preferences');
  const [profileSnap, settingsSnap] = await Promise.all([getDoc(profileRef), getDoc(settingsRef)]);
  if (!isCurrent()) return null;

  if (!settingsSnap.exists()) {
    await setDoc(settingsRef, defaultSettings);
    if (!isCurrent()) return null;
  }
  onSettings({ ...defaultSettings, ...(settingsSnap.exists() ? settingsSnap.data() : {}) });
  onProfile(profileSnap.exists() ? profileSnap.data() : {});

  const shiftsQuery = query(collection(db, 'users', userId, 'shifts'), orderBy('date', 'desc'));
  return onSnapshot(shiftsQuery, (snapshot) => {
    if (isCurrent()) onShifts(snapshot.docs.map(shift => ({ id: shift.id, ...shift.data() })));
  }, (error) => {
    if (isCurrent()) onError(error);
  });
};

/**
 * Pin the conditions currently used to calculate legacy history before changing
 * preferences. A fresh server read includes shifts absent from the local cache.
 * Partial success is safe: preferences are saved only after every transaction.
 */
export const pinLegacyShiftPaySettings = async ({ db, userId, settings, isCurrent }) => {
  const requireCurrentSession = () => {
    if (!isCurrent()) throw new Error('errorDataNotReady');
  };

  requireCurrentSession();
  const snapshot = await getDocsFromServer(collection(db, 'users', userId, 'shifts'));
  requireCurrentSession();
  const legacyShifts = snapshot.docs.filter(shift => !shift.data().paySettings);

  const settingsRef = doc(db, 'users', userId, 'settings', 'preferences');
  // Re-read candidates inside each transaction so another device's snapshot is
  // never overwritten. The settings read also detects a stale local baseline.
  for (let offset = 0; offset < legacyShifts.length; offset += 400) {
    requireCurrentSession();
    await runTransaction(db, async transaction => {
      const serverSettings = await transaction.get(settingsRef);
      requireCurrentSession();
      requireUnchangedServerPaySettings(serverSettings, settings);
      const candidates = await Promise.all(legacyShifts.slice(offset, offset + 400).map(shift => transaction.get(shift.ref)));
      requireCurrentSession();
      candidates.forEach(shift => {
        if (shift.exists() && !shift.data().paySettings) {
          transaction.update(shift.ref, {
            paySettings: getShiftPaySettings(shift.data(), settings)
          });
        }
      });
    });
    requireCurrentSession();
  }
};
