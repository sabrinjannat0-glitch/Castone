// Synchronized SPA Browser History & Mobile Back Button Controller for KSU Compass

export const KSU_HISTORY_MARKER = "ksu";

function cloneModals(modals) {
  if (!Array.isArray(modals)) return [];
  return modals
    .filter((m) => m && typeof m.type === "string" && m.type.trim())
    .map((m) => ({
      type: m.type.trim(),
      meta: m.meta && typeof m.meta === "object" ? { ...m.meta } : null
    }));
}

export function normalizeNavSnapshot(raw = {}, fallbackBase = null) {
  const base = fallbackBase || {
    role: "login",
    section: "login",
    reportMonth: null,
    drawerOpen: false,
    chatOpen: false,
    chatThreadOpen: false,
    chatRecipientId: null,
    chatRecipientName: null,
    chatRoleLabel: null,
    modals: []
  };

  const role = raw.role || base.role || "login";
  const section = raw.section || (role === "login" ? "login" : base.section || "overview");
  const reportMonth =
    raw.reportMonth !== undefined
      ? raw.reportMonth || null
      : section === "reports"
        ? base.reportMonth || null
        : null;
  const modals = cloneModals(raw.modals !== undefined ? raw.modals : base.modals);
  const topModal = modals.length > 0 ? modals[modals.length - 1].type : null;
  const chatOpen = Boolean(raw.chatOpen !== undefined ? raw.chatOpen : base.chatOpen);
  const chatThreadOpen = chatOpen
    ? Boolean(raw.chatThreadOpen !== undefined ? raw.chatThreadOpen : base.chatThreadOpen)
    : false;

  return {
    k: KSU_HISTORY_MARKER,
    seq: Number(raw.seq) || 0,
    depth: Math.max(0, Number(raw.depth) || 0),
    role,
    section,
    reportMonth,
    drawerOpen: Boolean(raw.drawerOpen !== undefined ? raw.drawerOpen : base.drawerOpen),
    chatOpen,
    chatThreadOpen,
    chatRecipientId: chatOpen
      ? raw.chatRecipientId !== undefined
        ? raw.chatRecipientId
        : base.chatRecipientId || null
      : null,
    chatRecipientName: chatOpen
      ? raw.chatRecipientName !== undefined
        ? raw.chatRecipientName
        : base.chatRecipientName || null
      : null,
    chatRoleLabel: chatOpen
      ? raw.chatRoleLabel !== undefined
        ? raw.chatRoleLabel
        : base.chatRoleLabel || null
      : null,
    modal: topModal,
    modals
  };
}

export function buildHashForSnapshot(snap) {
  if (!snap) return "#overview";
  if (Array.isArray(snap.modals) && snap.modals.length > 0) {
    const top = snap.modals[snap.modals.length - 1];
    return `#modal/${encodeURIComponent(top.type)}`;
  }
  if (snap.chatOpen) {
    return snap.chatThreadOpen ? "#messenger/chat" : "#messenger";
  }
  if (snap.drawerOpen) {
    return "#menu";
  }
  if (snap.role === "login" || snap.section === "login") {
    return "#login";
  }
  if (snap.section === "reports" && snap.reportMonth) {
    return `#reports/${encodeURIComponent(snap.reportMonth)}`;
  }
  return `#${snap.section || "overview"}`;
}

export function areSnapshotsEquivalent(a, b) {
  if (!a || !b) return false;
  if (
    a.role !== b.role ||
    a.section !== b.section ||
    (a.reportMonth || null) !== (b.reportMonth || null) ||
    Boolean(a.drawerOpen) !== Boolean(b.drawerOpen) ||
    Boolean(a.chatOpen) !== Boolean(b.chatOpen) ||
    Boolean(a.chatThreadOpen) !== Boolean(b.chatThreadOpen) ||
    (a.chatRecipientId || null) !== (b.chatRecipientId || null) ||
    a.modals.length !== b.modals.length
  ) {
    return false;
  }
  for (let i = 0; i < a.modals.length; i++) {
    const ma = a.modals[i];
    const mb = b.modals[i];
    if (ma.type !== mb.type) return false;
    if (JSON.stringify(ma.meta || null) !== JSON.stringify(mb.meta || null)) return false;
  }
  return true;
}

