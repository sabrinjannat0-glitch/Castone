import { normalizePersonId } from "./accountHelpers.js";

const INVALID_FCM_ERROR_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
  "registration-token-not-registered",
  "invalid-registration-token"
]);

export function normalizeLang(raw) {
  return String(raw || "").trim().toLowerCase() === "ko" ? "ko" : "en";
}

export function normalizeTokenList(tokens) {
  if (!Array.isArray(tokens)) return [];
  const seen = new Set();
  const result = [];
  for (const raw of tokens) {
    const t = String(raw || "").trim();
    if (t && !seen.has(t)) {
      seen.add(t);
      result.push(t);
    }
  }
  return result;
}

export function isInvalidFcmTokenError(errCode) {
  const code = String(errCode || "").trim().toLowerCase();
  return INVALID_FCM_ERROR_CODES.has(code);
}

/**
 * Builds localized EN/KO push notification title & body for an urgentWarnings document.
 */
export function formatUrgentWarningPushCopy(warningData = {}, warningId = "", lang = "en") {
  const l = normalizeLang(lang);
  const kind = String(warningData?.kind || "").trim();
  const alertId = String(warningData?.batchId || warningId || "").trim();
  const rawMessage = String(warningData?.message || "").trim();
  const deadline = String(warningData?.deadlineFormatted || "").trim();
  const monthLabel = String(warningData?.monthLabel || warningData?.monthKey || "").trim();

  if (kind === "student_arc") {
    const title =
      l === "ko"
        ? "🚨 긴급 알림: 외국인등록증(ARC) 마감 임박/지연"
        : "🚨 URGENT: ARC Registration Overdue / Due";
    const fallbackBody =
      l === "ko"
        ? "외국인등록증(ARC) 등록 및 확인을 즉시 진행해주세요."
        : "Your ARC registration requires immediate attention.";
    const base = rawMessage || fallbackBody;
    const body = deadline && !base.includes(deadline) ? `${base} (${deadline})` : base;
    return { title, body, alertId };
  }

  if (kind === "mentor_report") {
    const title =
      l === "ko"
        ? monthLabel
          ? `🚨 긴급 알림: 월간 보고서 미제출 (${monthLabel})`
          : "🚨 긴급 알림: 월간 보고서 미제출"
        : monthLabel
          ? `🚨 URGENT: Monthly Report Pending (${monthLabel})`
          : "🚨 URGENT: Monthly Report Pending";
    const fallbackBody =
      l === "ko"
        ? "KSU Compass에서 월간 상담 보고서 PDF를 제출해주세요."
        : "Please submit your monthly session report PDFs in KSU Compass.";
    return {
      title,
      body: rawMessage || fallbackBody,
      alertId
    };
  }

  return {
    title: l === "ko" ? "🚨 긴급 알림: KSU Compass 공지" : "🚨 URGENT: KSU Compass Alert",
    body:
      rawMessage ||
      (l === "ko"
        ? "KSU Compass에서 긴급 안내 사항을 확인해주세요."
        : "You have an urgent institutional notice in KSU Compass."),
    alertId
  };
}

/**
 * Builds localized EN/KO push preview & collapse tag for a new chat message.
 */
export function formatChatMessagePushCopy(messageData = {}, channelId = "", lang = "en") {
  const l = normalizeLang(lang);
  const senderName = String(messageData?.senderName || messageData?.senderId || (l === "ko" ? "상대방" : "Someone")).trim();
  const normalizedText = String(messageData?.text || "").trim().replace(/\s+/g, " ");
  const preview =
    normalizedText.length > 100
      ? `${normalizedText.slice(0, 97)}...`
      : normalizedText || (l === "ko" ? "새 메시지가 도착했습니다." : "New message");

  const title =
    l === "ko"
      ? `💬 ${senderName}님의 새 메시지`
      : `💬 New message from ${senderName}`;
  const tag = `chat_${String(channelId || "").trim().toLowerCase()}`;
  return { title, body: preview, tag };
}

/**
 * Sends multicast FCM notifications grouped by recipient language and removes invalid/unregistered tokens.
 */
