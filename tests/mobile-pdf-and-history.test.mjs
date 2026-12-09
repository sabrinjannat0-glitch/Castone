import test from "node:test";
import assert from "node:assert/strict";

import {
  isIosOrIpadOs,
  isStandalonePwaMode,
  isPdfFileEntry,
  normalizeDownloadFileName,
  decodeDataUrlToBytes,
  createBlobPayloadFromDataUrl,
  getCachedResolvedPayload,
  resolveFileEntryPayload,
  payloadToUint8Array,
  downloadResolvedPayload,
  withTimeout
} from "../pdf-helpers.js";
import { createHistoryController, buildHashForSnapshot } from "../nav-history.js";

const SAMPLE_PDF_TEXT = "%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
const SAMPLE_PDF_B64 = Buffer.from(SAMPLE_PDF_TEXT, "utf8").toString("base64");

function createMockHistoryEnv() {
  const entries = [{ state: null, hash: "" }];
  let cursor = 0;
  const listeners = [];

  const locationApi = { hash: "" };
  const historyApi = {
    get length() {
      return entries.length;
    },
    get state() {
      return entries[cursor]?.state ?? null;
    },
    pushState(state, _title, url = "") {
      entries.splice(cursor + 1);
      entries.push({ state, hash: url });
      cursor = entries.length - 1;
      locationApi.hash = url;
    },
    replaceState(state, _title, url = "") {
      entries[cursor] = { state, hash: url };
      locationApi.hash = url;
    },
    back() {
      this.go(-1);
    },
    go(delta) {
      const next = cursor + delta;
      if (next < 0 || next >= entries.length) return;
      cursor = next;
      locationApi.hash = entries[cursor].hash || "";
      const state = entries[cursor].state;
      listeners.forEach((fn) => fn(state));
    }
  };

  return {
    entries,
    getCursor: () => cursor,
    locationApi,
    historyApi,
    onPop: (fn) => listeners.push(fn),
    simulateBack: () => historyApi.go(-1),
    simulateForward: () => historyApi.go(1)
  };
}

test("pdf-helpers: decodes Base64 dataUrl (with whitespace/raw) into Uint8Array and safe Blob URL", async () => {
  const spacedDataUrl = `data:application/pdf;base64,${SAMPLE_PDF_B64.slice(0, 12)}\n  ${SAMPLE_PDF_B64.slice(12)}`;
  const decoded = decodeDataUrlToBytes(spacedDataUrl);
  assert.ok(decoded);
  assert.equal(decoded.mime, "application/pdf");
  assert.equal(Buffer.from(decoded.bytes).toString("utf8"), SAMPLE_PDF_TEXT);

  const rawDecoded = decodeDataUrlToBytes(SAMPLE_PDF_B64);
  assert.ok(rawDecoded);
  assert.equal(Buffer.from(rawDecoded.bytes).toString("utf8"), SAMPLE_PDF_TEXT);

  const registry = new Set();
  const fakeUrl = {
    createObjectURL: (blob) => `blob:https://ksu.test/${blob.size}-${blob.type}`
  };
  const payload = createBlobPayloadFromDataUrl(spacedDataUrl, "application/pdf", {
    URLImpl: fakeUrl,
    blobRegistry: registry
  });
  assert.ok(payload);
  assert.ok(payload.url.startsWith("blob:"));
  assert.equal(payload.mime, "application/pdf");
  assert.equal(registry.size, 1);

  const bytes = await payloadToUint8Array(payload);
  assert.equal(Buffer.from(bytes).toString("utf8"), SAMPLE_PDF_TEXT);
});

