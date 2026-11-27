// ============================================================
// This file connects your app to YOUR Firebase project.
// We load Firebase straight from Google's CDN (no npm needed),
// which works fine for a project this size.
// ============================================================

// Import the pieces we need: the core app, Firestore (database),
// and Auth (login/signup).
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-app.js";
import {
  getFirestore,
  connectFirestoreEmulator
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-firestore.js";
import {
  getAuth,
  connectAuthEmulator
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";
import {
  getFunctions,
  connectFunctionsEmulator
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-functions.js";
import {
  getStorage,
  connectStorageEmulator
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-storage.js";
import {
  getMessaging,
  isSupported as isMessagingSupported
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-messaging.js";

// Your project's config, copied from the Firebase console.
const firebaseConfig = {
  apiKey: "AIzaSyAUssxS1O_UCtdDTwj516OdKx4aQrQXbtM",
  authDomain: "onboarding-checklist-98f44.firebaseapp.com",
  projectId: "onboarding-checklist-98f44",
  storageBucket: "onboarding-checklist-98f44.firebasestorage.app",
  messagingSenderId: "697890323443",
  appId: "1:697890323443:web:ca8acc42a637b894343086",
};

// Start up Firebase with that config.
const app = initializeApp(firebaseConfig);

// Create the Firebase service instances used by the app:
// db        -> talk to Firestore (save/load checklist data)
// auth      -> talk to Authentication (login/sign-in)
// functions -> talk to Cloud Functions (region asia-northeast3)
export const db = getFirestore(app);
export const auth = getAuth(app);
export const functions = getFunctions(app, "asia-northeast3");
export const storage = getStorage(app);

// Firebase Cloud Messaging / Web Push public VAPID key (Firebase Console -> Cloud Messaging)
export const WEB_PUSH_VAPID_PUBLIC_KEY =
  "BCqYl2N1ku80OvmuteNHGz4zl0zCGL3OmpxFspfmjOakAHspVLZVxH0gEIbAer7L9AGLRYXsClUevGb8I1bKJ3o";

let messagingPromise = null;
export async function getKsuMessaging() {
  if (messagingPromise) return messagingPromise;
  messagingPromise = (async () => {
    try {
      const supported = await isMessagingSupported();
      if (!supported) return null;
      return getMessaging(app);
    } catch (_) {
      return null;
    }
  })();
  return messagingPromise;
}

if (
  typeof window !== "undefined" &&
  (window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost") &&
  new URLSearchParams(window.location.search).get("emulator") === "1"
) {
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
  connectStorageEmulator(storage, "127.0.0.1", 9199);
}
