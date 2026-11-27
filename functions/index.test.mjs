import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generateTempPassword,
  extractPersonIdFromKsuEmail
} from "./accountHelpers.js";
import {
  assertAdminCaller,
  handleProvisionAccounts,
  handleResetUserPassword,
  handleResetDefaultPasswordAccounts,
  handleMigrateLegacyFiles,
  handleMigrateLegacyChats,
  handleUrgentWarningCreated,
  handleChatMessageCreated
} from "./index.js";

const DELETE_FIELD = Symbol("FieldValue.delete");

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val) && !Buffer.isBuffer(val);
}

function applyMergePayload(existing, payload) {
  const next = isPlainObject(existing) ? structuredClone(existing) : {};
  for (const [k, v] of Object.entries(payload || {})) {
    if (v === DELETE_FIELD) {
      delete next[k];
    } else if (isPlainObject(v)) {
      next[k] = applyMergePayload(next[k], v);
    } else {
      next[k] = structuredClone(v);
    }
  }
  return next;
}

function createFakeDb(initialCollections = {}) {
  const store = new Map();
  for (const [col, docs] of Object.entries(initialCollections)) {
    const colMap = new Map();
    for (const [id, data] of Object.entries(docs)) {
      colMap.set(id, structuredClone(data));
    }
    store.set(col, colMap);
  }

  const ensureCol = (colPath) => {
    if (!store.has(colPath)) store.set(colPath, new Map());
    return store.get(colPath);
  };

  const makeSnap = (colPath, id, data) => ({
    id,
    ref: makeDocRef(colPath, id),
    exists: data !== undefined,
    data: () => (data !== undefined ? structuredClone(data) : undefined)
  });

  function makeCollectionRef(colPath) {
    return {
      doc: (id) => makeDocRef(colPath, id),
      async get() {
        const docs = [];
        for (const [id, data] of ensureCol(colPath).entries()) {
          docs.push(makeSnap(colPath, id, data));
        }
        return { size: docs.length, docs };
      },
      where(field, op, values) {
        return {
          async get() {
            const docs = [];
            for (const [id, data] of ensureCol(colPath).entries()) {
              if (op === "in" && Array.isArray(values) && values.includes(data[field])) {
                docs.push(makeSnap(colPath, id, data));
              }
            }
            return { size: docs.length, docs };
          }
        };
      }
    };
  }

  function makeDocRef(colPath, id) {
    return {
      _col: colPath,
      _id: id,
      collection: (subcol) => makeCollectionRef(`${colPath}/${id}/${subcol}`),
      async get() {
        const val = ensureCol(colPath).get(id);
        return makeSnap(colPath, id, val);
      },
      async set(payload, options = {}) {
        const m = ensureCol(colPath);
        if (options?.merge && m.has(id)) {
          m.set(id, applyMergePayload(m.get(id), payload));
        } else {
          m.set(id, applyMergePayload({}, payload));
        }
      }
    };
  }

  return {
    _store: store,
    collection: (colPath) => makeCollectionRef(colPath),
    async getAll(...refs) {
      return refs.map((r) => makeSnap(r._col, r._id, ensureCol(r._col).get(r._id)));
    },
    batch() {
      const ops = [];
      return {
        set(ref, payload, options) {
          ops.push({ ref, payload, options });
        },
        async commit() {
          for (const op of ops) {
            await op.ref.set(op.payload, op.options);
          }
        }
      };
    }
  };
}

function createFakeBucket(initialFiles = {}) {
  const files = new Map();
  let saveCalls = 0;
  for (const [path, entry] of Object.entries(initialFiles)) {
    files.set(path, { buffer: Buffer.from(entry.buffer || ""), contentType: entry.contentType || "application/octet-stream" });
  }
  return {
    _files: files,
    getSaveCount: () => saveCalls,
    file(path) {
      return {
        async exists() {
          return [files.has(path)];
        },
        async save(buffer, opts = {}) {
          saveCalls++;
          files.set(path, {
            buffer: Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer),
            contentType: opts?.metadata?.contentType || "application/octet-stream"
          });
        }
      };
    }
  };
}

