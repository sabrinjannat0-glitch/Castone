import assert from "node:assert/strict";
import test from "node:test";
import {
  computeSyncedGroupMembers,
  getGroupChatId,
  getMuteExpiryValue,
  isGroupChatId,
  isGroupMutedForUser
} from "../group-chat-helpers.js";

test("getGroupChatId and isGroupChatId normalize mentor IDs consistently", () => {
  assert.equal(getGroupChatId("M1001"), "group_m1001");
  assert.equal(getGroupChatId("  mentor_abc "), "group_mentor_abc");
  assert.equal(getGroupChatId(""), "");

  assert.equal(isGroupChatId("group_m1001"), true);
  assert.equal(isGroupChatId("GROUP_M1001"), true);
  assert.equal(isGroupChatId("admin__m1001"), false);
  assert.equal(isGroupChatId(""), false);
});

test("computeSyncedGroupMembers includes mentor and assigned students while respecting removedStudentIds", () => {
  const members = computeSyncedGroupMembers({
    mentorId: "M1001",
    assignedStudentIds: ["S2001", "S2002", "S2003"],
    existingMemberIds: ["m1001", "s9999"],
    removedStudentIds: ["S2002"]
  });

  assert.deepEqual(members, ["m1001", "s2001", "s2003", "s9999"]);
  assert.equal(members.includes("s2002"), false);
});

test("computeSyncedGroupMembers handles empty inputs without duplicating mentor", () => {
  const members = computeSyncedGroupMembers({
    mentorId: "m1001",
    assignedStudentIds: ["m1001", "s1"],
    existingMemberIds: ["m1001"],
    removedStudentIds: []
  });

  assert.deepEqual(members, ["m1001", "s1"]);
});

test("isGroupMutedForUser and getMuteExpiryValue support timed mutes, forever, and auto-expiry", () => {
  const now = 1_700_000_000_000;
  const oneHourExpiry = getMuteExpiryValue("1h", now);
  assert.equal(oneHourExpiry, now + 3600_000);
  assert.equal(getMuteExpiryValue("8h", now), now + 8 * 3600_000);
  assert.equal(getMuteExpiryValue("24h", now), now + 24 * 3600_000);
  assert.equal(getMuteExpiryValue("forever", now), "forever");
  assert.equal(getMuteExpiryValue("unmute", now), null);

  const mutedBy = {
    stu1: oneHourExpiry,
    stu2: "forever",
    stu3: now - 1000,
    stu4: null
  };

  assert.equal(isGroupMutedForUser(mutedBy, "STU1", now), true);
  assert.equal(isGroupMutedForUser(mutedBy, "stu1", oneHourExpiry + 1), false);
  assert.equal(isGroupMutedForUser(mutedBy, "stu2", now + 999999999), true);
  assert.equal(isGroupMutedForUser(mutedBy, "stu3", now), false);
  assert.equal(isGroupMutedForUser(mutedBy, "stu4", now), false);
  assert.equal(isGroupMutedForUser(mutedBy, "unknown", now), false);
});