test("pdf-helpers: preserves human-readable PDF filenames and resolves Storage + CORS fallback + cache", async () => {
  assert.equal(
    normalizeDownloadFileName("Session1 - KSU_Compass_Poster (1).pdf"),
    "Session1 - KSU_Compass_Poster (1).pdf"
  );
  assert.equal(normalizeDownloadFileName("Session2/Midterm:score", "report.pdf", "application/pdf"), "Session2_Midterm_score.pdf");
  assert.equal(isPdfFileEntry({ name: "Session2 - Midterm_score.pdf" }), true);

  const cacheMap = new Map();
  const registry = new Set();
  const fakeUrl = { createObjectURL: () => "blob:https://ksu.test/storage-1" };
  const entry = { storagePath: "monthlyReports/m1/2026-10/s1.pdf", contentType: "application/pdf" };

  const p1 = await resolveFileEntryPayload(entry, {
    storage: {},
    storageRefFn: (_s, p) => ({ fullPath: p }),
    getBlobFn: async () => new Blob([SAMPLE_PDF_TEXT], { type: "application/pdf" }),
    cacheMap,
    blobRegistry: registry,
    URLImpl: fakeUrl
  });
  assert.equal(p1.url, "blob:https://ksu.test/storage-1");
  assert.equal(p1.isCrossOrigin, false);
  assert.equal(getCachedResolvedPayload(entry, cacheMap), p1);

  // Fallback path when getBlob fails with CORS -> getDownloadURL + fetch(cors)
  const entry2 = { storagePath: "monthlyReports/m1/2026-10/s2.pdf", contentType: "application/pdf" };
  const p2 = await resolveFileEntryPayload(entry2, {
    storage: {},
    storageRefFn: (_s, p) => ({ fullPath: p }),
    getBlobFn: async () => {
      throw new Error("cors-blocked");
    },
    getDownloadURLFn: async () => "https://firebasestorage.googleapis.com/v0/b/test/o/s2.pdf?alt=media&token=abc",
    fetchFn: async () => ({
      ok: true,
      blob: async () => new Blob([SAMPLE_PDF_TEXT], { type: "application/pdf" })
    }),
    cacheMap,
    blobRegistry: registry,
    URLImpl: { createObjectURL: () => "blob:https://ksu.test/storage-2" },
    logger: { warn: () => {} }
  });
  assert.equal(p2.url, "blob:https://ksu.test/storage-2");
  assert.equal(p2.isCrossOrigin, false);
});

test("pdf-helpers: uses same-origin blob anchor (no _blank) on Android/Desktop and share/gesture fallback on iOS", async () => {
  const blob = new Blob([SAMPLE_PDF_TEXT], { type: "application/pdf" });
  const clickedAnchors = [];
  const fakeDoc = {
    body: { appendChild: () => {} },
    createElement: () => {
      const el = {
        style: {},
        click() {
          clickedAnchors.push(el);
        },
        remove() {}
      };
      return el;
    }
  };

  // Android Chrome (non-iOS): downloads cleanly with same-origin blob URL & no target="_blank"
  const androidRes = await downloadResolvedPayload(
    { blob, url: "blob:https://ksu.test/android-pdf", mime: "application/pdf" },
    "Session1 - KSU_Compass_Poster (1).pdf",
    {
      win: { matchMedia: () => ({ matches: true }) },
      doc: fakeDoc,
      nav: { userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/125.0 Mobile" },
      setTimeoutFn: (fn) => fn()
    }
  );
  assert.equal(androidRes.ok, true);
  assert.equal(androidRes.method, "blob-anchor");
  assert.equal(clickedAnchors[0].download, "Session1 - KSU_Compass_Poster (1).pdf");
  assert.equal(clickedAnchors[0].target, undefined);

  // iOS Safari / Standalone PWA: prefers navigator.share({ files }) and surfaces needs-gesture on NotAllowedError
  assert.equal(isIosOrIpadOs({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)" }), true);
  assert.equal(isStandalonePwaMode(null, { standalone: true }), true);

  let sharedTitle = null;
  const iosShareOk = await downloadResolvedPayload(
    { blob, url: "blob:https://ksu.test/ios-pdf", mime: "application/pdf" },
    "Session2 - Midterm_score.pdf",
    {
      win: { matchMedia: () => ({ matches: true }) },
      doc: fakeDoc,
      nav: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)",
        canShare: () => true,
        share: async ({ files, title }) => {
          assert.equal(files.length, 1);
          sharedTitle = title;
        }
      }
    }
  );
  assert.equal(iosShareOk.ok, true);
  assert.equal(iosShareOk.method, "share");
  assert.equal(sharedTitle, "Session2 - Midterm_score.pdf");

  const iosGestureExpired = await downloadResolvedPayload(
    { blob, url: "blob:https://ksu.test/ios-pdf-2", mime: "application/pdf" },
    "Session2 - Midterm_score.pdf",
    {
      win: { matchMedia: () => ({ matches: true }) },
      doc: fakeDoc,
      nav: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X)",
        canShare: () => true,
        share: async () => {
          const err = new Error("Must be handling a user gesture");
          err.name = "NotAllowedError";
          throw err;
        }
      }
    }
  );
  assert.equal(iosGestureExpired.ok, false);
  assert.equal(iosGestureExpired.method, "needs-gesture");
});