function createFakeAuth(initialUsers = []) {
  let seq = 1;
  const usersByUid = new Map();
  const uidByEmail = new Map();
  const revokedUids = [];
  const updatedRecords = [];

  for (const u of initialUsers) {
    const uid = u.uid || `uid_${seq++}`;
    const rec = { ...u, uid, email: u.email.toLowerCase() };
    usersByUid.set(uid, rec);
    uidByEmail.set(rec.email, uid);
  }

  return {
    _usersByUid: usersByUid,
    _revokedUids: revokedUids,
    _updatedRecords: updatedRecords,
    async getUserByEmail(email) {
      const uid = uidByEmail.get(String(email).toLowerCase());
      if (!uid) {
        const err = new Error("User not found");
        err.code = "auth/user-not-found";
        throw err;
      }
      return { ...usersByUid.get(uid) };
    },
    async getUsers(identifiers) {
      const users = [];
      const notFound = [];
      for (const idObj of identifiers) {
        const email = String(idObj.email || "").toLowerCase();
        const uid = uidByEmail.get(email);
        if (uid) users.push({ ...usersByUid.get(uid) });
        else notFound.push(idObj);
      }
      return { users, notFound };
    },
    async listUsers() {
      return { users: Array.from(usersByUid.values()).map((u) => ({ ...u })), pageToken: undefined };
    },
    async createUser({ email, password, displayName }) {
      const lower = String(email).toLowerCase();
      if (uidByEmail.has(lower)) {
        const err = new Error("Already exists");
        err.code = "auth/email-already-exists";
        throw err;
      }
      const uid = `uid_${seq++}`;
      const rec = { uid, email: lower, password, displayName };
      usersByUid.set(uid, rec);
      uidByEmail.set(lower, uid);
      return { ...rec };
    },
    async updateUser(uid, updates) {
      const existing = usersByUid.get(uid);
      if (!existing) throw new Error("Missing uid");
      const next = { ...existing, ...updates };
      usersByUid.set(uid, next);
      updatedRecords.push({ uid, ...updates });
      return { ...next };
    },
    async revokeRefreshTokens(uid) {
      revokedUids.push(uid);
    }
  };
}