export async function sendMulticastAndPrune({
  db,
  messagingClient,
  targets,
  buildPayloadFn,
  arrayRemoveFn
}) {
  const summary = {
    sentCount: 0,
    failedCount: 0,
    prunedTokensCount: 0
  };
  if (!messagingClient || !Array.isArray(targets) || targets.length === 0) {
    return summary;
  }

  const tokensByLang = new Map([
    ["en", []],
    ["ko", []]
  ]);
  const docIdsByToken = new Map();
  const seenPerLang = new Map([
    ["en", new Set()],
    ["ko", new Set()]
  ]);

  for (const target of targets) {
    const docId = String(target?.docId || "").trim();
    const settings = target?.settingsData || {};
    const tokens = normalizeTokenList(settings.fcmTokens);
    if (!docId || tokens.length === 0) continue;

    const lang = normalizeLang(settings.lang);
    for (const token of tokens) {
      if (!docIdsByToken.has(token)) {
        docIdsByToken.set(token, new Set());
      }
      docIdsByToken.get(token).add(docId);
      if (!seenPerLang.get(lang).has(token)) {
        seenPerLang.get(lang).add(token);
        tokensByLang.get(lang).push(token);
      }
    }
  }

  const invalidTokensByDoc = new Map();

  for (const [lang, tokens] of tokensByLang.entries()) {
    if (tokens.length === 0) continue;
    const messagePayload = buildPayloadFn(lang);
    const resp = await messagingClient.sendEachForMulticast({
      ...messagePayload,
      tokens
    });

    const responses = Array.isArray(resp?.responses) ? resp.responses : [];
    for (let i = 0; i < responses.length; i++) {
      const r = responses[i];
      if (r?.success) {
        summary.sentCount++;
      } else {
        summary.failedCount++;
        const errCode = r?.error?.code || r?.error?.message || "";
        if (isInvalidFcmTokenError(errCode)) {
          const badToken = tokens[i];
          const docSet = docIdsByToken.get(badToken);
          if (docSet) {
            for (const docId of docSet) {
              if (!invalidTokensByDoc.has(docId)) {
                invalidTokensByDoc.set(docId, []);
              }
              invalidTokensByDoc.get(docId).push(badToken);
            }
          }
        }
      }
    }
  }

  for (const [docId, rawBadTokens] of invalidTokensByDoc.entries()) {
    const badTokens = normalizeTokenList(rawBadTokens);
    if (badTokens.length === 0) continue;
    const ref = db.collection("userSettings").doc(docId);
    if (typeof arrayRemoveFn === "function") {
      await ref.set(
        {
          fcmTokens: arrayRemoveFn(...badTokens),
          pushUpdatedAt: new Date().toISOString()
        },
        { merge: true }
      );
    } else {
      const snap = await ref.get();
      const currentTokens = normalizeTokenList(snap.exists ? snap.data()?.fcmTokens : []);
      const badSet = new Set(badTokens);
      await ref.set(
        {
          fcmTokens: currentTokens.filter((t) => !badSet.has(t)),
          pushUpdatedAt: new Date().toISOString()
        },
        { merge: true }
      );
    }
    summary.prunedTokensCount += badTokens.length;
  }

  return summary;
}

/**
 * Trigger handler when urgentWarnings/{warningId} is created: dispatches localized FCM push to recipientId.
 */
export async function runUrgentWarningPushTrigger({
  warningId,
  warningData,
  db,
  messagingClient,
  arrayRemoveFn
}) {
  const recipientId = normalizePersonId(warningData?.recipientId);
  if (!recipientId) {
    return { sentCount: 0, failedCount: 0, prunedTokensCount: 0 };
  }

  const settingsSnap = await db.collection("userSettings").doc(recipientId).get();
  if (!settingsSnap.exists) {
    return { sentCount: 0, failedCount: 0, prunedTokensCount: 0 };
  }

  const settingsData = settingsSnap.data() || {};
  return await sendMulticastAndPrune({
    db,
    messagingClient,
    targets: [{ docId: recipientId, settingsData }],
    arrayRemoveFn,
    buildPayloadFn: (lang) => {
      const copy = formatUrgentWarningPushCopy(warningData, warningId, lang);
      const tag = copy.alertId || "ksu-compass-urgent";
      return {
        notification: {
          title: copy.title,
          body: copy.body
        },
        data: {
          url: "/",
          alertId: copy.alertId,
          tag,
          type: "urgent"
        },
        webpush: {
          notification: {
            title: copy.title,
            body: copy.body,
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            tag,
            renotify: true,
            requireInteraction: true
          },
          fcmOptions: {
            link: "/"
          }
        }
      };
    }
  });
}

/**
 * Trigger handler when chats/{channelId}/messages/{messageId} is created:
 * sends short preview push to the other participant, collapsed per channel tag.
 */
export async function runChatMessagePushTrigger({
  channelId,
  messageId,
  messageData,
  db,
  messagingClient,
  arrayRemoveFn
}) {
  if (String(messageId || "").startsWith("legacy_")) {
    return { sentCount: 0, failedCount: 0, prunedTokensCount: 0 };
  }

  const senderId = normalizePersonId(messageData?.senderId);
  const parts = String(channelId || "")
    .toLowerCase()
    .split("__")
    .filter(Boolean);
  const recipientId =
    normalizePersonId(messageData?.recipientId) ||
    parts.find((p) => p && p !== senderId) ||
    "";
  if (!recipientId || recipientId === senderId) {
    return { sentCount: 0, failedCount: 0, prunedTokensCount: 0 };
  }

  const targets = [];
  if (recipientId === "admin") {
    const adminsSnap = await db.collection("admins").get();
    const adminRefs = adminsSnap.docs.map((d) => db.collection("userSettings").doc(d.id));
    if (adminRefs.length > 0) {
      const adminSettingsSnaps = await db.getAll(...adminRefs);
      for (const s of adminSettingsSnaps) {
        if (s.exists) {
          targets.push({ docId: s.id, settingsData: s.data() || {} });
        }
      }
    }
  } else {
    const settingsSnap = await db.collection("userSettings").doc(recipientId).get();
    if (settingsSnap.exists) {
      targets.push({ docId: recipientId, settingsData: settingsSnap.data() || {} });
    }
  }

  if (targets.length === 0) {
    return { sentCount: 0, failedCount: 0, prunedTokensCount: 0 };
  }

  return await sendMulticastAndPrune({
    db,
    messagingClient,
    targets,
    arrayRemoveFn,
    buildPayloadFn: (lang) => {
      const copy = formatChatMessagePushCopy(messageData, channelId, lang);
      return {
        notification: {
          title: copy.title,
          body: copy.body
        },
        data: {
          url: "/",
          alertId: "",
          channelId: String(channelId || ""),
          tag: copy.tag,
          type: "chat"
        },
        webpush: {
          notification: {
            title: copy.title,
            body: copy.body,
            icon: "/icons/icon-192.png",
            badge: "/icons/icon-192.png",
            tag: copy.tag,
            renotify: true
          },
          fcmOptions: {
            link: "/"
          }
        }
      };
    }
  });
}
