import { initializeApp, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { getMessaging } from "firebase-admin/messaging";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onDocumentCreated } from "firebase-functions/v2/firestore";
import { setGlobalOptions } from "firebase-functions/v2/options";
import {
  normalizePersonId,
  toKsuEmail,
  extractPersonIdFromKsuEmail,
  generateTempPassword,
  chunkArray,
  buildTempPasswordSettingsPayload
} from "./accountHelpers.js";
import {
  runMigrateLegacyFiles,
  runMigrateLegacyChats
} from "./migrationHelpers.js";
import {
  runUrgentWarningPushTrigger,
  runChatMessagePushTrigger
} from "./pushHelpers.js";

setGlobalOptions({ region: "asia-northeast3" });

const DEFAULT_STORAGE_BUCKET = "onboarding-checklist-98f44.firebasestorage.app";

if (getApps().length === 0) {
  initializeApp({ storageBucket: DEFAULT_STORAGE_BUCKET });
}

function resolveDefaultBucket() {
  let cfgBucket = "";
  try {
    cfgBucket = JSON.parse(process.env.FIREBASE_CONFIG || "{}").storageBucket || "";
  } catch (_) {}
  return getStorage().bucket(process.env.STORAGE_BUCKET || cfgBucket || DEFAULT_STORAGE_BUCKET);
}

const REGION_OPTS = { region: "asia-northeast3" };

/**
 * Ensures caller is signed in and has a document in admins/{uid}; otherwise throws permission-denied.
 */
export async function assertAdminCaller(authContext, db) {
  const uid = authContext?.uid;
  if (!uid) {
    throw new HttpsError("permission-denied", "Admin authentication required.");
  }
  const adminSnap = await db.collection("admins").doc(uid).get();
  if (!adminSnap.exists) {
    throw new HttpsError("permission-denied", "Admin privileges required.");
  }
  return uid;
}

/**
 * Commits userSettings updates in Firestore batches of <= 450 operations.
 */
async function commitUserSettingsUpdates(db, updates) {
  if (!Array.isArray(updates) || updates.length === 0) return;
  for (const chunk of chunkArray(updates, 450)) {
    const batch = db.batch();
    for (const item of chunk) {
      batch.set(db.collection("userSettings").doc(item.id), item.payload, { merge: true });
    }
    await batch.commit();
  }
}

/**
 * Lists all Firebase Auth users paginated in chunks of 1000.
 */
async function listAllAuthUsers(authClient) {
  const users = [];
  let pageToken;
  do {
    const page = await authClient.listUsers(1000, pageToken);
    if (Array.isArray(page.users)) {
      users.push(...page.users);
    }
    pageToken = page.pageToken;
  } while (pageToken);
  return users;
}

/**
 * Builds a lowercase Set of existing Auth user emails for the target candidate list.
 */
async function findExistingEmailsSet(authClient, candidateEmails) {
  const existing = new Set();
  if (candidateEmails.length === 0) return existing;

  if (candidateEmails.length <= 200) {
    for (const chunk of chunkArray(candidateEmails, 100)) {
      const resp = await authClient.getUsers(chunk.map((email) => ({ email })));
      for (const user of resp.users || []) {
        if (user?.email) existing.add(user.email.toLowerCase());
      }
    }
    return existing;
  }

  const allUsers = await listAllAuthUsers(authClient);
  for (const user of allUsers) {
    if (user?.email) existing.add(user.email.toLowerCase());
  }
  return existing;
}

/**
 * Core handler for provisioning Firebase Auth accounts for roster people without an Auth user.
 */