describe("Cloud Functions — Phase 1 Account Takeover Prevention", () => {
  it("generateTempPassword creates random 10-char unambiguous passwords with no 0/O/1/l", () => {
    const seen = new Set();
    for (let i = 0; i < 200; i++) {
      const pw = generateTempPassword();
      assert.equal(pw.length, 10);
      assert.equal(/[0O1l]/.test(pw), false, `Ambiguous char found in: ${pw}`);
      assert.equal(/[A-Z]/.test(pw), true);
      assert.equal(/[a-z]/.test(pw), true);
      assert.equal(/[2-9]/.test(pw), true);
      seen.add(pw);
    }
    assert.ok(seen.size > 190);
    assert.equal(extractPersonIdFromKsuEmail("a2024100103@ksu.local"), "a2024100103");
    assert.equal(extractPersonIdFromKsuEmail("admin@ksu.ac.kr"), "");
  });

  it("assertAdminCaller denies unauthenticated or non-admin users with permission-denied", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } }
    });
    await assert.rejects(() => assertAdminCaller(null, db), (err) => err.code === "permission-denied");
    await assert.rejects(() => assertAdminCaller({ uid: "uid_stu" }, db), (err) => err.code === "permission-denied");
    const uid = await assertAdminCaller({ uid: "uid_admin" }, db);
    assert.equal(uid, "uid_admin");
  });

  it("provisionAccounts creates Auth users only for missing roster people, sets mustChangePassword=true & passwordChanged=false", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } },
      roster: {
        a2024100103: { role: "student", name: "Alice Kim" },
        a2024564001: { role: "student", name: "Bob Park" },
        m0001: { role: "mentor", name: "Mia Li" }
      }
    });
    const authClient = createFakeAuth([
      { uid: "uid_existing", email: "a2024564001@ksu.local", password: "OldUserPass!" }
    ]);

    const created = await handleProvisionAccounts({
      authContext: { uid: "uid_admin" },
      data: {},
      authClient,
      db
    });

    assert.equal(created.length, 2);
    const ids = created.map((c) => c.id).sort();
    assert.deepEqual(ids, ["a2024100103", "m0001"]);
    for (const item of created) {
      assert.equal(item.tempPassword.length, 10);
      assert.equal(/[0O1l]/.test(item.tempPassword), false);
      const settings = db._store.get("userSettings").get(item.id);
      assert.equal(settings.mustChangePassword, true);
      assert.equal(settings.passwordChanged, false);
    }

    // Subsequent call with subset ids skips all already-created accounts
    const second = await handleProvisionAccounts({
      authContext: { uid: "uid_admin" },
      data: { ids: ["a2024100103", "m0001"] },
      authClient,
      db
    });
    assert.deepEqual(second, []);
  });

  it("resetUserPassword resets temp password, sets mustChangePassword=true, revokes refresh tokens", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } },
      roster: {
        a2024100103: { role: "student", name: "Alice Kim" }
      },
      userSettings: {
        a2024100103: { passwordChanged: true, mustChangePassword: false }
      }
    });
    const authClient = createFakeAuth([
      { uid: "uid_alice", email: "a2024100103@ksu.local", password: "ForgottenPassword123!" }
    ]);

    const res = await handleResetUserPassword({
      authContext: { uid: "uid_admin" },
      data: { id: "A2024100103" },
      authClient,
      db
    });

    assert.equal(res.id, "a2024100103");
    assert.equal(res.tempPassword.length, 10);
    assert.equal(/[0O1l]/.test(res.tempPassword), false);
    assert.deepEqual(authClient._revokedUids, ["uid_alice"]);
    assert.equal(authClient._usersByUid.get("uid_alice").password, res.tempPassword);
    const settings = db._store.get("userSettings").get("a2024100103");
    assert.equal(settings.mustChangePassword, true);
    assert.equal(settings.passwordChanged, false);
  });

  it("resetDefaultPasswordAccounts resets only @ksu.local users where passwordChanged !== true", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } },
      roster: {
        s1: { role: "student", name: "Legacy Missing Settings" },
        s2: { role: "student", name: "Legacy False Flag" },
        s3: { role: "student", name: "Secured User" },
        m1: { role: "mentor", name: "Legacy Mentor" }
      },
      userSettings: {
        s2: { passwordChanged: false },
        s3: { passwordChanged: true, mustChangePassword: false }
      }
    });
    const authClient = createFakeAuth([
      { uid: "u_admin", email: "admin@ksu.ac.kr", password: "AdminRealPassword" },
      { uid: "u_s1", email: "s1@ksu.local", password: "legacy1@ks" },
      { uid: "u_s2", email: "s2@ksu.local", password: "legacy2@ks" },
      { uid: "u_s3", email: "s3@ksu.local", password: "PersonalSecurePassword!" },
      { uid: "u_m1", email: "m1@ksu.local", password: "1@ks" }
    ]);

    const migrated = await handleResetDefaultPasswordAccounts({
      authContext: { uid: "uid_admin" },
      authClient,
      db
    });

    assert.deepEqual(
      migrated.map((x) => x.id).sort(),
      ["m1", "s1", "s2"]
    );
    assert.equal(authClient._usersByUid.get("u_s3").password, "PersonalSecurePassword!");
    assert.equal(authClient._usersByUid.get("u_admin").password, "AdminRealPassword");
    assert.deepEqual(authClient._revokedUids.sort(), ["u_m1", "u_s1", "u_s2"]);
  });
});

