import React, { createContext, useContext, useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  sendPasswordResetEmail,
  signInWithPopup
} from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  collection,
  addDoc,
  deleteDoc
} from 'firebase/firestore';
import { auth, db, googleProvider } from '@/config/firebase';
import { defaultSettings } from '@/config/defaults';
import { getTranslation, isRTL } from '@/i18n/translations';
import { getShiftPaySettings } from '@/utils/calculations';
import { arePaySettingsValid, createShiftRecord, hasPaySettingsChanged, mergeSettingsPatch, pinLegacyShiftPaySettings, subscribeToAccountData, updateFinancialSettings, updateShiftRecord } from './accountData';

const AppContext = createContext(null);

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return context;
};

export const AppProvider = ({ children }) => {
  const shiftsUnsubscribeRef = useRef(null);
  const sessionRef = useRef(0);
  const firebaseUserRef = useRef(null);
  const committedSettingsRef = useRef(defaultSettings);
  const dataReadyRef = useRef(false);
  const accountWritesRef = useRef(Promise.resolve());
  const pendingSettingsRef = useRef(0);
  const authActionRef = useRef(0);

  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authError, setAuthError] = useState(null);
  const [settings, setSettings] = useState(defaultSettings);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsSaveError, setSettingsSaveError] = useState('');
  const [settingsLastSavedAt, setSettingsLastSavedAt] = useState(null);
  const [shifts, setShifts] = useState([]);
  const [loading, setLoading] = useState(false);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState('');

  const t = useMemo(() => getTranslation(settings.language), [settings.language]);
  const rtl = useMemo(() => isRTL(settings.language), [settings.language]);

  const cleanupShiftsSubscription = useCallback(() => {
    shiftsUnsubscribeRef.current?.();
    shiftsUnsubscribeRef.current = null;
  }, []);

  const resetAccountData = useCallback(() => {
    dataReadyRef.current = false;
    committedSettingsRef.current = defaultSettings;
    accountWritesRef.current = Promise.resolve();
    pendingSettingsRef.current = 0;
    setSettings(defaultSettings);
    setSettingsSaving(false);
    setSettingsSaveError('');
    setSettingsLastSavedAt(null);
    setShifts([]);
    setDataError('');
  }, []);

  const loadAccountData = useCallback(async (firebaseUser) => {
    const session = ++sessionRef.current;
    const isCurrent = () => sessionRef.current === session && firebaseUserRef.current?.uid === firebaseUser.uid;
    cleanupShiftsSubscription();
    resetAccountData();
    setUser({ id: firebaseUser.uid, email: firebaseUser.email, name: firebaseUser.displayName || null });
    setDataLoading(true);

    try {
      const unsubscribe = await subscribeToAccountData({
        db,
        userId: firebaseUser.uid,
        isCurrent,
        onSettings: (loadedSettings) => {
          committedSettingsRef.current = loadedSettings;
          setSettings(loadedSettings);
        },
        onProfile: (profileData) => setUser(current => current?.id === firebaseUser.uid ? {
          ...current,
          name: profileData.name || current.name || null
        } : current),
        onShifts: (loadedShifts) => {
          setShifts(loadedShifts);
          dataReadyRef.current = true;
          setDataLoading(false);
          setDataError('');
        },
        onError: (error) => {
          console.error('Error subscribing to shifts:', error);
          dataReadyRef.current = false;
          setDataLoading(false);
          setDataError('errorShiftsLoad');
        }
      });
      if (isCurrent()) shiftsUnsubscribeRef.current = unsubscribe;
      else unsubscribe?.();
    } catch (error) {
      if (!isCurrent()) return;
      console.error('Error loading account data:', error);
      dataReadyRef.current = false;
      setDataLoading(false);
      setDataError('errorDataLoad');
    }
  }, [cleanupShiftsSubscription, resetAccountData]);

  useEffect(() => {
    const unsubscribeAuth = onAuthStateChanged(auth, (firebaseUser) => {
      firebaseUserRef.current = firebaseUser;
      if (firebaseUser) {
        void loadAccountData(firebaseUser);
      } else {
        ++sessionRef.current;
        cleanupShiftsSubscription();
        resetAccountData();
        setUser(null);
        setDataLoading(false);
      }
      // Authentication has finished even if profile or settings reads fail.
      setAuthLoading(false);
    }, (error) => {
      ++sessionRef.current;
      firebaseUserRef.current = null;
      cleanupShiftsSubscription();
      resetAccountData();
      setUser(null);
      setDataLoading(false);
      setAuthLoading(false);
      setAuthError(getAuthErrorMessage(error.code, getTranslation(defaultSettings.language)));
    });

    return () => {
      // This counter identifies async account work, rather than a DOM node.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      ++sessionRef.current;
      firebaseUserRef.current = null;
      cleanupShiftsSubscription();
      unsubscribeAuth();
    };
  }, [cleanupShiftsSubscription, loadAccountData, resetAccountData]);

  const retryDataLoad = useCallback(() => {
    if (firebaseUserRef.current) return loadAccountData(firebaseUserRef.current);
    return Promise.resolve();
  }, [loadAccountData]);

  const recoverSettingsConflict = useCallback(() => {
    ++sessionRef.current;
    cleanupShiftsSubscription();
    dataReadyRef.current = false;
    pendingSettingsRef.current = 0;
    accountWritesRef.current = Promise.resolve();
    setSettingsSaving(false);
    setDataError('errorSettingsConflict');
  }, [cleanupShiftsSubscription]);

  // Queue writes with the session captured at invocation. Old operations cannot
  // mutate a newly signed-in account, and settings cannot race shift snapshots.
  const enqueueAccountWrite = useCallback((operation) => {
    const userId = firebaseUserRef.current?.uid;
    const session = sessionRef.current;
    const isCurrent = () => sessionRef.current === session && firebaseUserRef.current?.uid === userId;
    const requireReady = () => {
      if (!userId || !isCurrent() || !dataReadyRef.current) throw new Error('errorDataNotReady');
    };

    try {
      requireReady();
    } catch (error) {
      return Promise.reject(error);
    }

    const pendingWrite = accountWritesRef.current.then(async () => {
      requireReady();
      return operation({ userId, isCurrent, requireReady });
    }).catch((error) => {
      if (isCurrent() && error.message === 'errorSettingsConflict') recoverSettingsConflict();
      throw error;
    });
    accountWritesRef.current = pendingWrite.catch(() => {});
    return pendingWrite;
  }, [recoverSettingsConflict]);

  // Only authentication failures belong on the login form. Database failures
  // after successful authentication are shown by the account recovery screen.
  const runAuthAction = async (authenticate, prepareProfile) => {
    const action = ++authActionRef.current;
    setAuthError(null);
    setLoading(true);
    let credential;
    try {
      try {
        credential = await authenticate();
      } catch (error) {
        if (authActionRef.current === action && error.code !== 'auth/popup-closed-by-user') {
          setAuthError(getAuthErrorMessage(error.code, t));
        }
        throw error;
      }

      if (prepareProfile) {
        const firebaseUser = credential.user;
        const isCurrent = () => authActionRef.current === action && auth.currentUser?.uid === firebaseUser.uid;
        if (!isCurrent()) return;
        try {
          await prepareProfile(firebaseUser, isCurrent);
        } catch (error) {
          if (isCurrent()) {
            ++sessionRef.current;
            cleanupShiftsSubscription();
            dataReadyRef.current = false;
            setDataLoading(false);
            setDataError('errorDataLoad');
            console.error('Error saving account profile:', error);
          }
          throw error;
        }
      }
    } finally {
      if (authActionRef.current === action) setLoading(false);
    }
  };

  const login = (email, password) => runAuthAction(() => signInWithEmailAndPassword(auth, email, password));

  const register = (email, password, name) => runAuthAction(
    () => createUserWithEmailAndPassword(auth, email, password),
    async (firebaseUser, isCurrent) => {
      await setDoc(doc(db, 'users', firebaseUser.uid, 'profile', 'info'), {
        name,
        email,
        createdAt: new Date().toISOString(),
        lastLogin: new Date().toISOString()
      });
      if (isCurrent()) setUser(current => current?.id === firebaseUser.uid ? { ...current, name } : current);
    }
  );

  const loginWithGoogle = () => runAuthAction(
    () => signInWithPopup(auth, googleProvider),
    async (firebaseUser, isCurrent) => {
      const profileRef = doc(db, 'users', firebaseUser.uid, 'profile', 'info');
      const profileSnap = await getDoc(profileRef);
      if (!isCurrent()) return;
      const profileData = profileSnap.exists() ? profileSnap.data() : {
        name: firebaseUser.displayName || '',
        email: firebaseUser.email,
        photoURL: firebaseUser.photoURL || '',
        createdAt: new Date().toISOString()
      };
      await setDoc(profileRef, { ...profileData, lastLogin: new Date().toISOString() }, { merge: true });
      if (isCurrent()) setUser(current => current?.id === firebaseUser.uid ? {
        ...current,
        name: profileData.name || firebaseUser.displayName || null
      } : current);
    }
  );

  const logout = async () => {
    try {
      await runAuthAction(() => signOut(auth));
    } catch (error) {
      // Keep the active subscription intact if Firebase could not sign out.
      if (firebaseUserRef.current) setDataError('errorLogout');
      console.error('Error signing out:', error);
    }
  };
  const resetPassword = (email) => runAuthAction(() => sendPasswordResetEmail(auth, email));

  const updateSettings = useCallback((newSettings) => {
    const session = sessionRef.current;
    const isCurrent = () => sessionRef.current === session;
    if (!firebaseUserRef.current || !dataReadyRef.current) {
      setSettingsSaveError(getTranslation(committedSettingsRef.current.language).errorDataNotReady);
      return Promise.reject(new Error('errorDataNotReady'));
    }

    pendingSettingsRef.current += 1;
    setSettingsSaving(true);
    setSettingsSaveError('');

    return enqueueAccountWrite(async ({ userId, isCurrent: isCurrentUser, requireReady }) => {
      setSettingsSaveError('');
      const previousSettings = committedSettingsRef.current;
      const settingsPatch = mergeSettingsPatch(previousSettings, newSettings);
      const mergedSettings = { ...previousSettings, ...settingsPatch };
      const paySettingsChanged = hasPaySettingsChanged(previousSettings, mergedSettings);
      if (paySettingsChanged && !arePaySettingsValid(mergedSettings)) {
        throw new Error('errorSettingsInvalid');
      }

      if (paySettingsChanged) {
        await pinLegacyShiftPaySettings({ db, userId, settings: previousSettings, isCurrent: isCurrentUser });
        requireReady();
        // The acknowledged batch can precede the listener's next React render.
        setShifts(current => current.map(shift => shift.paySettings ? shift : {
          ...shift,
          paySettings: getShiftPaySettings(shift, previousSettings)
        }));
      }

      // Financial preferences become visible only after legacy history is pinned.
      setSettings(mergedSettings);
      try {
        if (paySettingsChanged) {
          await updateFinancialSettings({ db, userId, settings: previousSettings, newSettings: settingsPatch, isCurrent: isCurrentUser });
        } else {
          await updateDoc(doc(db, 'users', userId, 'settings', 'preferences'), settingsPatch);
        }
      } catch (error) {
        if (isCurrentUser()) setSettings(previousSettings);
        throw error;
      }
      if (isCurrentUser()) {
        committedSettingsRef.current = mergedSettings;
        setSettingsLastSavedAt(Date.now());
      }
    }).catch((error) => {
      if (isCurrent()) {
        const translation = getTranslation(committedSettingsRef.current.language);
        setSettingsSaveError(error.message === 'errorSettingsInvalid'
          ? translation.errorSettingsInvalid
          : translation.errorSettingsSave || translation.errorGeneric);
        console.error('Error updating settings:', error);
      }
      throw error;
    }).finally(() => {
      if (isCurrent()) {
        pendingSettingsRef.current -= 1;
        setSettingsSaving(pendingSettingsRef.current > 0);
      }
    });
  }, [enqueueAccountWrite]);

  const addShift = (shiftData) => {
    // Capture the preview's conditions now, before waiting for earlier writes.
    const shiftRecord = createShiftRecord(shiftData, committedSettingsRef.current);
    return enqueueAccountWrite(async ({ userId }) => {
      const docRef = await addDoc(collection(db, 'users', userId, 'shifts'), shiftRecord);
      return docRef.id;
    });
  };

  const updateShift = (shiftId, shiftData) => enqueueAccountWrite(({ userId, isCurrent }) => updateShiftRecord({
    db, userId, shiftId, shiftData, settings: committedSettingsRef.current, isCurrent
  }));

  const deleteShift = (shiftId) => enqueueAccountWrite(async ({ userId }) => {
    await deleteDoc(doc(db, 'users', userId, 'shifts', shiftId));
  });

  const updateProfile = (profileData) => enqueueAccountWrite(async ({ userId, isCurrent }) => {
    await setDoc(doc(db, 'users', userId, 'profile', 'info'), profileData, { merge: true });
    if (isCurrent()) setUser(current => current?.id === userId ? { ...current, ...profileData } : current);
  });

  return (
    <AppContext.Provider value={{
      user,
      authLoading,
      authError,
      setAuthError,
      login,
      loginWithGoogle,
      register,
      logout,
      resetPassword,
      updateProfile,
      settings,
      updateSettings,
      settingsSaving,
      settingsSaveError,
      settingsLastSavedAt,
      shifts,
      addShift,
      updateShift,
      deleteShift,
      loading,
      dataLoading,
      dataError,
      retryDataLoad,
      t,
      rtl
    }}>
      {children}
    </AppContext.Provider>
  );
};

const getAuthErrorMessage = (errorCode, t) => {
  switch (errorCode) {
    case 'auth/invalid-email': return t.errorInvalidEmail;
    case 'auth/user-not-found': return t.errorUserNotFound;
    case 'auth/wrong-password': return t.errorWrongPassword;
    case 'auth/email-already-in-use': return t.errorEmailInUse;
    case 'auth/weak-password': return t.errorPasswordWeak;
    default: return t.errorGeneric;
  }
};

export default AppContext;
