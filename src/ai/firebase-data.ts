import { getFirestore, type Firestore } from 'firebase/firestore';
import { getAuth, signInAnonymously, type Auth } from 'firebase/auth/web-extension';
import { ensureAppCheck, getFirebaseApp } from './firebase';

/**
 * Firestore and Auth live in their own module so the offscreen AI document does
 * not bundle the much larger Firestore SDK. Only the service worker's shared
 * list and report paths import this file.
 */

let db: Firestore | null = null;
let auth: Auth | null = null;
let authPromise: Promise<void> | null = null;

export function getFirestoreDb(): Firestore {
  if (db) return db;
  const firebaseApp = getFirebaseApp();
  // Keep App Check attached when it is available. Firestore App Check can stay
  // unenforced until the extension's worker path has a working provider.
  ensureAppCheck();
  db = getFirestore(firebaseApp);
  return db;
}

export function getAuthInstance(): Auth {
  if (auth) return auth;
  auth = getAuth(getFirebaseApp());
  return auth;
}

/**
 * The shared lists are readable only by authenticated clients. Anonymous auth
 * gives every install a stable-but-anonymous uid without asking the user to
 * create an account.
 */
export function ensureAnonymousAuth(): Promise<void> {
  if (authPromise) return authPromise;
  authPromise = (async () => {
    const instance = getAuthInstance();
    if (!instance.currentUser) await signInAnonymously(instance);
  })().catch((err) => {
    authPromise = null;
    throw err;
  });
  return authPromise;
}
