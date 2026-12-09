export const KSU_EMAIL_SUFFIX = "@ksu.local";

/**
 * Normalizes a portal person ID (lowercased, trimmed).
 */
export function normalizePersonId(rawId) {
  return String(rawId || "").trim().toLowerCase();
}

/**
 * Formats the synthetic Firebase Auth email for a KSU student or mentor ID.
 */
export function toKsuEmail(personId) {
  const clean = normalizePersonId(personId);
  return clean ? `${clean}${KSU_EMAIL_SUFFIX}` : "";
}

/**
 * Extracts a normalized personId from a @ksu.local email, or returns "".
 */
export function extractPersonIdFromKsuEmail(email) {
  const lower = String(email || "").trim().toLowerCase();
  if (!lower.endsWith(KSU_EMAIL_SUFFIX)) return "";
  return lower.slice(0, -KSU_EMAIL_SUFFIX.length);
}

/**
 * Builds the deterministic initial password (e.g. ID `a2023848574` -> `2023848574@ks`).
 */
export function buildInitialPassword(personId) {
  const cleanId = normalizePersonId(personId);
  if (!cleanId) return "";
  const baseId = cleanId.replace(/^a(?=\d)/, "");
  return `${baseId}@ks`;
}

/**
 * Splits an array into bounded chunks for Firestore getAll/batch/Auth API limits.
 */
export function chunkArray(items, chunkSize = 100) {
  const out = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    out.push(items.slice(i, i + chunkSize));
  }
  return out;
}

/**
 * Standard userSettings payload applied when an account is provisioned or reset to `<id>@ks`.
 * Never blocks login with `mustChangePassword: true`.
 */
export function buildInitialPasswordSettingsPayload(nowIso = new Date().toISOString()) {
  return {
    mustChangePassword: false,
    passwordChanged: false,
    updatedAt: nowIso
  };
}
