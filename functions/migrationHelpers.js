import { normalizePersonId, chunkArray } from "./accountHelpers.js";

/**
 * Parses a base64 data URL (e.g. data:application/pdf;base64,...) into contentType and Buffer.
 */
export function parseDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) {
    return null;
  }
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) return null;
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const isBase64 = header.endsWith(";base64");
  const contentType = (isBase64 ? header.slice(0, -7) : header.split(";")[0]) || "application/octet-stream";
  const buffer = isBase64 ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf8");
  return { contentType, buffer };
}

/**
 * Sanitizes a filename or path segment for safe Storage object paths.
 */
export function sanitizeStorageSegment(raw, fallback = "file") {
  const cleaned = String(raw || "")
    .replace(/[/\\]+/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return cleaned || fallback;
}

/**
 * Infers file extension from contentType when legacy filename lacks one.
 */
function inferExtFromMime(mime) {
  const m = String(mime || "").toLowerCase();
  if (m.includes("pdf")) return "pdf";
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
  if (m.includes("webp")) return "webp";
  return "bin";
}

/**
 * Idempotently writes buffer to bucket path only if it does not already exist.
 */
async function uploadBufferIfMissing(bucket, storagePath, buffer, contentType) {
  const fileRef = bucket.file(storagePath);
  const [exists] = await fileRef.exists();
  if (!exists) {
    await fileRef.save(buffer, {
      resumable: false,
      metadata: { contentType }
    });
  }
}

/**
 * Migrates every legacy dataUrl across checklists taskDocs, monthlyReports files[],
 * and reportFiles collection into Cloud Storage, recording storagePath and removing dataUrl.
 * Idempotent and safe to re-run.
 */
export async function runMigrateLegacyFiles({ db, bucket, deleteFieldSentinel }) {
  const summary = {
    checklistsUpdated: 0,
    taskProofsMigrated: 0,
    monthlyReportsUpdated: 0,
    reportPdfsMigrated: 0,
    reportFilesUpdated: 0
  };
  const nowIso = new Date().toISOString();

  // 1) Checklists taskDocs -> taskProofs/{studentId}/{taskId}/{fileName}
  const checklistsSnap = await db.collection("checklists").get();
  for (const docSnap of checklistsSnap.docs) {
    const data = docSnap.data() || {};
    const taskDocs = data.taskDocs;
    if (!taskDocs || typeof taskDocs !== "object") continue;

    const studentId = normalizePersonId(docSnap.id);
    const updatedTaskDocs = { ...taskDocs };
    let docChanged = false;

    for (const [taskId, rawEntry] of Object.entries(taskDocs)) {
      if (!rawEntry || typeof rawEntry !== "object") continue;
      if (!rawEntry.dataUrl) continue;

      const parsed = parseDataUrl(rawEntry.dataUrl);
      if (!parsed) continue;

      const contentType = rawEntry.contentType || rawEntry.fileType || parsed.contentType;
      const defaultName = `${sanitizeStorageSegment(taskId)}.${inferExtFromMime(contentType)}`;
      const safeName = sanitizeStorageSegment(rawEntry.fileName || rawEntry.name, defaultName);
      const storagePath =
        rawEntry.storagePath || `taskProofs/${studentId}/${sanitizeStorageSegment(taskId)}/${safeName}`;

      await uploadBufferIfMissing(bucket, storagePath, parsed.buffer, contentType);

      const cleanedEntry = { ...rawEntry };
      cleanedEntry.dataUrl = deleteFieldSentinel;
      cleanedEntry.fileName = cleanedEntry.fileName || safeName;
      cleanedEntry.contentType = contentType;
      cleanedEntry.size = cleanedEntry.size || parsed.buffer.length;
      cleanedEntry.storagePath = storagePath;
      cleanedEntry.uploadedAt = cleanedEntry.uploadedAt || nowIso;

      updatedTaskDocs[taskId] = cleanedEntry;
      docChanged = true;
      summary.taskProofsMigrated++;
    }

    if (docChanged) {
      await docSnap.ref.set({ taskDocs: updatedTaskDocs, updatedAt: nowIso }, { merge: true });
      summary.checklistsUpdated++;
    }
  }

  // 2) Load legacy reportFiles docs for lookup & cleanup
  const reportFilesSnap = await db.collection("reportFiles").get();
  const reportFilesMap = new Map();
  for (const rfSnap of reportFilesSnap.docs) {
    reportFilesMap.set(rfSnap.id, rfSnap);
  }

  // 3) Migrate monthlyReports files[] -> mentorReports/{mentorId}/{month}/{fileId}.pdf
  const reportsSnap = await db.collection("monthlyReports").get();
  for (const repSnap of reportsSnap.docs) {
    const repData = repSnap.data() || {};
    if (!Array.isArray(repData.files) || repData.files.length === 0) continue;

    const mentorId = normalizePersonId(repData.mentorId || "unknown");
    const month = sanitizeStorageSegment(repData.month || "unknown", "unknown");
    const nextFiles = [];
    let repChanged = false;

    for (let i = 0; i < repData.files.length; i++) {
      const f = repData.files[i];
      if (!f || typeof f !== "object") {
        nextFiles.push(f);
        continue;
      }

      const rawFileId = String(f.fileId || `legacy_${repSnap.id}_s${i + 1}`);
      const safeFileId = sanitizeStorageSegment(rawFileId, `legacy_${repSnap.id}_s${i + 1}`);
      const rfSnap = reportFilesMap.get(rawFileId);
      const rfData = rfSnap ? rfSnap.data() || {} : null;
      const legacyDataUrl = f.dataUrl || rfData?.dataUrl || "";

      let storagePath = f.storagePath || rfData?.storagePath || "";
      let contentType = f.contentType || f.type || rfData?.type || "application/pdf";
      let size = f.size || rfData?.size || 0;

      if (legacyDataUrl) {
        const parsed = parseDataUrl(legacyDataUrl);
        if (parsed) {
          contentType = parsed.contentType === "application/octet-stream" ? contentType : parsed.contentType;
          size = size || parsed.buffer.length;
          if (!storagePath) {
            storagePath = `mentorReports/${mentorId}/${month}/${safeFileId}.pdf`;
          }
          await uploadBufferIfMissing(bucket, storagePath, parsed.buffer, contentType);
          summary.reportPdfsMigrated++;
        }
      }

      if (f.dataUrl || (storagePath && f.storagePath !== storagePath)) {
        repChanged = true;
      }

      const cleanedFile = { ...f };
      delete cleanedFile.dataUrl;
      cleanedFile.fileId = rawFileId;
      cleanedFile.name = cleanedFile.name || cleanedFile.fileName || rfData?.name || `${safeFileId}.pdf`;
      cleanedFile.fileName = cleanedFile.fileName || cleanedFile.name;
      cleanedFile.contentType = contentType;
      cleanedFile.type = contentType;
      cleanedFile.size = size;
      if (storagePath) cleanedFile.storagePath = storagePath;
      cleanedFile.uploadedAt = cleanedFile.uploadedAt || rfData?.uploadedAt || repData.submittedAt || nowIso;

      nextFiles.push(cleanedFile);
    }

    if (repChanged) {
      await repSnap.ref.set({ files: nextFiles }, { merge: true });
      summary.monthlyReportsUpdated++;
    }
  }

  // 4) Clean any remaining reportFiles docs holding dataUrl
  for (const rfSnap of reportFilesSnap.docs) {
    const rfData = rfSnap.data() || {};
    if (!rfData.dataUrl) continue;

    const parsed = parseDataUrl(rfData.dataUrl);
    if (!parsed) continue;

    const mentorId = normalizePersonId(rfData.mentorId || "unknown");
    const month = sanitizeStorageSegment(rfData.month || "unknown", "unknown");
    const safeFileId = sanitizeStorageSegment(rfData.fileId || rfSnap.id, rfSnap.id);
    const storagePath = rfData.storagePath || `mentorReports/${mentorId}/${month}/${safeFileId}.pdf`;

    await uploadBufferIfMissing(bucket, storagePath, parsed.buffer, rfData.type || parsed.contentType || "application/pdf");

    await rfSnap.ref.set(
      {
        storagePath,
        dataUrl: deleteFieldSentinel
      },
      { merge: true }
    );
    summary.reportFilesUpdated++;
  }

  return summary;
}

/**
 * Migrates each legacy chats/{channelId} doc's messages[] array into the
 * chats/{channelId}/messages/{messageId} subcollection, builds summary fields
 * + lastReadAt, and removes the messages array. Idempotent and safe to re-run.
 */
export async function runMigrateLegacyChats({ db, deleteFieldSentinel }) {
  const summary = {
    chatsScanned: 0,
    chatsMigrated: 0,
    messagesCopied: 0
  };
  const nowIso = new Date().toISOString();

  const chatsSnap = await db.collection("chats").get();
  summary.chatsScanned = chatsSnap.size;

  for (const chatSnap of chatsSnap.docs) {
    const data = chatSnap.data() || {};
    const hasMessagesField = "messages" in data;
    const legacyMessages = Array.isArray(data.messages) ? data.messages : [];

    // Already migrated cleanly: no messages array and parent summary already normalized
    if (!hasMessagesField && data.lastMessageAt !== undefined) {
      continue;
    }

    const fromId = chatSnap.id.toLowerCase().split("__").filter(Boolean);
    const fromField = Array.isArray(data.participants)
      ? data.participants.map((p) => normalizePersonId(p)).filter(Boolean)
      : [];
    const participants = Array.from(new Set(fromField.length === 2 ? fromField : fromId)).sort();

    const lastReadAt = {};
    if (data.lastReadAt && typeof data.lastReadAt === "object" && !Array.isArray(data.lastReadAt)) {
      for (const [k, v] of Object.entries(data.lastReadAt)) {
        const nk = normalizePersonId(k);
        if (nk && v) lastReadAt[nk] = String(v);
      }
    }

    const msgWrites = [];
    let latestMsg = null;

    for (let idx = 0; idx < legacyMessages.length; idx++) {
      const m = legacyMessages[idx];
      if (!m || typeof m !== "object") continue;

      const sentAt = String(m.sentAt || m.timestamp || data.updatedAt || nowIso);
      const senderId = normalizePersonId(m.senderId || data.lastSenderId || participants[0] || "");
      const recipientId = normalizePersonId(
        m.recipientId || participants.find((p) => p !== senderId) || ""
      );
      const text = String(m.text || "");
      const msgPayload = {
        senderId,
        senderName: String(m.senderName || senderId),
        recipientId,
        recipientName: String(m.recipientName || recipientId),
        text,
        sentAt
      };

      if (senderId && (!lastReadAt[senderId] || sentAt > lastReadAt[senderId])) {
        lastReadAt[senderId] = sentAt;
      }
      if (Array.isArray(m.readBy)) {
        for (const rRaw of m.readBy) {
          const rk = normalizePersonId(rRaw);
          if (rk && (!lastReadAt[rk] || sentAt > lastReadAt[rk])) {
            lastReadAt[rk] = sentAt;
          }
        }
      }

      if (!latestMsg || sentAt >= latestMsg.sentAt) {
        latestMsg = { text, senderId, sentAt };
      }

      msgWrites.push({
        ref: chatSnap.ref.collection("messages").doc(`legacy_${idx}`),
        payload: msgPayload
      });
    }

    // Write deterministic legacy_{idx} subcollection docs before deleting parent array
    if (msgWrites.length > 0) {
      for (const chunk of chunkArray(msgWrites, 450)) {
        const batch = db.batch();
        for (const item of chunk) {
          batch.set(item.ref, item.payload);
        }
        await batch.commit();
      }
      summary.messagesCopied += msgWrites.length;
    }

    // Also include any messages already in the subcollection when computing parent summary
    const subSnaps = await chatSnap.ref.collection("messages").get();
    for (const subDoc of subSnaps.docs) {
      const sd = subDoc.data() || {};
      const sentAt = String(sd.sentAt || "");
      if (sentAt && (!latestMsg || sentAt >= latestMsg.sentAt)) {
        latestMsg = {
          text: String(sd.text || ""),
          senderId: normalizePersonId(sd.senderId),
          sentAt
        };
      }
    }

    await chatSnap.ref.set(
      {
        participants,
        lastMessageText: latestMsg ? latestMsg.text : String(data.lastMessageText || ""),
        lastSenderId: latestMsg ? latestMsg.senderId : normalizePersonId(data.lastSenderId || ""),
        lastMessageAt: latestMsg
          ? latestMsg.sentAt
          : String(data.lastMessageAt || data.updatedAt || nowIso),
        updatedAt: String(data.updatedAt || latestMsg?.sentAt || nowIso),
        lastReadAt,
        messages: deleteFieldSentinel
      },
      { merge: true }
    );
    summary.chatsMigrated++;
  }

  return summary;
}