export function createHistoryController({
  historyApi = typeof window !== "undefined" ? window.history : null,
  locationApi = typeof window !== "undefined" ? window.location : null,
  onRestoreState = () => {},
  isNavigationBlocked = () => false,
  onBlockedPopState = () => {},
  nowFn = () => Date.now()
} = {}) {
  const sessionNonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  let seqCounter = 1;
  let stack = [
    {
      ...normalizeNavSnapshot({
        seq: seqCounter,
        depth: 0,
        role: "login",
        section: "login"
      }),
      sid: sessionNonce
    }
  ];
  let index = 0;
  let suppressPopSeq = null;
  let suppressPopUntilMs = 0;

  function current() {
    return stack[index] || stack[0];
  }

  function safeReplaceHistory(snap) {
    if (!historyApi || typeof historyApi.replaceState !== "function") return;
    try {
      historyApi.replaceState(snap, "", buildHashForSnapshot(snap));
    } catch (_) {
      try {
        historyApi.replaceState(snap, "");
      } catch (__) {}
    }
  }

  function safePushHistory(snap) {
    if (!historyApi || typeof historyApi.pushState !== "function") return;
    try {
      historyApi.pushState(snap, "", buildHashForSnapshot(snap));
    } catch (_) {
      try {
        historyApi.pushState(snap, "");
      } catch (__) {}
    }
  }

  function clearPopSuppression() {
    suppressPopSeq = null;
    suppressPopUntilMs = 0;
  }

  function setRoot(role = "login", section = role === "login" ? "login" : "overview", extra = {}) {
    clearPopSuppression();
    seqCounter += 1;
    const rootSnap = {
      ...normalizeNavSnapshot({
        role,
        section,
        reportMonth: extra.reportMonth || null,
        drawerOpen: false,
        chatOpen: false,
        chatThreadOpen: false,
        chatRecipientId: null,
        modals: [],
        ...extra,
        seq: seqCounter,
        depth: 0
      }),
      sid: sessionNonce
    };
    stack = [rootSnap];
    index = 0;
    safeReplaceHistory(rootSnap);
    return rootSnap;
  }

  function replace(partialOrFn) {
    clearPopSuppression();
    const cur = current();
    const patch = typeof partialOrFn === "function" ? partialOrFn(cur) : partialOrFn;
    const next = {
      ...normalizeNavSnapshot(
        {
          ...cur,
          ...patch,
          seq: cur.seq,
          depth: cur.depth
        },
        cur
      ),
      sid: sessionNonce
    };
    stack[index] = next;
    safeReplaceHistory(next);
    return next;
  }

  function push(partialOrFn, { allowReplaceDrawer = true } = {}) {
    clearPopSuppression();
    const cur = current();
    const patch = typeof partialOrFn === "function" ? partialOrFn(cur) : partialOrFn;

    const candidate = {
      ...normalizeNavSnapshot(
        {
          ...cur,
          ...patch
        },
        cur
      ),
      sid: sessionNonce
    };

    // If the mobile slide-over drawer is open and the user navigates into a real target,
    // either dismiss the drawer (if destination matches state below) or replace the transient drawer entry.
    if (allowReplaceDrawer && cur.drawerOpen && patch.drawerOpen === false && cur.depth > 0) {
      if (index > 0 && areSnapshotsEquivalent(stack[index - 1], candidate)) {
        return dismissDrawer();
      }
      return replace(patch);
    }

    if (areSnapshotsEquivalent(cur, candidate)) {
      return cur;
    }

    seqCounter += 1;
    const next = {
      ...candidate,
      seq: seqCounter,
      depth: cur.depth + 1
    };
    stack = stack.slice(0, index + 1);
    stack.push(next);
    index = stack.length - 1;
    safePushHistory(next);
    return next;
  }

  function pushSection(section, { reportMonth = null } = {}) {
    return push({
      section,
      reportMonth: section === "reports" ? reportMonth : null,
      drawerOpen: false,
      chatOpen: false,
      chatThreadOpen: false,
      modals: []
    });
  }

  function pushModal(modalType, meta = null) {
    if (!modalType) return current();
    const cur = current();
    const top = cur.modals[cur.modals.length - 1];
    if (top && top.type === modalType) {
      return replace((state) => ({
        ...state,
        drawerOpen: false,
        modals: [...state.modals.slice(0, -1), { type: modalType, meta }]
      }));
    }
    // Avoid duplicating the same modal lower in the stack
    const filteredModals = cur.modals.filter((m) => m.type !== modalType);
    return push({
      drawerOpen: false,
      modals: [...filteredModals, { type: modalType, meta }]
    });
  }

  function pushChat({
    chatOpen = true,
    chatThreadOpen = false,
    recipientId = null,
    recipientName = null,
    roleLabel = null,
    isMobile = false
  } = {}) {
    const cur = current();
    if (!chatOpen) return current();

    // Direct open into a conversation thread on mobile: stage Inbox underneath Thread
    // so Back goes Thread -> Inbox -> Dashboard seamlessly.
    if (!cur.chatOpen && chatThreadOpen && isMobile) {
      push({
        drawerOpen: false,
        chatOpen: true,
        chatThreadOpen: false,
        chatRecipientId: null,
        chatRecipientName: null,
        chatRoleLabel: null
      });
      return push({
        drawerOpen: false,
        chatOpen: true,
        chatThreadOpen: true,
        chatRecipientId: recipientId || null,
        chatRecipientName: recipientName || null,
        chatRoleLabel: roleLabel || null
      });
    }

    if (cur.chatOpen && cur.chatThreadOpen && chatThreadOpen && cur.chatRecipientId !== recipientId) {
      return replace({
        chatOpen: true,
        chatThreadOpen: true,
        chatRecipientId: recipientId || null,
        chatRecipientName: recipientName || null,
        chatRoleLabel: roleLabel || null
      });
    }

    return push({
      drawerOpen: false,
      chatOpen: true,
      chatThreadOpen: Boolean(chatThreadOpen),
      chatRecipientId: chatThreadOpen ? recipientId || null : null,
      chatRecipientName: chatThreadOpen ? recipientName || null : null,
      chatRoleLabel: chatThreadOpen ? roleLabel || null : null
    });
  }

  function dismissMatchingLayer(hasLayerFn, fallbackStripFn) {
    const cur = current();
    if (!hasLayerFn(cur)) return cur;

    let targetIdx = -1;
    for (let i = index - 1; i >= 0; i--) {
      if (!hasLayerFn(stack[i])) {
        targetIdx = i;
        break;
      }
    }

    if (targetIdx >= 0 && historyApi && typeof historyApi.go === "function") {
      const targetSnap = stack[targetIdx];
      const delta = targetIdx - index;
      index = targetIdx;
      suppressPopSeq = targetSnap.seq;
      suppressPopUntilMs = nowFn() + 500;
      onRestoreState(targetSnap, cur, { source: "ui-close" });
      try {
        if (delta === -1 && typeof historyApi.back === "function") {
          historyApi.back();
        } else {
          historyApi.go(delta);
        }
      } catch (_) {
        clearPopSuppression();
      }
      return targetSnap;
    }

    const stripped = replace(fallbackStripFn(cur));
    onRestoreState(stripped, cur, { source: "ui-close-fallback" });
    return stripped;
  }

  function dismissModal(modalType) {
    return dismissMatchingLayer(
      (s) => Array.isArray(s.modals) && s.modals.some((m) => m.type === modalType),
      (s) => ({
        ...s,
        modals: (s.modals || []).filter((m) => m.type !== modalType)
      })
    );
  }

  function dismissChatThread() {
    return dismissMatchingLayer(
      (s) => Boolean(s.chatOpen && s.chatThreadOpen),
      (s) => ({
        ...s,
        chatThreadOpen: false,
        chatRecipientId: null,
        chatRecipientName: null,
        chatRoleLabel: null
      })
    );
  }

  function dismissChatModal() {
    return dismissMatchingLayer(
      (s) => Boolean(s.chatOpen),
      (s) => ({
        ...s,
        chatOpen: false,
        chatThreadOpen: false,
        chatRecipientId: null,
        chatRecipientName: null,
        chatRoleLabel: null
      })
    );
  }

  function dismissDrawer() {
    return dismissMatchingLayer(
      (s) => Boolean(s.drawerOpen),
      (s) => ({
        ...s,
        drawerOpen: false
      })
    );
  }

  function dismissReportMonth() {
    return dismissMatchingLayer(
      (s) => Boolean(s.section === "reports" && s.reportMonth),
      (s) => ({
        ...s,
        reportMonth: null
      })
    );
  }

  function dismissSection(sectionName) {
    return dismissMatchingLayer(
      (s) => s.section === sectionName,
      (s) => ({
        ...s,
        section: s.role === "login" ? "login" : "overview",
        reportMonth: null
      })
    );
  }

  function buildPriorityStepBack(cur) {
    if (cur.modals && cur.modals.length > 0) {
      return normalizeNavSnapshot({
        ...cur,
        modals: cur.modals.slice(0, -1),
        seq: ++seqCounter,
        depth: Math.max(0, cur.depth - 1)
      });
    }
    if (cur.chatOpen && cur.chatThreadOpen) {
      return normalizeNavSnapshot({
        ...cur,
        chatThreadOpen: false,
        chatRecipientId: null,
        chatRecipientName: null,
        chatRoleLabel: null,
        seq: ++seqCounter,
        depth: Math.max(0, cur.depth - 1)
      });
    }
    if (cur.chatOpen) {
      return normalizeNavSnapshot({
        ...cur,
        chatOpen: false,
        chatThreadOpen: false,
        chatRecipientId: null,
        seq: ++seqCounter,
        depth: Math.max(0, cur.depth - 1)
      });
    }
    if (cur.drawerOpen) {
      return normalizeNavSnapshot({
        ...cur,
        drawerOpen: false,
        seq: ++seqCounter,
        depth: Math.max(0, cur.depth - 1)
      });
    }
    if (cur.section === "reports" && cur.reportMonth) {
      return normalizeNavSnapshot({
        ...cur,
        reportMonth: null,
        seq: ++seqCounter,
        depth: Math.max(0, cur.depth - 1)
      });
    }
    const rootSec = cur.role === "login" ? "login" : "overview";
    return normalizeNavSnapshot({
      ...cur,
      section: rootSec,
      reportMonth: null,
      seq: ++seqCounter,
      depth: 0
    });
  }

  function handlePopState(eventState) {
    const cur = current();

    if (isNavigationBlocked(cur)) {
      safePushHistory(cur);
      onBlockedPopState(cur);
      return cur;
    }

    if (
      eventState?.k === KSU_HISTORY_MARKER &&
      eventState?.sid === sessionNonce &&
      suppressPopSeq !== null &&
      Number(eventState.seq) === suppressPopSeq &&
      nowFn() <= suppressPopUntilMs
    ) {
      clearPopSuppression();
      return current();
    }
    clearPopSuppression();

    let targetSnap = null;
    if (eventState?.k === KSU_HISTORY_MARKER) {
      const matchedIdx =
        eventState.sid === sessionNonce
          ? stack.findIndex((s) => s.seq === Number(eventState.seq))
          : -1;
      if (matchedIdx !== -1) {
        index = matchedIdx;
        targetSnap = stack[matchedIdx];
      } else {
        targetSnap = { ...normalizeNavSnapshot(eventState, cur), sid: sessionNonce };
        stack = [targetSnap];
        index = 0;
      }
    } else {
      // Unexpected external/null history entry (e.g. manual hash edit): step cleanly by Priority 1->2->3
      const hash = String(locationApi?.hash || "").replace(/^#/, "");
      if (cur.modals.length > 0 || cur.chatOpen || cur.drawerOpen) {
        targetSnap = buildPriorityStepBack(cur);
      } else if (hash === "people" || hash === "reports" || hash === "settings" || hash === "pending-arc" || hash === "checklist" || hash === "mentees") {
        targetSnap = normalizeNavSnapshot({ ...cur, section: hash, depth: Math.max(0, cur.depth - 1) }, cur);
      } else {
        targetSnap = buildPriorityStepBack(cur);
      }
      if (index > 0) {
        index = index - 1;
        stack[index] = targetSnap;
      } else {
        stack[0] = targetSnap;
      }
    }

    onRestoreState(targetSnap, cur, { source: "popstate" });
    return targetSnap;
  }

  return {
    getState: current,
    getStack: () => stack.slice(),
    setRoot,
    push,
    replace,
    pushSection,
    pushModal,
    pushChat,
    dismissModal,
    dismissChatThread,
    dismissChatModal,
    dismissDrawer,
    dismissReportMonth,
    dismissSection,
    handlePopState
  };
}