export async function handleProvisionAccounts({ authContext, data, authClient, db }) {
  await assertAdminCaller(authContext, db);

  let rosterPeople = [];
  const hasExplicitIds = Array.isArray(data?.ids);
  if (hasExplicitIds) {
    const uniqueIds = Array.from(
      new Set(
        data.ids
          .map((raw) => normalizePersonId(raw))
          .filter((id) => id && !id.includes("@"))
      )
    );
    if (uniqueIds.length === 0) {
      return [];
    }
    for (const idChunk of chunkArray(uniqueIds, 100)) {
      const refs = idChunk.map((id) => db.collection("roster").doc(id));
      const snaps = await db.getAll(...refs);
      for (const snap of snaps) {
        if (!snap.exists) continue;
        const d = snap.data() || {};
        if (d.role === "student" || d.role === "mentor") {
          rosterPeople.push({
            id: normalizePersonId(snap.id),
            name: String(d.name || snap.id),
            role: d.role
          });
        }
      }
    }
  } else {
    const rosterSnap = await db.collection("roster").where("role", "in", ["student", "mentor"]).get();
    rosterPeople = rosterSnap.docs
      .map((snap) => {
        const d = snap.data() || {};
        const id = normalizePersonId(snap.id);
        return {
          id,
          name: String(d.name || id),
          role: d.role
        };
      })
      .filter((p) => p.id && !p.id.includes("@"));
  }

  if (rosterPeople.length === 0) {
    return [];
  }

  rosterPeople.sort((a, b) => a.role.localeCompare(b.role) || a.id.localeCompare(b.id));
  const candidateEmails = rosterPeople.map((p) => toKsuEmail(p.id));
  const existingEmails = await findExistingEmailsSet(authClient, candidateEmails);

  const nowIso = new Date().toISOString();
  const createdAccounts = [];
  const settingsUpdates = [];

  for (const person of rosterPeople) {
    const email = toKsuEmail(person.id);
    if (existingEmails.has(email)) continue;

    const tempPassword = generateTempPassword();
    try {
      await authClient.createUser({
        email,
        password: tempPassword,
        displayName: person.name
      });
      existingEmails.add(email);
      settingsUpdates.push({
        id: person.id,
        payload: buildTempPasswordSettingsPayload(nowIso)
      });
      createdAccounts.push({
        id: person.id,
        name: person.name,
        role: person.role,
        tempPassword
      });
    } catch (err) {
      // Concurrent provisioning created this email first; skip cleanly without failing batch
      if (err?.code === "auth/email-already-exists") {
        existingEmails.add(email);
        continue;
      }
      throw err;
    }
  }

  await commitUserSettingsUpdates(db, settingsUpdates);
  return createdAccounts;
}

/**
 * Core handler for Global Office in-person password reset for a specific user ID.
 */
export async function handleResetUserPassword({ authContext, data, authClient, db }) {
  await assertAdminCaller(authContext, db);

  const personId = normalizePersonId(data?.id);
  if (!personId || personId.includes("@")) {
    throw new HttpsError("invalid-argument", "Valid user ID is required.");
  }

  const rosterSnap = await db.collection("roster").doc(personId).get();
  if (!rosterSnap.exists) {
    throw new HttpsError("not-found", `Roster user "${personId}" was not found.`);
  }
  const rosterData = rosterSnap.data() || {};
  if (rosterData.role !== "student" && rosterData.role !== "mentor") {
    throw new HttpsError("failed-precondition", `User "${personId}" is not a student or mentor.`);
  }

  const email = toKsuEmail(personId);
  const displayName = String(rosterData.name || personId);
  const tempPassword = generateTempPassword();

  let existingUser = null;
  try {
    existingUser = await authClient.getUserByEmail(email);
  } catch (err) {
    if (err?.code !== "auth/user-not-found") {
      throw err;
    }
  }

  if (existingUser) {
    await authClient.updateUser(existingUser.uid, {
      password: tempPassword,
      displayName
    });
    await authClient.revokeRefreshTokens(existingUser.uid);
  } else {
    await authClient.createUser({
      email,
      password: tempPassword,
      displayName
    });
  }

  await db
    .collection("userSettings")
    .doc(personId)
    .set(buildTempPasswordSettingsPayload(new Date().toISOString()), { merge: true });

  return {
    id: personId,
    name: displayName,
    role: rosterData.role,
    tempPassword
  };
}

/**
 * Core handler for one-time migration securing any existing @ksu.local user whose
 * userSettings.passwordChanged !== true (accounts that may still hold guessable passwords).
 */
export async function handleResetDefaultPasswordAccounts({ authContext, authClient, db }) {
  await assertAdminCaller(authContext, db);

  const allUsers = await listAllAuthUsers(authClient);
  const ksuUsers = allUsers
    .map((user) => ({
      user,
      personId: extractPersonIdFromKsuEmail(user?.email)
    }))
    .filter((entry) => Boolean(entry.personId));

  if (ksuUsers.length === 0) {
    return [];
  }

  const settingsMap = new Map();
  const rosterMap = new Map();
  for (const chunk of chunkArray(ksuUsers, 100)) {
    const settingsRefs = chunk.map((e) => db.collection("userSettings").doc(e.personId));
    const rosterRefs = chunk.map((e) => db.collection("roster").doc(e.personId));
    const [settingsSnaps, rosterSnaps] = await Promise.all([
      db.getAll(...settingsRefs),
      db.getAll(...rosterRefs)
    ]);
    settingsSnaps.forEach((snap) => {
      if (snap.exists) settingsMap.set(normalizePersonId(snap.id), snap.data() || {});
    });
    rosterSnaps.forEach((snap) => {
      if (snap.exists) rosterMap.set(normalizePersonId(snap.id), snap.data() || {});
    });
  }

  const targets = ksuUsers.filter(({ personId }) => {
    const settings = settingsMap.get(personId);
    return !settings || settings.passwordChanged !== true;
  });

  if (targets.length === 0) {
    return [];
  }

  targets.sort((a, b) => a.personId.localeCompare(b.personId));
  const nowIso = new Date().toISOString();
  const resetAccounts = [];
  const settingsUpdates = [];

  for (const { user, personId } of targets) {
    const rosterData = rosterMap.get(personId) || {};
    const tempPassword = generateTempPassword();
    await authClient.updateUser(user.uid, { password: tempPassword });
    await authClient.revokeRefreshTokens(user.uid);

    settingsUpdates.push({
      id: personId,
      payload: buildTempPasswordSettingsPayload(nowIso)
    });
    resetAccounts.push({
      id: personId,
      name: String(rosterData.name || user.displayName || personId),
      role: String(rosterData.role || "student"),
      tempPassword
    });
  }

  await commitUserSettingsUpdates(db, settingsUpdates);
  return resetAccounts;
}