describe("Phase 2 legacy file and chat migration handlers", () => {
  const pngDataUrl = `data:image/png;base64,${Buffer.from("FAKE_PNG_DATA").toString("base64")}`;
  const pdfDataUrl = `data:application/pdf;base64,${Buffer.from("%PDF-1.4\nFAKE_PDF").toString("base64")}`;

  it("handleMigrateLegacyFiles requires admin caller", async () => {
    const db = createFakeDb({});
    const bucket = createFakeBucket();
    await assert.rejects(
      () =>
        handleMigrateLegacyFiles({
          authContext: { uid: "not_admin" },
          db,
          bucket,
          deleteFieldSentinel: DELETE_FIELD
        }),
      (err) => err.code === "permission-denied"
    );
  });

  it("handleMigrateLegacyFiles moves taskDocs, monthlyReports, and reportFiles into Storage idempotently", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } },
      checklists: {
        s2024001: {
          taskDocs: {
            "bank-account": {
              fileName: "bank slip.png",
              fileType: "image/png",
              dataUrl: pngDataUrl,
              status: "pending"
            },
            "already-migrated": {
              fileName: "ok.png",
              contentType: "image/png",
              storagePath: "taskProofs/s2024001/already-migrated/ok.png",
              status: "approved"
            }
          }
        }
      },
      monthlyReports: {
        "m1__2026-03": {
          mentorId: "m1",
          month: "2026-03",
          submittedAt: "2026-03-30T10:00:00.000Z",
          files: [
            {
              fileId: "f_rep_1",
              name: "March Session.pdf",
              type: "application/pdf",
              dataUrl: pdfDataUrl
            },
            {
              fileId: "f_rep_vault",
              name: "FromVault.pdf",
              type: "application/pdf"
            }
          ]
        }
      },
      reportFiles: {
        f_rep_vault: {
          fileId: "f_rep_vault",
          mentorId: "m1",
          month: "2026-03",
          name: "FromVault.pdf",
          type: "application/pdf",
          dataUrl: pdfDataUrl
        }
      }
    });
    const bucket = createFakeBucket();

    const first = await handleMigrateLegacyFiles({
      authContext: { uid: "uid_admin" },
      db,
      bucket,
      deleteFieldSentinel: DELETE_FIELD
    });

    assert.equal(first.checklistsUpdated, 1);
    assert.equal(first.taskProofsMigrated, 1);
    assert.equal(first.monthlyReportsUpdated, 1);
    assert.equal(first.reportPdfsMigrated, 2);
    assert.equal(first.reportFilesUpdated, 1);

    const checklistAfter = db._store.get("checklists").get("s2024001");
    assert.equal(checklistAfter.taskDocs["bank-account"].dataUrl, undefined);
    assert.equal(
      checklistAfter.taskDocs["bank-account"].storagePath,
      "taskProofs/s2024001/bank-account/bank_slip.png"
    );
    assert.ok(bucket._files.has("taskProofs/s2024001/bank-account/bank_slip.png"));

    const reportAfter = db._store.get("monthlyReports").get("m1__2026-03");
    assert.equal(reportAfter.files[0].dataUrl, undefined);
    assert.equal(reportAfter.files[0].storagePath, "mentorReports/m1/2026-03/f_rep_1.pdf");
    assert.equal(reportAfter.files[1].storagePath, "mentorReports/m1/2026-03/f_rep_vault.pdf");
    assert.ok(bucket._files.has("mentorReports/m1/2026-03/f_rep_1.pdf"));
    assert.ok(bucket._files.has("mentorReports/m1/2026-03/f_rep_vault.pdf"));

    const reportFileAfter = db._store.get("reportFiles").get("f_rep_vault");
    assert.equal(reportFileAfter.dataUrl, undefined);
    assert.equal(reportFileAfter.storagePath, "mentorReports/m1/2026-03/f_rep_vault.pdf");

    const savesAfterFirst = bucket.getSaveCount();
    const second = await handleMigrateLegacyFiles({
      authContext: { uid: "uid_admin" },
      db,
      bucket,
      deleteFieldSentinel: DELETE_FIELD
    });

    assert.deepEqual(second, {
      checklistsUpdated: 0,
      taskProofsMigrated: 0,
      monthlyReportsUpdated: 0,
      reportPdfsMigrated: 0,
      reportFilesUpdated: 0
    });
    assert.equal(bucket.getSaveCount(), savesAfterFirst);
  });

  it("handleMigrateLegacyChats requires admin caller", async () => {
    const db = createFakeDb({});
    await assert.rejects(
      () =>
        handleMigrateLegacyChats({
          authContext: { uid: "not_admin" },
          db,
          deleteFieldSentinel: DELETE_FIELD
        }),
      (err) => err.code === "permission-denied"
    );
  });

  it("handleMigrateLegacyChats moves messages[] into subcollection and strips array idempotently", async () => {
    const db = createFakeDb({
      admins: { uid_admin: { email: "admin@ksu.ac.kr" } },
      chats: {
        "m1__s1": {
          participants: ["m1", "s1"],
          updatedAt: "2026-03-01T10:05:00.000Z",
          messages: [
            {
              senderId: "s1",
              senderName: "Student One",
              recipientId: "m1",
              recipientName: "Mentor One",
              text: "Hello mentor",
              sentAt: "2026-03-01T10:00:00.000Z",
              readBy: ["s1", "m1"]
            },
            {
              senderId: "m1",
              senderName: "Mentor One",
              recipientId: "s1",
              recipientName: "Student One",
              text: "Hi! Let's meet.",
              sentAt: "2026-03-01T10:05:00.000Z",
              readBy: ["m1"]
            }
          ]
        }
      }
    });

    const first = await handleMigrateLegacyChats({
      authContext: { uid: "uid_admin" },
      db,
      deleteFieldSentinel: DELETE_FIELD
    });

    assert.deepEqual(first, {
      chatsScanned: 1,
      chatsMigrated: 1,
      messagesCopied: 2
    });

    const parent = db._store.get("chats").get("m1__s1");
    assert.equal("messages" in parent, false);
    assert.deepEqual(parent.participants, ["m1", "s1"]);
    assert.equal(parent.lastMessageText, "Hi! Let's meet.");
    assert.equal(parent.lastSenderId, "m1");
    assert.equal(parent.lastMessageAt, "2026-03-01T10:05:00.000Z");
    assert.deepEqual(parent.lastReadAt, {
      s1: "2026-03-01T10:00:00.000Z",
      m1: "2026-03-01T10:05:00.000Z"
    });

    const subDocs = db._store.get("chats/m1__s1/messages");
    assert.equal(subDocs.size, 2);
    assert.equal(subDocs.get("legacy_0").text, "Hello mentor");
    assert.equal(subDocs.get("legacy_1").text, "Hi! Let's meet.");

    const second = await handleMigrateLegacyChats({
      authContext: { uid: "uid_admin" },
      db,
      deleteFieldSentinel: DELETE_FIELD
    });
    assert.deepEqual(second, {
      chatsScanned: 1,
      chatsMigrated: 0,
      messagesCopied: 0
    });
  });
});