test("nav-history: steps back in strict priority (Modals -> Chat Thread -> Chat List -> Section -> Root Exit)", () => {
  const env = createMockHistoryEnv();
  const restored = [];
  let blocked = false;

  const ctrl = createHistoryController({
    historyApi: env.historyApi,
    locationApi: env.locationApi,
    isNavigationBlocked: () => blocked,
    onRestoreState: (next) => restored.push(next),
    nowFn: () => 1000
  });
  env.onPop((state) => ctrl.handlePopState(state));

  // Root dashboard (depth 0)
  ctrl.setRoot("admin", "overview");
  assert.equal(ctrl.getState().depth, 0);
  assert.equal(env.entries.length, 1);

  // Switch sections: Overview -> Reports -> October month -> ReportDetail -> PDF Viewer
  ctrl.pushSection("reports");
  assert.equal(env.locationApi.hash, "#reports");
  ctrl.push({ section: "reports", reportMonth: "2026-10", drawerOpen: false, chatOpen: false, modals: [] });
  assert.equal(env.locationApi.hash, "#reports/2026-10");
  ctrl.pushModal("report-detail", { mentorId: "m1", monthKey: "2026-10" });
  assert.equal(env.locationApi.hash, "#modal/report-detail");
  ctrl.pushModal("pdf-viewer", { fileName: "Session1.pdf" });
  assert.equal(env.locationApi.hash, "#modal/pdf-viewer");
  assert.equal(ctrl.getState().modals.length, 2);

  // Back #1: closes PDF Viewer, keeps ReportDetail open
  env.simulateBack();
  assert.deepEqual(
    ctrl.getState().modals.map((m) => m.type),
    ["report-detail"]
  );
  assert.equal(ctrl.getState().section, "reports");
  assert.equal(ctrl.getState().reportMonth, "2026-10");

  // Back #2: closes ReportDetail, stays on October folder
  env.simulateBack();
  assert.equal(ctrl.getState().modals.length, 0);
  assert.equal(ctrl.getState().reportMonth, "2026-10");

  // Back #3: exits October folder -> Reports overview
  env.simulateBack();
  assert.equal(ctrl.getState().section, "reports");
  assert.equal(ctrl.getState().reportMonth, null);

  // Back #4: returns to root Overview (depth 0 -> next system back exits app naturally)
  env.simulateBack();
  assert.equal(ctrl.getState().section, "overview");
  assert.equal(ctrl.getState().depth, 0);
  assert.equal(env.getCursor(), 0);

  // Direct mobile chat open: stages Inbox under Thread, Back goes Thread -> Inbox -> Closed
  ctrl.pushChat({
    chatOpen: true,
    chatThreadOpen: true,
    recipientId: "m1",
    recipientName: "Mentor Kim",
    roleLabel: "Mentor",
    isMobile: true
  });
  assert.equal(ctrl.getState().chatOpen, true);
  assert.equal(ctrl.getState().chatThreadOpen, true);
  assert.equal(env.locationApi.hash, "#messenger/chat");

  env.simulateBack();
  assert.equal(ctrl.getState().chatOpen, true);
  assert.equal(ctrl.getState().chatThreadOpen, false);
  assert.equal(env.locationApi.hash, "#messenger");

  env.simulateBack();
  assert.equal(ctrl.getState().chatOpen, false);
  assert.equal(ctrl.getState().depth, 0);

  // Opening Messenger -> Thread -> clicking X dismissChatModal rewinds BOTH entries cleanly
  ctrl.pushChat({
    chatOpen: true,
    chatThreadOpen: true,
    recipientId: "m1",
    isMobile: true
  });
  assert.equal(env.getCursor(), 2);
  ctrl.dismissChatModal();
  assert.equal(ctrl.getState().chatOpen, false);
  assert.equal(env.getCursor(), 0);

  // Opening Mobile Drawer -> tapping People replaces drawer so Back goes directly to Overview
  ctrl.push({ drawerOpen: true });
  assert.equal(ctrl.getState().drawerOpen, true);
  ctrl.pushSection("people");
  assert.equal(ctrl.getState().drawerOpen, false);
  assert.equal(ctrl.getState().section, "people");
  assert.equal(env.getCursor(), 1);
  env.simulateBack();
  assert.equal(ctrl.getState().section, "overview");
  assert.equal(ctrl.getState().drawerOpen, false);

  // Forced modal blocks Back
  ctrl.pushModal("change-password");
  blocked = true;
  env.simulateBack();
  assert.equal(ctrl.getState().modals[0]?.type, "change-password");
  assert.equal(buildHashForSnapshot(ctrl.getState()), "#modal/change-password");
});