export const provisionAccounts = onCall(REGION_OPTS, async (request) => {
  return await handleProvisionAccounts({
    authContext: request.auth,
    data: request.data,
    authClient: getAuth(),
    db: getFirestore()
  });
});

export const resetUserPassword = onCall(REGION_OPTS, async (request) => {
  return await handleResetUserPassword({
    authContext: request.auth,
    data: request.data,
    authClient: getAuth(),
    db: getFirestore()
  });
});

export const resetDefaultPasswordAccounts = onCall(REGION_OPTS, async (request) => {
  return await handleResetDefaultPasswordAccounts({
    authContext: request.auth,
    authClient: getAuth(),
    db: getFirestore()
  });
});

export async function handleMigrateLegacyFiles({ authContext, db, bucket, deleteFieldSentinel }) {
  await assertAdminCaller(authContext, db);
  return await runMigrateLegacyFiles({ db, bucket, deleteFieldSentinel });
}

export async function handleMigrateLegacyChats({ authContext, db, deleteFieldSentinel }) {
  await assertAdminCaller(authContext, db);
  return await runMigrateLegacyChats({ db, deleteFieldSentinel });
}

export const migrateLegacyFiles = onCall(
  { ...REGION_OPTS, timeoutSeconds: 540, memory: "512MiB" },
  async (request) => {
    return await handleMigrateLegacyFiles({
      authContext: request.auth,
      db: getFirestore(),
      bucket: resolveDefaultBucket(),
      deleteFieldSentinel: FieldValue.delete()
    });
  }
);

export const migrateLegacyChats = onCall(
  { ...REGION_OPTS, timeoutSeconds: 540, memory: "512MiB" },
  async (request) => {
    return await handleMigrateLegacyChats({
      authContext: request.auth,
      db: getFirestore(),
      deleteFieldSentinel: FieldValue.delete()
    });
  }
);

export async function handleUrgentWarningCreated({
  warningId,
  warningData,
  db,
  messagingClient,
  arrayRemoveFn
}) {
  return await runUrgentWarningPushTrigger({
    warningId,
    warningData,
    db,
    messagingClient,
    arrayRemoveFn
  });
}

export async function handleChatMessageCreated({
  channelId,
  messageId,
  messageData,
  db,
  messagingClient,
  arrayRemoveFn
}) {
  return await runChatMessagePushTrigger({
    channelId,
    messageId,
    messageData,
    db,
    messagingClient,
    arrayRemoveFn
  });
}

export const onUrgentWarningCreated = onDocumentCreated(
  { document: "urgentWarnings/{warningId}", region: "asia-northeast3" },
  async (event) => {
    const snap = event.data;
    if (!snap) return null;
    return await handleUrgentWarningCreated({
      warningId: event.params.warningId,
      warningData: snap.data() || {},
      db: getFirestore(),
      messagingClient: getMessaging(),
      arrayRemoveFn: (...items) => FieldValue.arrayRemove(...items)
    });
  }
);

export const onChatMessageCreated = onDocumentCreated(
  { document: "chats/{channelId}/messages/{messageId}", region: "asia-northeast3" },
  async (event) => {
    const snap = event.data;
    if (!snap) return null;
    return await handleChatMessageCreated({
      channelId: event.params.channelId,
      messageId: event.params.messageId,
      messageData: snap.data() || {},
      db: getFirestore(),
      messagingClient: getMessaging(),
      arrayRemoveFn: (...items) => FieldValue.arrayRemove(...items)
    });
  }
);