function createFakeArrayRemove() {
  return (...items) => ({ __arrayRemove: items });
}

function patchFakeDbForArrayRemove(db) {
  const origCollection = db.collection.bind(db);
  db.collection = (colPath) => {
    const colRef = origCollection(colPath);
    const origDoc = colRef.doc.bind(colRef);
    colRef.doc = (id) => {
      const dRef = origDoc(id);
      const origSet = dRef.set.bind(dRef);
      dRef.set = async (payload, opts) => {
        if (payload?.fcmTokens && payload.fcmTokens.__arrayRemove && opts?.merge) {
          const cur = (await dRef.get()).data() || {};
          const removeSet = new Set(payload.fcmTokens.__arrayRemove);
          const nextTokens = Array.isArray(cur.fcmTokens)
            ? cur.fcmTokens.filter((t) => !removeSet.has(t))
            : [];
          return origSet({ ...payload, fcmTokens: nextTokens }, opts);
        }
        return origSet(payload, opts);
      };
      return dRef;
    };
    return colRef;
  };
  return db;
}

describe("Phase 3 FCM background push triggers", () => {
  it("handleUrgentWarningCreated sends localized en/ko push with url=/ and alertId, pruning invalid/unregistered tokens", async () => {
    const db = patchFakeDbForArrayRemove(
      createFakeDb({
        userSettings: {
          s_ko: {
            lang: "ko",
            fcmTokens: ["tok_valid_ko", "tok_unreg", "tok_invalid"]
          },
          s_default_en: {
            fcmTokens: ["tok_valid_en"]
          }
        }
      })
    );

    const sentPayloads = [];
    const messagingClient = {
      async sendEachForMulticast(msg) {
        sentPayloads.push(msg);
        return {
          responses: msg.tokens.map((tok) => {
            if (tok === "tok_unreg") {
              return { success: false, error: { code: "messaging/registration-token-not-registered" } };
            }
            if (tok === "tok_invalid") {
              return { success: false, error: { code: "messaging/invalid-registration-token" } };
            }
            return { success: true, messageId: `mid_${tok}` };
          })
        };
      }
    };

    const resKo = await handleUrgentWarningCreated({
      warningId: "arc_warn_1__s_ko",
      warningData: {
        recipientId: "s_ko",
        kind: "student_arc",
        batchId: "arc_warn_1",
        message: "ARC 마감 확인 필요",
        deadlineFormatted: "2026-04-01"
      },
      db,
      messagingClient,
      arrayRemoveFn: createFakeArrayRemove()
    });

    assert.equal(resKo.sentCount, 1);
    assert.equal(resKo.failedCount, 2);
    assert.equal(resKo.prunedTokensCount, 2);
    assert.equal(sentPayloads.length, 1);
    assert.match(sentPayloads[0].notification.title, /긴급 알림/);
    assert.match(sentPayloads[0].notification.body, /ARC 마감 확인 필요/);
    assert.equal(sentPayloads[0].data.url, "/");
    assert.equal(sentPayloads[0].data.alertId, "arc_warn_1");

    // Stale tokens removed, valid token kept
    assert.deepEqual(db._store.get("userSettings").get("s_ko").fcmTokens, ["tok_valid_ko"]);

    // Default lang falls back to 'en' when lang missing
    const resEn = await handleUrgentWarningCreated({
      warningId: "arc_warn_1__s_default_en",
      warningData: {
        recipientId: "s_default_en",
        kind: "mentor_report",
        batchId: "mentor_warn_1",
        monthLabel: "March Reports",
        message: "Submit both PDFs now."
      },
      db,
      messagingClient,
      arrayRemoveFn: createFakeArrayRemove()
    });
    assert.equal(resEn.sentCount, 1);
    assert.match(sentPayloads[1].notification.title, /URGENT: Monthly Report Pending \(March Reports\)/);
    assert.equal(sentPayloads[1].data.url, "/");
    assert.equal(sentPayloads[1].data.alertId, "mentor_warn_1");
  });

  it("handleChatMessageCreated pushes collapsed channel preview to student/mentor/admin, skips legacy_ docs, and prunes dead tokens", async () => {
    const db = patchFakeDbForArrayRemove(
      createFakeDb({
        admins: {
          uid_admin_1: { email: "admin@ksu.ac.kr" }
        },
        userSettings: {
          m0001: { lang: "en", fcmTokens: ["m_tok_1"] },
          uid_admin_1: { lang: "ko", fcmTokens: ["adm_live", "adm_dead"] }
        }
      })
    );

    const sentPayloads = [];
    const messagingClient = {
      async sendEachForMulticast(msg) {
        sentPayloads.push(msg);
        return {
          responses: msg.tokens.map((tok) =>
            tok === "adm_dead"
              ? { success: false, error: { code: "messaging/registration-token-not-registered" } }
              : { success: true, messageId: `mid_${tok}` }
          )
        };
      }
    };

    // 1) Legacy migrated doc ID must be skipped cleanly
    const skipped = await handleChatMessageCreated({
      channelId: "a2024__m0001",
      messageId: "legacy_0",
      messageData: { senderId: "a2024", recipientId: "m0001", text: "Old msg" },
      db,
      messagingClient
    });
    assert.deepEqual(skipped, { sentCount: 0, failedCount: 0, prunedTokensCount: 0 });
    assert.equal(sentPayloads.length, 0);

    // 2) Student -> Mentor with long text gets truncated preview and channel collapse tag
    const longText = "A".repeat(130);
    const resMentor = await handleChatMessageCreated({
      channelId: "a2024__m0001",
      messageId: "msg_new_1",
      messageData: {
        senderId: "a2024",
        senderName: "Alice",
        recipientId: "m0001",
        text: longText
      },
      db,
      messagingClient
    });
    assert.equal(resMentor.sentCount, 1);
    assert.equal(sentPayloads[0].notification.body.length, 100);
    assert.ok(sentPayloads[0].notification.body.endsWith("..."));
    assert.equal(sentPayloads[0].data.tag, "chat_a2024__m0001");
    assert.equal(sentPayloads[0].webpush.notification.tag, "chat_a2024__m0001");
    assert.equal(sentPayloads[0].data.url, "/");

    // 3) Mentor -> Admin resolves admins/{uid} -> userSettings/{uid} and prunes dead admin token
    const resAdmin = await handleChatMessageCreated({
      channelId: "admin__m0001",
      messageId: "msg_new_2",
      messageData: {
        senderId: "m0001",
        senderName: "Mia",
        recipientId: "admin",
        text: "Need urgent office check"
      },
      db,
      messagingClient,
      arrayRemoveFn: createFakeArrayRemove()
    });
    assert.equal(resAdmin.sentCount, 1);
    assert.equal(resAdmin.prunedTokensCount, 1);
    assert.match(sentPayloads[1].notification.title, /Mia님의 새 메시지/);
    assert.equal(sentPayloads[1].data.tag, "chat_admin__m0001");
    assert.deepEqual(db._store.get("userSettings").get("uid_admin_1").fcmTokens, ["adm_live"]);
  });
});


