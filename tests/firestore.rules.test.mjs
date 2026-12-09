import { readFileSync } from "node:fs";
import { describe, it, before, after, beforeEach } from "node:test";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import {
  doc,
  getDoc,
  setDoc,
  updateDoc,
  deleteDoc,
  collection,
  getDocs,
  query,
  where
} from "firebase/firestore";

const PROJECT_ID = "demo-ksu-compass-test";

let testEnv;

function ksuUserDb(personId) {
  return testEnv
    .authenticatedContext(`uid_${personId}`, {
      email: `${personId}@ksu.local`
    })
    .firestore();
}

function gmailUserDb(localPart) {
  return testEnv
    .authenticatedContext(`uid_gmail_${localPart}`, {
      email: `${localPart}@gmail.com`
    })
    .firestore();
}

function adminUserDb(uid = "uid_admin_fake_01") {
  return testEnv
    .authenticatedContext(uid, {
      email: "admin_fake@ksu.example.org"
    })
    .firestore();
}

function unauthDb() {
  return testEnv.unauthenticatedContext().firestore();
}

async function seedBaseFakeData() {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();

    // Admin account doc
    await setDoc(doc(db, "admins", "uid_admin_fake_01"), {
      name: "Test Admin Zero",
      email: "admin_fake@ksu.example.org",
      createdAt: "2026-10-01T00:00:00.000Z"
    });

    // Mentors (strictly fake lowercase IDs)
    await setDoc(doc(db, "roster", "m0001"), {
      role: "mentor",
      name: "Fake Mentor One",
      department: "Computer Science",
      phone: "01000000001",
      mentorId: "",
      createdAt: "2026-10-01T00:00:00.000Z"
    });
    await setDoc(doc(db, "roster", "m0002"), {
      role: "mentor",
      name: "Fake Mentor Two",
      department: "Business Administration",
      phone: "01000000002",
      mentorId: "",
      createdAt: "2026-10-01T00:00:00.000Z"
    });

    // Students (strictly fake lowercase IDs)
    await setDoc(doc(db, "roster", "a2024691204"), {
      role: "student",
      name: "Fake Student Alpha",
      department: "Computer Science",
      phone: "",
      mentorId: "m0001",
      createdAt: "2026-10-01T00:00:00.000Z"
    });
    await setDoc(doc(db, "roster", "s0002"), {
      role: "student",
      name: "Fake Student Beta",
      department: "Business Administration",
      phone: "",
      mentorId: "m0002",
      createdAt: "2026-10-01T00:00:00.000Z"
    });

    // Checklists
    await setDoc(doc(db, "checklists", "a2024691204"), {
      name: "Fake Student Alpha",
      role: "student",
      mentorId: "m0001",
      tasks: { housing: true, arc: false },
      taskDocs: {},
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z"
    });
    await setDoc(doc(db, "checklists", "s0002"), {
      name: "Fake Student Beta",
      role: "student",
      mentorId: "m0002",
      tasks: { housing: false, arc: false },
      taskDocs: {},
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:00:00.000Z"
    });

    // Monthly Reports
    await setDoc(doc(db, "monthlyReports", "rep_m0001_2026-10"), {
      mentorId: "m0001",
      mentorName: "Fake Mentor One",
      month: "2026-10",
      sessions: 2,
      status: "pending",
      submittedAt: "2026-10-15T00:00:00.000Z"
    });
    await setDoc(doc(db, "monthlyReports", "rep_m0002_2026-10"), {
      mentorId: "m0002",
      mentorName: "Fake Mentor Two",
      month: "2026-10",
      sessions: 2,
      status: "pending",
      submittedAt: "2026-10-15T00:00:00.000Z"
    });

    // Chats (Phase 2B: summary-only parent doc + messages subcollection)
    await setDoc(doc(db, "chats", "a2024691204__m0001"), {
      participants: ["a2024691204", "m0001"],
      lastMessageText: "Welcome fake message",
      lastSenderId: "m0001",
      lastMessageAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
      lastReadAt: { m0001: "2026-10-02T00:00:00.000Z" }
    });
    await setDoc(doc(db, "chats", "a2024691204__m0001", "messages", "msg_1"), {
      senderId: "m0001",
      recipientId: "a2024691204",
      text: "Welcome fake message",
      sentAt: "2026-10-02T00:00:00.000Z"
    });
    await setDoc(doc(db, "chats", "m0002__s0002"), {
      participants: ["m0002", "s0002"],
      lastMessageText: "",
      lastSenderId: "m0002",
      lastMessageAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
      lastReadAt: { m0002: "2026-10-02T00:00:00.000Z" }
    });

    // Urgent warnings
    await setDoc(doc(db, "urgentWarnings", "warn_a2024691204"), {
      recipientId: "a2024691204",
      role: "student",
      kind: "student_arc",
      message: "Fake urgent warning",
      acknowledged: false,
      acknowledgedAt: null
    });

    // Settings & Announcements
    await setDoc(doc(db, "settings", "portalConfig"), {
      arcDeadline: "2026-11-30T17:00",
      updatedAt: "2026-10-01T00:00:00.000Z"
    });
    await setDoc(doc(db, "announcements", "ann_fake_1"), {
      title: "Fake Orientation Notice",
      body: "Fake orientation details",
      createdAt: "2026-10-01T00:00:00.000Z"
    });
  });
}

