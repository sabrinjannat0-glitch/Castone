/**
 * Pure helper functions for Mentor Group Chats:
 * - Group ID formatting & detection
 * - Automatic membership synchronization (excluding explicitly removed students)
 * - Messenger-style per-user mute state & expiry calculation
 */

export function getGroupChatId(mentorId) {
  const clean = String(mentorId || "")
    .trim()
    .toLowerCase();
  return clean ? `group_${clean}` : "";
}

export function isGroupChatId(channelId) {
  return String(channelId || "")
    .trim()
    .toLowerCase()
    .startsWith("group_");
}

/**
 * Computes the deduplicated, sorted memberIds array for a mentor's group chat:
 * - Always includes `mentorId`
 * - Includes all `assignedStudentIds` except those in `removedStudentIds`
 * - Preserves any manually added `existingMemberIds` unless in `removedStudentIds`
 */
export function computeSyncedGroupMembers({
  mentorId,
  assignedStudentIds = [],
  existingMemberIds = [],
  removedStudentIds = []
} = {}) {
  const mentorKey = String(mentorId || "")
    .trim()
    .toLowerCase();
  if (!mentorKey) return [];

  const removedSet = new Set(
    (Array.isArray(removedStudentIds) ? removedStudentIds : [])
      .map((id) => String(id || "").trim().toLowerCase())
      .filter(Boolean)
  );

  const memberSet = new Set([mentorKey]);
  const candidates = [
    ...(Array.isArray(existingMemberIds) ? existingMemberIds : []),
    ...(Array.isArray(assignedStudentIds) ? assignedStudentIds : [])
  ];

  for (const raw of candidates) {
    const id = String(raw || "")
      .trim()
      .toLowerCase();
    if (!id || id === mentorKey) continue;
    if (removedSet.has(id)) continue;
    memberSet.add(id);
  }

  const others = Array.from(memberSet)
    .filter((id) => id !== mentorKey)
    .sort((a, b) => a.localeCompare(b));
  return [mentorKey, ...others];
}

/**
 * Checks whether a group chat is currently muted for `userId` at `nowMs`.
 * Supports `"forever"` or a numeric epoch millisecond timestamp (`> nowMs`).
 */
export function isGroupMutedForUser(mutedBy = {}, userId = "", nowMs = Date.now()) {
  const key = String(userId || "")
    .trim()
    .toLowerCase();
  if (!key || !mutedBy || typeof mutedBy !== "object") return false;
  const val = mutedBy[key];
  if (val === "forever") return true;
  if (typeof val === "number" && Number.isFinite(val) && val > nowMs) return true;
  return false;
}

/**
 * Computes the Firestore value to store under `mutedBy.<userId>` for a mute duration key.
 */
export function getMuteExpiryValue(durationKey, nowMs = Date.now()) {
  switch (String(durationKey || "").toLowerCase()) {
    case "1h":
      return nowMs + 60 * 60 * 1000;
    case "8h":
      return nowMs + 8 * 60 * 60 * 1000;
    case "24h":
      return nowMs + 24 * 60 * 60 * 1000;
    case "forever":
      return "forever";
    default:
      return null;
  }
}