test("pdf-helpers: resolves getBytesFn ArrayBuffer directly and withTimeout rejects stalled promises", async () => {
  const bytesBuf = Buffer.from(SAMPLE_PDF_TEXT, "utf8");
  const cacheMap = new Map();
  const payload = await resolveFileEntryPayload(
    { storagePath: "monthlyReports/m1/2026-10/direct.pdf", contentType: "application/pdf" },
    {
      storage: {},
      storageRefFn: (_s, p) => ({ fullPath: p }),
      getBytesFn: async () => bytesBuf.buffer.slice(bytesBuf.byteOffset, bytesBuf.byteOffset + bytesBuf.byteLength),
      cacheMap,
      URLImpl: { createObjectURL: () => "blob:https://ksu.test/getbytes-pdf" }
    }
  );
  assert.ok(payload.bytes instanceof Uint8Array);
  assert.equal(payload.url, "blob:https://ksu.test/getbytes-pdf");
  assert.equal(Buffer.from(payload.bytes).toString("utf8"), SAMPLE_PDF_TEXT);

  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 25, "PDF_WORKER_TIMEOUT"),
    (err) => err.message === "PDF_WORKER_TIMEOUT" && err.code === "timeout"
  );

  // Stalled getBytes + CORS fetch failure immediately returns direct HTTPS downloadURL without throwing timeout
  const stalledEntry = { storagePath: "monthlyReports/m1/2026-10/cors_blocked.pdf", contentType: "application/pdf" };
  const dlFallback = await resolveFileEntryPayload(stalledEntry, {
    storage: {},
    storageRefFn: (_s, p) => ({ fullPath: p }),
    getBytesFn: () => new Promise(() => {}),
    getDownloadURLFn: async () => "https://firebasestorage.googleapis.com/v0/b/test/o/cors_blocked.pdf?alt=media&token=xyz",
    fetchFn: async () => {
      throw new Error("CORS blocked");
    },
    byteFetchTimeoutMs: 40,
    cacheMap: new Map(),
    logger: { warn: () => {} }
  });
  assert.equal(dlFallback.blob, null);
  assert.equal(dlFallback.isCrossOrigin, true);
  assert.equal(
    dlFallback.url,
    "https://firebasestorage.googleapis.com/v0/b/test/o/cors_blocked.pdf?alt=media&token=xyz"
  );
});