describe("KSU Compass Firestore Security Rules (Step 2)", () => {
  before(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: readFileSync("firestore.rules", "utf8"),
        host: "127.0.0.1",
        port: 8080
      }
    });
  });

  after(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await seedBaseFakeData();
  });

  it("1. Unauthenticated users cannot read or write any collection", async () => {
    const db = unauthDb();
    await assertFails(getDoc(doc(db, "roster", "a2024691204")));
    await assertFails(getDoc(doc(db, "checklists", "a2024691204")));
    await assertFails(getDoc(doc(db, "monthlyReports", "rep_m0001_2026-10")));
    await assertFails(getDoc(doc(db, "chats", "a2024691204__m0001")));
    await assertFails(getDoc(doc(db, "urgentWarnings", "warn_a2024691204")));
    await assertFails(getDoc(doc(db, "settings", "portalConfig")));
    await assertFails(getDoc(doc(db, "announcements", "ann_fake_1")));
    await assertFails(getDoc(doc(db, "admins", "uid_admin_fake_01")));
    await assertFails(
      setDoc(doc(db, "roster", "a2024691204"), { role: "admin" })
    );
  });

  it("2. Non-@ksu.local email (a2024691204@gmail.com) cannot read or write student a2024691204's data", async () => {
    const db = gmailUserDb("a2024691204");
    await assertFails(getDoc(doc(db, "roster", "a2024691204")));
    await assertFails(getDoc(doc(db, "checklists", "a2024691204")));
    await assertFails(
      updateDoc(doc(db, "checklists", "a2024691204"), {
        "tasks.arc": true
      })
    );
    await assertFails(getDoc(doc(db, "userSettings", "a2024691204")));
    await assertFails(
      setDoc(doc(db, "userSettings", "a2024691204"), {
        passwordChanged: true
      })
    );
  });

  it("3. Signed-in user with no roster doc gets no access", async () => {
    const db = ksuUserDb("ghost999");
    await assertFails(getDoc(doc(db, "roster", "ghost999")));
    await assertFails(getDoc(doc(db, "roster", "a2024691204")));
    await assertFails(getDoc(doc(db, "checklists", "ghost999")));
    await assertFails(getDoc(doc(db, "settings", "portalConfig")));
    await assertFails(getDoc(doc(db, "announcements", "ann_fake_1")));
  });

  it("4. Admin login check & self-promotion prevention on admins/{uid}", async () => {
    const adminDb = adminUserDb("uid_admin_fake_01");
    const nonAdminDb = ksuUserDb("a2024691204");

    // Signed-in user can read ONLY their own admins/{uid} doc
    await assertSucceeds(getDoc(doc(adminDb, "admins", "uid_admin_fake_01")));
    await assertSucceeds(getDoc(doc(nonAdminDb, "admins", "uid_a2024691204")));

    // Signed-in user cannot read someone else's admins/{uid} doc
    await assertFails(getDoc(doc(nonAdminDb, "admins", "uid_admin_fake_01")));

    // No client writes to admins (self-promotion to admin is denied)
    await assertFails(
      setDoc(doc(nonAdminDb, "admins", "uid_a2024691204"), {
        email: "a2024691204@ksu.local"
      })
    );
    await assertFails(
      setDoc(doc(adminDb, "admins", "uid_new_admin"), {
        email: "new@ksu.example.org"
      })
    );
  });

  it("5. Student roster access: can get own and assigned mentor's doc, cannot get other students/mentors or list roster", async () => {
    const stuDb = ksuUserDb("a2024691204");

    await assertSucceeds(getDoc(doc(stuDb, "roster", "a2024691204")));
    await assertSucceeds(getDoc(doc(stuDb, "roster", "m0001")));

    await assertFails(getDoc(doc(stuDb, "roster", "s0002")));
    await assertFails(getDoc(doc(stuDb, "roster", "m0002")));
    await assertFails(getDocs(collection(stuDb, "roster")));
    await assertFails(
      updateDoc(doc(stuDb, "roster", "a2024691204"), {
        role: "admin"
      })
    );
  });

  it("6. Student checklist access: can read/update own checklist, cannot read another student's or change mentorId/role/createdAt", async () => {
    const stuDb = ksuUserDb("a2024691204");

    await assertSucceeds(getDoc(doc(stuDb, "checklists", "a2024691204")));
    await assertSucceeds(
      updateDoc(doc(stuDb, "checklists", "a2024691204"), {
        tasks: { housing: true, arc: true },
        updatedAt: "2026-10-05T00:00:00.000Z"
      })
    );

    // Cannot read or update another student's checklist
    await assertFails(getDoc(doc(stuDb, "checklists", "s0002")));
    await assertFails(
      updateDoc(doc(stuDb, "checklists", "s0002"), {
        tasks: { housing: true }
      })
    );

    // Cannot reassign themselves to a different mentor or change role/createdAt
    await assertFails(
      updateDoc(doc(stuDb, "checklists", "a2024691204"), {
        mentorId: "m0002"
      })
    );
    await assertFails(
      updateDoc(doc(stuDb, "checklists", "a2024691204"), {
        role: "admin"
      })
    );
    await assertFails(
      updateDoc(doc(stuDb, "checklists", "a2024691204"), {
        createdAt: "2099-01-01T00:00:00.000Z"
      })
    );

    // When creating a new checklist, mentorId must match roster/{personId}.mentorId
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), "roster", "s0003"), {
        role: "student",
        name: "Fake Student Gamma",
        mentorId: "m0001"
      });
    });
    const stu3Db = ksuUserDb("s0003");
    await assertFails(
      setDoc(doc(stu3Db, "checklists", "s0003"), {
        name: "Fake Student Gamma",
        mentorId: "m0002",
        tasks: {}
      })
    );
    await assertSucceeds(
      setDoc(doc(stu3Db, "checklists", "s0003"), {
        name: "Fake Student Gamma",
        mentorId: "m0001",
        tasks: {}
      })
    );
  });

  it("7. Mentor access: can read assigned student's roster/checklist and update review fields, denied on unassigned student", async () => {
    const mentorDb = ksuUserDb("m0001");

    // Assigned student (a2024691204 -> m0001) allowed
    await assertSucceeds(getDoc(doc(mentorDb, "roster", "m0001")));
    await assertSucceeds(getDoc(doc(mentorDb, "roster", "a2024691204")));
    await assertSucceeds(getDoc(doc(mentorDb, "checklists", "a2024691204")));
    await assertSucceeds(
      getDocs(
        query(collection(mentorDb, "checklists"), where("mentorId", "==", "m0001"))
      )
    );
    await assertSucceeds(
      updateDoc(doc(mentorDb, "checklists", "a2024691204"), {
        tasks: { housing: true, arc: false },
        updatedAt: "2026-10-06T00:00:00.000Z"
      })
    );

    // Unassigned student (s0002 -> m0002) denied
    await assertFails(getDoc(doc(mentorDb, "roster", "s0002")));
    await assertFails(getDoc(doc(mentorDb, "checklists", "s0002")));
    await assertFails(getDocs(collection(mentorDb, "checklists")));
    await assertFails(
      updateDoc(doc(mentorDb, "checklists", "s0002"), {
        tasks: { housing: true }
      })
    );
  });

  it("8. Monthly reports: mentor can read/write own reports, denied on other mentor's reports; student denied", async () => {
    const mentor1Db = ksuUserDb("m0001");
    const stuDb = ksuUserDb("a2024691204");

    await assertSucceeds(getDoc(doc(mentor1Db, "monthlyReports", "rep_m0001_2026-10")));
    await assertSucceeds(
      getDocs(
        query(collection(mentor1Db, "monthlyReports"), where("mentorId", "==", "m0001"))
      )
    );
    await assertSucceeds(
      setDoc(doc(mentor1Db, "monthlyReports", "rep_m0001_2026-11"), {
        mentorId: "m0001",
        month: "2026-11",
        sessions: 2
      })
    );

    // Mentor 1 cannot read or write Mentor 2's reports
    await assertFails(getDoc(doc(mentor1Db, "monthlyReports", "rep_m0002_2026-10")));
    await assertFails(
      setDoc(doc(mentor1Db, "monthlyReports", "rep_spoof"), {
        mentorId: "m0002",
        month: "2026-11",
        sessions: 2
      })
    );

    // Student cannot read or write monthly reports
    await assertFails(getDoc(doc(stuDb, "monthlyReports", "rep_m0001_2026-10")));
    await assertFails(
      setDoc(doc(stuDb, "monthlyReports", "rep_stu"), {
        mentorId: "a2024691204",
        month: "2026-10"
      })
    );
  });

  it("9. Chats: only valid pairs allowed; outsider reading another pair's chat is denied", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const mentor1Db = ksuUserDb("m0001");
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Student 1 <-> assigned Mentor 1 allowed (subcollection message + parent summary update)
    await assertSucceeds(getDoc(doc(stu1Db, "chats", "a2024691204__m0001")));
    await assertSucceeds(getDoc(doc(mentor1Db, "chats", "a2024691204__m0001")));
    await assertSucceeds(getDocs(collection(stu1Db, "chats", "a2024691204__m0001", "messages")));
    await assertSucceeds(
      setDoc(doc(stu1Db, "chats", "a2024691204__m0001", "messages", "msg_2"), {
        senderId: "a2024691204",
        recipientId: "m0001",
        text: "Thank you mentor",
        sentAt: "2026-10-02T01:00:00.000Z"
      })
    );
    await assertSucceeds(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        lastMessageText: "Thank you mentor",
        lastSenderId: "a2024691204",
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        updatedAt: "2026-10-02T01:00:00.000Z",
        "lastReadAt.a2024691204": "2026-10-02T01:00:00.000Z"
      })
    );
    // Message updates are immutable; writing legacy messages array to parent fails
    await assertFails(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001", "messages", "msg_2"), {
        text: "Tampered message"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        messages: [{ text: "Bloated array" }]
      })
    );

    // Outsider reading another pair's chat or messages subcollection is denied
    await assertFails(getDoc(doc(stu1Db, "chats", "m0002__s0002")));
    await assertFails(getDocs(collection(stu1Db, "chats", "m0002__s0002", "messages")));
    await assertFails(getDoc(doc(mentor1Db, "chats", "m0002__s0002")));
    await assertFails(getDoc(doc(stu2Db, "chats", "a2024691204__m0001")));

    // Student <-> Unassigned Mentor, Student <-> Admin, Student <-> Student denied
    await assertFails(
      setDoc(doc(stu1Db, "chats", "a2024691204__m0002"), {
        participants: ["a2024691204", "m0002"],
        lastSenderId: "a2024691204",
        lastMessageText: "Hi",
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        updatedAt: "2026-10-02T01:00:00.000Z"
      })
    );
    await assertFails(
      setDoc(doc(stu1Db, "chats", "a2024691204__admin"), {
        participants: ["a2024691204", "admin"],
        lastSenderId: "a2024691204",
        lastMessageText: "Hi",
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        updatedAt: "2026-10-02T01:00:00.000Z"
      })
    );
    await assertFails(
      setDoc(doc(stu1Db, "chats", "a2024691204__s0002"), {
        participants: ["a2024691204", "s0002"],
        lastSenderId: "a2024691204",
        lastMessageText: "Hi",
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        updatedAt: "2026-10-02T01:00:00.000Z"
      })
    );

    // Mentor <-> Admin allowed
    await assertSucceeds(
      setDoc(doc(mentor1Db, "chats", "admin__m0001"), {
        participants: ["admin", "m0001"],
        lastSenderId: "m0001",
        lastMessageText: "Hello office",
        lastMessageAt: "2026-10-02T01:00:00.000Z",
        updatedAt: "2026-10-02T01:00:00.000Z",
        lastReadAt: { m0001: "2026-10-02T01:00:00.000Z" }
      })
    );
    await assertSucceeds(getDoc(doc(adminDb, "chats", "admin__m0001")));

    // Participant-scoped list queries allowed for Mentor, Student, Admin; cross-user list denied
    await assertSucceeds(
      getDocs(query(collection(mentor1Db, "chats"), where("participants", "array-contains", "m0001")))
    );
    await assertSucceeds(
      getDocs(query(collection(stu1Db, "chats"), where("participants", "array-contains", "a2024691204")))
    );
    await assertSucceeds(
      getDocs(query(collection(adminDb, "chats"), where("participants", "array-contains", "admin")))
    );
    await assertFails(
      getDocs(query(collection(stu2Db, "chats"), where("participants", "array-contains", "a2024691204")))
    );
    await assertFails(getDocs(collection(mentor1Db, "chats")));
  });

  it("10. Settings, userSettings, urgentWarnings, and Admin full access", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Student can read settings/portalConfig, but cannot write to it
    await assertSucceeds(getDoc(doc(stu1Db, "settings", "portalConfig")));
    await assertFails(
      setDoc(doc(stu1Db, "settings", "portalConfig"), {
        arcDeadline: "2099-01-01T00:00"
      })
    );

    // Student can read/write own userSettings, denied on another user's userSettings
    await assertSucceeds(
      setDoc(doc(stu1Db, "userSettings", "a2024691204"), {
        passwordChanged: true
      })
    );
    await assertFails(getDoc(doc(stu1Db, "userSettings", "s0002")));

    // Admin can read/write own userSettings/{uid}, denied on another user's userSettings
    await assertSucceeds(
      setDoc(doc(adminDb, "userSettings", "uid_admin_fake_01"), {
        passwordChanged: true,
        pushEnabled: true
      })
    );
    await assertSucceeds(getDoc(doc(adminDb, "userSettings", "uid_admin_fake_01")));
    await assertFails(getDoc(doc(adminDb, "userSettings", "a2024691204")));

    // Student can acknowledge own urgentWarning, cannot modify message or read another's warning
    await assertSucceeds(
      updateDoc(doc(stu1Db, "urgentWarnings", "warn_a2024691204"), {
        acknowledged: true,
        acknowledgedAt: "2026-10-03T00:00:00.000Z"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "urgentWarnings", "warn_a2024691204"), {
        message: "Tampered message"
      })
    );
    await assertFails(getDoc(doc(stu2Db, "urgentWarnings", "warn_a2024691204")));

    // Admin can read all and write roster, settings, announcements, checklists
    await assertSucceeds(getDocs(collection(adminDb, "roster")));
    await assertSucceeds(getDocs(collection(adminDb, "checklists")));
    await assertSucceeds(getDocs(collection(adminDb, "monthlyReports")));
    await assertSucceeds(
      setDoc(doc(adminDb, "settings", "portalConfig"), {
        arcDeadline: "2026-12-15T17:00"
      })
    );
    await assertSucceeds(
      setDoc(doc(adminDb, "roster", "s0099"), {
        role: "student",
        name: "Fake Student NinetyNine",
        mentorId: "m0001"
      })
    );
    await assertSucceeds(deleteDoc(doc(adminDb, "roster", "s0099")));
  });

  it("11. Step 6 ARC self-reporting rules: student allowlist, valid arcStatus values, mentor/other-student/unauth denied, admin read all & portalConfig write", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const mentor1Db = ksuUserDb("m0001");
    const unauth = unauthDb();
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Student can update own checklist with allowlisted keys: tasks, arcStatus, arcReportedAt, arc_received, arcReceivedAt, updatedAt
    await assertSucceeds(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: "not_received",
        arcReportedAt: "2026-11-19T00:00:00.000Z",
        arc_received: false,
        arcReceivedAt: null,
        tasks: { housing: true, arc: false },
        updatedAt: "2026-11-19T00:00:00.000Z"
      })
    );
    await assertSucceeds(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: "received",
        arcReportedAt: "2026-11-19T01:00:00.000Z",
        arc_received: true,
        arcReceivedAt: "2026-11-19T01:00:00.000Z",
        tasks: { housing: true, arc: true },
        updatedAt: "2026-11-19T01:00:00.000Z"
      })
    );
    await assertSucceeds(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: null,
        arc_received: false,
        arcReceivedAt: null,
        tasks: { housing: true, arc: false },
        updatedAt: "2026-11-19T02:00:00.000Z"
      })
    );

    // Student cannot set invalid arc_received or arcReceivedAt types
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arc_received: "yes"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcReceivedAt: 123456
      })
    );

    // Student cannot set any other arcStatus value
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: "approved"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: "pending"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        arcStatus: "custom_value"
      })
    );

    // Student cannot update non-allowlisted keys on own checklist (e.g., taskDocs, name, arbitrary key)
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        taskDocs: { arc: { status: "approved" } }
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        name: "Tampered Name"
      })
    );

    // Student cannot edit another student's ARC status
    await assertFails(
      updateDoc(doc(stu1Db, "checklists", "s0002"), {
        arcStatus: "received",
        arcReportedAt: "2026-11-19T00:00:00.000Z"
      })
    );
    await assertFails(
      updateDoc(doc(stu2Db, "checklists", "a2024691204"), {
        arcStatus: "not_received"
      })
    );

    // Mentor cannot write arcStatus or arcReportedAt (even on an assigned student)
    await assertFails(
      updateDoc(doc(mentor1Db, "checklists", "a2024691204"), {
        arcStatus: "received"
      })
    );
    await assertFails(
      updateDoc(doc(mentor1Db, "checklists", "a2024691204"), {
        arcReportedAt: "2026-11-19T00:00:00.000Z"
      })
    );

    // Unauthenticated is denied
    await assertFails(getDoc(doc(unauth, "checklists", "a2024691204")));
    await assertFails(
      updateDoc(doc(unauth, "checklists", "a2024691204"), {
        arcStatus: "received"
      })
    );
    await assertFails(getDoc(doc(unauth, "settings", "portalConfig")));

    // settings/portalConfig is admin-write only
    await assertFails(
      updateDoc(doc(stu1Db, "settings", "portalConfig"), {
        arcDistributionDate: "2026-10-01"
      })
    );
    await assertFails(
      updateDoc(doc(mentor1Db, "settings", "portalConfig"), {
        arcDistributionDate: "2026-10-01"
      })
    );
    await assertSucceeds(
      setDoc(
        doc(adminDb, "settings", "portalConfig"),
        {
          arcDistributionDate: "2026-10-15",
          officeName: "Global Office",
          officeAddress: "201-4, Building 30",
          officeHours: ""
        },
        { merge: true }
      )
    );

    // Admin can read all checklists
    await assertSucceeds(getDocs(collection(adminDb, "checklists")));
  });

  it("12. FILES_ENABLED rules: student can upload pending taskDocs only, and Mentor/Admin reportFiles access is scoped", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const mentor1Db = ksuUserDb("m0001");
    const mentor2Db = ksuUserDb("m0002");
    const adminDb = adminUserDb("uid_admin_fake_01");

    await assertSucceeds(
      updateDoc(doc(stu1Db, "checklists", "a2024691204"), {
        tasks: { housing: true },
        taskDocs: {
          housing: {
            fileName: "dorm.pdf",
            fileType: "application/pdf",
            dataUrl: "data:application/pdf;base64,ZmFrZQ==",
            status: "pending",
            note: "",
            targetReviewer: "mentor",
            uploadedAt: "2026-11-24T00:00:00.000Z"
          }
        },
        updatedAt: "2026-11-24T00:00:00.000Z"
      })
    );

    // Mentor can create and read own reportFiles, denied on other mentor's; Student denied
    await assertSucceeds(
      setDoc(doc(mentor1Db, "reportFiles", "pdf_m0001_2026-10_s1"), {
        fileId: "pdf_m0001_2026-10_s1",
        mentorId: "m0001",
        month: "2026-10",
        name: "Session1.pdf",
        dataUrl: "data:application/pdf;base64,ZmFrZQ=="
      })
    );
    await assertSucceeds(getDoc(doc(mentor1Db, "reportFiles", "pdf_m0001_2026-10_s1")));
    await assertSucceeds(getDoc(doc(adminDb, "reportFiles", "pdf_m0001_2026-10_s1")));
    await assertFails(getDoc(doc(mentor2Db, "reportFiles", "pdf_m0001_2026-10_s1")));
    await assertFails(getDoc(doc(stu1Db, "reportFiles", "pdf_m0001_2026-10_s1")));
    await assertFails(
      setDoc(doc(stu1Db, "reportFiles", "pdf_stu_fake"), {
        mentorId: "a2024691204",
        dataUrl: "data:application/pdf;base64,ZmFrZQ=="
      })
    );
  });

  it("12) Phase 2B chats & taskDocs: allows per-user lastReadAt updates, subcollection messages (immutable), mentor_id threads, and metadata-only storagePath taskDocs while blocking spoofing", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const mentor1Db = ksuUserDb("m0001");
    const mentor2Db = ksuUserDb("m0002");
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Seed admin__m0001 (Phase 2B format) plus student using snake_case/uppercase mentor_id ("M0001")
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "chats", "admin__m0001"), {
        participants: ["admin", "m0001"],
        lastMessageText: "Admin unread notice",
        lastSenderId: "admin",
        lastMessageAt: "2026-10-03T00:00:00.000Z",
        updatedAt: "2026-10-03T00:00:00.000Z",
        lastReadAt: { admin: "2026-10-03T00:00:00.000Z" }
      });
      await setDoc(doc(db, "chats", "admin__m0001", "messages", "msg_admin_1"), {
        senderId: "admin",
        recipientId: "m0001",
        text: "Admin unread notice",
        sentAt: "2026-10-03T00:00:00.000Z"
      });
      await setDoc(doc(db, "roster", "a2024100103"), {
        id: "a2024100103",
        name: "Student With SnakeCase Mentor",
        role: "student",
        department: "CS",
        mentor_id: "M0001"
      });
      await setDoc(doc(db, "checklists", "a2024100103"), {
        name: "Student With SnakeCase Mentor",
        role: "student",
        mentor_id: "M0001",
        tasks: { arc: false }
      });
    });

    // Student a2024691204 marks own lastReadAt key cleanly (without overwriting m0001's key)
    await assertSucceeds(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        "lastReadAt.a2024691204": "2026-10-04T00:00:00.000Z",
        updatedAt: "2026-10-04T00:00:00.000Z"
      })
    );

    // Mentor m0001 marks own lastReadAt key cleanly on admin__m0001, and Admin can mark admin key
    await assertSucceeds(
      updateDoc(doc(mentor1Db, "chats", "admin__m0001"), {
        "lastReadAt.m0001": "2026-10-04T00:00:00.000Z",
        updatedAt: "2026-10-04T00:00:00.000Z"
      })
    );
    await assertSucceeds(
      updateDoc(doc(adminDb, "chats", "admin__m0001"), {
        "lastReadAt.admin": "2026-10-04T00:05:00.000Z",
        updatedAt: "2026-10-04T00:05:00.000Z"
      })
    );

    // Participant CANNOT overwrite another participant's lastReadAt key, spoof lastSenderId, or write messages[] on parent
    await assertFails(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        "lastReadAt.m0001": "2026-10-04T00:01:00.000Z",
        updatedAt: "2026-10-04T00:01:00.000Z"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        lastSenderId: "m0001",
        lastMessageText: "Spoofed message",
        lastMessageAt: "2026-10-04T00:02:00.000Z",
        updatedAt: "2026-10-04T00:02:00.000Z"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "chats", "a2024691204__m0001"), {
        messages: [{ text: "Disallowed array" }],
        updatedAt: "2026-10-04T00:03:00.000Z"
      })
    );
    await assertFails(
      setDoc(doc(stu1Db, "chats", "a2024691204__m0001", "messages", "msg_spoof"), {
        senderId: "m0001",
        recipientId: "a2024691204",
        text: "Spoofed sender in subcollection",
        sentAt: "2026-10-04T00:04:00.000Z"
      })
    );
    await assertFails(
      updateDoc(doc(stu2Db, "chats", "a2024691204__m0001"), {
        "lastReadAt.s0002": "2026-10-04T00:03:00.000Z",
        updatedAt: "2026-10-04T00:03:00.000Z"
      })
    );

    // Student a2024100103 (mentor_id: "M0001") <-> Mentor m0001 full workflow + metadata-only taskDocs
    const stuSnakeDb = ksuUserDb("a2024100103");
    await assertSucceeds(getDoc(doc(stuSnakeDb, "roster", "m0001")));
    await assertSucceeds(getDoc(doc(mentor1Db, "roster", "a2024100103")));
    await assertSucceeds(
      setDoc(doc(stuSnakeDb, "chats", "a2024100103__m0001"), {
        participants: ["a2024100103", "m0001"],
        lastMessageText: "Hello mentor via mentor_id",
        lastSenderId: "a2024100103",
        lastMessageAt: "2026-10-05T00:00:00.000Z",
        updatedAt: "2026-10-05T00:00:00.000Z",
        lastReadAt: { a2024100103: "2026-10-05T00:00:00.000Z" }
      })
    );
    await assertSucceeds(
      setDoc(doc(stuSnakeDb, "chats", "a2024100103__m0001", "messages", "msg_s_1"), {
        senderId: "a2024100103",
        recipientId: "m0001",
        text: "Hello mentor via mentor_id",
        sentAt: "2026-10-05T00:00:00.000Z"
      })
    );
    await assertSucceeds(getDoc(doc(mentor1Db, "chats", "a2024100103__m0001")));
    await assertSucceeds(getDocs(collection(mentor1Db, "chats", "a2024100103__m0001", "messages")));
    await assertSucceeds(
      updateDoc(doc(mentor1Db, "chats", "a2024100103__m0001"), {
        "lastReadAt.m0001": "2026-10-05T00:01:00.000Z",
        updatedAt: "2026-10-05T00:01:00.000Z"
      })
    );
    await assertSucceeds(
      updateDoc(doc(stuSnakeDb, "checklists", "a2024100103"), {
        tasks: { housing: true, arc: false },
        taskDocs: {
          housing: {
            fileName: "lease.pdf",
            contentType: "application/pdf",
            size: 4096,
            storagePath: "taskProofs/a2024100103/housing/lease.pdf",
            status: "pending",
            uploadedAt: "2026-10-05T00:00:00.000Z"
          }
        },
        updatedAt: "2026-10-05T00:00:00.000Z"
      })
    );
    await assertFails(getDoc(doc(stu2Db, "chats", "a2024100103__m0001")));
    await assertFails(getDoc(doc(mentor2Db, "chats", "a2024100103__m0001")));
    await assertSucceeds(getDoc(doc(adminDb, "roster", "a2024100103")));
  });

  it("13) userSettings rules: student/mentor can clear mustChangePassword only with passwordChanged=true; push merges preserve lock; spoofing/delete blocked", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const mentor1Db = ksuUserDb("m0001");
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Seed temporary-password lock on a2024691204 and m0001 as Cloud Functions Admin SDK does
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, "userSettings", "a2024691204"), {
        mustChangePassword: true,
        passwordChanged: false,
        updatedAt: "2026-11-28T00:00:00.000Z"
      });
      await setDoc(doc(db, "userSettings", "m0001"), {
        mustChangePassword: true,
        passwordChanged: false,
        updatedAt: "2026-11-28T00:00:00.000Z"
      });
    });

    // Student & mentor can read own mustChangePassword status
    const stuSnap = await assertSucceeds(getDoc(doc(stu1Db, "userSettings", "a2024691204")));
    if (stuSnap.data()?.mustChangePassword !== true) {
      throw new Error("Expected mustChangePassword=true on stuSnap");
    }
    await assertSucceeds(getDoc(doc(mentor1Db, "userSettings", "m0001")));

    // Student cannot clear mustChangePassword without setting passwordChanged=true
    await assertFails(
      updateDoc(doc(stu1Db, "userSettings", "a2024691204"), {
        mustChangePassword: false
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "userSettings", "a2024691204"), {
        mustChangePassword: false,
        passwordChanged: false
      })
    );
    await assertFails(
      setDoc(doc(stu2Db, "userSettings", "s0002"), {
        mustChangePassword: true,
        passwordChanged: false
      })
    );

    // Updating non-password fields (like push settings) succeeds while mustChangePassword stays untouched
    await assertSucceeds(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        { pushEnabled: true, pushPermission: "granted" },
        { merge: true }
      )
    );

    // Completing password change sets mustChangePassword=false and passwordChanged=true cleanly
    await assertSucceeds(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        {
          mustChangePassword: false,
          passwordChanged: true,
          updatedAt: "2026-11-28T00:05:00.000Z"
        },
        { merge: true }
      )
    );
    await assertSucceeds(
      setDoc(
        doc(mentor1Db, "userSettings", "m0001"),
        {
          mustChangePassword: false,
          passwordChanged: true,
          updatedAt: "2026-11-28T00:05:00.000Z"
        },
        { merge: true }
      )
    );

    // Deletion and cross-user client reads/writes remain blocked
    await assertFails(deleteDoc(doc(stu1Db, "userSettings", "a2024691204")));
    await assertFails(deleteDoc(doc(adminDb, "userSettings", "a2024691204")));
    await assertFails(
      setDoc(doc(stu2Db, "userSettings", "a2024691204"), {
        mustChangePassword: false,
        passwordChanged: true
      })
    );
  });

  it("14) Phase 3 FCM userSettings rules: allow <= 5 fcmTokens and en/ko lang; block > 5 tokens, invalid lang, and cross-user writes", async () => {
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");
    const mentor1Db = ksuUserDb("m0001");
    const adminDb = adminUserDb("uid_admin_fake_01");

    // Student, mentor, and admin can save up to 5 fcmTokens and en/ko lang on own doc
    await assertSucceeds(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        {
          fcmTokens: ["tok_1", "tok_2", "tok_3", "tok_4", "tok_5"],
          lang: "ko",
          pushEnabled: true,
          pushPermission: "granted"
        },
        { merge: true }
      )
    );
    await assertSucceeds(
      setDoc(
        doc(mentor1Db, "userSettings", "m0001"),
        {
          fcmTokens: ["m_tok_1"],
          lang: "en",
          pushEnabled: true
        },
        { merge: true }
      )
    );
    await assertSucceeds(
      setDoc(
        doc(adminDb, "userSettings", "uid_admin_fake_01"),
        {
          fcmTokens: ["adm_tok_1"],
          lang: "en"
        },
        { merge: true }
      )
    );

    // Reject > 5 FCM tokens (max 5 devices)
    await assertFails(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        {
          fcmTokens: ["t1", "t2", "t3", "t4", "t5", "t6"]
        },
        { merge: true }
      )
    );

    // Reject non-list fcmTokens and unsupported lang values
    await assertFails(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        { fcmTokens: "not_an_array" },
        { merge: true }
      )
    );
    await assertFails(
      setDoc(
        doc(stu1Db, "userSettings", "a2024691204"),
        { lang: "fr" },
        { merge: true }
      )
    );

    // Reject cross-user reads/writes of fcmTokens
    await assertFails(getDoc(doc(stu2Db, "userSettings", "a2024691204")));
    await assertFails(
      setDoc(
        doc(stu2Db, "userSettings", "a2024691204"),
        { fcmTokens: ["hijack_tok"] },
        { merge: true }
      )
    );
  });

  describe("groupChats/{groupId} and messages security rules", () => {
    it("enforces member-only read/send, per-user mutedBy updates, and mentor-admin member management", async () => {
    const mentor1Db = ksuUserDb("m0001");
    const mentor2Db = ksuUserDb("m0002");
    const stu1Db = ksuUserDb("a2024691204");
    const stu2Db = ksuUserDb("s0002");

    // Checking non-existent group doc before creation should succeed cleanly
    await assertSucceeds(getDoc(doc(mentor1Db, "groupChats", "group_m0001")));

    // Mentor m0001 creates their own group chat with a2024691204
    await assertSucceeds(
      setDoc(doc(mentor1Db, "groupChats", "group_m0001"), {
        id: "group_m0001",
        type: "group",
        title: "Fake Mentor One's Mentorship Group",
        mentorId: "m0001",
        adminIds: ["m0001"],
        memberIds: ["m0001", "a2024691204"],
        removedStudentIds: [],
        mutedBy: {},
        lastReadAt: {},
        lastMessage: ""
      })
    );

    // Members (m0001 & a2024691204) can read group, list via array-contains, and send messages
    await assertSucceeds(getDoc(doc(stu1Db, "groupChats", "group_m0001")));
    const stuGroupSnap = await assertSucceeds(
      getDocs(query(collection(stu1Db, "groupChats"), where("memberIds", "array-contains", "a2024691204")))
    );
    if (stuGroupSnap.size !== 1) {
      throw new Error(`Expected 1 groupChat for student, got ${stuGroupSnap.size}`);
    }
    await assertSucceeds(
      setDoc(doc(stu1Db, "groupChats", "group_m0001", "messages", "msg1"), {
        senderId: "a2024691204",
        senderName: "Fake Student Alpha",
        senderRole: "student",
        text: "Hello group!",
        createdAt: "2026-12-09T10:00:00.000Z"
      })
    );
    await assertSucceeds(getDoc(doc(mentor1Db, "groupChats", "group_m0001", "messages", "msg1")));

    // Non-members (s0002, m0002) cannot read or send messages
    await assertFails(getDoc(doc(stu2Db, "groupChats", "group_m0001")));
    await assertFails(getDoc(doc(mentor2Db, "groupChats", "group_m0001")));
    await assertFails(
      setDoc(doc(stu2Db, "groupChats", "group_m0001", "messages", "msg_hack"), {
        senderId: "s0002",
        senderName: "Outsider",
        senderRole: "student",
        text: "Intruder",
        createdAt: "2026-12-09T10:01:00.000Z"
      })
    );

    // Student member can mute/unmute ONLY their own key in mutedBy
    await assertSucceeds(
      updateDoc(doc(stu1Db, "groupChats", "group_m0001"), {
        "mutedBy.a2024691204": "forever"
      })
    );

    // Student member CANNOT mute another member or modify memberIds / title
    await assertFails(
      updateDoc(doc(stu1Db, "groupChats", "group_m0001"), {
        "mutedBy.m0001": "forever"
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "groupChats", "group_m0001"), {
        memberIds: ["m0001", "a2024691204", "s0002"]
      })
    );
    await assertFails(
      updateDoc(doc(stu1Db, "groupChats", "group_m0001"), {
        title: "Hacked Group Title"
      })
    );

    // Mentor admin (m0001) CAN add/remove students and post system notices
    await assertSucceeds(
      updateDoc(doc(mentor1Db, "groupChats", "group_m0001"), {
        memberIds: ["m0001", "a2024691204", "s0002"],
        removedStudentIds: []
      })
    );
    await assertSucceeds(
      setDoc(doc(mentor1Db, "groupChats", "group_m0001", "messages", "sys1"), {
        senderId: "system",
        senderName: "System",
        senderRole: "system",
        text: "Fake Mentor One added Fake Student Beta to the group",
        createdAt: "2026-12-09T10:02:00.000Z"
      })
    );
  });
  });
});


