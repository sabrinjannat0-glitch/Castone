import { randomInt } from "node:crypto";

export const KSU_EMAIL_SUFFIX = "@ksu.local";
export const TEMP_PASSWORD_LENGTH = 10;

// Excludes visually ambiguous characters: 0, O, 1, l (and I, o for clarity)
const UPPER_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER_CHARS = "abcdefghijkmnpqrstuvwxyz";
const DIGIT_CHARS = "23456789";
const ALL_PASSWORD_CHARS = `${UPPER_CHARS}${LOWER_CHARS}${DIGIT_CHARS}`;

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
 * Generates a cryptographically random 10-character temporary password
 * containing no ambiguous characters (0, O, 1, l) and at least one upper,
 * one lower, and one digit.
 */
export function generateTempPassword(length = TEMP_PASSWORD_LENGTH) {
  const targetLen = Math.max(10, Number(length) || TEMP_PASSWORD_LENGTH);
  const chars = [
    UPPER_CHARS[randomInt(0, UPPER_CHARS.length)],
    LOWER_CHARS[randomInt(0, LOWER_CHARS.length)],
    DIGIT_CHARS[randomInt(0, DIGIT_CHARS.length)]
  ];
  while (chars.length < targetLen) {
    chars.push(ALL_PASSWORD_CHARS[randomInt(0, ALL_PASSWORD_CHARS.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(0, i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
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
 * Standard userSettings payload applied whenever a temporary password is issued.
 */
export function buildTempPasswordSettingsPayload(nowIso = new Date().toISOString()) {
  return {
    mustChangePassword: true,
    passwordChanged: false,
    updatedAt: nowIso
  };
}
