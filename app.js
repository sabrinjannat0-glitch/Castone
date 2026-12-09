// ============================================================
// KSU Compass — International Student Onboarding Portal
// Firestore Cloud Persistence (Source of Truth)
// ============================================================

import {
  auth,
  db,
  functions,
  storage,
  getKsuMessaging,
  WEB_PUSH_VAPID_PUBLIC_KEY
} from "./firebase-init.js";
import {
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  updatePassword,
  EmailAuthProvider,
  reauthenticateWithCredential
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-auth.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.13.1/firebase-functions.js";
import {
  doc,
  setDoc,
  updateDoc,
  getDoc,
  getDocs,
  deleteDoc,
  writeBatch,
  collection,
  query,
  where,
  orderBy,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-firestore.js";
import {
  ref as storageRef,
  uploadBytes,
  getBytes,
  getBlob,
  getDownloadURL,
  deleteObject
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-storage.js";
import {
  getToken,
  onMessage
} from "https://www.gstatic.com/firebasejs/10.13.1/firebase-messaging.js";
import { t, getLang, setLang, onLangChange, getTaskLabel } from "./i18n.js";
import {
  isPdfFileEntry,
  normalizeDownloadFileName,
  createBlobPayloadFromDataUrl,
  getCachedResolvedPayload,
  resolveFileEntryPayload,
  payloadToUint8Array,
  downloadResolvedPayload,
  withTimeout
} from "./pdf-helpers.js?v=20261209d";
import { createHistoryController } from "./nav-history.js?v=20261209d";
import {
  normalizeCountryKey,
  formatCountryLabel,
  normalizeDepartmentKey,
  getMentorMatchTier,
  sortMentorsForStudent,
  pickBalancedMentorForStudent,
  splitCsvLine,
  inspectCsvHeader,
  parseStudentCsvColumns,
  parseMentorCsvColumns,
  filterActiveMentorReports,
  findOrphanedMentorReports
} from "./roster-helpers.js?v=20261209d";
import {
  getGroupChatId,
  isGroupChatId,
  computeSyncedGroupMembers,
  isGroupMutedForUser,
  getMuteExpiryValue
} from "./group-chat-helpers.js?v=20261209d";

// ============================================================
// 1. CONSTANTS & GLOBAL STATE
// ============================================================
const FILES_ENABLED = true;
const CORE_TASKS = ["housing", "arc", "phone", "bank", "insurance", "lms", "library", "transport"];
const CYCLE_TOTAL_SESSIONS = 6;       // 6 reports/sessions across a 3-month cycle
const CYCLE_MAX_MONTHS = 3;           // 3-month cycle structure
const MONTH_MAX_SESSIONS = 2;         // 2 reports/sessions per month
const ARC_WARNING_COOLDOWN_MS = 30000; // 30s debounce/cooldown window against duplicate clicks
const DEFAULT_OFFICE_NAME = "Global Office";
const DEFAULT_OFFICE_ADDRESS = "201-4, Building 30";
const OFFICE_CONTACT_INFO =
  "Please visit the Global Office (Building 30, Room 201-4) with your student or mentor ID to reset your password.";

function hasArcDistributionDatePassed(dateStr) {
  const clean = String(dateStr || "").trim();
  if (!clean) return false;
  const match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (match) {
    const startOfDay = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, 0, 0, 0);
    if (Number.isNaN(startOfDay.getTime())) return false;
    return Date.now() >= startOfDay.getTime();
  }
  const parsed = new Date(clean);
  if (Number.isNaN(parsed.getTime())) return false;
  return Date.now() >= parsed.getTime();
}

function syncFilesEnabledVisibilityUI() {
  const showDisplay = FILES_ENABLED ? "" : "none";
  // 1. Student proof upload controls (retired on ARC task row; retained on non-ARC tasks when FILES_ENABLED)
  document.querySelectorAll("#checklist .task-item-row").forEach((row) => {
    const isArcRow = row.getAttribute("data-id") === "arc";
    const rowDisplay = isArcRow ? "none" : showDisplay;
    row.querySelectorAll(".doc-btn, .doc-status-badge").forEach((el) => {
      el.style.display = rowDisplay;
    });
  });
  const taskDocInput = document.getElementById("task-doc-input");
  if (taskDocInput && !FILES_ENABLED) {
    taskDocInput.disabled = true;
    taskDocInput.style.display = "none";
  }

  // 2. Mentor proof-review & monthly-report PDF upload controls
  [
    "mentor-open-report-btn",
    "mentor-open-report-btn-2",
    "mentor-reports-history-section",
    "mentor-report-warning-banner",
    "nav-mentor-report-btn"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = showDisplay;
  });
  const mentorActivitySection = document.getElementById("mentor-activity-feed")?.closest(".recent-activity-section");
  if (mentorActivitySection) mentorActivitySection.style.display = showDisplay;
  const mentorReportKpiCard = document.getElementById("kpi-mentor-report-status")?.closest(".kpi-card-box");
  if (mentorReportKpiCard) mentorReportKpiCard.style.display = showDisplay;

  // 3. Mentor monthly report PDFs review screens and report-warning buttons
  [
    "admin-reports-box",
    "btn-attention-reports",
    "doc-modal",
    "monthly-report-modal",
    "report-detail-modal"
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el && !FILES_ENABLED) el.style.display = "none";
  });

  const adminFollowupBox = document.getElementById("admin-arc-followup-box");
  if (adminFollowupBox) {
    adminFollowupBox.style.display = "block";
  }
}

let isAdminSettingsOpen = false;

function syncAdminSettingsVisibility(scrollIntoView = false) {
  const settingsBox = document.getElementById("admin-settings-box");
  if (!settingsBox) return;
  settingsBox.style.display = isAdminSettingsOpen ? "block" : "none";

  document.querySelectorAll('[data-scroll-target="admin-settings-box"]').forEach((btn) => {
    btn.classList.toggle("active", isAdminSettingsOpen);
  });

  if (isAdminSettingsOpen && scrollIntoView) {
    settingsBox.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function isStudentArcReceived(checklistDoc) {
  return Boolean(checklistDoc && checklistDoc.arc_received === true);
}

// Default semester month keys (YYYY-MM):
// - Spring = Mar–Jun (YYYY-03 .. YYYY-06)
// - Fall = Sep–Dec (YYYY-09 .. YYYY-12)
// - In Jan–Feb, default to the just-finished Fall semester (Sep–Dec of the previous year).
function getDefaultReportingMonthsForSemester(semesterKey = "fall", academicYear = new Date().getFullYear()) {
  const yr = Number(academicYear) || new Date().getFullYear();
  if (semesterKey === "spring") {
    return [`${yr}-03`, `${yr}-04`, `${yr}-05`, `${yr}-06`];
  }
  return [`${yr}-09`, `${yr}-10`, `${yr}-11`, `${yr}-12`];
}

function computeDefaultReportingCycle(now = new Date()) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const year = d.getFullYear();
  const month = d.getMonth() + 1; // 1..12
  if (month === 1 || month === 2) {
    const prevYear = year - 1;
    return {
      semester: "fall",
      academicYear: prevYear,
      reportingMonths: getDefaultReportingMonthsForSemester("fall", prevYear)
    };
  }
  if (month >= 3 && month <= 8) {
    return {
      semester: "spring",
      academicYear: year,
      reportingMonths: getDefaultReportingMonthsForSemester("spring", year)
    };
  }
  return {
    semester: "fall",
    academicYear: year,
    reportingMonths: getDefaultReportingMonthsForSemester("fall", year)
  };
}

function normalizeReportingMonthsList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const validSet = new Set();
  rawList.forEach((item) => {
    const clean = String(item || "").trim();
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(clean)) {
      validSet.add(clean);
    }
  });
  return Array.from(validSet).sort((a, b) => a.localeCompare(b));
}

function getConfiguredReportingMonths() {
  const fromConfig = normalizeReportingMonthsList(portalConfigCache?.reportingMonths);
  if (fromConfig.length > 0) return fromConfig;
  return computeDefaultReportingCycle().reportingMonths;
}

const INITIAL_DEFAULT_CYCLE = computeDefaultReportingCycle();

let currentRole = null;       // 'student' | 'mentor' | 'admin'
let currentUserId = null;     // studentId, mentorId, or admin uid
let currentUserName = "";
let currentStudentMentorId = null;
let isLoginInProgress = false;
let passwordBannerDismissedThisSession = false;
const scopedRosterCache = new Map();
const acknowledgedUrgentIdsInMemory = new Set();
const pushedUrgentIdsInMemory = new Set();

// Admin cached state (Always starts empty / 0)
let adminRosterStudents = [];
let adminRosterMentors = [];
let adminChecklistsMap = {};
let adminReportsList = [];
let adminAnnouncementsList = [];
let activePeopleTab = "students"; // 'students' | 'mentors' | 'unassigned'
let isPeopleRosterExpanded = false; // Default collapsed so 200+ student rows never clutter page load
let adminCountryFilter = "all";     // 'all' or normalized country key
let adminDepartmentFilter = "all";  // 'all' or normalized department key
let isMenteesProgressExpanded = typeof window !== "undefined" ? window.innerWidth > 768 : true; // Collapsed by default on mobile <= 768px
let isPendingArcReceiptExpanded = false; // Default collapsed so 1,000 non-receiving rows never clutter page load
let pendingArcReceiptDeptFilter = "all";  // 'all' or normalized department key
let activeImportRole = "students";  // 'students' | 'mentors' (Default: 'students')
let lastCsvImportSummary = null;
let selectedRosterIds = new Set();

// Admin Reports Semester-Based On-Demand Month Checklist & Dynamic Portal Config State
// Level 1: adminSelectedSemester ('fall' | 'spring') + adminSelectedAcademicYear
// Level 2: Multi-Select Month Checklist (Admin checks any subset of the semester's 6 calendar months)
// Level 3: adminSelectedReportMonth === "YYYY-MM" (Active Month Mentor Directory — strict X/2 quota)
// Level 4: openMentorMonthSubmissionModal(mentorId, monthKey) (2 Session PDFs Inspector)
let adminSelectedSemester = INITIAL_DEFAULT_CYCLE.semester; // 'fall' | 'spring'
let adminSelectedAcademicYear = INITIAL_DEFAULT_CYCLE.academicYear;
let adminActiveMonthsBySemester = {}; // { "fall_2026": ["2026-09", ...], "spring_2026": ["2026-03", ...] }
let adminDraftReportingMonths = [...INITIAL_DEFAULT_CYCLE.reportingMonths];
let adminSelectedReportMonth = null;
let adminMonthMentorSearch = "";
let adminMonthMentorStatusFilter = "all"; // 'all' | 'submitted' | 'pending'
let portalConfigCache = null;
let isSendingArcWarning = false;
let arcWarningCooldownTimer = null;
let isSendingMentorReportWarning = false;

const DEFAULT_ARC_BANNER_TEMPLATE =
  "You have {days_left} days remaining to submit your Alien Registration Card (ARC) application.";
const DEFAULT_MENTOR_REPORT_WARNING_MESSAGE = "Please submit your monthly report.";

// Active chat & upload state
let activeChatRecipientId = null;
let activeChatRecipientName = "";
let activeChatUnsubscribe = null;
let pendingUploadTaskId = null;

// ============================================================
// 2. CLOUD STORAGE FILE HELPERS (WITH READ-ONLY LEGACY DATAURL FALLBACK)
// Avoids IndexedDB vault & 1 MiB Firestore document bloat
// ============================================================
const MAX_TASK_PROOF_BYTES = 8 * 1024 * 1024;
const MAX_REPORT_PDF_BYTES = 10 * 1024 * 1024;
const activeBlobUrls = new Set();
const resolvedStorageUrlCache = new Map();

function sanitizeStorageFileName(raw, fallback = "file") {
  const cleaned = String(raw || "")
    .replace(/[/\\]+/g, "_")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/^\.+/, "");
  return cleaned || fallback;
}

function hasStoredFile(entry) {
  return Boolean(entry && (entry.storagePath || entry.dataUrl));
}

function resolveProofContentType(file) {
  if (!file) return "";
  const mime = String(file.type || "").trim().toLowerCase();
  if (/^image\/(png|jpeg|jpg|webp|gif)$/.test(mime)) {
    return mime === "image/jpg" ? "image/jpeg" : mime;
  }
  if (mime === "application/pdf") {
    return "application/pdf";
  }
  const nameLower = String(file.name || "").trim().toLowerCase();
  if (/\.png$/.test(nameLower)) return "image/png";
  if (/\.jpe?g$/.test(nameLower)) return "image/jpeg";
  if (/\.webp$/.test(nameLower)) return "image/webp";
  if (/\.gif$/.test(nameLower)) return "image/gif";
  if (/\.pdf$/.test(nameLower)) return "application/pdf";
  return "";
}

function createSafePdfBlobUrl(dataUrl) {
  const payload = createBlobPayloadFromDataUrl(dataUrl, "application/pdf", {
    blobRegistry: activeBlobUrls
  });
  return payload?.url || "";
}

async function resolveFilePayload(entry, fallbackMime = "application/pdf") {
  return await resolveFileEntryPayload(entry, {
    storage,
    storageRefFn: storageRef,
    getBytesFn: getBytes,
    getBlobFn: getBlob,
    getDownloadURLFn: getDownloadURL,
    fallbackMime,
    byteFetchTimeoutMs: 3000,
    cacheMap: resolvedStorageUrlCache,
    blobRegistry: activeBlobUrls
  });
}

async function resolveFileObjectUrl(entry, fallbackMime = "application/pdf") {
  const payload = await resolveFilePayload(entry, fallbackMime);
  return payload?.url || "";
}

function triggerDownloadFromUrl(url, fileName) {
  if (!url) return;
  void downloadResolvedPayload(
    { blob: null, url, mime: "application/pdf" },
    fileName,
    { blobRegistry: activeBlobUrls, preferShare: false }
  );
}

// ============================================================
// IN-APP MOBILE PDF VIEWER MODAL (PDF.js + Pinch/Zoom + Save/Share)
// ============================================================
let pdfJsLoadPromise = null;
const pdfViewerState = {
  openSeq: 0,
  renderSeq: 0,
  pdfDoc: null,
  numPages: 0,
  currentPage: 1,
  fitScale: 1,
  zoomFactor: 1,
  payload: null,
  fileName: "document.pdf",
  activeRenderTasks: [],
  pendingGestureDownload: null
};

function ensurePdfJsLoaded() {
  const existing = globalThis.pdfjsLib || globalThis["pdfjs-dist/build/pdf"];
  if (existing) {
    if (existing.GlobalWorkerOptions) {
      existing.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.js?v=3.11.174";
    }
    return Promise.resolve(existing);
  }
  if (pdfJsLoadPromise) return pdfJsLoadPromise;

  pdfJsLoadPromise = new Promise((resolve, reject) => {
    if (typeof document === "undefined") {
      reject(new Error("Document unavailable"));
      return;
    }
    const script = document.createElement("script");
    script.src = "./vendor/pdfjs/pdf.min.js?v=3.11.174";
    script.async = true;
    script.onload = () => {
      const lib = globalThis.pdfjsLib || globalThis["pdfjs-dist/build/pdf"];
      if (!lib) {
        pdfJsLoadPromise = null;
        reject(new Error("PDF.js failed to expose pdfjsLib"));
        return;
      }
      if (lib.GlobalWorkerOptions) {
        lib.GlobalWorkerOptions.workerSrc = "./vendor/pdfjs/pdf.worker.min.js?v=3.11.174";
      }
      resolve(lib);
    };
    script.onerror = () => {
      pdfJsLoadPromise = null;
      reject(new Error("Failed to load PDF.js runtime"));
    };
    document.head.appendChild(script);
  });

  return pdfJsLoadPromise;
}

function cancelActivePdfRenderTasks() {
  while (pdfViewerState.activeRenderTasks.length > 0) {
    const task = pdfViewerState.activeRenderTasks.pop();
    try {
      task?.cancel?.();
    } catch (_) {}
  }
}

function updatePdfViewerToolbarUI() {
  const prevBtn = document.getElementById("pdf-prev-page");
  const nextBtn = document.getElementById("pdf-next-page");
  const counterEl = document.getElementById("pdf-page-counter");
  const pillEl = document.getElementById("pdf-viewer-page-pill");
  const zoomLabelEl = document.getElementById("pdf-zoom-label");

  const total = pdfViewerState.numPages || 0;
  const cur = total > 0 ? Math.min(Math.max(1, pdfViewerState.currentPage), total) : 0;

  if (prevBtn) prevBtn.disabled = cur <= 1;
  if (nextBtn) nextBtn.disabled = cur >= total || total === 0;
  if (counterEl) counterEl.textContent = total > 0 ? `${cur} / ${total}` : "—";
  if (pillEl) {
    pillEl.textContent =
      total > 0 ? t("pdfPageStatus", { current: cur, total }) : t("pdfLoadingPages");
  }
  if (zoomLabelEl) {
    zoomLabelEl.textContent = `${Math.round(pdfViewerState.zoomFactor * 100)}%`;
  }
}

function showPdfViewerStatusCard(messageHtml) {
  const pagesEl = document.getElementById("pdf-viewer-pages");
  if (!pagesEl) return;
  pagesEl.innerHTML = `<div class="pdf-viewer-status-card">${messageHtml}</div>`;
}

function hidePdfGestureBar() {
  const bar = document.getElementById("pdf-save-gesture-bar");
  if (bar) bar.style.display = "none";
  pdfViewerState.pendingGestureDownload = null;
}

function showPdfGestureBar(payload, fileName) {
  const bar = document.getElementById("pdf-save-gesture-bar");
  const label = document.getElementById("pdf-save-gesture-label");
  if (!bar) return;
  pdfViewerState.pendingGestureDownload = { payload, fileName };
  if (label) {
    label.textContent = t("pdfTapToSavePrompt", { name: fileName });
  }
  bar.style.display = "flex";
}

function closeDownloadReadyModalDom() {
  const modal = document.getElementById("pdf-download-ready-modal");
  if (modal) modal.style.display = "none";
  pdfViewerState.pendingGestureDownload = null;
}

function openDownloadReadyModal(payload, fileName) {
  const modal = document.getElementById("pdf-download-ready-modal");
  const msgEl = document.getElementById("pdf-download-ready-message");
  if (!modal) return;
  pdfViewerState.pendingGestureDownload = { payload, fileName };
  if (msgEl) {
    msgEl.textContent = t("pdfTapToSavePrompt", { name: fileName });
  }
  modal.style.display = "flex";
  if (typeof navHistory !== "undefined") {
    navHistory.pushModal("pdf-download-ready");
  }
}

function closePdfViewerModalDom() {
  pdfViewerState.openSeq += 1;
  pdfViewerState.renderSeq += 1;
  cancelActivePdfRenderTasks();
  hidePdfGestureBar();
  if (pdfViewerState.pdfDoc && typeof pdfViewerState.pdfDoc.destroy === "function") {
    try {
      void pdfViewerState.pdfDoc.destroy();
    } catch (_) {}
  }
  pdfViewerState.pdfDoc = null;
  pdfViewerState.numPages = 0;
  pdfViewerState.currentPage = 1;
  pdfViewerState.zoomFactor = 1;
  pdfViewerState.payload = null;

  const modal = document.getElementById("pdf-viewer-modal");
  const pagesEl = document.getElementById("pdf-viewer-pages");
  if (pagesEl) pagesEl.innerHTML = "";
  if (modal) modal.style.display = "none";
}

function closePdfViewerModal() {
  if (
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "pdf-viewer")
  ) {
    navHistory.dismissModal("pdf-viewer");
    return;
  }
  closePdfViewerModalDom();
}

async function renderPdfViewerPages({ preserveScrollPage = false } = {}) {
  const pdfDoc = pdfViewerState.pdfDoc;
  const viewportEl = document.getElementById("pdf-viewer-viewport");
  const pagesEl = document.getElementById("pdf-viewer-pages");
  if (!pdfDoc || !viewportEl || !pagesEl) return;

  const renderSeq = ++pdfViewerState.renderSeq;
  cancelActivePdfRenderTasks();

  const targetPageToKeep = preserveScrollPage ? pdfViewerState.currentPage : 1;
  const firstPage = await pdfDoc.getPage(1);
  if (renderSeq !== pdfViewerState.renderSeq) return;

  const baseVp = firstPage.getViewport({ scale: 1 });
  const containerWidth =
    viewportEl.clientWidth || (typeof window !== "undefined" ? window.innerWidth - 32 : 328);
  const availableWidth = Math.max(240, containerWidth - 24);
  pdfViewerState.fitScale = availableWidth / baseVp.width;
  const cssScale = Math.max(0.25, pdfViewerState.fitScale * pdfViewerState.zoomFactor);
  const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2.5);

  pagesEl.innerHTML = "";
  const cards = [];

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum++) {
    const page = pageNum === 1 ? firstPage : await pdfDoc.getPage(pageNum);
    if (renderSeq !== pdfViewerState.renderSeq) return;

    const cssViewport = page.getViewport({ scale: cssScale });
    const renderViewport = page.getViewport({ scale: cssScale * dpr });

    const card = document.createElement("div");
    card.className = "pdf-page-card";
    card.setAttribute("data-pdf-page", String(pageNum));
    card.style.width = `${Math.floor(cssViewport.width)}px`;
    card.style.height = `${Math.floor(cssViewport.height)}px`;

    const canvas = document.createElement("canvas");
    canvas.className = "pdf-page-canvas";
    canvas.width = Math.max(1, Math.floor(renderViewport.width));
    canvas.height = Math.max(1, Math.floor(renderViewport.height));
    canvas.style.width = `${Math.floor(cssViewport.width)}px`;
    canvas.style.height = `${Math.floor(cssViewport.height)}px`;

    const badge = document.createElement("span");
    badge.className = "pdf-page-badge";
    badge.textContent = `${pageNum} / ${pdfDoc.numPages}`;

    card.appendChild(canvas);
    card.appendChild(badge);
    pagesEl.appendChild(card);
    cards.push({ pageNum, page, canvas, renderViewport, card });
  }

  if (preserveScrollPage && targetPageToKeep > 1) {
    const targetCard = pagesEl.querySelector(`[data-pdf-page="${targetPageToKeep}"]`);
    targetCard?.scrollIntoView({ behavior: "auto", block: "start" });
  } else {
    viewportEl.scrollTop = 0;
  }

  updatePdfViewerToolbarUI();

  for (const item of cards) {
    if (renderSeq !== pdfViewerState.renderSeq) return;
    const ctx = item.canvas.getContext("2d", { alpha: false });
    if (!ctx) continue;
    const renderTask = item.page.render({
      canvasContext: ctx,
      viewport: item.renderViewport
    });
    pdfViewerState.activeRenderTasks.push(renderTask);
    try {
      await renderTask.promise;
    } catch (renderErr) {
      if (renderErr?.name !== "RenderingCancelledException") {
        console.warn(`[PDF.js] Page ${item.pageNum} render warning:`, renderErr?.message || renderErr);
      }
    }
  }
}

function renderPdfErrorFallback(payload, fileName, errorCode = "") {
  const toolbarEl = document.getElementById("pdf-viewer-toolbar");
  const pillEl = document.getElementById("pdf-viewer-page-pill");
  const pagesEl = document.getElementById("pdf-viewer-pages");
  if (toolbarEl) toolbarEl.style.display = "none";
  if (pillEl) pillEl.textContent = fileName;

  let browserUrl = payload?.downloadUrl || payload?.url || "";
  if (payload?.blob && (!payload.url || !payload.url.startsWith("blob:")) && typeof URL !== "undefined") {
    const blobUrl = URL.createObjectURL(payload.blob);
    payload.url = blobUrl;
    activeBlobUrls.add(blobUrl);
    browserUrl = blobUrl;
  } else if (payload?.url) {
    browserUrl = payload.url;
  }

  if (!browserUrl) {
    showPdfViewerStatusCard(escapeHtml(t("pdfRenderErrorFallback", { code: errorCode || "no-url" })));
    return;
  }

  const noticeText = errorCode && errorCode !== "direct-url"
    ? t("pdfRenderErrorFallback", { code: errorCode })
    : t("pdfFallbackNotice");

  if (pagesEl) {
    pagesEl.innerHTML = `
      <div class="pdf-fallback-frame-wrap">
        <div style="padding: 12px 14px; border-radius: 10px; background: #1e293b; color: #e2e8f0; font-size: 12.5px; line-height: 1.5;">
          <div>${escapeHtml(noticeText)}</div>
          <div style="display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px;">
            <a href="${escapeHtml(browserUrl)}" target="_blank" rel="noopener" class="btn-primary-action" style="text-decoration: none;">${escapeHtml(
              t("pdfOpenBrowserViewerBtn")
            )}</a>
            <a href="${escapeHtml(browserUrl)}" download="${escapeHtml(fileName)}" target="_blank" rel="noopener" id="btn-pdf-fallback-download" class="btn-secondary-action" style="text-decoration: none;">${escapeHtml(
              t("btnDownloadShort")
            )}</a>
          </div>
        </div>
        <iframe src="${escapeHtml(browserUrl)}" class="pdf-fallback-object" title="${escapeHtml(fileName)}"></iframe>
      </div>
    `;
  }

  if (payload?.blob) {
    document.getElementById("btn-pdf-fallback-download")?.addEventListener("click", (e) => {
      e.preventDefault();
      void downloadResolvedPayload(payload, fileName, { blobRegistry: activeBlobUrls });
    });
  }
}

async function loadPdfDocWithTimeoutAndWorkerFallback(pdfjsLib, bytes, timeoutMs = 8000) {
  const baseOptions = {
    data: bytes.slice(),
    cMapUrl: "./vendor/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "./vendor/pdfjs/standard_fonts/",
    isEvalSupported: false
  };

  try {
    const workerTask = pdfjsLib.getDocument(baseOptions);
    return await withTimeout(workerTask.promise, timeoutMs, "PDF_WORKER_TIMEOUT");
  } catch (workerErr) {
    console.warn("[PDF.js] Worker load failed/timed out, retrying with disableWorker=true:", workerErr?.message || workerErr);
    const fallbackTask = pdfjsLib.getDocument({
      ...baseOptions,
      data: bytes.slice(),
      disableWorker: true
    });
    return await withTimeout(fallbackTask.promise, timeoutMs, "PDF_MAIN_THREAD_TIMEOUT");
  }
}

async function openPdfViewerModal({
  fileEntry,
  fileName = "document.pdf",
  title = "",
  historyMode = "push"
} = {}) {
  const modal = document.getElementById("pdf-viewer-modal");
  const titleEl = document.getElementById("pdf-viewer-title");
  const downloadBtn = document.getElementById("pdf-viewer-download-btn");
  const toolbarEl = document.getElementById("pdf-viewer-toolbar");
  if (!modal) return;

  const openSeq = ++pdfViewerState.openSeq;
  pdfViewerState.renderSeq += 1;
  cancelActivePdfRenderTasks();
  hidePdfGestureBar();

  const safeName = normalizeDownloadFileName(
    fileName || fileEntry?.fileName || fileEntry?.name || "document.pdf",
    "document.pdf",
    "application/pdf"
  );
  pdfViewerState.fileName = safeName;
  pdfViewerState.pdfDoc = null;
  pdfViewerState.numPages = 0;
  pdfViewerState.currentPage = 1;
  pdfViewerState.zoomFactor = 1;
  pdfViewerState.payload = null;

  if (titleEl) titleEl.textContent = title || safeName;
  if (downloadBtn) downloadBtn.disabled = true;
  if (toolbarEl) toolbarEl.style.display = "flex";
  updatePdfViewerToolbarUI();
  showPdfViewerStatusCard(escapeHtml(t("pdfLoadingPages")));

  modal.style.display = "flex";
  if (historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("pdf-viewer", { fileEntry, fileName: safeName, title });
  }

  let resolvedPayload = null;
  try {
    resolvedPayload = await withTimeout(
      resolveFilePayload(fileEntry, "application/pdf"),
      7500,
      "STORAGE_FETCH_TIMEOUT"
    );
    if (openSeq !== pdfViewerState.openSeq) return;
    if (!resolvedPayload || (!resolvedPayload.blob && !resolvedPayload.url)) {
      const pillEl = document.getElementById("pdf-viewer-page-pill");
      if (pillEl) pillEl.textContent = safeName;
      showPdfViewerStatusCard(escapeHtml(t("noStoragePdfToView")));
      return;
    }

    pdfViewerState.payload = resolvedPayload;
    if (downloadBtn) downloadBtn.disabled = false;

    const bytes = await withTimeout(
      payloadToUint8Array(resolvedPayload),
      3000,
      "BYTES_READ_TIMEOUT"
    );
    if (openSeq !== pdfViewerState.openSeq) return;

    if (!bytes || bytes.length === 0) {
      // Storage CORS blocked byte download; render direct HTTPS downloadURL in iframe + direct browser/download links
      renderPdfErrorFallback(resolvedPayload, safeName, "direct-url");
      return;
    }

    const pdfjsLib = await withTimeout(ensurePdfJsLoaded(), 8000, "PDFJS_SCRIPT_TIMEOUT");
    if (openSeq !== pdfViewerState.openSeq) return;

    const pdfDoc = await loadPdfDocWithTimeoutAndWorkerFallback(pdfjsLib, bytes, 8000);
    if (openSeq !== pdfViewerState.openSeq) {
      try { void pdfDoc.destroy(); } catch (_) {}
      return;
    }

    pdfViewerState.pdfDoc = pdfDoc;
    pdfViewerState.numPages = pdfDoc.numPages || 1;
    pdfViewerState.currentPage = 1;
    await renderPdfViewerPages();
  } catch (err) {
    if (openSeq !== pdfViewerState.openSeq) return;
    const errCode = err?.code || err?.message || "unknown";
    console.warn("[PDF Viewer] Switching to fallback viewer:", errCode, err);
    if (!resolvedPayload && fileEntry?.storagePath) {
      try {
        const directUrl = await getDownloadURL(storageRef(storage, fileEntry.storagePath));
        if (directUrl) {
          resolvedPayload = { blob: null, bytes: null, url: directUrl, downloadUrl: directUrl, mime: "application/pdf", isCrossOrigin: true };
          pdfViewerState.payload = resolvedPayload;
          if (downloadBtn) downloadBtn.disabled = false;
        }
      } catch (_) {}
    }
    if (resolvedPayload && (resolvedPayload.blob || resolvedPayload.url)) {
      renderPdfErrorFallback(resolvedPayload, safeName, errCode);
    } else {
      const pillEl = document.getElementById("pdf-viewer-page-pill");
      if (pillEl) pillEl.textContent = safeName;
      if (toolbarEl) toolbarEl.style.display = "none";
      showPdfViewerStatusCard(
        escapeHtml(t("filePreviewLoadFailed", { code: errCode }))
      );
      showToast(
        t("syncErrorTitle"),
        t("filePreviewLoadFailed", { code: errCode }),
        "error"
      );
    }
  }
}

async function downloadFileEntry(fileEntry, rawFileName = "document.pdf") {
  const safeName = normalizeDownloadFileName(
    rawFileName || fileEntry?.fileName || fileEntry?.name || "document.pdf",
    "document.pdf",
    "application/pdf"
  );
  try {
    // Check synchronous cache or synchronous Base64 dataUrl BEFORE awaiting so iOS user gesture stays alive!
    let payload = getCachedResolvedPayload(fileEntry, resolvedStorageUrlCache);
    if (!payload && !fileEntry?.storagePath && fileEntry?.dataUrl) {
      payload = createBlobPayloadFromDataUrl(fileEntry.dataUrl, "application/pdf", {
        blobRegistry: activeBlobUrls
      });
    }
    if (!payload) {
      payload = await resolveFilePayload(fileEntry, "application/pdf");
    }
    if (!payload || (!payload.blob && !payload.url)) {
      showToast(t("syncErrorTitle"), t("noStoragePdfToView"), "error");
      return;
    }

    const res = await downloadResolvedPayload(payload, safeName, {
      blobRegistry: activeBlobUrls
    });

    if (res.method === "needs-gesture") {
      const viewerModal = document.getElementById("pdf-viewer-modal");
      if (viewerModal && viewerModal.style.display === "flex") {
        showPdfGestureBar(res.payload, res.fileName);
      } else {
        openDownloadReadyModal(res.payload, res.fileName);
      }
      return;
    }

    if (res.method === "blob-anchor" || res.method === "external-anchor") {
      showToast(t("pdfDownloadStartedTitle"), t("pdfDownloadStartedMsg", { name: safeName }), "info");
    }
  } catch (err) {
    console.error("[Storage] PDF download failed:", err?.code, err?.message, err);
    showToast(
      t("syncErrorTitle"),
      t("filePreviewLoadFailed", { code: err?.code || err?.message || "unknown" }),
      "error"
    );
  }
}

// Wire PDF Viewer Modal & Download Ready Modal controls
["pdf-viewer-back-btn", "pdf-viewer-close-btn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closePdfViewerModal();
  });
});

document.getElementById("pdf-viewer-download-btn")?.addEventListener("click", () => {
  if (!pdfViewerState.payload) return;
  const safeName = pdfViewerState.fileName || "document.pdf";
  void downloadResolvedPayload(pdfViewerState.payload, safeName, {
    blobRegistry: activeBlobUrls
  }).then((res) => {
    if (res?.method === "needs-gesture") {
      showPdfGestureBar(res.payload, res.fileName);
    } else if (res?.method === "blob-anchor" || res?.method === "external-anchor") {
      showToast(t("pdfDownloadStartedTitle"), t("pdfDownloadStartedMsg", { name: safeName }), "info");
    }
  });
});

document.getElementById("pdf-prev-page")?.addEventListener("click", () => {
  if (pdfViewerState.currentPage <= 1) return;
  pdfViewerState.currentPage -= 1;
  const card = document.querySelector(`#pdf-viewer-pages [data-pdf-page="${pdfViewerState.currentPage}"]`);
  card?.scrollIntoView({ behavior: "smooth", block: "start" });
  updatePdfViewerToolbarUI();
});

document.getElementById("pdf-next-page")?.addEventListener("click", () => {
  if (pdfViewerState.currentPage >= pdfViewerState.numPages) return;
  pdfViewerState.currentPage += 1;
  const card = document.querySelector(`#pdf-viewer-pages [data-pdf-page="${pdfViewerState.currentPage}"]`);
  card?.scrollIntoView({ behavior: "smooth", block: "start" });
  updatePdfViewerToolbarUI();
});

document.getElementById("pdf-zoom-in")?.addEventListener("click", () => {
  if (!pdfViewerState.pdfDoc) return;
  pdfViewerState.zoomFactor = Math.min(2.5, Number((pdfViewerState.zoomFactor + 0.25).toFixed(2)));
  void renderPdfViewerPages({ preserveScrollPage: true });
});

document.getElementById("pdf-zoom-out")?.addEventListener("click", () => {
  if (!pdfViewerState.pdfDoc) return;
  pdfViewerState.zoomFactor = Math.max(0.5, Number((pdfViewerState.zoomFactor - 0.25).toFixed(2)));
  void renderPdfViewerPages({ preserveScrollPage: true });
});

document.getElementById("pdf-zoom-fit")?.addEventListener("click", () => {
  if (!pdfViewerState.pdfDoc) return;
  pdfViewerState.zoomFactor = 1;
  void renderPdfViewerPages({ preserveScrollPage: true });
});

document.getElementById("pdf-viewer-viewport")?.addEventListener("scroll", () => {
  const viewportEl = document.getElementById("pdf-viewer-viewport");
  const pagesEl = document.getElementById("pdf-viewer-pages");
  if (!viewportEl || !pagesEl || pdfViewerState.numPages <= 0) return;

  const midLine = viewportEl.scrollTop + viewportEl.clientHeight * 0.35;
  let visiblePage = pdfViewerState.currentPage;
  const cards = pagesEl.querySelectorAll("[data-pdf-page]");
  for (const card of cards) {
    const top = card.offsetTop;
    const bottom = top + card.offsetHeight;
    if (midLine >= top && midLine <= bottom) {
      visiblePage = Number(card.getAttribute("data-pdf-page")) || visiblePage;
      break;
    }
  }
  if (visiblePage !== pdfViewerState.currentPage) {
    pdfViewerState.currentPage = visiblePage;
    updatePdfViewerToolbarUI();
  }
});

document.getElementById("pdf-save-gesture-trigger-btn")?.addEventListener("click", () => {
  const pending = pdfViewerState.pendingGestureDownload;
  if (!pending) return;
  hidePdfGestureBar();
  void downloadResolvedPayload(pending.payload, pending.fileName, {
    blobRegistry: activeBlobUrls
  });
});

document.getElementById("pdf-save-gesture-dismiss-btn")?.addEventListener("click", hidePdfGestureBar);

document.getElementById("btn-pdf-download-ready-trigger")?.addEventListener("click", () => {
  const pending = pdfViewerState.pendingGestureDownload;
  if (!pending) return;
  void downloadResolvedPayload(pending.payload, pending.fileName, {
    blobRegistry: activeBlobUrls
  }).then(() => {
    if (
      typeof navHistory !== "undefined" &&
      navHistory.getState().modals?.some((m) => m.type === "pdf-download-ready")
    ) {
      navHistory.dismissModal("pdf-download-ready");
    } else {
      closeDownloadReadyModalDom();
    }
  });
});

["pdf-download-ready-close", "pdf-download-ready-cancel"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    if (
      typeof navHistory !== "undefined" &&
      navHistory.getState().modals?.some((m) => m.type === "pdf-download-ready")
    ) {
      navHistory.dismissModal("pdf-download-ready");
    } else {
      closeDownloadReadyModalDom();
    }
  });
});

function cleanMentorRefValue(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  const lower = s.toLowerCase();
  if (lower === "none" || lower === "unassigned" || lower === "null" || lower === "undefined" || lower === "--") {
    return "";
  }
  return lower;
}

function getDocMentorRef(docObj) {
  if (!docObj || typeof docObj !== "object") return "";
  return cleanMentorRefValue(docObj.mentorId ?? docObj.mentor_id);
}

// Strict Messaging Permission Matrix Evaluator (Frontend UI + API/Persistence Guard)
// - Student -> Assigned Mentor ONLY (1:1 direct chat; Admin/Office & other users strictly blocked)
// - Mentor  -> Assigned Students + Admin ONLY (unassigned/other students & other mentors blocked)
// - Admin   -> Mentors ONLY (Students strictly blocked; Admin -> Student is Urgent Warnings only)
function isMessengerPairAuthorized(initiatorRole, initiatorId, recipientId, rosterArrayOrMap = null) {
  const role = String(initiatorRole || "").trim().toLowerCase();
  const initKey = role === "admin" ? "admin" : String(initiatorId || "").trim().toLowerCase();
  const targetKey = String(recipientId || "").trim().toLowerCase();

  if (!role || !initKey || !targetKey || initKey === targetKey) {
    return false;
  }

  const rosterByKey = new Map();

  if (Array.isArray(rosterArrayOrMap)) {
    rosterArrayOrMap.forEach((p) => {
      if (p && p._id) {
        rosterByKey.set(String(p._id).toLowerCase(), p);
      }
    });
  } else if (rosterArrayOrMap instanceof Map) {
    rosterArrayOrMap.forEach((p, k) => {
      if (k && p) rosterByKey.set(String(k).toLowerCase(), p);
    });
  } else {
    [...adminRosterStudents, ...adminRosterMentors].forEach((p) => {
      if (p && p._id) {
        rosterByKey.set(String(p._id).toLowerCase(), p);
      }
    });
    scopedRosterCache.forEach((p, k) => {
      if (k && p) rosterByKey.set(String(k).toLowerCase(), p);
    });
  }

  if (role === "student") {
    // Strictly prohibited: Students can NEVER message Admin / International Office
    if (targetKey === "admin") return false;

    const stuDoc = rosterByKey.get(initKey);
    const isActiveSessionStudent = String(currentUserId || "").trim().toLowerCase() === initKey;
    const rawAssignedMentor = stuDoc
      ? getDocMentorRef(stuDoc)
      : isActiveSessionStudent
        ? currentStudentMentorId
        : "";
    const assignedMentorKey = cleanMentorRefValue(rawAssignedMentor).toLowerCase();
    if (!assignedMentorKey || targetKey !== assignedMentorKey) return false;

    const targetDoc = rosterByKey.get(targetKey);
    if (!targetDoc || targetDoc.role === "student") return false;
    return true;
  }

  if (role === "mentor") {
    const initDoc = rosterByKey.get(initKey);
    if (initDoc && initDoc.role === "student") return false;

    // Mentor <-> Admin allowed
    if (targetKey === "admin") return true;

    // Mentor <-> Assigned Student ONLY
    const targetDoc = rosterByKey.get(targetKey);
    if (!targetDoc || targetDoc.role !== "student") return false;
    const stuMentorKey = getDocMentorRef(targetDoc);
    return Boolean(stuMentorKey) && stuMentorKey === initKey;
  }

  if (role === "admin") {
    // Strictly prohibited: Admins NEVER message students via Messenger
    if (targetKey === "admin") return false;
    const targetDoc = rosterByKey.get(targetKey);
    return Boolean(targetDoc && targetDoc.role === "mentor");
  }

  return false;
}

function isChatChannelAuthorizedForCurrentSession(channelId, rosterArrayOrMap = null) {
  if (!currentRole) return false;
  const myKey = String(currentRole === "admin" ? "admin" : currentUserId || "").trim().toLowerCase();
  if (!myKey) return false;

  const parts = String(channelId || "")
    .trim()
    .toLowerCase()
    .split("__")
    .filter(Boolean);
  if (parts.length !== 2 || !parts.includes(myKey)) return false;

  const otherKey = parts[0] === myKey ? parts[1] : parts[0];
  return isMessengerPairAuthorized(currentRole, currentUserId, otherKey, rosterArrayOrMap);
}

function formatSyncErrorMessage(customMessage = "", err = null) {
  if (customMessage) return customMessage;
  const code = String(err?.code || "").trim();
  if (code === "permission-denied") {
    return t("syncErrorPermissionMsg", { code });
  }
  if (code === "failed-precondition") {
    return t("syncErrorIndexMsg", { code });
  }
  if (code) {
    return t("syncErrorWithCode", { code });
  }
  return t("syncErrorMessage");
}

function showSyncErrorToast(retryFn, customMessage = "", err = null) {
  showToast(
    t("syncErrorTitle"),
    formatSyncErrorMessage(customMessage, err),
    "error",
    typeof retryFn === "function" ? { onRetry: retryFn } : {}
  );
}

async function dbGetDoc(colName, docId, options = {}) {
  const key = String(docId);
  if (colName === "chats" && !isChatChannelAuthorizedForCurrentSession(key)) {
    return null;
  }

  try {
    const snap = await getDoc(doc(db, colName, key));
    if (!snap.exists()) {
      return null;
    }
    const cloudData = snap.data() || {};
    if (colName === "roster") {
      scopedRosterCache.set(key.toLowerCase(), { ...cloudData, _id: key.toLowerCase() });
    }
    return cloudData;
  } catch (err) {
    console.error(`[Firestore] dbGetDoc(${colName}/${docId}) failed:`, err?.code, err?.message, err);
    const showedToast = !options?.silent;
    if (showedToast) {
      const retryFn = options?.onRetry || (() => dbGetDoc(colName, docId, options));
      showSyncErrorToast(retryFn, "", err);
    }
    if (options?.rethrow) {
      err._syncToastShown = showedToast;
      throw err;
    }
    return null;
  }
}

async function dbGetAll(colName, options = {}) {
  try {
    const snap = await getDocs(collection(db, colName));
    let results = [];
    snap.forEach((docSnap) => {
      const id = docSnap.id;
      const cloudData = docSnap.data() || {};
      const item = { ...cloudData, _id: id };
      if (colName === "roster") {
        scopedRosterCache.set(String(id).toLowerCase(), item);
      }
      results.push(item);
    });

    if (colName === "chats") {
      results = results.filter((docItem) => isChatChannelAuthorizedForCurrentSession(docItem._id));
    }

    return results;
  } catch (err) {
    console.error(`[Firestore] dbGetAll(${colName}) failed:`, err?.code, err?.message, err);
    const showedToast = !options?.silent;
    if (showedToast) {
      const retryFn = options?.onRetry || (() => dbGetAll(colName, options));
      showSyncErrorToast(retryFn, "", err);
    }
    if (options?.rethrow) {
      err._syncToastShown = showedToast;
      throw err;
    }
    return [];
  }
}

async function dbQuery(colName, ...args) {
  let options = {};
  let constraints = args;
  const lastArg = args.length > 0 ? args[args.length - 1] : null;
  if (
    lastArg &&
    typeof lastArg === "object" &&
    !Array.isArray(lastArg) &&
    !lastArg.type &&
    typeof lastArg._apply !== "function"
  ) {
    options = lastArg;
    constraints = args.slice(0, -1);
  }

  try {
    const q =
      constraints.length > 0
        ? query(collection(db, colName), ...constraints)
        : collection(db, colName);
    const snap = await getDocs(q);
    let results = [];
    snap.forEach((docSnap) => {
      const id = docSnap.id;
      const cloudData = docSnap.data() || {};
      const item = { ...cloudData, _id: id };
      if (colName === "roster") {
        scopedRosterCache.set(String(id).toLowerCase(), item);
      }
      results.push(item);
    });

    if (colName === "chats") {
      await hydrateMissingMentorChatPartners(results);
      results = results.filter((docItem) => isChatChannelAuthorizedForCurrentSession(docItem._id));
    }

    return results;
  } catch (err) {
    console.error(`[Firestore] dbQuery(${colName}) failed:`, err?.code, err?.message, err);
    const showedToast = !options?.silent;
    if (showedToast) {
      const retryFn = options?.onRetry || (() => dbQuery(colName, ...args));
      showSyncErrorToast(retryFn, "", err);
    }
    if (options?.rethrow) {
      err._syncToastShown = showedToast;
      throw err;
    }
    return [];
  }
}

async function loadScopedRosterDocsForCurrentUser(options = {}) {
  if (!currentRole) return [];
  if (currentRole === "admin") {
    return await dbGetAll("roster", options);
  }

  const myId = String(currentUserId || "").trim().toLowerCase();
  if (!myId) return [];

  if (currentRole === "student") {
    const meDoc = await dbGetDoc("roster", myId, options);
    const docs = [];
    if (meDoc) {
      const meWithId = { ...meDoc, _id: myId };
      scopedRosterCache.set(myId, meWithId);
      docs.push(meWithId);
    }
    let mentorId = getDocMentorRef(meDoc);
    if (!mentorId) {
      const chkDoc = await dbGetDoc("checklists", myId, {
        ...options,
        silent: true
      }).catch(() => null);
      mentorId = getDocMentorRef(chkDoc) || cleanMentorRefValue(currentStudentMentorId);
    }
    if (mentorId) {
      const mentorDoc = await dbGetDoc("roster", mentorId, options);
      if (mentorDoc) {
        const mentorWithId = { ...mentorDoc, _id: mentorId };
        scopedRosterCache.set(mentorId, mentorWithId);
        docs.push(mentorWithId);
      }
    }
    return docs;
  }

  if (currentRole === "mentor") {
    const [meDoc, camelChecklists, snakeChecklists] = await Promise.all([
      dbGetDoc("roster", myId, options),
      dbQuery("checklists", where("mentorId", "==", myId), options),
      dbQuery("checklists", where("mentor_id", "==", myId), {
        ...options,
        silent: true
      }).catch(() => [])
    ]);
    const assignedMap = new Map();
    [...camelChecklists, ...snakeChecklists].forEach((c) => {
      const cid = String(c?._id || "").trim().toLowerCase();
      if (cid && !assignedMap.has(cid)) assignedMap.set(cid, c);
    });
    const assignedChecklists = Array.from(assignedMap.values());
    const docs = [];
    if (meDoc) {
      const meWithId = { ...meDoc, _id: myId };
      scopedRosterCache.set(myId, meWithId);
      docs.push(meWithId);
    }
    const studentIds = Array.from(
      new Set(
        assignedChecklists
          .map((c) => String(c?._id || "").trim().toLowerCase())
          .filter(Boolean)
      )
    );
    const studentDocs = await Promise.all(
      studentIds.map(async (stuId) => {
        try {
          const sDoc = await dbGetDoc("roster", stuId, {
            ...options,
            silent: true,
            rethrow: true
          });
          if (!sDoc) return null;
          const sWithId = { ...sDoc, _id: stuId };
          scopedRosterCache.set(stuId, sWithId);
          return sWithId;
        } catch (err) {
          console.warn(
            `[Messenger] Fallback for mentee roster doc (${stuId}):`,
            err?.code,
            err?.message
          );
          const chkFallback = assignedChecklists.find(
            (c) => String(c?._id || "").trim().toLowerCase() === stuId
          );
          if (!chkFallback) return null;
          const fallbackDoc = {
            _id: stuId,
            id: stuId,
            role: "student",
            name: chkFallback.name || stuId,
            mentorId: getDocMentorRef(chkFallback) || myId
          };
          scopedRosterCache.set(stuId, fallbackDoc);
          return fallbackDoc;
        }
      })
    );
    studentDocs.forEach((d) => {
      if (d) docs.push(d);
    });
    return docs;
  }

  return [];
}

async function hydrateMissingMentorChatPartners(chatDocs) {
  if (currentRole !== "mentor" || !Array.isArray(chatDocs) || chatDocs.length === 0) {
    return chatDocs || [];
  }
  const myKey = getMyChatKey();
  const missingKeys = Array.from(
    new Set(
      chatDocs
        .flatMap((docItem) => {
          const fromId = String(docItem._id || "").toLowerCase().split("__").filter(Boolean);
          const fromParts = Array.isArray(docItem.participants)
            ? docItem.participants.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean)
            : [];
          return [...fromId, ...fromParts];
        })
        .filter((k) => k && k !== myKey && k !== "admin" && !scopedRosterCache.has(k))
    )
  );
  if (missingKeys.length > 0) {
    await Promise.all(
      missingKeys.map((stuKey) =>
        dbGetDoc("roster", stuKey, { silent: true })
          .then((d) => {
            if (d) scopedRosterCache.set(stuKey, { ...d, _id: stuKey });
          })
          .catch(() => null)
      )
    );
  }
  return chatDocs;
}

async function loadScopedChatsForCurrentUser(options = {}) {
  const myKey = getMyChatKey();
  if (!myKey || !currentRole) return [];
  if (scopedRosterCache.size === 0) {
    await loadScopedRosterDocsForCurrentUser(options);
  }
  if (currentRole === "student") {
    const stuDoc = scopedRosterCache.get(myKey);
    let mentorId =
      getDocMentorRef(stuDoc) || cleanMentorRefValue(currentStudentMentorId);
    if (!mentorId) {
      const chkDoc = await dbGetDoc("checklists", myKey, {
        ...options,
        silent: true
      }).catch(() => null);
      mentorId = getDocMentorRef(chkDoc);
    }
    if (!mentorId) return [];
    const channelId = getChatChannelId(myKey, mentorId);
    const chatDoc = await dbGetDoc("chats", channelId, options);
    return chatDoc ? [{ ...chatDoc, _id: channelId }] : [];
  }
  return await dbQuery("chats", where("participants", "array-contains", myKey), options);
}

async function dbSetDoc(colName, docId, data, merge = true, options = {}) {
  if (!FILES_ENABLED && (colName === "monthlyReports" || colName === "reportFiles")) {
    throw new Error("File uploads and PDF reports are disabled (FILES_ENABLED = false).");
  }

  const key = String(docId);
  if (colName === "chats") {
    if (!isChatChannelAuthorizedForCurrentSession(key)) {
      throw new Error("403 Forbidden: Messaging channel is not permitted for your role.");
    }
    const chParts = key.toLowerCase().split("__").filter(Boolean);
    if (Array.isArray(data?.messages)) {
      for (const m of data.messages) {
        const sKey = String(m?.senderId || "").trim().toLowerCase();
        const rKey = String(m?.recipientId || "").trim().toLowerCase();
        if ((sKey && !chParts.includes(sKey)) || (rKey && !chParts.includes(rKey))) {
          throw new Error("403 Forbidden: Message participant mismatch in chat channel.");
        }
      }
    }
  }

  try {
    let cloudPayload = data;
    if (!FILES_ENABLED && colName === "checklists" && cloudPayload && typeof cloudPayload === "object") {
      if ("taskDocs" in cloudPayload) {
        const { taskDocs: _omitted, ...rest } = cloudPayload;
        cloudPayload = rest;
      }
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Network is offline.");
    }
    await setDoc(doc(db, colName, key), cloudPayload, { merge });
    if (colName === "roster") {
      const prev = scopedRosterCache.get(key.toLowerCase()) || {};
      const nextRec = merge
        ? { ...prev, ...cloudPayload, _id: key.toLowerCase() }
        : { ...cloudPayload, _id: key.toLowerCase() };
      scopedRosterCache.set(key.toLowerCase(), nextRec);
    }
    return cloudPayload;
  } catch (err) {
    console.error(`[Firestore] dbSetDoc(${colName}/${docId}) failed:`, err?.code, err?.message, err);
    const showedToast = !options?.silent;
    if (showedToast) {
      const retryFn = options?.onRetry || (() => dbSetDoc(colName, docId, data, merge, options));
      showSyncErrorToast(retryFn, "", err);
    }
    err._syncToastShown = showedToast;
    throw err;
  }
}

async function dbDeleteDoc(colName, docId, options = {}) {
  const key = String(docId);
  try {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Network is offline.");
    }
    await deleteDoc(doc(db, colName, key));
    if (colName === "roster") {
      scopedRosterCache.delete(key.toLowerCase());
    }
  } catch (err) {
    console.error(`[Firestore] dbDeleteDoc(${colName}/${docId}) failed:`, err?.code, err?.message, err);
    const showedToast = !options?.silent;
    if (showedToast) {
      const retryFn = options?.onRetry || (() => dbDeleteDoc(colName, docId, options));
      showSyncErrorToast(retryFn, "", err);
    }
    err._syncToastShown = showedToast;
    throw err;
  }
}

// ============================================================
// 3. DOM ELEMENTS & UTILITIES
// ============================================================
const globalLangSelect = document.getElementById("global-lang-select");
const navCenterTabs = document.getElementById("nav-center-tabs");
const navAuthControls = document.getElementById("nav-auth-controls");
const navPortalTag = document.getElementById("nav-portal-tag");
const navUserName = document.getElementById("nav-user-name");
const userAvatarInitials = document.getElementById("user-avatar-initials");

const loginArea = document.getElementById("login-area");
const checklistCard = document.getElementById("checklist-card");
const mentorDashboardCard = document.getElementById("mentor-dashboard-card");
const adminDashboardCard = document.getElementById("admin-dashboard-card");

export function showToast(title, message = "", type = "info", options = {}) {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const { onRetry = null, durationMs = onRetry ? 10000 : 4000 } = options || {};
  const toast = document.createElement("div");
  toast.className = "toast-item";
  const borderColors = {
    success: "#16a34a",
    error: "#dc2626",
    warning: "#d97706",
    info: "#3b50b2"
  };
  toast.style.borderLeftColor = borderColors[type] || borderColors.info;
  toast.innerHTML = `
    <div class="toast-content">
      <h5>${escapeHtml(title)}</h5>
      ${message ? `<p>${escapeHtml(message)}</p>` : ""}
      ${
        typeof onRetry === "function"
          ? `<div class="toast-actions">
               <button type="button" class="toast-retry-btn">${escapeHtml(t("retryBtn"))}</button>
             </div>`
          : ""
      }
    </div>
  `;
  if (typeof onRetry === "function") {
    const retryBtn = toast.querySelector(".toast-retry-btn");
    retryBtn?.addEventListener("click", async () => {
      retryBtn.disabled = true;
      toast.remove();
      try {
        await onRetry();
      } catch (_) {}
    });
  }
  container.appendChild(toast);
  setTimeout(() => {
    if (!toast.isConnected) return;
    toast.style.opacity = "0";
    toast.style.transition = "opacity 0.25s ease";
    setTimeout(() => toast.remove(), 260);
  }, durationMs);
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function getInitials(name) {
  const parts = String(name || "KS").trim().split(/\s+/);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }
  return String(name || "KS").slice(0, 2).toUpperCase();
}

function normalizeMentorIdValue(rawVal) {
  const trimmed = String(rawVal || "").trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  if (
    lower === "unassigned" ||
    lower === "-- unassigned --" ||
    lower === "none" ||
    lower === "null" ||
    lower === "undefined" ||
    lower === "-" ||
    lower === "--" ||
    lower === "n/a"
  ) {
    return "";
  }
  return lower;
}

function getActiveMentorIdSet(mentorsList = adminRosterMentors) {
  return new Set(
    (mentorsList || [])
      .map((m) => String(m?._id || m?.id || "").trim().toLowerCase())
      .filter(Boolean)
  );
}

function isStudentUnassigned(student, activeMentorIdSet = getActiveMentorIdSet()) {
  const cleanId = normalizeMentorIdValue(student?.mentorId);
  if (!cleanId) return true;
  return !activeMentorIdSet.has(cleanId.toLowerCase());
}

// ============================================================
// 3B. DYNAMIC PORTAL CONFIG, 1:1 SESSION COUNTER & DEADLINES
// ============================================================
function buildDefaultArcDeadlineLocal() {
  const d = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T17:00`;
}

async function loadPortalConfig(options = {}) {
  const stored = await dbGetDoc("settings", "portalConfig", options);
  const defaultCycle = computeDefaultReportingCycle();
  const storedReportingMonths = normalizeReportingMonthsList(stored?.reportingMonths);
  const reportingMonths =
    storedReportingMonths.length > 0 ? storedReportingMonths : defaultCycle.reportingMonths;
  const inferredFirst = inferSemesterAndYearFromMonth(reportingMonths[0] || defaultCycle.reportingMonths[0]);
  const reportingSemester =
    stored?.reportingSemester === "spring" || stored?.reportingSemester === "fall"
      ? stored.reportingSemester
      : inferredFirst.semester;
  const reportingAcademicYear =
    Number(stored?.reportingAcademicYear) || inferredFirst.year || defaultCycle.academicYear;

  const storedActiveMonths =
    stored?.activeSemesterMonths && typeof stored.activeSemesterMonths === "object"
      ? stored.activeSemesterMonths
      : {};
  const defaultBlockKey = getSemesterBlockKey(reportingSemester, reportingAcademicYear);
  adminActiveMonthsBySemester = {
    [defaultBlockKey]: reportingMonths,
    ...storedActiveMonths,
    ...adminActiveMonthsBySemester
  };

  portalConfigCache = {
    arcDeadline: stored?.arcDeadline || buildDefaultArcDeadlineLocal(),
    arcCustomMessage:
      typeof stored?.arcCustomMessage === "string" && stored.arcCustomMessage.trim()
        ? stored.arcCustomMessage.trim()
        : DEFAULT_ARC_BANNER_TEMPLATE,
    arcDistributionDate:
      typeof stored?.arcDistributionDate === "string" ? stored.arcDistributionDate.trim() : "",
    officeName:
      typeof stored?.officeName === "string" && stored.officeName.trim()
        ? stored.officeName.trim()
        : DEFAULT_OFFICE_NAME,
    officeAddress:
      typeof stored?.officeAddress === "string" && stored.officeAddress.trim()
        ? stored.officeAddress.trim()
        : DEFAULT_OFFICE_ADDRESS,
    officeHours: typeof stored?.officeHours === "string" ? stored.officeHours.trim() : "",
    reportingMonths,
    reportingSemester,
    reportingAcademicYear,
    activeSemesterMonths: { ...adminActiveMonthsBySemester },
    arcWarning: stored?.arcWarning || { active: false, lastSentAt: "", lastRecipientCount: 0 },
    mentorReportWarnings: stored?.mentorReportWarnings || {},
    updatedAt: typeof stored?.updatedAt === "string" ? stored.updatedAt : ""
  };
  return portalConfigCache;
}

async function savePortalConfig(partialUpdate, options = {}) {
  const base = portalConfigCache || (await loadPortalConfig({ silent: true }));
  const defaultCycle = computeDefaultReportingCycle();
  const nextReportingMonths =
    partialUpdate.reportingMonths !== undefined
      ? normalizeReportingMonthsList(partialUpdate.reportingMonths)
      : normalizeReportingMonthsList(base.reportingMonths);
  const effectiveReportingMonths =
    nextReportingMonths.length > 0 ? nextReportingMonths : defaultCycle.reportingMonths;
  const inferredFirst = inferSemesterAndYearFromMonth(effectiveReportingMonths[0]);

  const next = {
    ...base,
    ...partialUpdate,
    arcCustomMessage:
      partialUpdate.arcCustomMessage !== undefined
        ? String(partialUpdate.arcCustomMessage || "").trim() || DEFAULT_ARC_BANNER_TEMPLATE
        : base.arcCustomMessage || DEFAULT_ARC_BANNER_TEMPLATE,
    arcDistributionDate:
      partialUpdate.arcDistributionDate !== undefined
        ? String(partialUpdate.arcDistributionDate || "").trim()
        : (base.arcDistributionDate || ""),
    officeName:
      partialUpdate.officeName !== undefined
        ? String(partialUpdate.officeName || "").trim() || DEFAULT_OFFICE_NAME
        : (base.officeName || DEFAULT_OFFICE_NAME),
    officeAddress:
      partialUpdate.officeAddress !== undefined
        ? String(partialUpdate.officeAddress || "").trim() || DEFAULT_OFFICE_ADDRESS
        : (base.officeAddress || DEFAULT_OFFICE_ADDRESS),
    officeHours:
      partialUpdate.officeHours !== undefined
        ? String(partialUpdate.officeHours || "").trim()
        : (base.officeHours || ""),
    reportingMonths: effectiveReportingMonths,
    reportingSemester:
      partialUpdate.reportingSemester !== undefined
        ? partialUpdate.reportingSemester
        : base.reportingSemester || inferredFirst.semester,
    reportingAcademicYear:
      partialUpdate.reportingAcademicYear !== undefined
        ? Number(partialUpdate.reportingAcademicYear) || inferredFirst.year
        : Number(base.reportingAcademicYear) || inferredFirst.year,
    activeSemesterMonths:
      partialUpdate.activeSemesterMonths !== undefined
        ? partialUpdate.activeSemesterMonths
        : (base.activeSemesterMonths || {}),
    arcWarning: partialUpdate.arcWarning !== undefined ? partialUpdate.arcWarning : (base.arcWarning || {}),
    mentorReportWarnings:
      partialUpdate.mentorReportWarnings !== undefined
        ? partialUpdate.mentorReportWarnings
        : (base.mentorReportWarnings || {}),
    updatedAt: new Date().toISOString()
  };
  delete next.monthLabels;
  const retryFn = options?.onRetry || (() => savePortalConfig(partialUpdate, options));
  await dbSetDoc("settings", "portalConfig", next, false, { ...options, onRetry: retryFn });
  portalConfigCache = next;
  return next;
}

function formatArcBannerMessage(rawTemplate, daysRemaining, formattedDue) {
  const trimmed = typeof rawTemplate === "string" ? rawTemplate.trim() : "";
  const tpl =
    !trimmed || trimmed === DEFAULT_ARC_BANNER_TEMPLATE
      ? t("defaultStudentArcUrgentText")
      : trimmed;
  return tpl
    .replace(/\{days_left\}/gi, String(daysRemaining))
    .replace(/\{deadline\}/gi, String(formattedDue))
    .replace(/\[X\]/g, String(daysRemaining));
}

function computeArcDeadlineInfo(deadlineStr, customMessageOverride) {
  const raw = String(deadlineStr || portalConfigCache?.arcDeadline || buildDefaultArcDeadlineLocal()).trim();
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    const fallback = buildDefaultArcDeadlineLocal();
    return computeArcDeadlineInfo(fallback, customMessageOverride);
  }

  const diffMs = parsed.getTime() - Date.now();
  const isOverdue = diffMs <= 0;
  const daysRemaining = isOverdue ? 0 : Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));

  const yyyy = parsed.getFullYear();
  const mm = String(parsed.getMonth() + 1).padStart(2, "0");
  const dd = String(parsed.getDate()).padStart(2, "0");
  const hh = String(parsed.getHours()).padStart(2, "0");
  const min = String(parsed.getMinutes()).padStart(2, "0");
  const formattedDue = `${yyyy}-${mm}-${dd} ${hh}:${min}`;
  const inputVal = `${yyyy}-${mm}-${dd}T${hh}:${min}`;

  const activeTemplate =
    customMessageOverride !== undefined
      ? customMessageOverride
      : (portalConfigCache?.arcCustomMessage || DEFAULT_ARC_BANNER_TEMPLATE);

  return {
    inputVal,
    formattedDue,
    daysRemaining,
    isOverdue,
    templateRaw: activeTemplate || DEFAULT_ARC_BANNER_TEMPLATE,
    personalizedMessage: formatArcBannerMessage(activeTemplate, daysRemaining, formattedDue)
  };
}

// Strictly standard calendar name (localized via i18n.js)
function getCalendarMonthName(monthKey) {
  const clean = String(monthKey || "").trim();
  const match = clean.match(/^(\d{4})-(\d{2})$/);
  if (!match) return clean || t("uncategorized");
  return t(`month_${match[2]}`) || clean;
}

function getCalendarMonthShortName(monthKey) {
  const clean = String(monthKey || "").trim();
  const match = clean.match(/^(\d{4})-(\d{2})$/);
  if (!match) return clean || t("uncategorized");
  return t(`monthShort_${match[2]}`) || clean;
}

function formatDefaultMonthGroupLabel(monthKey) {
  const clean = String(monthKey || "").trim();
  if (!clean) return t("uncategorizedReports");
  return t("monthGroupReports", { month: getCalendarMonthName(clean) });
}

// Strictly returns the standard calendar display name with zero custom overrides
function getMonthGroupDisplayName(monthKey) {
  return formatDefaultMonthGroupLabel(monthKey);
}

// Strict 1:1 mapping: Each uploaded session PDF document maps 1:1 to 1 session record
function getReportSessionCount(rep) {
  if (Array.isArray(rep?.files) && rep.files.length > 0) {
    return rep.files.length;
  }
  const n = Number(rep?.sessions || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function getSemesterDefinition(semesterKey = "fall") {
  if (semesterKey === "spring") {
    return {
      key: "spring",
      label: t("springSemesterLabel"),
      rangeLabel: t("springSemesterRange"),
      shortRange: t("springSemesterShortRange"),
      icon: "🌱"
    };
  }
  return {
    key: "fall",
    label: t("fallSemesterLabel"),
    rangeLabel: t("fallSemesterRange"),
    shortRange: t("fallSemesterShortRange"),
    icon: "🍂"
  };
}

// Returns the dedicated 6 calendar months (YYYY-MM) for a selected semester and academic year:
// - Fall Semester ("fall"): September through February (YYYY-09 .. YYYY-12, (YYYY+1)-01, (YYYY+1)-02)
// - Spring Semester ("spring"): March through August (YYYY-03 .. YYYY-08)
function getSemesterMonths(semesterKey = "fall", academicYear = INITIAL_DEFAULT_CYCLE.academicYear) {
  const yr = Number(academicYear) || INITIAL_DEFAULT_CYCLE.academicYear;
  if (semesterKey === "spring") {
    return [`${yr}-03`, `${yr}-04`, `${yr}-05`, `${yr}-06`, `${yr}-07`, `${yr}-08`];
  }
  return [`${yr}-09`, `${yr}-10`, `${yr}-11`, `${yr}-12`, `${yr + 1}-01`, `${yr + 1}-02`];
}

// Infers { semester: 'fall' | 'spring', year: Number } for any YYYY-MM string
function inferSemesterAndYearFromMonth(monthKey) {
  const clean = String(monthKey || "").trim();
  const match = clean.match(/^(\d{4})-(\d{2})$/);
  if (!match) {
    return {
      semester: INITIAL_DEFAULT_CYCLE.semester,
      year: INITIAL_DEFAULT_CYCLE.academicYear
    };
  }
  const yr = Number(match[1]);
  const mo = Number(match[2]);
  if (mo >= 3 && mo <= 8) {
    return { semester: "spring", year: yr };
  }
  if (mo >= 1 && mo <= 2) {
    return { semester: "fall", year: yr - 1 };
  }
  return { semester: "fall", year: yr };
}

function isSameSemesterBlock(monthA, monthB) {
  const a = inferSemesterAndYearFromMonth(monthA);
  const b = inferSemesterAndYearFromMonth(monthB);
  return a.semester === b.semester && a.year === b.year;
}

function getSemesterBlockKey(semesterKey = "fall", academicYear = INITIAL_DEFAULT_CYCLE.academicYear) {
  const sem = semesterKey === "spring" ? "spring" : "fall";
  const yr = Number(academicYear) || INITIAL_DEFAULT_CYCLE.academicYear;
  return `${sem}_${yr}`;
}

// Returns ONLY the months explicitly checked/selected by the Admin for this semester (in calendar order).
function getActiveCheckedMonthsForSemester(
  semesterKey = "fall",
  academicYear = INITIAL_DEFAULT_CYCLE.academicYear,
  reportsSource = adminReportsList
) {
  const allSix = getSemesterMonths(semesterKey, academicYear);
  const blockKey = getSemesterBlockKey(semesterKey, academicYear);

  const explicitList = Array.isArray(adminActiveMonthsBySemester[blockKey])
    ? adminActiveMonthsBySemester[blockKey]
    : Array.isArray(portalConfigCache?.activeSemesterMonths?.[blockKey])
    ? portalConfigCache.activeSemesterMonths[blockKey]
    : null;

  if (explicitList !== null) {
    const selectedSet = new Set(explicitList);
    return allSix.filter((mk) => selectedSet.has(mk));
  }

  const configuredMonths = getConfiguredReportingMonths().filter((mk) => allSix.includes(mk));
  if (configuredMonths.length > 0) {
    return configuredMonths;
  }

  const submittedMonthsSet = new Set(
    (reportsSource || []).map((r) => r?.month).filter(Boolean)
  );
  return allSix.filter((mk) => submittedMonthsSet.has(mk));
}

function setActiveCheckedMonthsForSemester(semesterKey, academicYear, nextCheckedMonths) {
  const allSix = getSemesterMonths(semesterKey, academicYear);
  const blockKey = getSemesterBlockKey(semesterKey, academicYear);
  const wanted = new Set(Array.isArray(nextCheckedMonths) ? nextCheckedMonths : []);
  const orderedSelection = allSix.filter((mk) => wanted.has(mk));

  adminActiveMonthsBySemester = {
    ...(portalConfigCache?.activeSemesterMonths || {}),
    ...adminActiveMonthsBySemester,
    [blockKey]: orderedSelection
  };

  if (adminSelectedReportMonth && !orderedSelection.includes(adminSelectedReportMonth)) {
    adminSelectedReportMonth = null;
  }

  const updatePayload = {
    activeSemesterMonths: { ...adminActiveMonthsBySemester }
  };
  if (orderedSelection.length > 0) {
    updatePayload.reportingMonths = orderedSelection;
    updatePayload.reportingSemester = semesterKey === "spring" ? "spring" : "fall";
    updatePayload.reportingAcademicYear = Number(academicYear) || INITIAL_DEFAULT_CYCLE.academicYear;
    adminDraftReportingMonths = [...orderedSelection];
  }

  // Persist asynchronously without blocking instant UI toggle
  savePortalConfig(updatePayload).catch(() => {});
  return orderedSelection;
}

function getAvailableAcademicYears(reportsSource = []) {
  const curYr = INITIAL_DEFAULT_CYCLE.academicYear;
  const years = new Set([curYr - 1, curYr, curYr + 1]);
  if (portalConfigCache?.reportingAcademicYear) {
    years.add(Number(portalConfigCache.reportingAcademicYear));
  }
  getConfiguredReportingMonths().forEach((mk) => {
    years.add(inferSemesterAndYearFromMonth(mk).year);
  });
  (reportsSource || []).forEach((r) => {
    if (r?.month) {
      years.add(inferSemesterAndYearFromMonth(r.month).year);
    }
  });
  return Array.from(years).sort((a, b) => a - b);
}

// Returns chronological cycle months (from admin-configured settings/portalConfig + any submitted months)
function buildActiveCycleMonths(reportsSource = []) {
  const set = new Set(getConfiguredReportingMonths());
  (reportsSource || []).forEach((r) => {
    if (r?.month) set.add(r.month);
  });
  return Array.from(set).sort((a, b) => String(a).localeCompare(String(b)));
}

// Returns every session PDF ever submitted by a mentor in permanent chronological order
function getMentorAllSessionFiles(mentorId, reportsSource = adminReportsList) {
  const target = String(mentorId || "").toLowerCase();
  const mentorReportsChron = (reportsSource || [])
    .filter((r) => String(r.mentorId || "").toLowerCase() === target)
    .sort((a, b) => {
      const mCmp = String(a.month || "").localeCompare(String(b.month || ""));
      if (mCmp !== 0) return mCmp;
      return String(a.submittedAt || "").localeCompare(String(b.submittedAt || ""));
    });

  const allFiles = [];
  let globalSessionNum = 0;
  const perMonthCounter = {};

  mentorReportsChron.forEach((rep) => {
    const mKey = rep.month || t("uncategorized");
    if (!perMonthCounter[mKey]) perMonthCounter[mKey] = 0;
    const files = Array.isArray(rep.files) ? rep.files : [];
    files.forEach((f, idx) => {
      globalSessionNum += 1;
      perMonthCounter[mKey] += 1;
      allFiles.push({
        fileId: f.fileId || `legacy_${rep._id}_s${idx + 1}`,
        name: f.name || f.fileName || `Session_${perMonthCounter[mKey]}.pdf`,
        fileName: f.fileName || f.name || `Session_${perMonthCounter[mKey]}.pdf`,
        type: f.type || f.contentType || "application/pdf",
        contentType: f.contentType || f.type || "application/pdf",
        size: f.size || 0,
        storagePath: f.storagePath || "",
        dataUrl: f.dataUrl || "",
        uploadedAt: f.uploadedAt || rep.submittedAt || "",
        reportId: rep._id,
        month: mKey,
        monthSessionNumber: perMonthCounter[mKey],
        cycleSessionNumber: globalSessionNum
      });
    });
  });

  return allFiles;
}

// Aggregates all submissions & files for a single (mentorId, monthKey) without ever overwriting
function getMentorMonthAggregatedData(mentorId, monthKey, reportsSource = adminReportsList) {
  const target = String(mentorId || "").toLowerCase();
  const matchingReports = (reportsSource || [])
    .filter((r) => String(r.mentorId || "").toLowerCase() === target && r.month === monthKey)
    .sort((a, b) => String(a.submittedAt || "").localeCompare(String(b.submittedAt || "")));

  const allMentorFiles = getMentorAllSessionFiles(mentorId, reportsSource);
  const monthFiles = allMentorFiles.filter((f) => f.month === monthKey);

  const sessionCount = matchingReports.reduce((sum, r) => sum + getReportSessionCount(r), 0);
  const filesCount = monthFiles.length || sessionCount;
  const allReviewed = matchingReports.length > 0 && matchingReports.every((r) => r.status === "reviewed");
  const latestSubmissionAt =
    matchingReports.length > 0 ? matchingReports[matchingReports.length - 1].submittedAt || "" : "";

  const combinedTitles = matchingReports.map((r) => r.title).filter(Boolean);
  const combinedNotes = matchingReports
    .map((r) => (r.notes ? `[${(r.submittedAt || "").slice(0, 16).replace("T", " ")}] ${r.notes}` : ""))
    .filter(Boolean);
  const combinedConcerns = matchingReports.map((r) => r.concerns).filter(Boolean);
  const latestRemarks =
    [...matchingReports].reverse().find((r) => r.adminRemarks)?.adminRemarks || "";

  return {
    mentorId,
    monthKey,
    reports: matchingReports,
    files: monthFiles, // Chronological: index 0 = Session 1, index 1 = Session 2
    filesCount,
    sessionCount,
    status: matchingReports.length === 0 ? "empty" : allReviewed ? "reviewed" : "pending",
    latestSubmissionAt,
    titlesText: combinedTitles.join(" · "),
    notesText: combinedNotes.join("\n\n"),
    concernsText: combinedConcerns.join("\n\n"),
    adminRemarks: latestRemarks
  };
}

// ============================================================
// 4. LANGUAGE & NAVIGATION SYSTEM
// ============================================================
function applyTranslations() {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = getLang();
  }
  document.title = t("pageTitle");

  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const translated = t(key);
    if (translated && translated !== key) {
      if (translated.includes("\n")) {
        el.innerHTML = translated.split("\n").map(escapeHtml).join("<br />");
      } else {
        el.textContent = translated;
      }
    }
  });

  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
    const key = el.getAttribute("data-i18n-placeholder");
    const translated = t(key);
    if (translated && translated !== key) {
      el.setAttribute("placeholder", translated);
    }
  });

  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    const key = el.getAttribute("data-i18n-title");
    const translated = t(key);
    if (translated && translated !== key) {
      el.setAttribute("title", translated);
    }
  });

  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
    const key = el.getAttribute("data-i18n-aria-label");
    const translated = t(key);
    if (translated && translated !== key) {
      el.setAttribute("aria-label", translated);
    }
  });

  document.querySelectorAll(".task-title[data-task-id]").forEach((el) => {
    const taskId = el.getAttribute("data-task-id");
    el.textContent = getTaskLabel(taskId);
  });

  document.querySelectorAll(".auth-password-toggle").forEach((btn) => {
    const inputId = btn.getAttribute("data-target");
    const inputEl = inputId ? document.getElementById(inputId) : null;
    btn.textContent = inputEl && inputEl.type === "text" ? t("hidePassword") : t("showPassword");
  });

  const forgotTextEl = document.getElementById("forgot-password-contact-text");
  if (forgotTextEl) {
    forgotTextEl.textContent = t("officeContactInfo");
  }

  if (typeof syncImportRosterCardUI === "function") {
    syncImportRosterCardUI();
  }

  if (currentRole) {
    renderTopbarForRole(currentRole);
  }
}

const mobileLangSelect = document.getElementById("mobile-lang-select");

if (globalLangSelect) {
  globalLangSelect.value = getLang();
  globalLangSelect.addEventListener("change", (e) => {
    setLang(e.target.value);
  });
}
if (mobileLangSelect) {
  mobileLangSelect.value = getLang();
  mobileLangSelect.addEventListener("change", (e) => {
    setLang(e.target.value);
  });
}
onLangChange(() => {
  if (globalLangSelect) globalLangSelect.value = getLang();
  if (mobileLangSelect) mobileLangSelect.value = getLang();
  applyTranslations();
  if (currentRole === "admin") {
    renderAdminAll();
    if (lastCsvImportSummary) {
      renderCsvImportSummaryBanner(lastCsvImportSummary);
    }
  }
  if (currentRole === "mentor") {
    loadMentorDashboard(currentUserId, currentUserName);
    const reportModal = document.getElementById("monthly-report-modal");
    if (reportModal && reportModal.style.display === "flex") {
      refreshMentorReportModalState();
    }
  }
  if (currentRole === "student") {
    loadStudentDashboard(currentUserId, currentUserName);
  }
  if (currentRole) {
    syncUserLanguageSetting(getLang());
    renderUrgentAlertsBellDropdown();
    syncMessengerRoleChromeAndComposer(Boolean(activeChatRecipientId));
    const chatModal = document.getElementById("chat-modal");
    if (chatModal && chatModal.style.display === "flex") {
      renderMessengerThreadsList();
      renderChatMessages();
    }
  }
});

const ROLE_SECTION_SCROLL_TARGETS = {
  student: {
    overview: "checklist-card",
    checklist: "checklist"
  },
  mentor: {
    overview: "mentor-dashboard-card",
    mentees: "mentee-list"
  },
  admin: {
    overview: "stat-grid",
    people: "admin-people-card",
    "arc-followup": "admin-arc-followup-box",
    reports: "admin-reports-box",
    settings: "admin-settings-box"
  }
};

function syncActiveSectionTabHighlight(sectionKey) {
  const key = sectionKey || "overview";
  if (navCenterTabs) {
    navCenterTabs.querySelectorAll("[data-section-key]").forEach((btn) => {
      const btnKey = btn.getAttribute("data-section-key");
      if (btnKey === "settings") {
        btn.classList.toggle("active", Boolean(isAdminSettingsOpen && key === "settings"));
      } else {
        btn.classList.toggle("active", btnKey === key);
      }
    });
  }
  const mobileLinksEl = document.getElementById("mobile-nav-links");
  if (mobileLinksEl) {
    mobileLinksEl.querySelectorAll("[data-section-key]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-section-key") === key);
    });
  }
}

function scrollToPortalSection(sectionKey) {
  const roleMap = ROLE_SECTION_SCROLL_TARGETS[currentRole] || {};
  const targetId = roleMap[sectionKey];
  if (!targetId) return;
  const targetEl = document.getElementById(targetId);
  if (targetEl) {
    targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
  }
}

function navigateToPortalSection(sectionKey, { scroll = true, historyMode = "push" } = {}) {
  const targetKey = sectionKey || "overview";
  if (currentRole === "admin") {
    if (targetKey === "settings") {
      if (
        historyMode === "push" &&
        isAdminSettingsOpen &&
        navHistory.getState().section === "settings"
      ) {
        navHistory.dismissSection("settings");
        return;
      }
      isAdminSettingsOpen = true;
      syncAdminSettingsVisibility(false);
    } else if (isAdminSettingsOpen) {
      isAdminSettingsOpen = false;
      syncAdminSettingsVisibility(false);
    }
  }

  if (historyMode === "push") {
    navHistory.pushSection(targetKey, {
      reportMonth: targetKey === "reports" ? adminSelectedReportMonth || null : null
    });
  } else if (historyMode === "replace") {
    navHistory.replace((state) => ({
      ...state,
      section: targetKey,
      reportMonth: targetKey === "reports" ? adminSelectedReportMonth || null : null
    }));
  }

  syncActiveSectionTabHighlight(targetKey);
  if (scroll) {
    scrollToPortalSection(targetKey);
  }
}

function applyHistoryState(next, prev, { source = "popstate" } = {}) {
  if (!next) return;

  // Priority 1: Reconcile open modals against next.modals stack
  const openModalTypes = new Set((next.modals || []).map((m) => m.type));
  const modalClosers = {
    "pdf-viewer": () => closePdfViewerModalDom(),
    "pdf-download-ready": () => closeDownloadReadyModalDom(),
    "report-detail": () => closeReportDetailModal({ syncHistory: false }),
    "monthly-report": () => closeMentorReportModal({ syncHistory: false }),
    "doc-modal": () => closeDocModal({ syncHistory: false }),
    "change-password": () => closeChangePasswordModal(false, { syncHistory: false }),
    "forgot-password": () => closeForgotPasswordModal({ syncHistory: false }),
    "add-person": () => closeAddPersonModal({ syncHistory: false }),
    "csv-feedback": () => closeCsvImportFeedbackModal({ syncHistory: false }),
    "group-mute": () => closeGroupMuteModal({ syncHistory: false }),
    "group-members": () => closeGroupMembersModal({ syncHistory: false }),
    "arc-warning-confirm": () => closeArcWarningConfirmModal({ syncHistory: false }),
    "arc-guide": () => closeArcGuideModal({ syncHistory: false })
  };

  Object.entries(modalClosers).forEach(([modalType, closeFn]) => {
    if (!openModalTypes.has(modalType)) {
      closeFn();
    }
  });

  // Support Forward navigation re-opening a modal cleanly if closed in DOM
  if (source === "popstate" && Array.isArray(next.modals) && next.modals.length > 0) {
    for (const entry of next.modals) {
      if (entry.type === "report-detail" && entry.meta?.mentorId && entry.meta?.monthKey) {
        const m = document.getElementById("report-detail-modal");
        if (m && m.style.display !== "flex") {
          void openMentorMonthSubmissionModal(entry.meta.mentorId, entry.meta.monthKey, {
            historyMode: "none"
          });
        }
      } else if (entry.type === "pdf-viewer" && entry.meta?.fileEntry) {
        const m = document.getElementById("pdf-viewer-modal");
        if (m && m.style.display !== "flex") {
          void openPdfViewerModal({
            ...entry.meta,
            historyMode: "none"
          });
        }
      } else if (entry.type === "doc-modal" && entry.meta) {
        const m = document.getElementById("doc-modal");
        if (m && m.style.display !== "flex") {
          void openDocumentModal({ ...entry.meta, historyMode: "none" });
        }
      } else if (entry.type === "monthly-report") {
        const m = document.getElementById("monthly-report-modal");
        if (m && m.style.display !== "flex") {
          void openMentorReportModal({ historyMode: "none" });
        }
      } else if (entry.type === "change-password") {
        const m = document.getElementById("change-password-modal");
        if (m && m.style.display !== "flex") {
          openChangePasswordModal({ forced: false, historyMode: "none" });
        }
      } else if (entry.type === "arc-guide") {
        const m = document.getElementById("arc-guide-modal");
        if (m && m.style.display !== "flex") {
          openArcGuideModal({ historyMode: "none" });
        }
      } else if (entry.type === "forgot-password") {
        const m = document.getElementById("forgot-password-modal");
        if (m && m.style.display !== "flex") {
          openForgotPasswordModal({ historyMode: "none" });
        }
      } else if (entry.type === "add-person") {
        const m = document.getElementById("add-person-modal");
        if (m && m.style.display !== "flex") m.style.display = "flex";
      }
    }
  }

  // Priority 2: Reconcile Messenger drawer & mobile active thread view
  const chatModal = document.getElementById("chat-modal");
  const drawerCard = document.getElementById("messenger-drawer");
  if (!next.chatOpen) {
    if (chatModal && chatModal.style.display === "flex") {
      closeMessengerDrawerDom();
    }
  } else if (next.chatOpen && !next.chatThreadOpen) {
    if (chatModal && chatModal.style.display !== "flex") {
      void openMessengerDrawer(null, null, "", { historyMode: "none" });
    } else {
      if (drawerCard) drawerCard.classList.remove("mobile-thread-open");
      void renderMessengerThreadsList();
    }
  } else if (next.chatOpen && next.chatThreadOpen && next.chatRecipientId) {
    const isModalClosed = !chatModal || chatModal.style.display !== "flex";
    const isThreadClosed = !drawerCard || !drawerCard.classList.contains("mobile-thread-open");
    if (isModalClosed || isThreadClosed || activeChatRecipientId !== next.chatRecipientId) {
      void openMessengerDrawer(
        next.chatRecipientId,
        next.chatRecipientName || next.chatRecipientId,
        next.chatRoleLabel || "",
        { historyMode: "none" }
      );
    }
  }

  // Mobile slide-over navigation drawer
  if (next.drawerOpen) {
    openMobileNavDrawerDom();
  } else {
    closeMobileNavDrawerDom();
  }

  // Priority 3: Reconcile dashboard section & admin report month drilldown
  if (currentRole === "admin") {
    const shouldShowSettings = next.section === "settings";
    if (isAdminSettingsOpen !== shouldShowSettings) {
      isAdminSettingsOpen = shouldShowSettings;
      syncAdminSettingsVisibility(false);
    }
    const targetMonth = next.section === "reports" ? next.reportMonth || null : null;
    if ((adminSelectedReportMonth || null) !== targetMonth) {
      adminSelectedReportMonth = targetMonth;
      renderAdminMonthlyReports();
    }
  }

  syncActiveSectionTabHighlight(next.section);

  if (
    source === "popstate" &&
    (!next.modals || next.modals.length === 0) &&
    !next.chatOpen &&
    !next.drawerOpen &&
    (prev?.section !== next.section || (prev?.reportMonth || null) !== (next.reportMonth || null))
  ) {
    scrollToPortalSection(next.section);
  }
}

const navHistory = createHistoryController({
  onRestoreState: applyHistoryState,
  isNavigationBlocked: () => Boolean(isPasswordChangeForced),
  onBlockedPopState: () => {
    const modal = document.getElementById("change-password-modal");
    if (modal) modal.style.display = "flex";
  }
});

if (typeof window !== "undefined") {
  window.addEventListener("popstate", (event) => {
    navHistory.handlePopState(event.state);
  });
}

function openMobileNavDrawerDom() {
  const drawer = document.getElementById("mobile-nav-drawer");
  const backdrop = document.getElementById("mobile-nav-backdrop");
  const toggleBtn = document.getElementById("mobile-nav-toggle-btn");
  if (backdrop) backdrop.style.display = "block";
  if (drawer) drawer.style.display = "flex";
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", "true");
}

function closeMobileNavDrawerDom() {
  const drawer = document.getElementById("mobile-nav-drawer");
  const backdrop = document.getElementById("mobile-nav-backdrop");
  const toggleBtn = document.getElementById("mobile-nav-toggle-btn");
  if (backdrop) backdrop.style.display = "none";
  if (drawer) drawer.style.display = "none";
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", "false");
}

function openMobileNavDrawer() {
  openMobileNavDrawerDom();
  navHistory.push({ drawerOpen: true });
}

function closeMobileNavDrawer() {
  if (navHistory.getState().drawerOpen) {
    navHistory.dismissDrawer();
  } else {
    closeMobileNavDrawerDom();
  }
}

document.getElementById("mobile-nav-toggle-btn")?.addEventListener("click", () => {
  const drawer = document.getElementById("mobile-nav-drawer");
  if (drawer && drawer.style.display === "flex") closeMobileNavDrawer();
  else openMobileNavDrawer();
});
document.getElementById("mobile-nav-close-btn")?.addEventListener("click", closeMobileNavDrawer);
document.getElementById("mobile-nav-backdrop")?.addEventListener("click", closeMobileNavDrawer);

function renderTopbarForRole(role) {
  if (!navCenterTabs || !navAuthControls) return;
  const mobileLinksEl = document.getElementById("mobile-nav-links");
  const mobileUserNameEl = document.getElementById("mobile-nav-user-name");
  const mobileAvatarEl = document.getElementById("mobile-user-avatar-initials");
  const mobileRoleTagEl = document.getElementById("mobile-nav-role-tag");
  const floatingFab = document.getElementById("floating-messenger-fab");

  if (!role) {
    document.body.classList.remove("is-authenticated");
    navCenterTabs.style.display = "none";
    navAuthControls.style.display = "none";
    if (floatingFab) floatingFab.style.display = "none";
    closeMobileNavDrawerDom();
    if (navPortalTag) navPortalTag.textContent = t("heroBadge");
    return;
  }

  document.body.classList.add("is-authenticated");
  navCenterTabs.style.display = "flex";
  navAuthControls.style.display = "flex";
  if (floatingFab) floatingFab.style.display = "inline-flex";

  const displayUser = currentUserName || (role === "admin" ? t("defaultAdminLabel") : t("defaultUserLabel"));
  if (mobileUserNameEl) mobileUserNameEl.textContent = displayUser;
  if (mobileAvatarEl) mobileAvatarEl.textContent = getInitials(displayUser);

  const iconHome = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 9.5L12 3l9 6.5V20a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1V9.5z"/></svg>`;
  const iconCheck = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M9 12l2 2 4-4"/></svg>`;
  const iconUsers = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`;
  const iconMsg = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`;
  const iconDoc = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>`;
  const iconGear = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0 4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`;

  let mobileItems = [];

  if (role === "student") {
    const tagText = t("brandPortalTagStudent");
    if (navPortalTag) navPortalTag.textContent = tagText;
    if (mobileRoleTagEl) mobileRoleTagEl.textContent = tagText;
    navCenterTabs.innerHTML = `
      <button type="button" class="nav-tab-btn active" data-section-key="overview" data-scroll-target="checklist-card">${iconHome}<span>${escapeHtml(t("navOverview"))}</span></button>
      <button type="button" class="nav-tab-btn" data-section-key="checklist" data-scroll-target="checklist">${iconCheck}<span>${escapeHtml(t("navChecklist"))}</span></button>
      <button type="button" class="nav-tab-btn" id="nav-student-chat-btn">${iconMsg}<span>${escapeHtml(t("navMessages"))}</span></button>
    `;
    document.getElementById("nav-student-chat-btn")?.addEventListener("click", () => {
      openMessengerDrawer();
    });
    mobileItems = [
      { label: t("navOverview"), icon: iconHome, sectionKey: "overview", scrollTarget: "checklist-card", active: true },
      { label: t("navChecklist"), icon: iconCheck, sectionKey: "checklist", scrollTarget: "checklist" },
      { label: t("navMessages"), icon: iconMsg, action: () => openMessengerDrawer() }
    ];
  } else if (role === "mentor") {
    const tagText = t("brandPortalTagMentor");
    if (navPortalTag) navPortalTag.textContent = tagText;
    if (mobileRoleTagEl) mobileRoleTagEl.textContent = tagText;
    navCenterTabs.innerHTML = `
      <button type="button" class="nav-tab-btn active" data-section-key="overview" data-scroll-target="mentor-dashboard-card">${iconHome}<span>${escapeHtml(t("navOverview"))}</span></button>
      <button type="button" class="nav-tab-btn" data-section-key="mentees" data-scroll-target="mentee-list">${iconUsers}<span>${escapeHtml(t("navMentees"))}</span></button>
      <button type="button" class="nav-tab-btn" id="nav-mentor-msg-btn">${iconMsg}<span>${escapeHtml(t("navMessages"))}</span></button>
      ${FILES_ENABLED ? `<button type="button" class="nav-tab-btn" id="nav-mentor-report-btn">${iconDoc}<span>${escapeHtml(t("navReports"))}</span></button>` : ""}
    `;
    document.getElementById("nav-mentor-msg-btn")?.addEventListener("click", () => {
      openMessengerDrawer();
    });
    document.getElementById("nav-mentor-report-btn")?.addEventListener("click", () => {
      openMentorReportModal();
    });
    mobileItems = [
      { label: t("navOverview"), icon: iconHome, sectionKey: "overview", scrollTarget: "mentor-dashboard-card", active: true },
      { label: t("navMentees"), icon: iconUsers, sectionKey: "mentees", scrollTarget: "mentee-list" },
      { label: t("navMessages"), icon: iconMsg, action: () => openMessengerDrawer() },
      ...(FILES_ENABLED
        ? [{ label: t("navReports"), icon: iconDoc, action: () => openMentorReportModal() }]
        : [])
    ];
  } else if (role === "admin") {
    const tagText = t("brandPortalTagAdmin");
    if (navPortalTag) navPortalTag.textContent = tagText;
    if (mobileRoleTagEl) mobileRoleTagEl.textContent = tagText;
    navCenterTabs.innerHTML = `
      <button type="button" class="nav-tab-btn active" data-section-key="overview" data-scroll-target="stat-grid">${iconHome}<span>${escapeHtml(t("navOverview"))}</span></button>
      <button type="button" class="nav-tab-btn" data-section-key="people" data-scroll-target="admin-people-card">${iconUsers}<span>${escapeHtml(t("navPeople"))}</span></button>
      <button type="button" class="nav-tab-btn" data-section-key="arc-followup" data-scroll-target="admin-arc-followup-box">${iconDoc}<span>${escapeHtml(t("adminPendingArcReceiptTitle"))}</span></button>
      ${FILES_ENABLED ? `<button type="button" class="nav-tab-btn" data-section-key="reports" data-scroll-target="admin-reports-box">${iconDoc}<span>${escapeHtml(t("navReports"))}</span></button>` : ""}
      <button type="button" class="nav-tab-btn" data-section-key="settings" data-toggle-settings="true" data-scroll-target="admin-settings-box">${iconGear}<span>${escapeHtml(t("navSettings"))}</span></button>
    `;
    mobileItems = [
      { label: t("navOverview"), icon: iconHome, sectionKey: "overview", scrollTarget: "stat-grid", active: true },
      { label: t("navPeople"), icon: iconUsers, sectionKey: "people", scrollTarget: "admin-people-card" },
      { label: t("adminPendingArcReceiptTitle"), icon: iconDoc, sectionKey: "arc-followup", scrollTarget: "admin-arc-followup-box" },
      ...(FILES_ENABLED ? [{ label: t("navReports"), icon: iconDoc, sectionKey: "reports", scrollTarget: "admin-reports-box" }] : []),
      {
        label: t("navSettings"),
        icon: iconGear,
        sectionKey: "settings",
        scrollTarget: "admin-settings-box"
      },
      { label: t("navMessenger"), icon: iconMsg, action: () => openMessengerDrawer() }
    ];
  }

  navCenterTabs.querySelectorAll("[data-section-key]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sectionKey = btn.getAttribute("data-section-key");
      navigateToPortalSection(sectionKey, { scroll: true, historyMode: "push" });
    });
  });

  if (mobileLinksEl) {
    mobileLinksEl.innerHTML = mobileItems
      .map(
        (item, idx) => `
          <button type="button" class="mobile-drawer-nav-item ${item.active ? "active" : ""}" ${item.sectionKey ? `data-section-key="${escapeHtml(item.sectionKey)}"` : ""} data-mobile-nav-idx="${idx}">
            <span class="nav-item-left">${item.icon}<span>${escapeHtml(item.label)}</span></span>
            <span style="color: #94a3b8;">›</span>
          </button>
        `
      )
      .join("");

    mobileLinksEl.querySelectorAll("[data-mobile-nav-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-mobile-nav-idx"));
        const cfg = mobileItems[idx];
        closeMobileNavDrawerDom();
        if (!cfg) return;
        if (cfg.sectionKey) {
          navigateToPortalSection(cfg.sectionKey, { scroll: true, historyMode: "push" });
        } else if (typeof cfg.action === "function") {
          cfg.action();
        }
      });
    });
  }
}

function showSection(section) {
  syncFilesEnabledVisibilityUI();
  if (loginArea) loginArea.style.display = section === "login" ? "grid" : "none";
  if (checklistCard) checklistCard.style.display = section === "student" ? "block" : "none";
  if (mentorDashboardCard) mentorDashboardCard.style.display = section === "mentor" ? "block" : "none";
  if (adminDashboardCard) adminDashboardCard.style.display = section === "admin" ? "block" : "none";

  // Strictly suppress Student ARC urgent banner when not in Student role
  if (section !== "student") {
    const stuArcBanner = document.getElementById("student-arc-urgent-banner");
    if (stuArcBanner) stuArcBanner.style.display = "none";
  }

  // Strictly suppress Mentor Report warning banner when not in Mentor role
  if (section !== "mentor") {
    const mentorWarnBanner = document.getElementById("mentor-report-warning-banner");
    if (mentorWarnBanner) mentorWarnBanner.style.display = "none";
  }

  // Suppress password reminder banner on login or admin view
  if (section === "login" || section === "admin") {
    const pwBanner = document.getElementById("password-reminder-banner");
    if (pwBanner) pwBanner.style.display = "none";
  }

  const notifDropdown = document.getElementById("nav-notifications-dropdown");
  if (notifDropdown) notifDropdown.style.display = "none";
  closeMobileNavDrawerDom();

  const nextRole = section === "login" ? null : section;
  if (section !== "admin" || currentRole !== nextRole) {
    isAdminSettingsOpen = false;
    isPendingArcReceiptExpanded = false;
    pendingArcReceiptDeptFilter = "all";
  }
  syncAdminSettingsVisibility(false);
  syncPendingArcReceiptAccordionUI();

  if (section === "login" || currentRole !== nextRole) {
    activeChatRecipientId = null;
    activeChatRecipientName = "";
    cachedMessengerThreads = [];
    stopMessengerSubscriptions();
  }

  if (section === "login") {
    const chatOverlay = document.getElementById("chat-modal");
    if (chatOverlay) chatOverlay.style.display = "none";
    const urgentModal = document.getElementById("urgent-system-alert-modal");
    if (urgentModal) urgentModal.style.display = "none";
    if (typeof closeChangePasswordModal === "function") {
      closeChangePasswordModal(true, { syncHistory: false });
    } else {
      const cpModal = document.getElementById("change-password-modal");
      if (cpModal) cpModal.style.display = "none";
    }
    if (typeof closePdfViewerModalDom === "function") closePdfViewerModalDom();
    if (typeof closeDownloadReadyModalDom === "function") closeDownloadReadyModalDom();
  }

  currentRole = nextRole;
  renderTopbarForRole(currentRole);
  navHistory.setRoot(section, section === "login" ? "login" : "overview");
  syncPushPermissionBannerUI();
  if (currentRole === "admin") {
    syncAdminSettingsVisibility(false);
    syncPendingArcReceiptAccordionUI();
  }
  if (currentRole === "admin") {
    setTimeout(() => {
      refreshBellNotifications(false);
    }, 60);
  }
}

async function checkAndRenderPasswordReminderBanner(personId) {
  const bannerEl = document.getElementById("password-reminder-banner");

  if (!personId || (currentRole !== "student" && currentRole !== "mentor")) {
    if (bannerEl) bannerEl.style.display = "none";
    return;
  }

  try {
    const snap = await getDoc(doc(db, "userSettings", String(personId).toLowerCase()));
    const data = snap.exists() ? snap.data() || {} : {};
    const passwordChanged = data.passwordChanged === true;
    if (bannerEl) {
      bannerEl.style.display =
        passwordChanged || passwordBannerDismissedThisSession ? "none" : "flex";
    }
  } catch (_) {
    if (bannerEl) {
      bannerEl.style.display = passwordBannerDismissedThisSession ? "none" : "flex";
    }
  }
}

// ============================================================
// 5. AUTHENTICATION & ROLE TABS (LOGIN SCREEN)
// ============================================================
document.querySelectorAll(".auth-role-tab").forEach((tabBtn) => {
  tabBtn.addEventListener("click", () => {
    document.querySelectorAll(".auth-role-tab").forEach((b) => b.classList.remove("active"));
    tabBtn.classList.add("active");

    const targetRole = tabBtn.getAttribute("data-tab");
    ["student", "mentor", "admin"].forEach((r) => {
      const formEl = document.getElementById(`tab-${r}`);
      if (formEl) formEl.style.display = r === targetRole ? "block" : "none";
    });
  });
});

document.querySelectorAll(".auth-password-toggle").forEach((btn) => {
  btn.addEventListener("click", () => {
    const inputId = btn.getAttribute("data-target");
    const inputEl = document.getElementById(inputId);
    if (!inputEl) return;
    if (inputEl.type === "password") {
      inputEl.type = "text";
      btn.textContent = t("hidePassword");
    } else {
      inputEl.type = "password";
      btn.textContent = t("showPassword");
    }
  });
});

// Help / Forgot Password Links (Never reveals password formula; shows translated office contact info)
function openForgotPasswordModal({ historyMode = "push" } = {}) {
  const modal = document.getElementById("forgot-password-modal");
  const textEl = document.getElementById("forgot-password-contact-text");
  if (textEl) textEl.textContent = t("officeContactInfo");
  if (modal) modal.style.display = "flex";
  if (historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("forgot-password");
  }
}

function closeForgotPasswordModal({ syncHistory = true } = {}) {
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "forgot-password")
  ) {
    navHistory.dismissModal("forgot-password");
    return;
  }
  const modal = document.getElementById("forgot-password-modal");
  if (modal) modal.style.display = "none";
}

["btn-open-login-help", "link-student-forgot", "link-mentor-forgot"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", (e) => {
    e.preventDefault();
    openForgotPasswordModal();
  });
});

["forgot-password-modal-close", "forgot-password-modal-ok"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeForgotPasswordModal();
  });
});

// Password Reminder Banner & Change Password Modal
document.getElementById("btn-banner-dismiss-password")?.addEventListener("click", () => {
  passwordBannerDismissedThisSession = true;
  const bannerEl = document.getElementById("password-reminder-banner");
  if (bannerEl) bannerEl.style.display = "none";
});

let isUpdatingPassword = false;
let isPasswordChangeForced = false;

function resetChangePasswordModalFields() {
  const formEl = document.getElementById("change-password-form");
  const errEl = document.getElementById("cp-error");
  if (formEl) formEl.reset();
  if (errEl) errEl.textContent = "";
  document.querySelectorAll("#change-password-modal .auth-password-toggle").forEach((toggleBtn) => {
    const targetId = toggleBtn.getAttribute("data-target");
    const inputEl = document.getElementById(targetId);
    if (inputEl) inputEl.type = "password";
    toggleBtn.textContent = t("showPassword");
  });
}

function openChangePasswordModal({ forced = false, historyMode = "push" } = {}) {
  resetChangePasswordModalFields();
  isPasswordChangeForced = Boolean(forced);
  const modal = document.getElementById("change-password-modal");
  const closeBtn = document.getElementById("change-password-modal-close");
  const cancelBtn = document.getElementById("change-password-cancel-btn");
  const forcedNotice = document.getElementById("cp-forced-notice");

  if (closeBtn) closeBtn.style.display = isPasswordChangeForced ? "none" : "";
  if (cancelBtn) cancelBtn.style.display = isPasswordChangeForced ? "none" : "";
  if (forcedNotice) forcedNotice.style.display = isPasswordChangeForced ? "block" : "none";

  if (modal) {
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.style.display = "flex";
  }
  if (!isPasswordChangeForced && historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("change-password");
  }
  document.getElementById("cp-current-password")?.focus();
}

function closeChangePasswordModal(forceIgnoreBlocking = false, { syncHistory = true } = {}) {
  if (isPasswordChangeForced && !forceIgnoreBlocking) return;
  isPasswordChangeForced = false;
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "change-password")
  ) {
    navHistory.dismissModal("change-password");
    return;
  }
  const modal = document.getElementById("change-password-modal");
  const closeBtn = document.getElementById("change-password-modal-close");
  const cancelBtn = document.getElementById("change-password-cancel-btn");
  const forcedNotice = document.getElementById("cp-forced-notice");
  if (closeBtn) closeBtn.style.display = "";
  if (cancelBtn) cancelBtn.style.display = "";
  if (forcedNotice) forcedNotice.style.display = "none";
  if (modal) modal.style.display = "none";
}

document.querySelectorAll(".change-password-trigger-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    closeMobileNavDrawerDom();
    openChangePasswordModal({ forced: isPasswordChangeForced });
  });
});

["change-password-modal-close", "change-password-cancel-btn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeChangePasswordModal(false);
  });
});

document.getElementById("change-password-modal")?.addEventListener("click", (e) => {
  if (e.target?.id === "change-password-modal") {
    closeChangePasswordModal(false);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && isPasswordChangeForced) {
    e.preventDefault();
  }
});

document.getElementById("change-password-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (isUpdatingPassword) return;

  const currentPw = (document.getElementById("cp-current-password")?.value || "").trim();
  const newPw = (document.getElementById("cp-new-password")?.value || "").trim();
  const confirmPw = (document.getElementById("cp-confirm-password")?.value || "").trim();
  const errEl = document.getElementById("cp-error");
  const submitBtn = document.getElementById("cp-submit-btn");
  if (errEl) errEl.textContent = "";

  if (!currentPw || !newPw || !confirmPw) {
    if (errEl) errEl.textContent = t("errFillAllPasswordFields");
    return;
  }
  if (newPw.length < 10) {
    if (errEl) errEl.textContent = t("errPasswordMinLength");
    return;
  }
  if (currentUserId && newPw.toLowerCase() === String(currentUserId).toLowerCase()) {
    if (errEl) errEl.textContent = t("errPasswordSameAsId");
    return;
  }
  if (newPw !== confirmPw) {
    if (errEl) errEl.textContent = t("errPasswordMismatch");
    return;
  }

  const user = auth.currentUser;
  if (!user || !user.email) {
    if (errEl) errEl.textContent = t("errMustSignInToChangePw");
    return;
  }

  isUpdatingPassword = true;
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = t("updatingPasswordBtn");
  }

  try {
    const credential = EmailAuthProvider.credential(user.email, currentPw);
    await reauthenticateWithCredential(user, credential);
    await updatePassword(user, newPw);

    const settingsDocId =
      currentRole === "admin"
        ? user.uid
        : currentUserId
        ? String(currentUserId).toLowerCase()
        : "";
    if (settingsDocId) {
      try {
        await dbSetDoc(
          "userSettings",
          settingsDocId,
          {
            mustChangePassword: false,
            passwordChanged: true,
            updatedAt: new Date().toISOString()
          },
          true
        );
      } catch (settingsErr) {
        console.warn("[Change Password] userSettings sync skipped:", settingsErr?.code || settingsErr);
      }
    }

    const bannerEl = document.getElementById("password-reminder-banner");
    if (bannerEl) bannerEl.style.display = "none";
    closeChangePasswordModal(true);
    resetChangePasswordModalFields();
    showToast(t("toastPasswordUpdatedTitle"), t("toastPasswordUpdatedMsg"), "success");
  } catch (err) {
    const code = err?.code || "";
    if (errEl) {
      if (code === "auth/wrong-password" || code === "auth/invalid-credential") {
        errEl.textContent = t("errCurrentPasswordIncorrect");
      } else if (code === "auth/weak-password") {
        errEl.textContent = t("errWeakPasswordAuth");
      } else if (code === "auth/too-many-requests") {
        errEl.textContent = t("errTooManyRequests");
      } else if (code === "auth/network-request-failed") {
        errEl.textContent = t("errNetworkPasswordUpdate");
      } else {
        errEl.textContent = t("errCouldNotUpdatePassword");
      }
    }
  } finally {
    isUpdatingPassword = false;
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = t("updatePasswordBtn");
    }
  }
});

// Remembered IDs (Strictly ID only)
try {
  const savedStudentId = localStorage.getItem("ksu_saved_student_id");
  if (savedStudentId && document.getElementById("student-id")) {
    document.getElementById("student-id").value = savedStudentId;
    if (document.getElementById("student-save-id")) document.getElementById("student-save-id").checked = true;
  }
  const savedMentorId = localStorage.getItem("ksu_saved_mentor_id");
  if (savedMentorId && document.getElementById("mentor-id")) {
    document.getElementById("mentor-id").value = savedMentorId;
    if (document.getElementById("mentor-save-id")) document.getElementById("mentor-save-id").checked = true;
  }
} catch (e) {}

// Map Auth & Firestore errors consistently across ID and Admin login flows
function mapLoginErrorMessage(err, fallbackKey = "errAdminSignInFailed") {
  const code = err?.code || "";
  if (
    code === "auth/invalid-credential" ||
    code === "auth/wrong-password" ||
    code === "auth/user-not-found"
  ) {
    return t(fallbackKey === "errIncorrectIdOrPassword" ? "errIncorrectIdOrPassword" : "errIncorrectEmailOrPassword");
  }
  if (code === "auth/too-many-requests") {
    return t("errTooManyRequests");
  }
  if (code === "permission-denied" || code === "firestore/permission-denied") {
    return t("errFirestorePermissionDenied");
  }
  if (code === "unavailable" || code === "firestore/unavailable") {
    return t("errNetworkUnavailable");
  }
  return t(fallbackKey);
}

// Student & Mentor Login Handler
async function handleIdLogin(role) {
  const idInput = document.getElementById(`${role}-id`);
  const pwInput = document.getElementById(`${role}-password`);
  const errEl = document.getElementById(`${role}-error`);
  const saveCb = document.getElementById(`${role}-save-id`);

  if (errEl) errEl.textContent = "";
  const personId = (idInput?.value || "").trim().toLowerCase();
  const password = (pwInput?.value || "").trim();

  if (!personId || !password) {
    if (errEl) errEl.textContent = t("errEnterIdAndPassword");
    return;
  }

  try {
    if (saveCb?.checked) {
      localStorage.setItem(`ksu_saved_${role}_id`, personId);
    } else {
      localStorage.removeItem(`ksu_saved_${role}_id`);
    }
  } catch (e) {}

  const email = `${personId}@ksu.local`;
  isLoginInProgress = true;

  try {
    try {
      await signInWithEmailAndPassword(auth, email, password);
    } catch (signInErr) {
      const code = signInErr?.code || "";
      if (code === "auth/too-many-requests") {
        if (errEl) errEl.textContent = t("errTooManyRequests");
      } else if (code === "auth/network-request-failed") {
        if (errEl) errEl.textContent = t("errNetworkUnavailable");
      } else {
        if (errEl) errEl.textContent = t("errIncorrectIdOrPassword");
      }
      return;
    }

    // Immediately verify roster/{personId} and role match in Firestore
    let rosterEntry = null;
    let rosterLookupErr = null;
    try {
      const rosterSnap = await getDoc(doc(db, "roster", personId));
      if (rosterSnap.exists()) {
        rosterEntry = rosterSnap.data();
      }
    } catch (err) {
      console.error("[Portal Login] roster lookup failed:", err?.code, err?.message, err);
      rosterLookupErr = err;
      rosterEntry = null;
    }

    if (rosterLookupErr || !rosterEntry || rosterEntry.role !== role) {
      try {
        await signOut(auth);
      } catch (_) {}
      if (errEl) {
        errEl.textContent = rosterLookupErr
          ? mapLoginErrorMessage(rosterLookupErr, "errIncorrectIdOrPassword")
          : t("errIncorrectIdOrPassword");
      }
      return;
    }

    const displayName = rosterEntry.name || personId;
    currentUserId = personId;
    currentUserName = displayName;

    if (navUserName) navUserName.textContent = displayName;
    if (userAvatarInitials) userAvatarInitials.textContent = getInitials(displayName);
    if (pwInput) pwInput.value = "";

    if (role === "student") {
      showSection("student");
      await Promise.all([
        loadStudentDashboard(personId, displayName),
        checkAndRenderPasswordReminderBanner(personId)
      ]);
    } else {
      showSection("mentor");
      await Promise.all([
        loadMentorDashboard(personId, displayName),
        checkAndRenderPasswordReminderBanner(personId)
      ]);
    }
    await startMessengerThreadsSubscription();
    syncSessionNotificationsAndLang();
  } finally {
    isLoginInProgress = false;
  }
}

document.getElementById("student-login-btn")?.addEventListener("click", (e) => {
  e.preventDefault();
  handleIdLogin("student");
});

document.getElementById("mentor-login-btn")?.addEventListener("click", (e) => {
  e.preventDefault();
  handleIdLogin("mentor");
});

// Admin Login
document.getElementById("admin-login-btn")?.addEventListener("click", async (e) => {
  e.preventDefault();
  const email = (document.getElementById("admin-email")?.value || "").trim();
  const password = (document.getElementById("admin-password")?.value || "").trim();
  const errEl = document.getElementById("admin-error");
  if (errEl) errEl.textContent = "";

  if (!email || !password) {
    if (errEl) errEl.textContent = t("errEnterAdminEmailAndPassword");
    return;
  }

  isLoginInProgress = true;
  try {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    const uid = cred.user.uid;

    const adminSnap = await getDoc(doc(db, "admins", uid));
    if (!adminSnap.exists()) {
      await signOut(auth);
      if (errEl) errEl.textContent = t("errNotAuthorizedAdmin");
      return;
    }

    const adminData = adminSnap.data() || {};
    const adminName = adminData.name || email.split("@")[0] || t("defaultAdminLabel");
    currentUserId = uid;
    currentUserName = adminName;

    if (navUserName) navUserName.textContent = adminName;
    if (userAvatarInitials) userAvatarInitials.textContent = getInitials(adminName);
    const pwEl = document.getElementById("admin-password");
    if (pwEl) pwEl.value = "";

    showSection("admin");
    await loadAdminDashboard();
    await startMessengerThreadsSubscription();
    syncSessionNotificationsAndLang();
    showToast(t("toastWelcomeBackTitle"), t("toastAdminSignedInMsg"), "success");
  } catch (err) {
    console.error("[Admin Login] sign-in failed:", err?.code, err?.message, err);
    if (!currentRole) {
      try {
        await signOut(auth);
      } catch (_) {}
    }
    if (errEl) {
      errEl.textContent = mapLoginErrorMessage(err, "errAdminSignInFailed");
    }
  } finally {
    isLoginInProgress = false;
  }
});

function syncSessionNotificationsAndLang() {
  void Promise.allSettled([syncUserLanguageSetting(), requestUrgentPushPermission(false)]);
}

function clearAllCachedUserData() {
  isAdminSettingsOpen = false;
  syncAdminSettingsVisibility(false);
  isPendingArcReceiptExpanded = false;
  pendingArcReceiptDeptFilter = "all";
  syncPendingArcReceiptAccordionUI();
  mobileAlertsBannerDismissed = false;
  currentRole = null;
  syncPushPermissionBannerUI();
  currentUserId = null;
  currentUserName = "";
  currentStudentMentorId = null;
  passwordBannerDismissedThisSession = false;
  if (typeof closeChangePasswordModal === "function") closeChangePasswordModal(true, { syncHistory: false });
  if (typeof closeCredentialsResultModal === "function") closeCredentialsResultModal({ syncHistory: false });
  if (typeof closePdfViewerModalDom === "function") closePdfViewerModalDom();
  if (typeof closeDownloadReadyModalDom === "function") closeDownloadReadyModalDom();
  scopedRosterCache.clear();
  acknowledgedUrgentIdsInMemory.clear();
  pushedUrgentIdsInMemory.clear();
  adminRosterStudents = [];
  adminRosterMentors = [];
  adminChecklistsMap = {};
  adminReportsList = [];
  adminAnnouncementsList = [];
  selectedRosterIds.clear();
  cachedMessengerThreads = [];
  activeChatRecipientId = null;
  activeChatRecipientName = "";
  stopMessengerSubscriptions();
  if (fcmOnMessageUnsubscribe) {
    try {
      fcmOnMessageUnsubscribe();
    } catch (_) {}
    fcmOnMessageUnsubscribe = null;
  }
  activeBlobUrls.forEach((url) => {
    try {
      URL.revokeObjectURL(url);
    } catch (_) {}
  });
  activeBlobUrls.clear();
  resolvedStorageUrlCache.clear();
  lastSyncedConfigUpdatedAt = null;
  const pwBanner = document.getElementById("password-reminder-banner");
  if (pwBanner) pwBanner.style.display = "none";
  const stuPrompt = document.getElementById("student-arc-pickup-prompt");
  if (stuPrompt) {
    stuPrompt.style.display = "none";
    stuPrompt.innerHTML = "";
  }
  const menteeListEl = document.getElementById("mentee-list");
  if (menteeListEl) menteeListEl.innerHTML = "";
  const adminFollowupTbody = document.getElementById("admin-arc-not-received-tbody");
  if (adminFollowupTbody) adminFollowupTbody.innerHTML = "";
  const rosterListEl = document.getElementById("roster-students-list");
  if (rosterListEl) rosterListEl.innerHTML = "";
  ["student-password", "mentor-password", "admin-password"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = "";
  });
}

// Logout Button
document.querySelectorAll(".logout-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    clearAllCachedUserData();
    try {
      await signOut(auth);
    } catch (_) {}
    showSection("login");
  });
});

// Restore Session on Load (Strictly derived from Firestore roster/{personId} or admins/{uid})
onAuthStateChanged(auth, async (user) => {
  if (isLoginInProgress) return;

  if (!user || !user.email) {
    clearAllCachedUserData();
    showSection("login");
    return;
  }

  const emailLower = user.email.toLowerCase();
  if (emailLower.endsWith("@ksu.local")) {
    const personId = emailLower.split("@")[0];
    try {
      const rosterSnap = await getDoc(doc(db, "roster", personId));
      const rosterEntry = rosterSnap.exists() ? rosterSnap.data() : null;
      if (!rosterEntry || (rosterEntry.role !== "student" && rosterEntry.role !== "mentor")) {
        clearAllCachedUserData();
        await signOut(auth);
        showSection("login");
        return;
      }

      const role = rosterEntry.role;
      const displayName = rosterEntry.name || personId;
      currentUserId = personId;
      currentUserName = displayName;
      if (navUserName) navUserName.textContent = displayName;
      if (userAvatarInitials) userAvatarInitials.textContent = getInitials(displayName);

      showSection(role);
      if (role === "student") {
        await Promise.all([
          loadStudentDashboard(personId, displayName),
          checkAndRenderPasswordReminderBanner(personId)
        ]);
      } else {
        await Promise.all([
          loadMentorDashboard(personId, displayName),
          checkAndRenderPasswordReminderBanner(personId)
        ]);
      }
      await startMessengerThreadsSubscription();
      syncSessionNotificationsAndLang();
      return;
    } catch (err) {
      console.error("[Auth Restore] KSU session restore failed:", err?.code, err?.message, err);
      clearAllCachedUserData();
      try {
        await signOut(auth);
      } catch (__) {}
      showSection("login");
      return;
    }
  } else {
    try {
      const adminSnap = await getDoc(doc(db, "admins", user.uid));
      if (!adminSnap.exists()) {
        clearAllCachedUserData();
        await signOut(auth);
        showSection("login");
        return;
      }

      const adminData = adminSnap.data() || {};
      const adminName = adminData.name || user.email.split("@")[0] || t("defaultAdminLabel");
      currentUserId = user.uid;
      currentUserName = adminName;
      if (navUserName) navUserName.textContent = adminName;
      if (userAvatarInitials) userAvatarInitials.textContent = getInitials(adminName);

      showSection("admin");
      await loadAdminDashboard();
      await startMessengerThreadsSubscription();
      syncSessionNotificationsAndLang();
      return;
    } catch (err) {
      console.error("[Auth Restore] Admin session restore failed:", err?.code, err?.message, err);
      clearAllCachedUserData();
      try {
        await signOut(auth);
      } catch (__) {}
      showSection("login");
      return;
    }
  }
});

// ============================================================
// 6. STUDENT PORTAL LOGIC (SCREENSHOTS 2 & 3)
// ============================================================
async function loadStudentDashboard(studentId, studentName) {
  syncFilesEnabledVisibilityUI();
  const welcomeEl = document.getElementById("student-welcome-heading");
  if (welcomeEl) welcomeEl.textContent = t("welcomeUser", { name: studentName });

  const [rosterData, checklistDoc, portalConfig] = await Promise.all([
    dbGetDoc("roster", studentId),
    dbGetDoc("checklists", studentId),
    loadPortalConfig()
  ]);

  const safeRoster = rosterData || {};
  const studentMentorId = getDocMentorRef(checklistDoc) || getDocMentorRef(safeRoster);
  let checklistExists = Boolean(checklistDoc);
  const checklistData = checklistDoc || {
    name: studentName,
    role: "student",
    mentorId: studentMentorId,
    tasks: {},
    taskDocs: {},
    arcStatus: null,
    arcReportedAt: null,
    arc_received: false,
    arcReceivedAt: null
  };

  const tasks = { ...(checklistData.tasks || {}) };
  const taskDocs = checklistData.taskDocs || {};
  let currentArcReceived = Boolean(checklistData.arc_received === true);
  let currentArcReceivedAt = checklistData.arcReceivedAt || null;
  let currentArcStatus = currentArcReceived
    ? "received"
    : checklistData.arcStatus === "received" || checklistData.arcStatus === "not_received"
    ? checklistData.arcStatus
    : null;
  let currentArcReportedAt = checklistData.arcReportedAt || null;
  if (currentArcReceived) {
    tasks.arc = true;
  }

  // Strictly writes only allowlisted keys on student update: ['tasks', 'arcStatus', 'arcReportedAt', 'arc_received', 'arcReceivedAt', 'updatedAt']
  const persistStudentChecklistUpdate = async (
    nextTasks,
    nextArcStatus,
    nextArcReportedAt,
    nextArcReceived,
    nextArcReceivedAt,
    onRetry
  ) => {
    const nowIso = new Date().toISOString();
    const payload = checklistExists
      ? {
          tasks: nextTasks,
          arcStatus: nextArcStatus,
          arcReportedAt: nextArcReportedAt,
          arc_received: Boolean(nextArcReceived),
          arcReceivedAt: nextArcReceived ? nextArcReceivedAt || nowIso : null,
          updatedAt: nowIso
        }
      : {
          name: studentName,
          role: "student",
          mentorId: studentMentorId,
          tasks: nextTasks,
          arcStatus: nextArcStatus,
          arcReportedAt: nextArcReportedAt,
          arc_received: Boolean(nextArcReceived),
          arcReceivedAt: nextArcReceived ? nextArcReceivedAt || nowIso : null,
          createdAt: nowIso,
          updatedAt: nowIso
        };
    await dbSetDoc("checklists", studentId, payload, true, { onRetry });
    checklistExists = true;
  };

  const syncArcCheckboxRowDOM = () => {
    const arcRow = document.querySelector('#checklist .task-item-row[data-id="arc"]');
    if (!arcRow) return;
    const arcCb = arcRow.querySelector(".task-cb");
    const isArcDone = Boolean(tasks.arc);
    if (arcCb) arcCb.checked = isArcDone;
    arcRow.classList.toggle("completed", isArcDone);
  };

  const syncArcReceiptUI = () => {
    const receiptBox = document.getElementById("student-arc-receipt-box");
    const receiptCb = document.getElementById("student-arc-received-cb");
    const receiptMeta = document.getElementById("student-arc-received-meta");
    if (receiptCb) receiptCb.checked = currentArcReceived;
    if (receiptBox) receiptBox.classList.toggle("is-received", currentArcReceived);
    if (receiptMeta) {
      receiptMeta.className = `arc-receipt-status-pill ${currentArcReceived ? "received" : "pending"}`;
      if (currentArcReceived) {
        const shortDate = currentArcReceivedAt ? String(currentArcReceivedAt).slice(0, 10) : "";
        receiptMeta.textContent = shortDate
          ? t("arcReceiptStatusConfirmedOn", { date: shortDate })
          : t("arcReceiptStatusReceived");
      } else {
        receiptMeta.textContent = t("arcReceiptStatusNotReceived");
      }
    }
  };

  syncArcReceiptUI();
  const arcReceiptCbEl = document.getElementById("student-arc-received-cb");
  if (arcReceiptCbEl) {
    arcReceiptCbEl.onchange = async () => {
      const desiredReceived = arcReceiptCbEl.checked;
      const prevReceived = currentArcReceived;
      const prevReceivedAt = currentArcReceivedAt;
      arcReceiptCbEl.checked = prevReceived;

      const performReceiptToggle = async () => {
        const nowIso = new Date().toISOString();
        const nextReceivedAt = desiredReceived ? nowIso : null;
        const nextArcStatus = desiredReceived ? "received" : null;
        const nextArcReportedAt = desiredReceived ? nowIso : null;
        const nextTasks = desiredReceived ? { ...tasks, arc: true } : { ...tasks };
        try {
          await persistStudentChecklistUpdate(
            nextTasks,
            nextArcStatus,
            nextArcReportedAt,
            desiredReceived,
            nextReceivedAt,
            performReceiptToggle
          );
          if (desiredReceived) tasks.arc = true;
          currentArcReceived = desiredReceived;
          currentArcReceivedAt = nextReceivedAt;
          currentArcStatus = nextArcStatus;
          currentArcReportedAt = nextArcReportedAt;
          syncArcReceiptUI();
          syncArcCheckboxRowDOM();
          updateStudentProgressUI(tasks);
          renderStudentArcDeadlineAndBanner(
            tasks,
            taskDocs,
            portalConfigCache || portalConfig,
            currentArcReceived
          );
          renderStudentArcPickupPrompt();
          filterStudentTasks();
          showToast(
            desiredReceived ? t("toastArcReceivedSavedTitle") : t("toastArcReceiptClearedTitle"),
            desiredReceived ? t("toastArcReceivedSavedMsg") : t("toastArcReceiptClearedMsg"),
            desiredReceived ? "success" : "info"
          );
        } catch (_) {
          arcReceiptCbEl.checked = prevReceived;
          currentArcReceived = prevReceived;
          currentArcReceivedAt = prevReceivedAt;
          syncArcReceiptUI();
        }
      };

      await performReceiptToggle();
    };
  }

  const renderStudentArcPickupPrompt = () => {
    const promptBox = document.getElementById("student-arc-pickup-prompt");
    if (!promptBox) return;

    const activeConfig = portalConfigCache || portalConfig;
    const distDatePassed = hasArcDistributionDatePassed(activeConfig?.arcDistributionDate);

    // Hidden if arcDistributionDate is not set, has not passed, or student already received ARC card
    if (!distDatePassed || currentArcReceived || currentArcStatus === "received") {
      promptBox.style.display = "none";
      promptBox.innerHTML = "";
      return;
    }

    const officeName =
      typeof activeConfig?.officeName === "string" && activeConfig.officeName.trim()
        ? activeConfig.officeName.trim()
        : DEFAULT_OFFICE_NAME;
    const officeAddress =
      typeof activeConfig?.officeAddress === "string" && activeConfig.officeAddress.trim()
        ? activeConfig.officeAddress.trim()
        : DEFAULT_OFFICE_ADDRESS;
    const officeHours =
      typeof activeConfig?.officeHours === "string" ? activeConfig.officeHours.trim() : "";

    const visitNoticeText = officeHours
      ? t("arcVisitOfficeNoticeWithHours", {
          officeName,
          officeAddress,
          officeHours
        })
      : t("arcVisitOfficeNotice", {
          officeName,
          officeAddress
        });

    promptBox.style.display = "block";
    promptBox.innerHTML = `
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 10px; padding: 10px 12px;">
        <div style="font-size: 12.5px; font-weight: 700; color: #0f172a; margin-bottom: 8px;">
          ${escapeHtml(t("arcPromptQuestion"))}
        </div>
        <div style="display: flex; flex-wrap: wrap; gap: 8px;">
          <button type="button" class="btn-primary-action" id="btn-student-arc-got-it" style="padding: 6px 12px; font-size: 12px;">
            ${escapeHtml(t("btnArcGotMyArc"))}
          </button>
          <button type="button" class="btn-table-action" id="btn-student-arc-not-received" style="padding: 6px 12px; font-size: 12px;">
            ${escapeHtml(t("btnArcNotReceivedYet"))}
          </button>
        </div>
        ${
          currentArcStatus === "not_received"
            ? `
              <div id="student-arc-office-visit-notice" style="margin-top: 10px; padding: 10px 12px; background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; font-size: 12.5px; color: #92400e;">
                <p style="margin: 0 0 8px; font-weight: 600;">${escapeHtml(visitNoticeText)}</p>
                <button type="button" class="btn-primary-action" id="btn-student-arc-got-it-now" style="padding: 5px 12px; font-size: 12px;">
                  ${escapeHtml(t("btnArcGotItNow"))}
                </button>
              </div>
            `
            : ""
        }
      </div>
    `;

    const handleMarkArcReceived = async () => {
      const nowIso = new Date().toISOString();
      const nextTasks = { ...tasks, arc: true };
      try {
        await persistStudentChecklistUpdate(
          nextTasks,
          "received",
          nowIso,
          true,
          nowIso,
          handleMarkArcReceived
        );
        tasks.arc = true;
        currentArcReceived = true;
        currentArcReceivedAt = nowIso;
        currentArcStatus = "received";
        currentArcReportedAt = nowIso;
        syncArcReceiptUI();
        syncArcCheckboxRowDOM();
        updateStudentProgressUI(tasks);
        renderStudentArcDeadlineAndBanner(
          tasks,
          taskDocs,
          portalConfigCache || portalConfig,
          currentArcReceived
        );
        renderStudentArcPickupPrompt();
        filterStudentTasks();
      } catch (_) {}
    };

    const handleMarkArcNotReceived = async () => {
      const nowIso = new Date().toISOString();
      const nextTasks = { ...tasks };
      try {
        await persistStudentChecklistUpdate(
          nextTasks,
          "not_received",
          nowIso,
          false,
          null,
          handleMarkArcNotReceived
        );
        currentArcReceived = false;
        currentArcReceivedAt = null;
        currentArcStatus = "not_received";
        currentArcReportedAt = nowIso;
        syncArcReceiptUI();
        syncArcCheckboxRowDOM();
        updateStudentProgressUI(tasks);
        renderStudentArcDeadlineAndBanner(
          tasks,
          taskDocs,
          portalConfigCache || portalConfig,
          currentArcReceived
        );
        renderStudentArcPickupPrompt();
        filterStudentTasks();
      } catch (_) {}
    };

    document.getElementById("btn-student-arc-got-it")?.addEventListener("click", handleMarkArcReceived);
    document.getElementById("btn-student-arc-got-it-now")?.addEventListener("click", handleMarkArcReceived);
    document.getElementById("btn-student-arc-not-received")?.addEventListener("click", handleMarkArcNotReceived);
  };

  // Update Each Task Row
  let completedCount = 0;
  CORE_TASKS.forEach((taskId) => {
    const row = document.querySelector(`#checklist .task-item-row[data-id="${taskId}"]`);
    if (!row) return;

    const cb = row.querySelector(".task-cb");
    const docBtn = row.querySelector(".doc-btn");
    const statusBadge = row.querySelector(".doc-status-badge");

    const isDone = Boolean(tasks[taskId]);
    if (isDone) completedCount++;

    if (cb) {
      cb.checked = isDone;
      cb.onchange = async () => {
        const desiredChecked = cb.checked;
        const prevChecked = Boolean(tasks[taskId]);
        cb.checked = prevChecked;
        row.classList.toggle("completed", prevChecked);

        const performTaskToggle = async () => {
          const nextTasks = { ...tasks, [taskId]: desiredChecked };
          try {
            await persistStudentChecklistUpdate(
              nextTasks,
              currentArcStatus,
              currentArcReportedAt,
              currentArcReceived,
              currentArcReceivedAt,
              performTaskToggle
            );
            tasks[taskId] = desiredChecked;
            cb.checked = desiredChecked;
            row.classList.toggle("completed", desiredChecked);
            updateStudentProgressUI(tasks);
            renderStudentArcDeadlineAndBanner(
              tasks,
              taskDocs,
              portalConfigCache || portalConfig,
              currentArcReceived
            );
            renderStudentArcPickupPrompt();
            filterStudentTasks();
          } catch (_) {
            cb.checked = prevChecked;
            row.classList.toggle("completed", prevChecked);
          }
        };

        await performTaskToggle();
      };
    }

    row.classList.toggle("completed", isDone);

    // Manual ARC proof upload/review workflow is retired; retain proof upload on non-ARC tasks when FILES_ENABLED
    if (taskId === "arc") {
      if (statusBadge) {
        statusBadge.style.display = "none";
        statusBadge.textContent = "";
      }
      if (docBtn) {
        docBtn.style.display = "none";
      }
      return;
    }

    const docInfo = taskDocs[taskId];
    if (statusBadge) {
      if (FILES_ENABLED && docInfo && docInfo.status) {
        const st = docInfo.status; // 'pending' | 'approved' | 'rejected'
        statusBadge.style.display = "";
        statusBadge.className = `doc-status-badge status-pill-badge ${st}`;
        statusBadge.textContent =
          st === "approved" ? `✓ ${t("statusApproved")}` :
          st === "rejected" ? `✕ ${t("statusRejected")}` :
          `• ${t("statusPending")}`;
      } else {
        statusBadge.style.display = "";
        statusBadge.className = "doc-status-badge";
        statusBadge.textContent = "";
      }
    }

    if (docBtn) {
      if (!FILES_ENABLED) {
        docBtn.style.display = "none";
      } else {
        docBtn.style.display = "";
        if (hasStoredFile(docInfo)) {
          docBtn.textContent = `👁️ ${t("btnViewProof")}`;
        } else {
          docBtn.textContent = `⇪ ${t("btnAddProof")}`;
        }
        docBtn.onclick = () => {
          if (!FILES_ENABLED) return;
          if (hasStoredFile(docInfo)) {
            openDocumentModal({
              studentId,
              studentName,
              taskId,
              docInfo,
              viewerRole: "student"
            });
          } else {
            pendingUploadTaskId = taskId;
            document.getElementById("task-doc-input")?.click();
          }
        };
      }
    }
  });

  updateStudentProgressUI(tasks);
  renderStudentArcDeadlineAndBanner(tasks, taskDocs, portalConfig, currentArcReceived);
  renderStudentArcPickupPrompt();
  filterStudentTasks();

  // Load Assigned Mentor Info (Verify mentor actually exists in active roster)
  const candidateMentorId = getDocMentorRef(safeRoster) || studentMentorId;
  const mentorDoc = candidateMentorId
    ? await dbGetDoc("roster", candidateMentorId)
    : null;

  const mentorNameEl = document.getElementById("mentor-display-name");
  const mentorInitEl = document.getElementById("mentor-avatar-initials");
  const mentorPhoneEl = document.getElementById("mentor-phone-or-reply");
  const mentorChatBtnEl = document.getElementById("student-chat-mentor-btn");

  if (candidateMentorId && mentorDoc && mentorDoc.role !== "student") {
    currentStudentMentorId = candidateMentorId;
    const mName = mentorDoc.name || candidateMentorId;
    const mPhone = mentorDoc.phone ? `📞 ${mentorDoc.phone}` : t("mentorReplyTime");
    if (mentorNameEl) mentorNameEl.textContent = mName;
    if (mentorInitEl) mentorInitEl.textContent = getInitials(mName);
    if (mentorPhoneEl) mentorPhoneEl.textContent = mPhone;
    if (mentorChatBtnEl) {
      mentorChatBtnEl.disabled = false;
      mentorChatBtnEl.removeAttribute("title");
    }
  } else {
    currentStudentMentorId = null;
    if (mentorNameEl) mentorNameEl.textContent = t("mentorNotAssignedYet");
    if (mentorInitEl) mentorInitEl.textContent = "--";
    if (mentorPhoneEl) mentorPhoneEl.textContent = t("waitingForMentorAssignment");
    if (mentorChatBtnEl) {
      mentorChatBtnEl.disabled = true;
      mentorChatBtnEl.setAttribute("title", t("mentorChatLockedTitle"));
    }
  }

  // Load Campus Announcements & Check System A Urgent Institutional Alerts
  await renderAnnouncementsForStudentAndMentor();
  await checkAndDisplayUrgentSystemAlerts(true);
  await refreshMessengerUnreadBadges(false);
}

function renderStudentArcDeadlineAndBanner(tasks, taskDocs, config, arcReceivedOverride) {
  const bannerEl = document.getElementById("student-arc-urgent-banner");
  const bannerTextEl = document.getElementById("student-arc-urgent-text");
  const bannerSubEl = document.getElementById("student-arc-urgent-sub");
  const deadlineBadgeEl = document.getElementById("student-arc-deadline-badge");

  // Strict Role Guard: Never render ARC urgency banner outside Student role
  if (currentRole !== "student") {
    if (bannerEl) bannerEl.style.display = "none";
    return;
  }

  const info = computeArcDeadlineInfo(config?.arcDeadline, config?.arcCustomMessage);
  const domReceiptChecked = Boolean(document.getElementById("student-arc-received-cb")?.checked);
  const hasReceivedArc =
    arcReceivedOverride !== undefined ? Boolean(arcReceivedOverride) : domReceiptChecked;
  const isArcTaskCompleted = hasReceivedArc || Boolean(tasks?.arc);

  // 1. Update ARC Checklist Dynamic Deadline Pill
  if (deadlineBadgeEl) {
    if (hasReceivedArc) {
      deadlineBadgeEl.className = "arc-deadline-pill completed";
      deadlineBadgeEl.textContent = t("arcPillApproved", { due: info.formattedDue });
    } else {
      const isUrgent = info.isOverdue || info.daysRemaining <= 7;
      deadlineBadgeEl.className = `arc-deadline-pill${isUrgent ? " urgent" : ""}`;
      deadlineBadgeEl.textContent = info.isOverdue
        ? t("arcPillOverdue", { due: info.formattedDue })
        : info.daysRemaining === 1
        ? t("arcPillDueOneDay", { due: info.formattedDue })
        : t("arcPillDueDays", { due: info.formattedDue, days: info.daysRemaining });
    }
  }

  // 2. Update Student-Facing Personalized Urgent Banner (No aggregate statistics exposed)
  if (bannerEl) {
    if (isArcTaskCompleted) {
      bannerEl.style.display = "none";
    } else {
      bannerEl.style.display = "flex";
      const warningActive = Boolean(config?.arcWarning?.active);
      bannerEl.classList.toggle("warning-highlighted", warningActive);

      if (bannerTextEl) {
        bannerTextEl.textContent = info.personalizedMessage;
      }
      if (bannerSubEl) {
        const statusParts = [t("arcBannerSubmissionDeadline", { due: info.formattedDue })];
        if (info.isOverdue) {
          statusParts.push(t("arcBannerOverdueNote"));
        } else if (warningActive) {
          statusParts.push(t("arcBannerOfficialReminder"));
        }
        bannerSubEl.textContent = statusParts.join(" · ");
      }
    }
  }
}

function updateStudentProgressUI(tasks) {
  const total = CORE_TASKS.length;
  const done = CORE_TASKS.filter((k) => Boolean(tasks[k])).length;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;

  const progressText = document.getElementById("progress-text");
  const horizFill = document.getElementById("student-horizontal-fill");
  const pctText = document.getElementById("student-pct-text");
  const gaugeCircle = document.getElementById("gauge-val-circle");
  const gaugeVal = document.getElementById("gauge-pct-val");

  if (progressText) progressText.textContent = t("stepsCompleted", { done, total });
  if (horizFill) horizFill.style.width = `${pct}%`;
  if (pctText) pctText.textContent = t("pctComplete", { pct });
  if (gaugeVal) gaugeVal.textContent = `${pct}%`;

  if (gaugeCircle) {
    const circumference = 251.2;
    const offset = circumference - (pct / 100) * circumference;
    gaugeCircle.style.strokeDashoffset = String(offset);
  }
}

function filterStudentTasks() {
  const filterVal = document.getElementById("checklist-task-filter")?.value || "all";
  document.querySelectorAll("#checklist .task-item-row").forEach((row) => {
    const cb = row.querySelector(".task-cb");
    const isDone = Boolean(cb?.checked);
    if (filterVal === "pending") {
      row.style.display = isDone ? "none" : "flex";
    } else if (filterVal === "done") {
      row.style.display = isDone ? "flex" : "none";
    } else {
      row.style.display = "flex";
    }
  });
}

document.getElementById("checklist-task-filter")?.addEventListener("change", filterStudentTasks);

// Student Task Proof Upload Handler
document.getElementById("task-doc-input")?.addEventListener("change", async (e) => {
  if (!FILES_ENABLED) return;
  const file = e.target.files?.[0];
  e.target.value = "";
  if (!file || !pendingUploadTaskId || !currentUserId) return;

  if (file.size > MAX_TASK_PROOF_BYTES) {
    showToast(t("toastFileTooLargeTitle"), t("proofMax8MbMsg"), "error");
    return;
  }

  const contentType = resolveProofContentType(file);
  if (!contentType) {
    showToast(t("uploadError"), t("unsupportedProofFileType"), "error");
    return;
  }

  const taskId = pendingUploadTaskId;
  pendingUploadTaskId = null;

  try {
    const studentKey = String(currentUserId || "").trim().toLowerCase();
    const safeTaskSegment = sanitizeStorageFileName(taskId, "task");
    const extFallback = contentType === "application/pdf" ? "pdf" : contentType.split("/")[1] || "bin";
    const safeFileName = sanitizeStorageFileName(file.name, `${safeTaskSegment}.${extFallback}`);
    const storagePath = `taskProofs/${studentKey}/${safeTaskSegment}/${Date.now()}_${safeFileName}`;

    try {
      await uploadBytes(storageRef(storage, storagePath), file, { contentType });
    } catch (uploadErr) {
      console.error("[Storage] student proof upload failed:", uploadErr?.code, uploadErr?.message, uploadErr);
      showToast(
        t("uploadError"),
        t("fileUploadToStorageFailed", { code: uploadErr?.code || uploadErr?.message || "unknown" }),
        "error"
      );
      return;
    }

    const performProofUpload = async () => {
      const [rosterDoc, existingDoc] = await Promise.all([
        dbGetDoc("roster", currentUserId),
        dbGetDoc("checklists", currentUserId)
      ]);
      const existing = existingDoc || {
        name: currentUserName,
        tasks: {},
        taskDocs: {}
      };
      const tasks = { ...(existing.tasks || {}) };
      const taskDocs = { ...(existing.taskDocs || {}) };
      const mentorIdVal = normalizeMentorIdValue(
        existingDoc?.mentorId !== undefined ? existingDoc.mentorId : rosterDoc?.mentorId
      );

      taskDocs[taskId] = {
        fileName: file.name,
        fileType: contentType,
        contentType,
        size: file.size || 0,
        storagePath,
        status: "pending",
        note: "",
        targetReviewer: taskId === "arc" ? "admin" : "mentor",
        uploadedAt: new Date().toISOString()
      };
      tasks[taskId] = true;

      const payload = {
        name: currentUserName,
        mentorId: mentorIdVal,
        tasks,
        taskDocs,
        updatedAt: new Date().toISOString()
      };
      if (existingDoc?.role !== undefined) payload.role = existingDoc.role;
      if (existingDoc?.createdAt !== undefined) payload.createdAt = existingDoc.createdAt;
      await dbSetDoc("checklists", currentUserId, payload, true, { onRetry: performProofUpload });

      showToast(
        t("uploadSuccess"),
        taskId === "arc" ? t("toastArcProofUploadedMsg") : t("toastTaskProofUploadedMsg"),
        "success"
      );

      await loadStudentDashboard(currentUserId, currentUserName);
    };

    await performProofUpload();
  } catch (err) {
    if (!err?._syncToastShown) {
      showToast(t("toastUploadErrorTitle"), err.message || t("toastUploadErrorMsg"), "error");
    }
  }
});

// Student Mentor Chat & ARC Guide Buttons (Strictly Assigned Mentor ONLY — never Admin/Office)
["student-msg-mentor-top-btn", "student-chat-mentor-btn"].forEach((btnId) => {
  document.getElementById(btnId)?.addEventListener("click", async () => {
    if (!currentStudentMentorId) {
      showToast(
        t("toastMentorNotAssignedTitle"),
        t("toastMentorNotAssignedMsg"),
        "info"
      );
      return;
    }
    const mDoc = await dbGetDoc("roster", currentStudentMentorId);
    openChatModal(currentStudentMentorId, mDoc?.name || currentStudentMentorId, t("assignedMentorRole"));
  });
});

function openArcGuideModal({ historyMode = "push" } = {}) {
  const modal = document.getElementById("arc-guide-modal");
  if (modal) modal.style.display = "flex";
  if (historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("arc-guide");
  }
}

function closeArcGuideModal({ syncHistory = true } = {}) {
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "arc-guide")
  ) {
    navHistory.dismissModal("arc-guide");
    return;
  }
  const modal = document.getElementById("arc-guide-modal");
  if (modal) modal.style.display = "none";
}

document.getElementById("btn-view-arc-guide-upnext")?.addEventListener("click", () => {
  openArcGuideModal();
});
["arc-guide-modal-close", "arc-guide-modal-ok-btn"].forEach((btnId) => {
  document.getElementById(btnId)?.addEventListener("click", () => {
    closeArcGuideModal();
  });
});

// ============================================================
// 7. MENTOR PORTAL LOGIC (SCREENSHOTS 4 & 5 + MONTHLY REPORTS)
// ============================================================
async function loadMentorDashboard(mentorId, mentorName) {
  syncFilesEnabledVisibilityUI();
  // Strictly ensure Student ARC urgency banner is never visible on Mentor view
  const stuArcBanner = document.getElementById("student-arc-urgent-banner");
  if (stuArcBanner) stuArcBanner.style.display = "none";

  const mentorIdLower = String(mentorId || "").trim().toLowerCase();
  const [assignedChecklists, myReportsRaw] = await Promise.all([
    dbQuery("checklists", where("mentorId", "==", mentorIdLower)),
    FILES_ENABLED ? dbQuery("monthlyReports", where("mentorId", "==", mentorIdLower)) : Promise.resolve([]),
    loadPortalConfig()
  ]);

  const checklistMap = {};
  assignedChecklists.forEach((c) => {
    if (c && c._id && String(c.mentorId || "").toLowerCase() === mentorIdLower) {
      checklistMap[String(c._id).toLowerCase()] = c;
    }
  });

  const assignedStudentIds = Object.keys(checklistMap);
  const studentRosterDocs = await Promise.all(
    assignedStudentIds.map(async (sId) => {
      const rDoc = await dbGetDoc("roster", sId);
      if (!rDoc) {
        return {
          _id: sId,
          role: "student",
          name: checklistMap[sId]?.name || sId,
          mentorId: mentorIdLower
        };
      }
      return { ...rDoc, _id: sId };
    })
  );

  const assignedStudents = studentRosterDocs.filter(
    (r) =>
      r &&
      r.role === "student" &&
      String(r.mentorId || "").toLowerCase() === mentorIdLower
  );

  ensureMentorGroupChatSynced(mentorIdLower, {
    mentorName,
    assignedStudentIds: assignedStudents.map((s) => String(s._id || "").toLowerCase())
  });

  // Compute KPIs (All 0 if no students assigned; no ARC urgency count on Mentor view)
  let needAttentionCount = 0;
  const activityEvents = [];

  assignedStudents.forEach((stu) => {
    const cl = checklistMap[stu._id] || { tasks: {}, taskDocs: {} };
    const tasks = cl.tasks || {};
    const taskDocs = cl.taskDocs || {};
    const doneCount = CORE_TASKS.filter((k) => Boolean(tasks[k])).length;
    if (doneCount < 4) {
      needAttentionCount++;
    }

    if (FILES_ENABLED) {
      Object.entries(taskDocs).forEach(([tKey, dVal]) => {
        if (dVal && dVal.uploadedAt && tKey !== "arc") {
          activityEvents.push({
            studentId: stu._id,
            studentName: stu.name || stu._id,
            taskId: tKey,
            docInfo: dVal,
            timestamp: dVal.uploadedAt
          });
        }
      });
    }
  });

  // Load Mentor's Own Submitted Reports & 1:1 Session Cycle Progress
  const myReports = myReportsRaw
    .filter((r) => String(r.mentorId || "").toLowerCase() === mentorIdLower)
    .sort((a, b) => String(b.submittedAt || "").localeCompare(String(a.submittedAt || "")));

  const totalSessionsSubmitted = myReports.reduce((sum, rep) => sum + getReportSessionCount(rep), 0);
  const cappedDisplaySessions = Math.min(totalSessionsSubmitted, CYCLE_TOTAL_SESSIONS);
  const cyclePct = Math.min(100, Math.round((totalSessionsSubmitted / CYCLE_TOTAL_SESSIONS) * 100));

  // Update Mentor KPI Cards (Strictly 0 when empty)
  const kpiAssigned = document.getElementById("kpi-mentor-assigned-count");
  const kpiAssignedSub = document.getElementById("kpi-mentor-assigned-sub");
  const kpiAttention = document.getElementById("kpi-mentor-attention-count");
  const kpiReportStatus = document.getElementById("kpi-mentor-report-status");
  const kpiReportSub = document.getElementById("kpi-mentor-report-sub");

  if (kpiAssigned) kpiAssigned.textContent = String(assignedStudents.length);
  if (kpiAssignedSub) kpiAssignedSub.textContent = t("mentorActiveCount", { count: assignedStudents.length });
  if (kpiAttention) kpiAttention.textContent = String(needAttentionCount);
  if (kpiReportStatus) {
    kpiReportStatus.textContent = t("mentorSessionsCount", {
      submitted: totalSessionsSubmitted,
      total: CYCLE_TOTAL_SESSIONS
    });
  }
  if (kpiReportSub) {
    kpiReportSub.textContent =
      myReports.length > 0
        ? t("mentorLatestReport", { month: getMonthGroupDisplayName(myReports[0].month) })
        : t("mentorCycleRuleSub");
  }

  // Update Mentor 6-Session Cycle Progress Bar
  const cycleBadge = document.getElementById("mentor-cycle-progress-badge");
  const cycleFill = document.getElementById("mentor-cycle-progress-fill");
  const cycleHint = document.getElementById("mentor-cycle-progress-hint");
  if (cycleBadge) {
    cycleBadge.textContent = t("mentorCycleProgressBadge", {
      submitted: totalSessionsSubmitted,
      total: CYCLE_TOTAL_SESSIONS
    });
    cycleBadge.classList.toggle("complete", totalSessionsSubmitted >= CYCLE_TOTAL_SESSIONS);
  }
  if (cycleFill) cycleFill.style.width = `${cyclePct}%`;
  if (cycleHint) {
    const distinctMonths = new Set(myReports.map((r) => r.month).filter(Boolean)).size;
    cycleHint.textContent =
      totalSessionsSubmitted >= CYCLE_TOTAL_SESSIONS
        ? t("mentorCycleCompleteHint", { total: CYCLE_TOTAL_SESSIONS })
        : t("mentorCycleProgressHint", {
            submitted: cappedDisplaySessions,
            total: CYCLE_TOTAL_SESSIONS,
            months: distinctMonths,
            maxMonths: CYCLE_MAX_MONTHS,
            perMonth: MONTH_MAX_SESSIONS
          });
  }

  // Render Targeted Monthly Report Warning Banner ONLY if FILES_ENABLED and this mentor was targeted AND still has < 2 files for that month
  const mentorWarnBannerEl = document.getElementById("mentor-report-warning-banner");
  if (mentorWarnBannerEl) {
    if (!FILES_ENABLED) {
      mentorWarnBannerEl.style.display = "none";
      mentorWarnBannerEl.innerHTML = "";
    } else {
      const warningsMap = portalConfigCache?.mentorReportWarnings || {};
      const myIdLower = String(mentorId || "").toLowerCase();
      const activeWarningsForMe = Object.entries(warningsMap).filter(([mKey, wObj]) => {
        if (!wObj || !Array.isArray(wObj.targetMentorIds)) return false;
        const isTargeted = wObj.targetMentorIds.some((tid) => String(tid).toLowerCase() === myIdLower);
        if (!isTargeted) return false;
        const monthCount = getMentorMonthAggregatedData(mentorId, mKey, myReports).filesCount;
        return monthCount < MONTH_MAX_SESSIONS;
      });

      if (activeWarningsForMe.length === 0) {
        mentorWarnBannerEl.style.display = "none";
        mentorWarnBannerEl.innerHTML = "";
      } else {
        const [warnMonthKey, warnData] = activeWarningsForMe[activeWarningsForMe.length - 1];
        const warnMonthFiles = getMentorMonthAggregatedData(mentorId, warnMonthKey, myReports).filesCount;
        const warnGroupLabel = getMonthGroupDisplayName(warnMonthKey);
        const warnMsg = warnData.message || t("defaultMentorReportWarningMsg");

        mentorWarnBannerEl.style.display = "flex";
        mentorWarnBannerEl.innerHTML = `
          <div style="display: flex; align-items: center; gap: 12px;">
            <span style="font-size: 20px;">⚠️</span>
            <div>
              <strong style="display: block; font-size: 14px; color: #92400e;">${escapeHtml(warnMsg)}</strong>
              <span style="font-size: 12px; color: #b45309;">
                ${escapeHtml(t("mentorWarnQuotaPrefix", { group: warnGroupLabel, month: warnMonthKey }))} <strong>${escapeHtml(t("filesSubmittedCount", { count: warnMonthFiles, max: MONTH_MAX_SESSIONS }))}</strong>
              </span>
            </div>
          </div>
          <button type="button" class="btn-primary-action" id="btn-mentor-warn-submit-now" style="padding: 7px 14px; font-size: 12.5px;">
            ${escapeHtml(t("btnUploadMonthlyReportNow"))}
          </button>
        `;

        document.getElementById("btn-mentor-warn-submit-now")?.addEventListener("click", async () => {
          await openMentorReportModal({ preferredMonth: warnMonthKey });
        });
      }
    }
  }

  // Render Mentee Progress Cards
  renderMentorStudentCards(assignedStudents, checklistMap);

  // Search filter for Mentees
  const searchInput = document.getElementById("mentee-search");
  if (searchInput) {
    searchInput.oninput = () => {
      const q = searchInput.value.trim().toLowerCase();
      const filtered = assignedStudents.filter(
        (s) =>
          String(s.name || "").toLowerCase().includes(q) ||
          String(s._id || "").toLowerCase().includes(q)
      );
      renderMentorStudentCards(filtered, checklistMap);
    };
  }

  // Render Mentor's Permanent Submitted Reports History (Grouped by Month, Append-Only, Never Overwritten)
  const ownReportsEl = document.getElementById("mentor-own-reports-list");
  if (ownReportsEl && FILES_ENABLED) {
    if (myReports.length === 0) {
      ownReportsEl.innerHTML = `<div style="padding: 16px; text-align: center; color: #94a3b8; font-size: 13px;">${escapeHtml(t("noReportsSubmittedYet", { total: CYCLE_TOTAL_SESSIONS }))}</div>`;
    } else {
      const mentorMonths = Array.from(new Set(myReports.map((r) => r.month).filter(Boolean))).sort((a, b) =>
        String(a).localeCompare(String(b))
      );

      ownReportsEl.innerHTML = mentorMonths
        .map((mKey) => {
          const agg = getMentorMonthAggregatedData(mentorId, mKey, myReports);
          const groupLabel = getMonthGroupDisplayName(mKey);
          const isReviewed = agg.status === "reviewed";
          const fileRowsHtml = agg.files
            .map((f, idx) => {
              const canOpen = hasStoredFile(f);
              const viewAttr = canOpen ? `data-mentor-view-pdf="${escapeHtml(f.fileId)}"` : "disabled";
              return `
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 10px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 7px 11px; margin-top: 6px;">
                  <span style="font-size: 12.5px; color: #0f172a;">
                    📄 <strong>${escapeHtml(t("sessionFileLabel", { num: idx + 1, name: f.name }))}</strong>
                    <span style="font-size: 11px; color: #64748b; margin-left: 6px;">${escapeHtml(t("cycleSessionMeta", { cycleNum: f.cycleSessionNumber, date: (f.uploadedAt || "").slice(0, 16).replace("T", " ") }))}</span>
                  </span>
                  <div style="display: flex; gap: 6px; flex-shrink: 0;">
                    <button type="button" class="btn-table-action" style="padding: 3px 9px; font-size: 11.5px;" ${viewAttr}>${escapeHtml(t("btnViewPdf"))}</button>
                    ${
                      canOpen
                        ? `<button type="button" class="btn-table-action" style="padding: 3px 9px; font-size: 11.5px;" data-mentor-download-pdf="${escapeHtml(f.fileId)}">${escapeHtml(t("btnDownloadShort"))}</button>`
                        : ""
                    }
                  </div>
                </div>
              `;
            })
            .join("");

          return `
            <div style="border: 1px solid #e2e8f0; border-radius: 10px; background: #f8fafc; padding: 12px 14px; margin-bottom: 10px;">
              <div style="display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;">
                <div>
                  <strong style="font-size: 13.5px; color: #0f172a;">📁 ${escapeHtml(groupLabel)}</strong>
                  <span class="report-month-period-tag" style="margin-left: 6px;">${escapeHtml(mKey)}</span>
                  <span style="font-size: 12px; color: #475569; margin-left: 8px; font-weight: 700;">${escapeHtml(t("filesSubmittedCount", { count: agg.filesCount, max: MONTH_MAX_SESSIONS }))}</span>
                </div>
                <span class="status-pill-badge ${isReviewed ? "approved" : "pending"}">${escapeHtml(isReviewed ? t("statusReviewedBadge") : t("statusPendingReviewBadge"))}</span>
              </div>
              <div style="margin-top: 6px;">${fileRowsHtml}</div>
              ${agg.adminRemarks ? `<div style="margin-top: 8px; font-size: 12px; color: #0369a1; background: #f0f9ff; padding: 5px 10px; border-radius: 6px;">💬 <strong>${escapeHtml(t("adminRemarkLabel"))}</strong> ${escapeHtml(agg.adminRemarks)}</div>` : ""}
            </div>
          `;
        })
        .join("");

      const allMyFiles = getMentorAllSessionFiles(mentorId, myReports);
      ownReportsEl.querySelectorAll("[data-mentor-view-pdf]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const fid = btn.getAttribute("data-mentor-view-pdf");
          const targetFile = allMyFiles.find((f) => f.fileId === fid);
          if (!hasStoredFile(targetFile)) return;
          const fileName = normalizeDownloadFileName(
            targetFile.fileName || targetFile.name || "report.pdf",
            "report.pdf",
            "application/pdf"
          );
          await openPdfViewerModal({
            fileEntry: targetFile,
            fileName,
            title: targetFile.name || fileName
          });
        });
      });

      ownReportsEl.querySelectorAll("[data-mentor-download-pdf]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const fid = btn.getAttribute("data-mentor-download-pdf");
          const targetFile = allMyFiles.find((f) => f.fileId === fid);
          if (!hasStoredFile(targetFile)) return;
          const fileName = normalizeDownloadFileName(
            targetFile.fileName || targetFile.name || "report.pdf",
            "report.pdf",
            "application/pdf"
          );
          await downloadFileEntry(targetFile, fileName);
        });
      });
    }
  }

  // Render Recent Activity Feed (Non-ARC mentee updates only)
  const feedEl = document.getElementById("mentor-activity-feed");
  if (feedEl && FILES_ENABLED) {
    if (activityEvents.length === 0) {
      feedEl.innerHTML = `<div style="padding: 20px; text-align: center; color: #94a3b8; font-size: 13px;">${escapeHtml(t("noRecentMenteeActivity"))}</div>`;
    } else {
      activityEvents.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
      feedEl.innerHTML = activityEvents
        .slice(0, 8)
        .map((ev) => `
          <div class="activity-item-row" style="justify-content: space-between;">
            <div style="display: flex; align-items: center; gap: 12px;">
              <div class="activity-dot-icon">📄</div>
              <div class="activity-text-content">
                <p><strong>${escapeHtml(ev.studentName)}</strong> ${escapeHtml(t("activityUploadedProofFor"))} <strong>${escapeHtml(getTaskLabel(ev.taskId))}</strong></p>
                <span>${escapeHtml(ev.timestamp.slice(0, 16).replace("T", " "))}</span>
              </div>
            </div>
            <div>
              <button type="button" class="btn-table-action" data-review-stu="${escapeHtml(ev.studentId)}" data-review-task="${escapeHtml(ev.taskId)}">${escapeHtml(t("btnReviewProof"))}</button>
            </div>
          </div>
        `)
        .join("");

      feedEl.querySelectorAll("[data-review-stu]").forEach((btn) => {
        btn.addEventListener("click", () => {
          if (!FILES_ENABLED) return;
          const sId = btn.getAttribute("data-review-stu");
          const tId = btn.getAttribute("data-review-task");
          const cl = checklistMap[sId];
          const docInfo = cl?.taskDocs?.[tId];
          if (docInfo) {
            openDocumentModal({
              studentId: sId,
              studentName: cl.name || sId,
              taskId: tId,
              docInfo,
              viewerRole: "mentor"
            });
          }
        });
      });
    }
  }

  await renderAnnouncementsForStudentAndMentor();
  await checkAndDisplayUrgentSystemAlerts(true);
  await refreshMessengerUnreadBadges(false);

  // Sync Mentees Progress collapsible state: collapsed by default on mobile (<= 768px), expanded on desktop
  isMenteesProgressExpanded = typeof window !== "undefined" ? window.innerWidth > 768 : true;
  syncMenteesProgressAccordionUI(studentRosterDocs.length);
}

let lastMentorStudentsCount = 0;

function syncMenteesProgressAccordionUI(studentCount = lastMentorStudentsCount) {
  if (typeof studentCount === "number") {
    lastMentorStudentsCount = studentCount;
  }
  const btn = document.getElementById("btn-toggle-mentees-progress");
  const body = document.getElementById("mentees-progress-body");
  const chevron = document.getElementById("mentees-progress-chevron");
  const countEl = document.getElementById("mentees-progress-count-label");

  if (countEl) {
    countEl.textContent = t("menteesProgressCount", { count: lastMentorStudentsCount });
  }
  if (btn) {
    btn.setAttribute("aria-expanded", isMenteesProgressExpanded ? "true" : "false");
  }
  if (body) {
    body.style.display = isMenteesProgressExpanded ? "" : "none";
  }
  if (chevron) {
    chevron.textContent = isMenteesProgressExpanded ? "▲" : "▼";
  }
}

document.getElementById("btn-toggle-mentees-progress")?.addEventListener("click", () => {
  isMenteesProgressExpanded = !isMenteesProgressExpanded;
  syncMenteesProgressAccordionUI();
});
syncMenteesProgressAccordionUI(0);

function renderMentorStudentCards(students, checklistMap) {
  const container = document.getElementById("mentee-list");
  if (!container) return;

  if (students.length === 0) {
    container.innerHTML = `
      <div style="grid-column: 1 / -1; text-align: center; padding: 36px; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; color: #64748b;">
        <strong>${escapeHtml(t("zeroAssignedStudents"))}</strong>
        <p style="margin: 6px 0 0; font-size: 13px;">${escapeHtml(t("noStudentsAssignedDesc"))}</p>
      </div>
    `;
    return;
  }

  container.innerHTML = students
    .map((stu) => {
      const cl = checklistMap[stu._id] || { tasks: {}, taskDocs: {} };
      const tasks = cl.tasks || {};
      const taskDocs = cl.taskDocs || {};
      const doneCount = CORE_TASKS.filter((k) => Boolean(tasks[k])).length;
      const pct = Math.round((doneCount / CORE_TASKS.length) * 100);
      const pendingCount = CORE_TASKS.length - doneCount;

      // Mentor role strictly displays onboarding progress without ARC urgency alerts
      const statusBadgeHtml =
        pct >= 75
          ? `<span class="status-pill-badge success">${escapeHtml(t("onTrack"))}</span>`
          : pct >= 35
          ? `<span class="status-pill-badge pending">${escapeHtml(t("inProgressCount", { done: doneCount, total: CORE_TASKS.length }))}</span>`
          : `<span class="status-pill-badge danger">${escapeHtml(t("tasksRemainingCount", { count: pendingCount }))}</span>`;

      const taskBreakdownRows = CORE_TASKS.filter((tId) => tId !== "arc")
        .map((tId) => {
          const isDone = Boolean(tasks[tId]);
          const dInfo = taskDocs[tId];
          let actionHtml = "";
          if (FILES_ENABLED) {
            actionHtml = `<span style="font-size: 11.5px; color: #94a3b8;">${escapeHtml(t("noProof"))}</span>`;
            if (hasStoredFile(dInfo)) {
              const stRaw = dInfo.status || "pending";
              const stLabel =
                stRaw === "approved"
                  ? t("statusApproved")
                  : stRaw === "rejected"
                  ? t("statusRejected")
                  : t("statusPending");
              actionHtml = `<button type="button" class="btn-table-action mentor-doc-review-btn" data-stu="${escapeHtml(stu._id)}" data-task="${escapeHtml(tId)}" style="padding: 3px 8px; font-size: 11px;">${escapeHtml(t("reviewWithStatus", { status: stLabel }))}</button>`;
            }
          }
          return `
            <div style="display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px dashed #e2e8f0; font-size: 12.5px;">
              <span>${isDone ? "✅" : "⬜"} ${escapeHtml(getTaskLabel(tId))}</span>
              ${actionHtml}
            </div>
          `;
        })
        .join("");

      return `
        <div class="mentee-profile-card">
          <div class="mentee-card-top">
            <div class="mentee-name-col">
              <h4>${escapeHtml(stu.name || stu._id)}</h4>
              <p>${escapeHtml(t("idLabel", { id: stu._id }))}</p>
            </div>
            ${statusBadgeHtml}
          </div>

          <div class="mentee-bar-section">
            <div class="mentee-bar-labels">
              <span>${escapeHtml(t("tasksCompletedOfTotal", { done: doneCount, total: CORE_TASKS.length }))}</span>
              <strong>${pct}%</strong>
            </div>
            <div class="mentee-bar-track">
              <div class="mentee-bar-fill" style="width: ${pct}%;"></div>
            </div>
          </div>

          <div id="mentee-details-${escapeHtml(stu._id)}" style="display: none; margin: 8px 0 4px; background: #f8fafc; padding: 10px 12px; border-radius: 8px; border: 1px solid #e2e8f0;">
            <strong style="font-size: 12px; color: #334155; display: block; margin-bottom: 6px;">${escapeHtml(t("menteeOnboardingTasks"))}</strong>
            ${taskBreakdownRows}
          </div>

          <div class="mentee-card-footer">
            <button type="button" class="btn-mentee-msg" data-chat-stu="${escapeHtml(stu._id)}" data-chat-name="${escapeHtml(stu.name || stu._id)}">
              ${escapeHtml(t("btnMessageShort"))}
            </button>
            <button type="button" class="btn-mentee-details" data-toggle-details="${escapeHtml(stu._id)}">
              ${escapeHtml(t("btnViewDetails"))}
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll("[data-chat-stu]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openChatModal(btn.getAttribute("data-chat-stu"), btn.getAttribute("data-chat-name"), t("menteeRoleLabelShort"));
    });
  });

  container.querySelectorAll("[data-toggle-details]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sId = btn.getAttribute("data-toggle-details");
      const box = document.getElementById(`mentee-details-${sId}`);
      if (box) {
        box.style.display = box.style.display === "none" ? "block" : "none";
      }
    });
  });

  container.querySelectorAll(".mentor-doc-review-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!FILES_ENABLED) return;
      const sId = btn.getAttribute("data-stu");
      const tId = btn.getAttribute("data-task");
      const cl = checklistMap[sId];
      const dInfo = cl?.taskDocs?.[tId];
      if (dInfo) {
        openDocumentModal({
          studentId: sId,
          studentName: cl.name || sId,
          taskId: tId,
          docInfo: dInfo,
          viewerRole: "mentor"
        });
      }
    });
  });
}

// Mentor Topbar Actions: Message Office & Submit Monthly Report
document.getElementById("mentor-chat-admin-btn")?.addEventListener("click", () => {
  openChatModal("admin", t("internationalOfficeSender"), t("adminSupportRole"));
});

function isPdfFileObject(file) {
  if (!file) return false;
  return (
    String(file.type || "").toLowerCase() === "application/pdf" ||
    /\.pdf$/i.test(String(file.name || ""))
  );
}

function collectSelectedMentorReportFiles() {
  const input1 = document.getElementById("report-pdf-1");
  const input2 = document.getElementById("report-pdf-2");
  const pdf1 = input1 && !input1.disabled ? input1.files?.[0] || null : null;
  const pdf2 = input2 && !input2.disabled ? input2.files?.[0] || null : null;

  let hasInvalidFileType = false;
  if ((pdf1 && !isPdfFileObject(pdf1)) || (pdf2 && !isPdfFileObject(pdf2))) {
    hasInvalidFileType = true;
  }

  const files = [];
  let hasSameFileSelectedTwice = false;

  if (pdf1 && isPdfFileObject(pdf1)) files.push(pdf1);
  if (pdf2 && isPdfFileObject(pdf2)) {
    if (pdf1 && pdf1.name === pdf2.name && pdf1.size === pdf2.size) {
      hasSameFileSelectedTwice = true;
    } else {
      files.push(pdf2);
    }
  }

  const rawSelectedCount = (pdf1 ? 1 : 0) + (pdf2 ? 1 : 0);
  const hasBothValidPdfs =
    Boolean(pdf1) &&
    Boolean(pdf2) &&
    files.length === MONTH_MAX_SESSIONS &&
    !hasSameFileSelectedTwice &&
    !hasInvalidFileType;

  return {
    files,
    rawSelectedCount,
    hasSameFileSelectedTwice,
    hasInvalidFileType,
    hasBothValidPdfs
  };
}

async function refreshMentorReportModalState() {
  if (!FILES_ENABLED) return;
  const sessionsInput = document.getElementById("report-sessions-input");
  const monthInput = document.getElementById("report-month-input");
  const infoBanner = document.getElementById("modal-mentor-cycle-info");
  const reqNote = document.getElementById("mentor-both-pdfs-requirement-note");
  const submitBtn = document.getElementById("mentor-report-submit-btn");
  const input1 = document.getElementById("report-pdf-1");
  const input2 = document.getElementById("report-pdf-2");
  const status1 = document.getElementById("report-slot-1-status");
  const status2 = document.getElementById("report-slot-2-status");

  if (!currentUserId || !infoBanner) return;

  const configuredMonths = getConfiguredReportingMonths();
  if (monthInput && !monthInput.value) {
    monthInput.value = configuredMonths[0];
  }
  const selectedMonth = monthInput?.value || configuredMonths[0];
  const myIdLower = String(currentUserId).trim().toLowerCase();
  const allReports = await dbQuery("monthlyReports", where("mentorId", "==", myIdLower));
  const myReports = allReports.filter(
    (r) => String(r.mentorId || "").toLowerCase() === myIdLower
  );

  const monthAgg = getMentorMonthAggregatedData(currentUserId, selectedMonth, myReports);
  const storedMonthFiles = monthAgg.files || [];
  const isMonthAlreadySubmitted = storedMonthFiles.length > 0;

  // Lock & protect already-submitted months so files are NEVER overwritten, and require 2 PDFs together on open months
  if (isMonthAlreadySubmitted) {
    if (status1) {
      status1.style.display = "block";
      status1.textContent = storedMonthFiles[0]
        ? t("storedFileProtected", { name: storedMonthFiles[0].name })
        : t("monthLocked");
    }
    if (status2) {
      status2.style.display = "block";
      status2.textContent = storedMonthFiles[1]
        ? t("storedFileProtected", { name: storedMonthFiles[1].name })
        : t("monthLocked");
    }
    if (input1) {
      input1.value = "";
      input1.disabled = true;
      input1.required = false;
      input1.style.display = "none";
    }
    if (input2) {
      input2.value = "";
      input2.disabled = true;
      input2.required = false;
      input2.style.display = "none";
    }
  } else {
    if (status1) status1.style.display = "none";
    if (status2) status2.style.display = "none";
    if (input1) {
      input1.disabled = false;
      input1.required = true;
      input1.style.display = "block";
    }
    if (input2) {
      input2.disabled = false;
      input2.required = true;
      input2.style.display = "block";
    }
  }

  const {
    files,
    rawSelectedCount,
    hasSameFileSelectedTwice,
    hasInvalidFileType,
    hasBothValidPdfs
  } = collectSelectedMentorReportFiles();

  if (sessionsInput) {
    sessionsInput.value = String(hasBothValidPdfs ? MONTH_MAX_SESSIONS : files.length);
  }

  const selectedSemesterInfo = inferSemesterAndYearFromMonth(selectedMonth);
  const selectedSemesterLabel = `${getSemesterDefinition(selectedSemesterInfo.semester).label} ${selectedSemesterInfo.year}`;
  const selectedSemesterMonths = getSemesterMonths(selectedSemesterInfo.semester, selectedSemesterInfo.year);
  const mySemesterReports = myReports.filter((r) => isSameSemesterBlock(r.month, selectedMonth));

  const totalSubmitted = mySemesterReports.reduce((sum, r) => sum + getReportSessionCount(r), 0);
  const remainingCycle = Math.max(0, CYCLE_TOTAL_SESSIONS - totalSubmitted);

  const cycleSummaryPills = selectedSemesterMonths
    .map((mk) => {
      const c = getMentorMonthAggregatedData(currentUserId, mk, mySemesterReports).filesCount;
      return `${getCalendarMonthShortName(mk)}: ${c}/${MONTH_MAX_SESSIONS}`;
    })
    .join(" · ");

  infoBanner.innerHTML = `
    <strong>${escapeHtml(
      t("modalSemesterProgressHeader", {
        semester: selectedSemesterLabel,
        submitted: totalSubmitted,
        total: CYCLE_TOTAL_SESSIONS,
        pills: cycleSummaryPills
      })
    )}</strong>
    <span>${
      isMonthAlreadySubmitted
        ? escapeHtml(
            t("modalMonthAlreadyStoredSub", {
              group: getMonthGroupDisplayName(selectedMonth),
              count: storedMonthFiles.length,
              max: MONTH_MAX_SESSIONS
            })
          )
        : escapeHtml(
            t("modalMonthRequirementSub", {
              group: getMonthGroupDisplayName(selectedMonth),
              selected: files.length,
              max: MONTH_MAX_SESSIONS,
              remaining: remainingCycle
            })
          )
    }</span>
  `;

  // Update inline 2-PDF requirement callout & Submit button lock state
  const canSubmitBothPdfs =
    !isMonthAlreadySubmitted &&
    hasBothValidPdfs &&
    totalSubmitted + MONTH_MAX_SESSIONS <= CYCLE_TOTAL_SESSIONS;

  if (reqNote) {
    if (isMonthAlreadySubmitted) {
      reqNote.style.background = "#f0fdf4";
      reqNote.style.borderColor = "#bbf7d0";
      reqNote.style.color = "#15803d";
      reqNote.textContent = t("reqNoteMonthAlreadySubmitted", {
        group: getMonthGroupDisplayName(selectedMonth)
      });
    } else if (totalSubmitted >= CYCLE_TOTAL_SESSIONS) {
      reqNote.style.background = "#f0fdf4";
      reqNote.style.borderColor = "#bbf7d0";
      reqNote.style.color = "#15803d";
      reqNote.textContent = t("reqNoteCycleCompleted", { semester: selectedSemesterLabel });
    } else if (hasInvalidFileType) {
      reqNote.style.background = "#fef2f2";
      reqNote.style.borderColor = "#fecaca";
      reqNote.style.color = "#dc2626";
      reqNote.textContent = t("reqNoteInvalidFileType");
    } else if (hasSameFileSelectedTwice) {
      reqNote.style.background = "#fef2f2";
      reqNote.style.borderColor = "#fecaca";
      reqNote.style.color = "#dc2626";
      reqNote.textContent = t("reqNoteDuplicateFiles");
    } else if (!hasBothValidPdfs) {
      reqNote.style.background = "#fff7ed";
      reqNote.style.borderColor = "#fed7aa";
      reqNote.style.color = "#c2410c";
      reqNote.textContent = t("reqNoteAttachBothPdfs", {
        selected: rawSelectedCount,
        max: MONTH_MAX_SESSIONS
      });
    } else {
      reqNote.style.background = "#f0fdf4";
      reqNote.style.borderColor = "#bbf7d0";
      reqNote.style.color = "#15803d";
      reqNote.textContent = t("reqNoteBothPdfsReady", { max: MONTH_MAX_SESSIONS });
    }
  }

  if (submitBtn) {
    submitBtn.disabled = !canSubmitBothPdfs;
    if (isMonthAlreadySubmitted) {
      submitBtn.textContent = t("submitBtnMonthSubmitted", { month: selectedMonth });
    } else if (totalSubmitted >= CYCLE_TOTAL_SESSIONS) {
      submitBtn.textContent = t("submitBtnCycleComplete");
    } else if (hasInvalidFileType) {
      submitBtn.textContent = t("submitBtnOnlyPdfAllowed");
    } else if (hasSameFileSelectedTwice) {
      submitBtn.textContent = t("submitBtnSelectTwoDistinctPdfs");
    } else if (!hasBothValidPdfs) {
      submitBtn.textContent = t("submitBtnAttachBothCount", {
        selected: rawSelectedCount,
        max: MONTH_MAX_SESSIONS
      });
    } else {
      submitBtn.textContent = t("submitBtnReadyToSubmit");
    }
  }
}

["report-pdf-1", "report-pdf-2", "report-month-input"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => {
    refreshMentorReportModalState();
  });
});

function closeMentorReportModal({ syncHistory = true } = {}) {
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "monthly-report")
  ) {
    navHistory.dismissModal("monthly-report");
    return;
  }
  const modal = document.getElementById("monthly-report-modal");
  if (modal) modal.style.display = "none";
}

async function openMentorReportModal({ historyMode = "push", preferredMonth = null } = {}) {
  if (!FILES_ENABLED) return;
  const modal = document.getElementById("monthly-report-modal");
  const monthInput = document.getElementById("report-month-input");

  // Auto-advance month picker to the next unsubmitted cycle month so previous months are never accidentally targeted
  if (preferredMonth && monthInput) {
    monthInput.value = preferredMonth;
  } else if (currentUserId && monthInput) {
    await loadPortalConfig({ silent: true });
    const configuredMonths = getConfiguredReportingMonths();
    const myIdLower = String(currentUserId).trim().toLowerCase();
    const allReports = await dbQuery("monthlyReports", where("mentorId", "==", myIdLower));
    const myReports = allReports.filter(
      (r) => String(r.mentorId || "").toLowerCase() === myIdLower
    );
    const nextOpenMonth =
      configuredMonths.find(
        (mk) => getMentorMonthAggregatedData(currentUserId, mk, myReports).filesCount === 0
      ) || configuredMonths[0];
    if (nextOpenMonth) {
      monthInput.value = nextOpenMonth;
    }
  }

  if (modal) {
    modal.style.display = "flex";
    if (historyMode === "push" && typeof navHistory !== "undefined") {
      navHistory.pushModal("monthly-report");
    }
  }
  await refreshMentorReportModalState();
}

["mentor-open-report-btn", "mentor-open-report-btn-2"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    openMentorReportModal();
  });
});

["monthly-report-modal-close", "monthly-report-cancel-btn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeMentorReportModal();
  });
});

document.getElementById("monthly-report-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!FILES_ENABLED) return;
  const configuredMonths = getConfiguredReportingMonths();
  const month = document.getElementById("report-month-input")?.value || configuredMonths[0];
  const title = (document.getElementById("report-title-input")?.value || "").trim();
  const notes = (document.getElementById("report-notes-input")?.value || "").trim();
  const concerns = (document.getElementById("report-concerns-input")?.value || "").trim();

  const {
    files: collectedFiles,
    hasSameFileSelectedTwice,
    hasInvalidFileType,
    hasBothValidPdfs
  } = collectSelectedMentorReportFiles();

  if (hasInvalidFileType) {
    showToast(
      t("toastInvalidFileFormatTitle"),
      t("toastInvalidFileFormatMsg"),
      "error"
    );
    return;
  }

  if (hasSameFileSelectedTwice) {
    showToast(
      t("toastDuplicateSessionPdfTitle"),
      t("toastDuplicateSessionPdfMsg"),
      "error"
    );
    return;
  }

  if (!hasBothValidPdfs || collectedFiles.length !== MONTH_MAX_SESSIONS) {
    showToast(
      t("toastBothPdfsRequiredTitle"),
      t("toastBothPdfsRequiredMsg"),
      "error"
    );
    await refreshMentorReportModalState();
    return;
  }

  if (collectedFiles.some((f) => Number(f?.size || 0) > MAX_REPORT_PDF_BYTES)) {
    showToast(t("toastFileTooLargeTitle"), t("pdfMax10MbMsg"), "error");
    return;
  }

  // Validate against per-semester 6-session / 3-month cycle rules & strictly append without overwriting
  const myIdLower = String(currentUserId || "").trim().toLowerCase();
  const allReports = await dbQuery("monthlyReports", where("mentorId", "==", myIdLower));
  const myReports = allReports.filter(
    (r) => String(r.mentorId || "").toLowerCase() === myIdLower
  );
  const mySemesterReports = myReports.filter((r) => isSameSemesterBlock(r.month, month));

  const existingTotalSessions = mySemesterReports.reduce((sum, r) => sum + getReportSessionCount(r), 0);
  const existingMonthReports = myReports.filter((r) => r.month === month);
  const existingMonthSessions = existingMonthReports.reduce((sum, r) => sum + getReportSessionCount(r), 0);

  if (existingMonthSessions > 0) {
    showToast(
      t("toastMonthAlreadySubmittedTitle"),
      t("toastMonthAlreadySubmittedMsg", { group: getMonthGroupDisplayName(month) }),
      "warning"
    );
    await refreshMentorReportModalState();
    return;
  }

  if (existingTotalSessions + collectedFiles.length > CYCLE_TOTAL_SESSIONS) {
    showToast(
      t("toastCycleLimitReachedTitle"),
      t("toastCycleLimitReachedMsg", {
        submitted: existingTotalSessions,
        total: CYCLE_TOTAL_SESSIONS
      }),
      "warning"
    );
    await refreshMentorReportModalState();
    return;
  }

  const distinctMonths = new Set(mySemesterReports.map((r) => r.month).filter(Boolean));
  if (!distinctMonths.has(month) && distinctMonths.size >= CYCLE_MAX_MONTHS) {
    showToast(
      t("toastCycleStructureTitle"),
      t("toastCycleStructureMsg", {
        maxMonths: CYCLE_MAX_MONTHS,
        months: Array.from(distinctMonths).join(", ")
      }),
      "warning"
    );
    return;
  }

  // Prevent re-uploading an identical file already submitted anywhere by this mentor
  const existingMentorFileSigs = new Set();
  myReports.forEach((r) => {
    (r.files || []).forEach((f) => {
      existingMentorFileSigs.add(`${f.name}__${f.size}`);
    });
  });
  const duplicateUploaded = collectedFiles.find((f) => existingMentorFileSigs.has(`${f.name}__${f.size}`));
  if (duplicateUploaded) {
    showToast(
      t("toastDuplicateSessionDocTitle"),
      t("toastDuplicateSessionDocMsg", { name: duplicateUploaded.name }),
      "error"
    );
    return;
  }

  const submitBtn = document.getElementById("mentor-report-submit-btn");
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.innerHTML = `<span class="btn-spinner"></span><span>${escapeHtml(t("savingBothPdfsSpinner"))}</span>`;
  }

  try {
    const nowIso = new Date().toISOString();
    const nowTs = Date.now();
    const randSuffix = Math.random().toString(36).slice(2, 7);
    const safeMonthSegment = sanitizeStorageFileName(month, "month");
    const encodedFiles = [];

    for (let idx = 0; idx < collectedFiles.length; idx++) {
      const f = collectedFiles[idx];
      const monthSessionIdx = idx + 1;
      const fileId = `pdf_${myIdLower}_${month}_s${monthSessionIdx}_${nowTs}_${idx}_${randSuffix}`;
      const safeFileSegment = sanitizeStorageFileName(fileId, `session_${monthSessionIdx}`);
      const storagePath = `mentorReports/${myIdLower}/${safeMonthSegment}/${safeFileSegment}.pdf`;

      try {
        await uploadBytes(storageRef(storage, storagePath), f, {
          contentType: "application/pdf"
        });
      } catch (uploadErr) {
        console.error("[Storage] mentor PDF upload failed:", uploadErr?.code, uploadErr?.message, uploadErr);
        showToast(
          t("uploadError"),
          t("fileUploadToStorageFailed", { code: uploadErr?.code || uploadErr?.message || "unknown" }),
          "error"
        );
        uploadErr._syncToastShown = true;
        throw uploadErr;
      }

      encodedFiles.push({
        fileId,
        name: f.name,
        fileName: f.name,
        type: "application/pdf",
        contentType: "application/pdf",
        size: f.size,
        storagePath,
        uploadedAt: nowIso
      });
    }

    // Strict 2-PDF monthly submission & strictly append-only unique document ID (never overwrites previous months)
    const sessions = encodedFiles.length; // Always 2
    const reportId = `rep_${myIdLower}_${month}_${nowTs}_${randSuffix}`;

    const performReportSubmit = async () => {
      await dbSetDoc(
        "monthlyReports",
        reportId,
        {
          mentorId: myIdLower,
          mentorName: currentUserName,
          month,
          sessions,
          title,
          notes,
          concerns,
          files: encodedFiles,
          status: "pending",
          adminRemarks: "",
          submittedAt: nowIso
        },
        false,
        { onRetry: performReportSubmit }
      );

      document.getElementById("monthly-report-form")?.reset();
      const sessionsInput = document.getElementById("report-sessions-input");
      if (sessionsInput) sessionsInput.value = "0";

      closeMentorReportModal();

      const newTotal = existingTotalSessions + sessions;
      showToast(
        t("toastBothSessionPdfsSavedTitle"),
        t("toastBothSessionPdfsSavedMsg", {
          sessions,
          group: getMonthGroupDisplayName(month),
          newTotal,
          total: CYCLE_TOTAL_SESSIONS
        }),
        "success"
      );
      await loadMentorDashboard(currentUserId, currentUserName);
    };

    await performReportSubmit();
  } catch (err) {
    if (!err?._syncToastShown) {
      showToast(t("toastSubmissionFailedTitle"), err.message || t("toastSubmissionFailedMsg"), "error");
    }
  } finally {
    await refreshMentorReportModalState();
  }
});

// ============================================================
// 8. ADMIN PORTAL LOGIC (SCREENSHOTS 6, 7, 8 + COMBINED FEATURES)
// ============================================================
async function loadAdminDashboard() {
  syncFilesEnabledVisibilityUI();
  const [allRoster, allChecklists, allReports, rawAnnouncements] = await Promise.all([
    dbGetAll("roster"),
    dbGetAll("checklists"),
    FILES_ENABLED ? dbGetAll("monthlyReports") : Promise.resolve([]),
    dbGetAll("announcements"),
    loadPortalConfig()
  ]);

  if (portalConfigCache) {
    if (!adminSelectedReportMonth) {
      adminSelectedSemester = portalConfigCache.reportingSemester || INITIAL_DEFAULT_CYCLE.semester;
      adminSelectedAcademicYear =
        Number(portalConfigCache.reportingAcademicYear) || INITIAL_DEFAULT_CYCLE.academicYear;
    }
    adminDraftReportingMonths = [...getConfiguredReportingMonths()];
  }

  // Clean up any legacy duplicate `arc_warn_*` entries from announcements
  const cleanedAnnouncements = [];
  for (const ann of rawAnnouncements) {
    if (String(ann._id || "").startsWith("arc_warn_")) {
      await dbDeleteDoc("announcements", ann._id);
    } else {
      cleanedAnnouncements.push(ann);
    }
  }

  adminRosterStudents = allRoster.filter((r) => r.role === "student");
  adminRosterMentors = allRoster.filter((r) => r.role === "mentor");

  adminChecklistsMap = {};
  allChecklists.forEach((c) => {
    adminChecklistsMap[c._id] = c;
  });

  // Clean up any orphaned monthlyReports whose mentorId no longer exists in active mentors
  const activeReports = filterActiveMentorReports(allReports, adminRosterMentors);
  if (FILES_ENABLED && allReports.length > 0) {
    const orphanedReports = findOrphanedMentorReports(allReports, adminRosterMentors);
    if (orphanedReports.length > 0) {
      await deleteReportDocsAndStorage(orphanedReports);
    }
  }

  adminReportsList = activeReports.sort((a, b) =>
    String(b.submittedAt || "").localeCompare(String(a.submittedAt || ""))
  );
  adminAnnouncementsList = cleanedAnnouncements.sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );

  renderAdminAll();
}

async function deleteReportDocsAndStorage(reportDocs = []) {
  if (!Array.isArray(reportDocs) || reportDocs.length === 0) return;
  const deletedDocIds = new Set();

  for (const rep of reportDocs) {
    if (!rep || !rep._id) continue;
    const files = Array.isArray(rep.files) ? rep.files : [];
    for (const f of files) {
      const storagePath = String(f?.storagePath || "").trim();
      if (storagePath && storage) {
        try {
          await deleteObject(storageRef(storage, storagePath));
        } catch (_) {
          // Non-blocking: Storage file may already be deleted or restricted by create-only rules
        }
      }
    }
    try {
      await dbDeleteDoc("monthlyReports", rep._id);
      deletedDocIds.add(rep._id);
    } catch (_) {}
  }

  if (deletedDocIds.size > 0) {
    adminReportsList = adminReportsList.filter((r) => !deletedDocIds.has(r._id));
  }
}

async function cascadeDeleteReportsForMentors(mentorIds = []) {
  if (!FILES_ENABLED || !Array.isArray(mentorIds) || mentorIds.length === 0) return;
  const idSet = new Set(
    mentorIds.map((id) => String(id || "").trim().toLowerCase()).filter(Boolean)
  );
  if (idSet.size === 0) return;

  const docsById = new Map();
  adminReportsList.forEach((r) => {
    const mId = String(r?.mentorId ?? r?.mentor_id ?? "").trim().toLowerCase();
    if (mId && idSet.has(mId) && r?._id) {
      docsById.set(r._id, r);
    }
  });

  // Also query Firestore directly so reports not currently in memory are deleted too
  for (const mId of idSet) {
    try {
      const queried = await dbQuery("monthlyReports", where("mentorId", "==", mId));
      queried.forEach((r) => {
        if (r?._id) docsById.set(r._id, r);
      });
    } catch (_) {}
  }

  await deleteReportDocsAndStorage(Array.from(docsById.values()));
}

function renderAdminAll() {
  syncFilesEnabledVisibilityUI();
  const totalStudents = adminRosterStudents.length;
  const totalMentors = adminRosterMentors.length;

  // Compute completion % and ARC card receipt counts from real student records (0 if empty)
  let totalPctSum = 0;
  let fullyCompletedStudents = 0;
  let arcReceivedCount = 0;
  let arcPendingReceiptCount = 0;

  adminRosterStudents.forEach((stu) => {
    const cl = adminChecklistsMap[stu._id] || { tasks: {}, taskDocs: {} };
    const tasks = cl.tasks || {};

    const doneCount = CORE_TASKS.filter((k) => Boolean(tasks[k])).length;
    const pct = Math.round((doneCount / CORE_TASKS.length) * 100);
    totalPctSum += pct;
    if (doneCount === CORE_TASKS.length) fullyCompletedStudents++;

    if (isStudentArcReceived(cl)) {
      arcReceivedCount++;
    } else {
      arcPendingReceiptCount++;
    }
  });

  const avgCompletionPct = totalStudents > 0 ? Math.round(totalPctSum / totalStudents) : 0;
  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  const unassignedStudents = adminRosterStudents.filter((s) => isStudentUnassigned(s, activeMentorIdSet));
  const activeReports = filterActiveMentorReports(adminReportsList, adminRosterMentors);
  const pendingReportsCount = FILES_ENABLED
    ? activeReports.filter((r) => r.status !== "reviewed").length
    : 0;
  const avgStudentsPerMentor =
    totalMentors > 0 ? (totalStudents / totalMentors).toFixed(1).replace(/\.0$/, "") : "0";

  // 1. Update 4 KPI Cards (Strictly 0 when empty)
  const elTotalStu = document.getElementById("kpi-admin-total-students");
  const elTotalStuSub = document.getElementById("kpi-admin-total-students-sub");
  const elCompPct = document.getElementById("kpi-admin-completion-pct");
  const elCompSub = document.getElementById("kpi-admin-completion-sub");
  const elArcQueue = document.getElementById("kpi-admin-arc-queue");
  const elArcSub = document.getElementById("kpi-admin-arc-sub");
  const elMentors = document.getElementById("kpi-admin-active-mentors");
  const elMentorsSub = document.getElementById("kpi-admin-mentors-sub");

  if (elTotalStu) elTotalStu.textContent = String(totalStudents);
  if (elTotalStuSub) elTotalStuSub.textContent = t("adminRegisteredCount", { count: totalStudents });
  if (elCompPct) elCompPct.textContent = `${avgCompletionPct}%`;
  if (elCompSub) {
    elCompSub.textContent = t("adminStudentsCompletedOfTotal", {
      done: fullyCompletedStudents,
      total: totalStudents
    });
  }
  if (elArcQueue) elArcQueue.textContent = String(arcPendingReceiptCount);
  if (elArcSub) {
    elArcSub.textContent = t("kpiPendingArcReceiptSub", { count: arcReceivedCount });
  }
  if (elMentors) elMentors.textContent = String(totalMentors);
  if (elMentorsSub) elMentorsSub.textContent = t("adminStudentsAverageCount", { avg: avgStudentsPerMentor });

  // 2. Update Needs Attention Widget (Strictly 0 when empty + reactive ARC deadline)
  const attentionTotal =
    (arcPendingReceiptCount > 0 ? 1 : 0) +
    (FILES_ENABLED && pendingReportsCount > 0 ? 1 : 0) +
    (unassignedStudents.length > 0 ? 1 : 0);
  const elAttBadge = document.getElementById("needs-attention-badge");
  const elAttArc = document.getElementById("attention-arc-count");
  const elAttArcDeadline = document.getElementById("admin-attention-arc-deadline");
  const elAttRep = document.getElementById("attention-reports-count");
  const elAttUnassigned = document.getElementById("attention-unassigned-count");

  const deadlineInfo = computeArcDeadlineInfo(portalConfigCache?.arcDeadline);

  if (elAttBadge) elAttBadge.textContent = String(attentionTotal);
  if (elAttArc) elAttArc.textContent = t("attentionArcCountLabel", { count: arcPendingReceiptCount });
  if (elAttArcDeadline) {
    elAttArcDeadline.textContent = t("attentionArcDueDynamic", {
      due: deadlineInfo.formattedDue,
      days: deadlineInfo.daysRemaining
    });
  }
  if (elAttRep) elAttRep.textContent = t("attentionReportsCountLabel", { count: pendingReportsCount });
  if (elAttUnassigned) {
    elAttUnassigned.textContent = t("attentionUnassignedCountLabel", {
      count: unassignedStudents.length
    });
  }

  // 3. Render Pending ARC Card Receipt Tracker & Warning Status
  renderAdminArcFollowupSection(arcReceivedCount, arcPendingReceiptCount);
  updateAdminArcWarningStatusUI();

  // 4. Render People Overview & Detailed Roster
  renderAdminPeopleOverview(avgCompletionPct, unassignedStudents);

  // 5. Render Mentor Monthly Reports Box (only when FILES_ENABLED)
  if (FILES_ENABLED) {
    renderAdminMonthlyReports();
  }

  // 6. Render Campus Announcements Box
  renderAdminAnnouncements();

  // 7. Render Portal & ARC Deadline Settings Panel
  renderAdminSettingsPanel();

  // 8. Populate Mentor Select Dropdown in Add Person Modal (Country -> Department sorted)
  populateAddPersonMentorDropdown();
}

function populateAddPersonMentorDropdown(
  studentCountry = document.getElementById("roster-country")?.value || "",
  studentDepartment = document.getElementById("roster-department")?.value || ""
) {
  const mentorSelect = document.getElementById("roster-mentor-id");
  if (!mentorSelect) return;
  const previousVal = mentorSelect.value;
  const sorted = sortMentorsForStudent(
    adminRosterMentors.map((m) => ({ ...m, id: m._id })),
    studentCountry,
    studentDepartment
  );

  mentorSelect.innerHTML =
    `<option value="">${escapeHtml(t("autoAssignByDeptOption"))}</option>` +
    sorted
      .map(({ mentor: m, matchTier }) => {
        const mCountry = formatCountryLabel(m.country);
        const mDept = formatDepartmentLabel(m.department);
        const tierBadge =
          matchTier === 1
            ? ` ★ ${t("recommendedSameCountryDept")}`
            : matchTier === 2
              ? ` · ${t("sameCountryMatch")}`
              : matchTier === 3
                ? ` · ${t("sameDepartmentMatch")}`
                : "";
        const metaParts = [m._id, mCountry, mDept].filter(Boolean).join(" · ");
        return `<option value="${escapeHtml(m._id)}">${escapeHtml(m.name || m._id)} (${escapeHtml(metaParts)})${escapeHtml(tierBadge)}</option>`;
      })
      .join("");

  if (previousVal && sorted.some(({ mentor }) => mentor._id === previousVal)) {
    mentorSelect.value = previousVal;
  }
}

// ---------- PENDING ARC CARD RECEIPT TRACKER (COLLAPSIBLE ACCORDION, arc_received !== true) ----------
function syncPendingArcReceiptAccordionUI() {
  const drawer = document.getElementById("admin-pending-arc-receipt-drawer");
  const toggleBtn = document.getElementById("btn-toggle-pending-arc-receipt");
  const chevronEl = document.getElementById("pending-arc-receipt-chevron");

  if (drawer) {
    drawer.hidden = !isPendingArcReceiptExpanded;
    drawer.style.display = isPendingArcReceiptExpanded ? "block" : "none";
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle("expanded", isPendingArcReceiptExpanded);
    toggleBtn.setAttribute("aria-expanded", String(isPendingArcReceiptExpanded));
  }
  if (chevronEl) {
    chevronEl.textContent = isPendingArcReceiptExpanded ? "▲" : "▼";
  }
}

function syncPendingArcDeptDropdown(nonReceivingStudents) {
  const deptSelect = document.getElementById("admin-filter-pending-arc-dept");
  if (!deptSelect) return;

  const deptLabelMap = new Map();
  const deptCountMap = new Map();

  nonReceivingStudents.forEach((item) => {
    const label = formatDepartmentLabel(item.rawDepartment);
    if (!label) return;
    const key = normalizeDepartmentKey(label);
    if (!deptLabelMap.has(key)) {
      deptLabelMap.set(key, label);
      deptCountMap.set(key, 0);
    }
    deptCountMap.set(key, (deptCountMap.get(key) || 0) + 1);
  });

  if (pendingArcReceiptDeptFilter !== "all" && !deptLabelMap.has(pendingArcReceiptDeptFilter)) {
    pendingArcReceiptDeptFilter = "all";
  }

  const sortedEntries = Array.from(deptLabelMap.entries()).sort((a, b) => a[1].localeCompare(b[1]));
  deptSelect.innerHTML =
    `<option value="all" ${pendingArcReceiptDeptFilter === "all" ? "selected" : ""}>${escapeHtml(t("allDepartmentsOption"))}</option>` +
    sortedEntries
      .map(([key, label]) => {
        const count = deptCountMap.get(key) || 0;
        return `<option value="${escapeHtml(key)}" ${
          pendingArcReceiptDeptFilter === key ? "selected" : ""
        }>${escapeHtml(label)} (${count})</option>`;
      })
      .join("");
}

function renderAdminArcFollowupSection(receivedCountArg, notReceivedCountArg) {
  let computedReceived = 0;
  let computedNotReceived = 0;
  if (typeof receivedCountArg !== "number" || typeof notReceivedCountArg !== "number") {
    adminRosterStudents.forEach((stu) => {
      if (isStudentArcReceived(adminChecklistsMap[stu._id])) {
        computedReceived++;
      } else {
        computedNotReceived++;
      }
    });
  } else {
    computedReceived = receivedCountArg;
    computedNotReceived = notReceivedCountArg;
  }

  const elReceived = document.getElementById("admin-arc-count-received");
  const elNotReceived = document.getElementById("admin-arc-count-not-received");
  const headingEl = document.getElementById("admin-pending-arc-toggle-heading");
  const badgeEl = document.getElementById("admin-arc-pending-receipt-badge");
  const countFooter = document.getElementById("admin-arc-table-count");
  const tbody = document.getElementById("admin-arc-not-received-tbody");

  if (elReceived) elReceived.textContent = String(computedReceived);
  if (elNotReceived) elNotReceived.textContent = String(computedNotReceived);

  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  const mentorLookup = new Map(
    adminRosterMentors.map((m) => [String(m._id || "").toLowerCase(), m.name || m._id])
  );

  const nonReceivingStudents = adminRosterStudents
    .filter((stu) => !isStudentArcReceived(adminChecklistsMap[stu._id]))
    .map((stu) => {
      const cl = adminChecklistsMap[stu._id] || {};
      const mIdLower = String(stu.mentorId || "").toLowerCase();
      const hasValidMentor = Boolean(mIdLower && activeMentorIdSet.has(mIdLower));
      const assignedMentorLabel = hasValidMentor
        ? `${mentorLookup.get(mIdLower) || mIdLower} (${mIdLower})`
        : t("unassignedMentorLabel");
      return {
        studentId: stu._id,
        studentName: stu.name || cl.name || stu._id,
        rawDepartment: stu.department || "",
        department: formatDepartmentLabel(stu.department) || t("unassignedDeptBadge"),
        assignedMentorLabel
      };
    })
    .sort((a, b) => String(a.studentId).localeCompare(String(b.studentId)));

  const totalPending = nonReceivingStudents.length;
  const formattedTotal = totalPending.toLocaleString();
  if (headingEl) {
    headingEl.textContent =
      totalPending === 1
        ? t("adminPendingArcToggleHeadingSingle")
        : t("adminPendingArcToggleHeading", { count: formattedTotal });
  }
  if (badgeEl) {
    badgeEl.textContent =
      totalPending === 1
        ? t("pendingArcReceiptSingleBadge")
        : t("pendingArcReceiptCountBadge", { count: totalPending });
  }

  syncPendingArcDeptDropdown(nonReceivingStudents);
  syncPendingArcReceiptAccordionUI();

  if (!isPendingArcReceiptExpanded) {
    if (tbody) tbody.innerHTML = "";
    if (countFooter) {
      countFooter.textContent =
        totalPending === 0
          ? t("noPendingArcReceiptStudents")
          : t("pendingArcCollapsedFooter", { total: formattedTotal });
    }
    return;
  }

  const searchQuery = (document.getElementById("admin-search-pending-arc-receipt")?.value || "")
    .trim()
    .toLowerCase();
  const deptVal = (
    document.getElementById("admin-filter-pending-arc-dept")?.value ||
    pendingArcReceiptDeptFilter ||
    "all"
  ).toLowerCase();
  pendingArcReceiptDeptFilter = deptVal;

  const filtered = nonReceivingStudents.filter((item) => {
    if (deptVal !== "all" && normalizeDepartmentKey(item.rawDepartment) !== deptVal) {
      return false;
    }
    if (!searchQuery) return true;
    return (
      String(item.studentId).toLowerCase().includes(searchQuery) ||
      String(item.studentName).toLowerCase().includes(searchQuery) ||
      String(item.department).toLowerCase().includes(searchQuery) ||
      String(item.assignedMentorLabel).toLowerCase().includes(searchQuery)
    );
  });

  if (countFooter) {
    countFooter.textContent = t("showingPendingArcStudents", {
      shown: filtered.length,
      total: totalPending
    });
  }

  if (!tbody) return;

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr>
        <td colspan="5" style="text-align: center; padding: 24px; color: #94a3b8;">
          ${escapeHtml(totalPending === 0 ? t("noPendingArcReceiptStudents") : t("noMatchingPendingArcStudents"))}
        </td>
      </tr>
    `;
    return;
  }

  tbody.innerHTML = filtered
    .map(
      (item) => `
        <tr data-arc-not-received-id="${escapeHtml(item.studentId)}">
          <td><strong>${escapeHtml(item.studentId)}</strong></td>
          <td>
            <div class="table-student-cell">
              <div class="table-avatar-sm">${escapeHtml(getInitials(item.studentName))}</div>
              <div class="table-student-info">
                <strong>${escapeHtml(item.studentName)}</strong>
              </div>
            </div>
          </td>
          <td>${escapeHtml(item.department)}</td>
          <td>${escapeHtml(item.assignedMentorLabel)}</td>
          <td>
            <span class="status-pill-badge rejected">${escapeHtml(t("arcReceiptStatusNotReceived"))}</span>
          </td>
        </tr>
      `
    )
    .join("");
}

document.getElementById("btn-toggle-pending-arc-receipt")?.addEventListener("click", () => {
  isPendingArcReceiptExpanded = !isPendingArcReceiptExpanded;
  syncPendingArcReceiptAccordionUI();
  renderAdminArcFollowupSection();
});

document.getElementById("admin-search-pending-arc-receipt")?.addEventListener("input", () => {
  renderAdminArcFollowupSection();
});

document.getElementById("admin-filter-pending-arc-dept")?.addEventListener("change", (e) => {
  pendingArcReceiptDeptFilter = (e.target?.value || "all").toLowerCase();
  renderAdminArcFollowupSection();
});

// ---------- URGENT ARC WARNING BUTTON (SPINNER, DEBOUNCE, COOLDOWN & CONFIRMATION MODAL) ----------
function updateAdminArcWarningStatusUI() {
  const badgeEl = document.getElementById("arc-warning-status-badge");
  const btnEl = document.getElementById("btn-broadcast-arc-warning");
  const warnInfo = portalConfigCache?.arcWarning;

  if (arcWarningCooldownTimer) {
    clearInterval(arcWarningCooldownTimer);
    arcWarningCooldownTimer = null;
  }

  if (!warnInfo || !warnInfo.lastSentAt) {
    if (badgeEl) {
      badgeEl.className = "warning-dispatch-badge";
      badgeEl.textContent = t("noWarningDispatchedYet");
    }
    if (btnEl && !isSendingArcWarning) {
      btnEl.disabled = false;
      btnEl.innerHTML = `<span class="btn-warning-label">${escapeHtml(t("btnSendWarningPendingStudents"))}</span>`;
    }
    return;
  }

  const sentDate = new Date(warnInfo.lastSentAt);
  const sentStamp = !Number.isNaN(sentDate.getTime())
    ? `${sentDate.getFullYear()}-${String(sentDate.getMonth() + 1).padStart(2, "0")}-${String(sentDate.getDate()).padStart(2, "0")} ${String(sentDate.getHours()).padStart(2, "0")}:${String(sentDate.getMinutes()).padStart(2, "0")}`
    : warnInfo.lastSentAt.slice(0, 16).replace("T", " ");

  if (badgeEl) {
    badgeEl.className = "warning-dispatch-badge sent";
    badgeEl.textContent = t("lastWarningSentBadge", {
      date: sentStamp,
      count: warnInfo.lastRecipientCount ?? 0
    });
  }

  if (!btnEl || isSendingArcWarning) return;

  const tickCooldown = () => {
    const elapsed = Date.now() - sentDate.getTime();
    const remainSec = Math.ceil((ARC_WARNING_COOLDOWN_MS - elapsed) / 1000);
    if (remainSec > 0) {
      btnEl.disabled = true;
      btnEl.innerHTML = `<span>${escapeHtml(t("sentCooldownBtn", { sec: remainSec }))}</span>`;
    } else {
      btnEl.disabled = false;
      btnEl.innerHTML = `<span class="btn-warning-label">${escapeHtml(t("btnSendWarningPendingStudents"))}</span>`;
      if (arcWarningCooldownTimer) {
        clearInterval(arcWarningCooldownTimer);
        arcWarningCooldownTimer = null;
      }
    }
  };

  tickCooldown();
  if (Date.now() - sentDate.getTime() < ARC_WARNING_COOLDOWN_MS) {
    arcWarningCooldownTimer = setInterval(tickCooldown, 1000);
  }
}

function closeArcWarningConfirmModal({ syncHistory = true } = {}) {
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "arc-warning-confirm")
  ) {
    navHistory.dismissModal("arc-warning-confirm");
    return;
  }
  const modal = document.getElementById("arc-warning-confirm-modal");
  if (modal) modal.style.display = "none";
}

["arc-warning-confirm-close", "arc-warning-confirm-ok"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeArcWarningConfirmModal();
  });
});

document.getElementById("btn-broadcast-arc-warning")?.addEventListener("click", async () => {
  const btnEl = document.getElementById("btn-broadcast-arc-warning");
  if (!btnEl || isSendingArcWarning || btnEl.disabled) return;

  // Cooldown guard against duplicate rapid triggers
  const lastSentStr = portalConfigCache?.arcWarning?.lastSentAt;
  if (lastSentStr) {
    const elapsed = Date.now() - new Date(lastSentStr).getTime();
    if (elapsed < ARC_WARNING_COOLDOWN_MS) {
      const waitSec = Math.ceil((ARC_WARNING_COOLDOWN_MS - elapsed) / 1000);
      showToast(
        t("toastDuplicateWarningPreventedTitle"),
        t("toastDuplicateWarningPreventedMsg", { sec: waitSec }),
        "warning"
      );
      return;
    }
  }

  // Immediate loading & debounce state
  isSendingArcWarning = true;
  btnEl.disabled = true;
  btnEl.innerHTML = `<span class="btn-spinner"></span><span>${escapeHtml(t("sendingReminderSpinner"))}</span>`;

  try {
    await new Promise((resolve) => setTimeout(resolve, 450));

    const pendingStudents = adminRosterStudents.filter(
      (stu) => !isStudentArcReceived(adminChecklistsMap[stu._id])
    );
    const pendingCount = pendingStudents.length;
    const nowIso = new Date().toISOString();
    const dlInfo = computeArcDeadlineInfo(portalConfigCache?.arcDeadline, portalConfigCache?.arcCustomMessage);

    // System A: High-Priority Urgent Institutional Warning (triggers blocking modal + Web Push on pending Students)
    const batchId = `arc_warn_${Date.now()}`;
    await Promise.all([
      savePortalConfig({
        arcWarning: {
          id: batchId,
          active: true,
          lastSentAt: nowIso,
          targetStudentIds: pendingStudents.map((s) => String(s._id).toLowerCase()),
          lastRecipientCount: pendingCount,
          customMessage: dlInfo.personalizedMessage,
          deadlineFormatted: dlInfo.formattedDue,
          acknowledgedBy: []
        }
      }),
      ...pendingStudents.map((s) => {
        const stuIdLower = String(s._id).toLowerCase();
        const warnDocId = `${batchId}__${stuIdLower}`;
        return dbSetDoc("urgentWarnings", warnDocId, {
          recipientId: stuIdLower,
          role: "student",
          kind: "student_arc",
          batchId,
          message: dlInfo.personalizedMessage,
          deadlineFormatted: dlInfo.formattedDue,
          sentAt: nowIso,
          acknowledged: false,
          acknowledgedAt: null
        });
      })
    ]);

    const feedbackText = t("toastUrgentReminderSentMsg", { count: pendingCount });

    showToast(t("toastUrgentReminderSentTitle"), feedbackText, "success");

    const confirmModal = document.getElementById("arc-warning-confirm-modal");
    const confirmTitle = document.getElementById("arc-warning-confirm-title");
    const confirmMsg = document.getElementById("arc-warning-confirm-message");
    const confirmMeta = document.getElementById("arc-warning-confirm-meta");
    if (confirmTitle) confirmTitle.textContent = t("modalUrgentReminderDispatchedTitle");
    if (confirmMsg) confirmMsg.textContent = feedbackText;
    if (confirmMeta) {
      confirmMeta.textContent = t("modalUrgentReminderDispatchedMeta", {
        message: dlInfo.personalizedMessage
      });
    }
    if (confirmModal) {
      confirmModal.style.display = "flex";
      if (typeof navHistory !== "undefined") navHistory.pushModal("arc-warning-confirm");
    }
  } catch (err) {
    if (!err?._syncToastShown) {
      showToast(
        t("toastFailedToSendReminderTitle"),
        err.message || t("toastPleaseTryAgainMsg"),
        "error"
      );
    }
  } finally {
    isSendingArcWarning = false;
    updateAdminArcWarningStatusUI();
  }
});

// ---------- PEOPLE OVERVIEW, COLLAPSIBLE ACCORDION & DEPARTMENT/COUNTRY FILTERING ----------
function formatDepartmentLabel(dept) {
  const cleaned = String(dept || "").trim().replace(/\s+/g, " ");
  return cleaned || "";
}

function syncPeopleRosterAccordionUI() {
  const drawer = document.getElementById("detailed-roster-drawer");

  if (drawer) {
    drawer.hidden = !isPeopleRosterExpanded;
    drawer.style.display = isPeopleRosterExpanded ? "block" : "none";
  }

  ["students", "mentors", "unassigned"].forEach((tabKey) => {
    const chevronEl = document.getElementById(`people-chevron-${tabKey}`);
    if (!chevronEl) return;
    if (activePeopleTab === tabKey) {
      chevronEl.textContent = isPeopleRosterExpanded ? "▲" : "▼";
      chevronEl.style.display = "inline-block";
    } else {
      chevronEl.textContent = "";
      chevronEl.style.display = "none";
    }
  });

  document.querySelectorAll("[data-people-tab]").forEach((btn) => {
    const tabKey = btn.getAttribute("data-people-tab");
    const isActiveTab = tabKey === activePeopleTab;
    const isTabActiveAndOpen = isActiveTab && isPeopleRosterExpanded;
    btn.classList.toggle("active", isActiveTab);
    btn.setAttribute("aria-expanded", String(isTabActiveAndOpen));
  });
}

function setPeopleRosterExpanded(nextExpanded) {
  isPeopleRosterExpanded = Boolean(nextExpanded);
  syncPeopleRosterAccordionUI();
}

function togglePeopleRosterAccordion(targetTab = null) {
  if (targetTab && targetTab !== activePeopleTab) {
    activePeopleTab = targetTab;
    selectedRosterIds.clear();
    isPeopleRosterExpanded = true;
  } else {
    isPeopleRosterExpanded = !isPeopleRosterExpanded;
  }
  syncPeopleRosterAccordionUI();
  renderAdminAll();
}

function syncDepartmentFilterDropdown() {
  const deptSelect = document.getElementById("admin-filter-department");
  if (!deptSelect) return;

  const deptLabelMap = new Map();
  const deptCountMap = new Map();

  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  let sourceList = adminRosterStudents;
  if (activePeopleTab === "mentors") {
    sourceList = adminRosterMentors;
  } else if (activePeopleTab === "unassigned") {
    sourceList = adminRosterStudents.filter((s) => isStudentUnassigned(s, activeMentorIdSet));
  }

  // Collect all departments across both students and mentors so dropdown always shows available departments
  [...adminRosterStudents, ...adminRosterMentors].forEach((person) => {
    const label = formatDepartmentLabel(person?.department);
    if (!label) return;
    const key = normalizeDepartmentKey(label);
    if (!deptLabelMap.has(key)) {
      deptLabelMap.set(key, label);
      deptCountMap.set(key, 0);
    }
  });

  sourceList.forEach((person) => {
    const label = formatDepartmentLabel(person?.department);
    if (!label) return;
    const key = normalizeDepartmentKey(label);
    deptCountMap.set(key, (deptCountMap.get(key) || 0) + 1);
  });

  if (adminDepartmentFilter !== "all" && !deptLabelMap.has(adminDepartmentFilter)) {
    adminDepartmentFilter = "all";
  }

  const sortedDeptEntries = Array.from(deptLabelMap.entries()).sort((a, b) =>
    a[1].localeCompare(b[1])
  );

  deptSelect.innerHTML =
    `<option value="all" ${adminDepartmentFilter === "all" ? "selected" : ""}>${escapeHtml(t("allDepartmentsOption"))}</option>` +
    sortedDeptEntries
      .map(([key, label]) => {
        const count = deptCountMap.get(key) || 0;
        return `<option value="${escapeHtml(key)}" ${
          adminDepartmentFilter === key ? "selected" : ""
        }>${escapeHtml(label)} (${count})</option>`;
      })
      .join("");
}

function syncCountryFilterDropdown() {
  const countrySelect = document.getElementById("admin-filter-country");
  if (!countrySelect) return;

  const countryLabelMap = new Map();
  const countryCountMap = new Map();

  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  let sourceList = adminRosterStudents;
  if (activePeopleTab === "mentors") {
    sourceList = adminRosterMentors;
  } else if (activePeopleTab === "unassigned") {
    sourceList = adminRosterStudents.filter((s) => isStudentUnassigned(s, activeMentorIdSet));
  }

  [...adminRosterStudents, ...adminRosterMentors].forEach((person) => {
    const label = formatCountryLabel(person?.country);
    if (!label) return;
    const key = normalizeCountryKey(label);
    if (!countryLabelMap.has(key)) {
      countryLabelMap.set(key, label);
      countryCountMap.set(key, 0);
    }
  });

  sourceList.forEach((person) => {
    const label = formatCountryLabel(person?.country);
    if (!label) return;
    const key = normalizeCountryKey(label);
    countryCountMap.set(key, (countryCountMap.get(key) || 0) + 1);
  });

  if (adminCountryFilter !== "all" && !countryLabelMap.has(adminCountryFilter)) {
    adminCountryFilter = "all";
  }

  const sortedCountryEntries = Array.from(countryLabelMap.entries()).sort((a, b) =>
    a[1].localeCompare(b[1])
  );

  countrySelect.innerHTML =
    `<option value="all" ${adminCountryFilter === "all" ? "selected" : ""}>${escapeHtml(t("allCountriesOption"))}</option>` +
    sortedCountryEntries
      .map(([key, label]) => {
        const count = countryCountMap.get(key) || 0;
        return `<option value="${escapeHtml(key)}" ${
          adminCountryFilter === key ? "selected" : ""
        }>${escapeHtml(label)} (${count})</option>`;
      })
      .join("");
}

function renderAdminPeopleOverview(avgCompletionPct, unassignedStudents) {
  const tabStuCount = document.getElementById("people-tab-students-count");
  const tabMenCount = document.getElementById("people-tab-mentors-count");
  const tabUnassCount = document.getElementById("people-tab-unassigned-count");

  if (tabStuCount) tabStuCount.textContent = `[${adminRosterStudents.length}]`;
  if (tabMenCount) tabMenCount.textContent = `[${adminRosterMentors.length}]`;
  if (tabUnassCount) tabUnassCount.textContent = `[${unassignedStudents.length}]`;

  // Avatar stack & preview headline (Strictly 0 when empty)
  const avatarStack = document.getElementById("people-avatar-stack");
  const headlineEl = document.getElementById("people-preview-headline");
  const subEl = document.getElementById("people-preview-sub");

  let activeList = adminRosterStudents;
  if (activePeopleTab === "mentors") activeList = adminRosterMentors;
  else if (activePeopleTab === "unassigned") activeList = unassignedStudents;

  if (avatarStack) {
    if (activeList.length === 0) {
      avatarStack.innerHTML = `<span class="avatar-stack-circle counter">0</span>`;
    } else {
      const firstThree = activeList.slice(0, 3);
      const remaining = activeList.length - firstThree.length;
      avatarStack.innerHTML =
        firstThree
          .map((p) => `<span class="avatar-stack-circle">${escapeHtml(getInitials(p.name || p._id))}</span>`)
          .join("") +
        (remaining > 0 ? `<span class="avatar-stack-circle counter">+${remaining}</span>` : "");
    }
  }

  if (headlineEl && subEl) {
    if (activePeopleTab === "mentors") {
      headlineEl.textContent = t("peoplePreviewActiveMentors", { count: adminRosterMentors.length });
      subEl.textContent = t("peoplePreviewTotalStudentsSupported", { count: adminRosterStudents.length });
    } else if (activePeopleTab === "unassigned") {
      headlineEl.textContent = t("peoplePreviewUnassignedStudents", { count: unassignedStudents.length });
      subEl.textContent = t("peoplePreviewAssignMentorSub");
    } else {
      headlineEl.textContent = t("peoplePreviewIntlStudents", { count: adminRosterStudents.length });
      subEl.textContent = t("peoplePreviewAvgCompletionSub", { pct: avgCompletionPct });
    }
  }

  syncPeopleRosterAccordionUI();
  renderDetailedRosterTable();
}

function getMentorSubmittedSessionsTotal(mentorId) {
  return adminReportsList
    .filter((r) => String(r.mentorId || "").toLowerCase() === String(mentorId || "").toLowerCase())
    .reduce((sum, r) => sum + getReportSessionCount(r), 0);
}

function renderDetailedRosterTable() {
  const listEl = document.getElementById("roster-students-list");
  const deleteBtn = document.getElementById("btn-delete-selected-students");
  const deleteLabel = document.getElementById("label-delete-selected-students");
  if (!listEl) return;

  syncCountryFilterDropdown();
  syncDepartmentFilterDropdown();

  if (!isPeopleRosterExpanded) {
    listEl.innerHTML = "";
    return;
  }

  const q = (document.getElementById("admin-search-students")?.value || "").trim().toLowerCase();
  const countrySelectVal = (
    document.getElementById("admin-filter-country")?.value ||
    adminCountryFilter ||
    "all"
  ).toLowerCase();
  adminCountryFilter = countrySelectVal;

  const deptSelectVal = (
    document.getElementById("admin-filter-department")?.value ||
    adminDepartmentFilter ||
    "all"
  ).toLowerCase();
  adminDepartmentFilter = deptSelectVal;

  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  let records = [];
  if (activePeopleTab === "mentors") {
    records = adminRosterMentors;
  } else if (activePeopleTab === "unassigned") {
    records = adminRosterStudents.filter((s) => isStudentUnassigned(s, activeMentorIdSet));
  } else {
    records = adminRosterStudents;
  }

  const filtered = records.filter((r) => {
    if (countrySelectVal !== "all") {
      const personCountryKey = normalizeCountryKey(r.country);
      if (personCountryKey !== countrySelectVal) return false;
    }
    if (deptSelectVal !== "all") {
      const personDeptKey = normalizeDepartmentKey(r.department);
      if (personDeptKey !== deptSelectVal) return false;
    }
    if (!q) return true;
    const isUnassignedRow = r.role === "student" && isStudentUnassigned(r, activeMentorIdSet);
    const effectiveMentorId = isUnassignedRow ? "unassigned" : String(r.mentorId || "").toLowerCase();
    const countryText = String(r.country || "").toLowerCase();
    const deptText = String(r.department || "").toLowerCase();
    const emailText = String(r.email || "").toLowerCase();
    return (
      String(r._id || "").toLowerCase().includes(q) ||
      String(r.name || "").toLowerCase().includes(q) ||
      countryText.includes(q) ||
      deptText.includes(q) ||
      emailText.includes(q) ||
      effectiveMentorId.includes(q)
    );
  });

  // Clean up selected IDs that no longer exist
  const validIds = new Set(records.map((r) => r._id));
  Array.from(selectedRosterIds).forEach((id) => {
    if (!validIds.has(id)) selectedRosterIds.delete(id);
  });

  if (deleteBtn) deleteBtn.disabled = selectedRosterIds.size === 0;
  if (deleteLabel) {
    deleteLabel.textContent = t("btnDeleteSelectedStudents", { count: selectedRosterIds.size });
  }

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div style="padding: 28px; text-align: center; color: #94a3b8; font-size: 13.5px;">
        ${escapeHtml(t("noRecordsFoundInView"))}
      </div>
    `;
    return;
  }

  if (activePeopleTab === "mentors") {
    const checkedMonths = getActiveCheckedMonthsForSemester(
      adminSelectedSemester,
      adminSelectedAcademicYear,
      adminReportsList
    );
    const activeSemesterMonths = getSemesterMonths(adminSelectedSemester, adminSelectedAcademicYear);
    const currentFocusMonth =
      adminSelectedReportMonth || checkedMonths[0] || activeSemesterMonths[0];
    listEl.innerHTML = `
      <table class="clean-admin-table">
        <thead>
          <tr>
            <th style="width: 38px;"><input type="checkbox" id="roster-select-all-cb" /></th>
            <th>${escapeHtml(t("thMentor"))}</th>
            <th>${escapeHtml(t("thMentorId"))}</th>
            <th>${escapeHtml(t("thPhone"))}</th>
            <th>${escapeHtml(t("thAssignedMentees"))}</th>
            ${FILES_ENABLED ? `<th>${escapeHtml(t("thMonthlyProgress", { month: currentFocusMonth }))}</th>` : ""}
            <th>${escapeHtml(t("thAction"))}</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((m) => {
              const menteeCount = adminRosterStudents.filter(
                (s) => String(s.mentorId || "").toLowerCase() === String(m._id).toLowerCase()
              ).length;
              const monthAgg = getMentorMonthAggregatedData(m._id, currentFocusMonth, adminReportsList);
              const mFiles = monthAgg.filesCount;
              const isChecked = selectedRosterIds.has(m._id) ? "checked" : "";
              const mCountryLabel = formatCountryLabel(m.country);
              const mDeptLabel = formatDepartmentLabel(m.department);
              return `
                <tr>
                  <td><input type="checkbox" class="roster-row-cb" data-id="${escapeHtml(m._id)}" ${isChecked} /></td>
                  <td>
                    <div class="table-student-cell">
                      <div class="table-avatar-sm">${escapeHtml(getInitials(m.name || m._id))}</div>
                      <div class="table-student-info">
                        <strong>${escapeHtml(m.name || m._id)}</strong>
                        <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center;">
                          ${
                            mCountryLabel
                              ? `<span class="country-badge-pill">🌍 ${escapeHtml(mCountryLabel)}</span>`
                              : ""
                          }
                          <span class="dept-badge-pill ${mDeptLabel ? "" : "unassigned-dept"}">
                            🏛️ ${escapeHtml(mDeptLabel || t("generalMentorBadge"))}
                          </span>
                        </div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <strong>${escapeHtml(m._id)}</strong>
                  </td>
                  <td>${escapeHtml(m.phone || "—")}</td>
                  <td><span class="status-pill-badge approved">${escapeHtml(t("studentsCountBadge", { count: menteeCount }))}</span></td>
                  ${
                    FILES_ENABLED
                      ? `<td>
                          <span class="status-pill-badge ${mFiles >= MONTH_MAX_SESSIONS ? "approved" : "pending"}">
                            ${escapeHtml(t("filesSubmittedCount", { count: mFiles, max: MONTH_MAX_SESSIONS }))}
                          </span>
                        </td>`
                      : ""
                  }
                  <td>
                    <div class="table-action-btns">
                      <button type="button" class="btn-table-action" data-chat-person="${escapeHtml(m._id)}" data-chat-name="${escapeHtml(m.name || m._id)}">${escapeHtml(t("btnMessageShort"))}</button>
                      <button type="button" class="btn-table-action" data-reset-password="${escapeHtml(m._id)}" data-reset-name="${escapeHtml(m.name || m._id)}">🔑 ${escapeHtml(t("btnResetPasswordShort"))}</button>
                      <button type="button" class="btn-table-action" style="color: #dc2626;" data-delete-person="${escapeHtml(m._id)}">🗑️</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  } else {
    listEl.innerHTML = `
      <table class="clean-admin-table">
        <thead>
          <tr>
            <th style="width: 38px;"><input type="checkbox" id="roster-select-all-cb" /></th>
            <th>${escapeHtml(t("thStudentAndDept"))}</th>
            <th>${escapeHtml(t("thStudentId"))}</th>
            <th>${escapeHtml(t("thAssignedMentor"))}</th>
            <th>${escapeHtml(t("thProgress"))}</th>
            <th>${escapeHtml(t("thArcStatus"))}</th>
            <th>${escapeHtml(t("thAction"))}</th>
          </tr>
        </thead>
        <tbody>
          ${filtered
            .map((s) => {
              const cl = adminChecklistsMap[s._id] || { tasks: {}, taskDocs: {} };
              const doneCount = CORE_TASKS.filter((k) => Boolean(cl.tasks?.[k])).length;
              const pct = Math.round((doneCount / CORE_TASKS.length) * 100);
              const arcReceived = isStudentArcReceived(cl);
              const arcBadgeClass = arcReceived ? "approved" : "rejected";
              const arcStatusLabel = arcReceived
                ? t("arcReceiptStatusReceived")
                : t("arcReceiptStatusNotReceived");
              const isChecked = selectedRosterIds.has(s._id) ? "checked" : "";
              const sCountryLabel = formatCountryLabel(s.country);
              const sDeptLabel = formatDepartmentLabel(s.department);

              // Sort mentors by Priority: Same Country & Dept (1) -> Same Country (2) -> Same Dept (3) -> Other (4)
              const sortedMentorsForStudent = sortMentorsForStudent(
                adminRosterMentors.map((m) => ({ ...m, id: m._id })),
                sCountryLabel,
                sDeptLabel
              );

              const mentorOptions =
                `<option value="">${escapeHtml(t("unassignedOption"))}</option>` +
                sortedMentorsForStudent
                  .map(({ mentor: m, matchTier }) => {
                    const mCountry = formatCountryLabel(m.country);
                    const mDept = formatDepartmentLabel(m.department);
                    const tierTag =
                      matchTier === 1
                        ? ` ★ ${t("recommendedSameCountryDept")}`
                        : matchTier === 2
                          ? ` · ${t("sameCountryMatch")}`
                          : matchTier === 3
                            ? ` · ${t("sameDepartmentMatch")}`
                            : "";
                    const metaParts = [m._id, mCountry, mDept].filter(Boolean).join(" · ");
                    return `<option value="${escapeHtml(m._id)}" ${
                      String(s.mentorId || "").toLowerCase() === String(m._id).toLowerCase() ? "selected" : ""
                    }>${escapeHtml(m.name || m._id)} (${escapeHtml(metaParts)})${escapeHtml(tierTag)}</option>`;
                  })
                  .join("");

              return `
                <tr data-student-row-id="${escapeHtml(s._id)}" data-student-country="${escapeHtml(sCountryLabel)}" data-student-department="${escapeHtml(sDeptLabel)}">
                  <td><input type="checkbox" class="roster-row-cb" data-id="${escapeHtml(s._id)}" ${isChecked} /></td>
                  <td>
                    <div class="table-student-cell">
                      <div class="table-avatar-sm">${escapeHtml(getInitials(s.name || s._id))}</div>
                      <div class="table-student-info">
                        <strong>${escapeHtml(s.name || s._id)}</strong>
                        <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center;">
                          ${
                            sCountryLabel
                              ? `<span class="country-badge-pill">🌍 ${escapeHtml(sCountryLabel)}</span>`
                              : ""
                          }
                          <span class="dept-badge-pill ${sDeptLabel ? "" : "unassigned-dept"}">
                            🎓 ${escapeHtml(sDeptLabel || t("unassignedDeptBadge"))}
                          </span>
                        </div>
                        ${
                          s.email
                            ? `<span style="font-size: 11px; color: #64748b;">${escapeHtml(s.email)}</span>`
                            : ""
                        }
                      </div>
                    </div>
                  </td>
                  <td>
                    <strong>${escapeHtml(s._id)}</strong>
                  </td>
                  <td>
                    <select class="checklist-filter-select inline-mentor-assign" data-stu-id="${escapeHtml(s._id)}" style="font-size: 12px; padding: 4px 8px;">
                      ${mentorOptions}
                    </select>
                  </td>
                  <td>
                    <strong>${pct}%</strong> <span style="font-size: 11.5px; color: #64748b;">(${doneCount}/${CORE_TASKS.length})</span>
                  </td>
                  <td>
                    <span class="status-pill-badge ${arcBadgeClass}">
                      ${escapeHtml(arcStatusLabel)}
                    </span>
                  </td>
                  <td>
                    <div class="table-action-btns">
                      <button type="button" class="btn-table-action" data-reset-password="${escapeHtml(s._id)}" data-reset-name="${escapeHtml(s.name || s._id)}">🔑 ${escapeHtml(t("btnResetPasswordShort"))}</button>
                      <button type="button" class="btn-table-action" style="color: #dc2626;" data-delete-person="${escapeHtml(s._id)}">🗑️</button>
                    </div>
                  </td>
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    `;
  }

  // Bind Select All & Row Checkboxes
  const selectAllCb = document.getElementById("roster-select-all-cb");
  if (selectAllCb) {
    selectAllCb.checked = filtered.length > 0 && filtered.every((r) => selectedRosterIds.has(r._id));
    selectAllCb.addEventListener("change", () => {
      filtered.forEach((r) => {
        if (selectAllCb.checked) selectedRosterIds.add(r._id);
        else selectedRosterIds.delete(r._id);
      });
      renderDetailedRosterTable();
    });
  }

  listEl.querySelectorAll(".roster-row-cb").forEach((cb) => {
    cb.addEventListener("change", () => {
      const id = cb.getAttribute("data-id");
      if (cb.checked) selectedRosterIds.add(id);
      else selectedRosterIds.delete(id);
      renderDetailedRosterTable();
    });
  });

  // Bind Inline Mentor Assignment Dropdown
  listEl.querySelectorAll(".inline-mentor-assign").forEach((sel) => {
    const initialMentorId = normalizeMentorIdValue(sel.value);
    sel.addEventListener("change", async () => {
      const sId = String(sel.getAttribute("data-stu-id") || "").trim().toLowerCase();
      const newMentorId = normalizeMentorIdValue(sel.value);
      const performMentorAssign = async () => {
        try {
          await dbSetDoc("roster", sId, { mentorId: newMentorId }, true, { onRetry: performMentorAssign });
          await dbSetDoc("checklists", sId, { mentorId: newMentorId }, true, { onRetry: performMentorAssign });
          if (initialMentorId && initialMentorId !== newMentorId) {
            await ensureMentorGroupChatSynced(initialMentorId);
          }
          if (newMentorId) {
            await ensureMentorGroupChatSynced(newMentorId);
          }
          await loadAdminDashboard();
          showToast(t("toastMentorUpdatedTitle"), t("toastMentorUpdatedMsg", { id: sId }), "success");
        } catch (_) {
          sel.value = initialMentorId;
        }
      };
      await performMentorAssign();
    });
  });

  // Bind Mentor Chat (Admin -> Mentor ONLY) & Single Delete
  listEl.querySelectorAll("[data-chat-person]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-chat-person");
      if (!isMessengerPairAuthorized(currentRole, currentUserId, targetId)) {
        showToast(t("toastAccessRestrictedTitle"), t("toastAdminOnlyMentorChatMsg"), "error");
        return;
      }
      openChatModal(targetId, btn.getAttribute("data-chat-name"), t("mentorRoleLabelShort"));
    });
  });

  listEl.querySelectorAll("[data-delete-person]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-delete-person");
      const idLower = String(id || "").toLowerCase();
      const performDeletePerson = async () => {
        try {
          await dbDeleteDoc("roster", id, { onRetry: performDeletePerson });
          await dbDeleteDoc("checklists", id, { onRetry: performDeletePerson });
          await cascadeDeleteReportsForMentors([idLower]);

          // If a mentor was deleted, clear mentorId on any students previously assigned to them
          const affectedStudents = adminRosterStudents.filter(
            (s) => String(s.mentorId || "").toLowerCase() === idLower
          );
          for (const stu of affectedStudents) {
            await dbSetDoc("roster", stu._id, { mentorId: "" }, true, { onRetry: performDeletePerson });
            await dbSetDoc("checklists", stu._id, { mentorId: "" }, true, { onRetry: performDeletePerson });
          }

          selectedRosterIds.delete(id);
          await loadAdminDashboard();
          showToast(t("deleteSuccess"), t("removedFromRosterMsg", { id }), "info");
        } catch (_) {}
      };
      await performDeletePerson();
    });
  });

  listEl.querySelectorAll("[data-reset-password]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const personId = String(btn.getAttribute("data-reset-password") || "").trim().toLowerCase();
      if (!personId) return;
      await runAdminCredentialsAction({
        fnName: "resetUserPassword",
        payload: { id: personId },
        mode: "reset",
        triggerBtn: btn,
        busyKey: "resettingPasswordShort"
      });
    });
  });
}

// ---------- ADMIN ACCOUNT PROVISIONING & PASSWORD RESET (<id>@ks) ----------
let pendingCsvProvisionIds = [];
let isAccountOperationRunning = false;

async function invokeAdminAccountCallable(fnName, payload = {}) {
  if (currentRole !== "admin") {
    throw new Error("Admin session required.");
  }
  const callable = httpsCallable(functions, fnName);
  const res = await callable(payload);
  return res.data;
}

async function runAdminCredentialsAction({
  fnName,
  payload = {},
  mode = "provision",
  triggerBtn = null,
  busyKey = "provisioningAccountsBtnBusy"
}) {
  if (isAccountOperationRunning || currentRole !== "admin") return;
  isAccountOperationRunning = true;
  const origHtml = triggerBtn ? triggerBtn.innerHTML : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = t(busyKey);
  }
  try {
    const data = await invokeAdminAccountCallable(fnName, payload);
    if (mode === "reset" && data && data.id) {
      showToast(
        t("toastPasswordResetTitle"),
        t("toastPasswordResetMsg", {
          id: data.id,
          password: data.initialPassword || `${String(data.id).replace(/^a(?=\d)/i, "")}@ks`
        }),
        "success"
      );
    } else {
      const list = Array.isArray(data) ? data : [];
      if (list.length > 0) {
        showToast(
          t("toastAccountsCreatedTitle"),
          t("toastAccountsCreatedMsg", { count: list.length }),
          "success"
        );
      } else {
        showToast(t("toastAccountsCreatedTitle"), t("toastNoNewAccountsMsg"), "info");
      }
    }
  } catch (err) {
    const code = String(err?.code || err?.message || "unknown");
    console.error(`[Accounts] Callable ${fnName} failed:`, err?.code, err?.message, err);
    const msgKey = code.includes("permission-denied")
      ? "errAccountPermissionDenied"
      : "errAccountCallableFailed";
    showToast(t("syncErrorTitle"), t(msgKey, { code }), "error");
  } finally {
    isAccountOperationRunning = false;
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = origHtml;
    }
  }
}

document.getElementById("btn-provision-accounts")?.addEventListener("click", async (e) => {
  await runAdminCredentialsAction({
    fnName: "provisionAccounts",
    payload: {},
    mode: "provision",
    triggerBtn: e.currentTarget,
    busyKey: "provisioningAccountsBtnBusy"
  });
});

let isMigrationOperationRunning = false;

async function runAdminMigrationCallable({
  fnName,
  triggerBtn,
  busyKey,
  titleKey,
  msgKey,
  afterSuccess
}) {
  if (isMigrationOperationRunning) return;
  isMigrationOperationRunning = true;
  const origHtml = triggerBtn ? triggerBtn.innerHTML : "";
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.innerHTML = `<span class="btn-spinner"></span><span>${escapeHtml(t(busyKey))}</span>`;
  }
  try {
    const fn = httpsCallable(functions, fnName);
    const res = await fn({});
    const summary = res?.data || {};
    showToast(t(titleKey), t(msgKey, summary), "success");
    if (typeof afterSuccess === "function") {
      await afterSuccess(summary);
    }
  } catch (err) {
    console.error(`[Migration] ${fnName} failed:`, err?.code, err?.message, err);
    const code = String(err?.code || err?.message || "unknown").replace(/^functions\//, "");
    const errMsgKey = code.includes("permission-denied") ? "errAccountPermissionDenied" : "errMigrationFailed";
    showToast(t("syncErrorTitle"), t(errMsgKey, { code }), "error");
  } finally {
    isMigrationOperationRunning = false;
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.innerHTML = origHtml;
    }
  }
}

document.getElementById("btn-migrate-legacy-files")?.addEventListener("click", async (e) => {
  await runAdminMigrationCallable({
    fnName: "migrateLegacyFiles",
    triggerBtn: e.currentTarget,
    busyKey: "migratingLegacyFiles",
    titleKey: "toastMigrateLegacyFilesTitle",
    msgKey: "toastMigrateLegacyFilesMsg",
    afterSuccess: async () => {
      resolvedStorageUrlCache.clear();
      await loadAdminDashboard();
    }
  });
});

document.getElementById("btn-migrate-legacy-chats")?.addEventListener("click", async (e) => {
  await runAdminMigrationCallable({
    fnName: "migrateLegacyChats",
    triggerBtn: e.currentTarget,
    busyKey: "migratingLegacyChats",
    titleKey: "toastMigrateLegacyChatsTitle",
    msgKey: "toastMigrateLegacyChatsMsg",
    afterSuccess: async () => {
      await renderMessengerThreadsList();
      await refreshMessengerUnreadBadges(false, { useSnapshot: true });
    }
  });
});

// People Tabs Switching & Single-Tab Accordion Toggle ("Students [X] ▼/▲", "Mentors [X]", "Unassigned [X]")
document.querySelectorAll("[data-people-tab]").forEach((btn) => {
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    const clickedTab = btn.getAttribute("data-people-tab") || "students";
    togglePeopleRosterAccordion(clickedTab);
  });
});

document.getElementById("admin-search-students")?.addEventListener("input", renderDetailedRosterTable);
document.getElementById("admin-filter-country")?.addEventListener("change", (e) => {
  adminCountryFilter = (e.target?.value || "all").toLowerCase();
  renderDetailedRosterTable();
});
document.getElementById("admin-filter-department")?.addEventListener("change", (e) => {
  adminDepartmentFilter = (e.target?.value || "all").toLowerCase();
  renderDetailedRosterTable();
});
document.getElementById("roster-country")?.addEventListener("input", () => {
  populateAddPersonMentorDropdown();
});
document.getElementById("roster-department")?.addEventListener("input", () => {
  populateAddPersonMentorDropdown();
});

// Bulk Delete Selected Students / Mentors (Batched 200 records = 400 ops per commit)
let isBulkDeleteRunning = false;
document.getElementById("btn-delete-selected-students")?.addEventListener("click", async (e) => {
  if (isBulkDeleteRunning) return;
  const ids = Array.from(selectedRosterIds);
  if (ids.length === 0) return;

  const btn = e.currentTarget;
  const labelEl = document.getElementById("label-delete-selected-students");
  const origLabel = labelEl ? labelEl.textContent : "";
  isBulkDeleteRunning = true;
  if (btn) btn.disabled = true;

  const performBatchDelete = async () => {
    try {
      const deletedLowerSet = new Set(ids.map((id) => String(id || "").toLowerCase()));
      const deletedMentorIds = adminRosterMentors
        .map((m) => String(m._id || "").toLowerCase())
        .filter((mId) => deletedLowerSet.has(mId));

      const DELETE_BATCH_SIZE = 200; // 200 * 2 docs = 400 ops (< Firestore 500 cap)
      for (let start = 0; start < ids.length; start += DELETE_BATCH_SIZE) {
        const chunk = ids.slice(start, start + DELETE_BATCH_SIZE);
        if (labelEl) {
          labelEl.textContent = `🗑️ Deleting ${Math.min(start + chunk.length, ids.length)} / ${ids.length}...`;
        }
        const batch = writeBatch(db);
        chunk.forEach((id) => {
          batch.delete(doc(db, "roster", id));
          batch.delete(doc(db, "checklists", id));
          scopedRosterCache.delete(String(id || "").toLowerCase());
        });
        await batch.commit();
      }

      if (deletedMentorIds.length > 0) {
        await cascadeDeleteReportsForMentors(deletedMentorIds);

        // Unassign any remaining students who were assigned to a deleted mentor (also batched)
        const affectedStudents = adminRosterStudents.filter(
          (s) =>
            !deletedLowerSet.has(String(s._id || "").toLowerCase()) &&
            deletedLowerSet.has(String(s.mentorId || "").toLowerCase())
        );
        for (let start = 0; start < affectedStudents.length; start += DELETE_BATCH_SIZE) {
          const chunk = affectedStudents.slice(start, start + DELETE_BATCH_SIZE);
          const batch = writeBatch(db);
          chunk.forEach((stu) => {
            batch.set(doc(db, "roster", stu._id), { mentorId: "" }, { merge: true });
            batch.set(doc(db, "checklists", stu._id), { mentorId: "" }, { merge: true });
          });
          await batch.commit();
        }
      }

      selectedRosterIds.clear();
      await loadAdminDashboard();
      showToast(t("deleteSelectedSuccess", { count: ids.length }), "", "success");
    } catch (err) {
      console.error("[BulkDelete] Failed:", err?.code, err?.message, err);
      showToast(
        t("syncErrorTitle"),
        t("syncErrorWithCode", { code: err?.code || err?.message || "unknown" }),
        "error"
      );
    } finally {
      isBulkDeleteRunning = false;
      if (labelEl) labelEl.textContent = origLabel;
      if (btn) btn.disabled = selectedRosterIds.size === 0;
    }
  };

  await performBatchDelete();
});

// ---------- INTERACTIVE NEEDS ATTENTION ROWS ----------
document.getElementById("btn-attention-arc")?.addEventListener("click", () => {
  isPendingArcReceiptExpanded = true;
  syncPendingArcReceiptAccordionUI();
  renderAdminArcFollowupSection();
  navigateToPortalSection("arc-followup", { scroll: true });
  showToast(t("toastArcStatusTitle"), t("toastArcStatusMsg"), "info");
});

document.getElementById("btn-attention-reports")?.addEventListener("click", () => {
  if (!FILES_ENABLED) return;
  navigateToPortalSection("reports", { scroll: true });
});

document.getElementById("btn-attention-unassigned")?.addEventListener("click", () => {
  activePeopleTab = "unassigned";
  selectedRosterIds.clear();
  setPeopleRosterExpanded(true);
  renderAdminAll();
  navigateToPortalSection("people", { scroll: true });
});

// ---------- ADD PERSON MODAL (STUDENT OR MENTOR WITH DEPARTMENT) ----------
function closeAddPersonModal({ syncHistory = true } = {}) {
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "add-person")
  ) {
    navHistory.dismissModal("add-person");
    return;
  }
  const modal = document.getElementById("add-person-modal");
  if (modal) modal.style.display = "none";
}

["btn-open-add-person", "btn-open-add-person-top"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    const modal = document.getElementById("add-person-modal");
    if (modal) modal.style.display = "flex";
    if (typeof navHistory !== "undefined") navHistory.pushModal("add-person");
  });
});

["add-person-modal-close", "add-person-cancel-btn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeAddPersonModal();
  });
});

document.getElementById("roster-role")?.addEventListener("change", (e) => {
  const role = e.target.value;
  const phoneGroup = document.getElementById("roster-phone-group");
  const mentorGroup = document.getElementById("roster-mentor-group");
  if (phoneGroup) phoneGroup.style.display = role === "mentor" ? "block" : "none";
  if (mentorGroup) mentorGroup.style.display = role === "student" ? "block" : "none";
});

document.getElementById("add-person-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const role = document.getElementById("roster-role")?.value || "student";
  const userId = (document.getElementById("roster-id")?.value || "").trim().toLowerCase();
  const name = (document.getElementById("roster-name")?.value || "").trim();
  const country = formatCountryLabel(document.getElementById("roster-country")?.value || "");
  const department = formatDepartmentLabel(document.getElementById("roster-department")?.value || "");
  const email = (document.getElementById("roster-email")?.value || "").trim();
  const phone = (document.getElementById("roster-phone")?.value || "").trim();
  let mentorId = normalizeMentorIdValue(document.getElementById("roster-mentor-id")?.value || "");

  if (!userId || !name) {
    showToast(t("toastMissingFieldsTitle"), t("toastMissingFieldsMsg"), "error");
    return;
  }

  let deptWarningMsg = "";
  if (role === "student") {
    const stuDeptKey = normalizeDepartmentKey(department);
    if (mentorId) {
      const targetMentor = adminRosterMentors.find(
        (m) => String(m._id || "").toLowerCase() === mentorId.toLowerCase()
      );
      const menDeptKey = normalizeDepartmentKey(targetMentor?.department);
      if (targetMentor && stuDeptKey && menDeptKey && stuDeptKey !== menDeptKey) {
        deptWarningMsg = t("deptMismatchNoteMsg", {
          mentorName: targetMentor.name || targetMentor._id,
          mentorDept: targetMentor.department,
          studentName: name,
          studentDept: department
        });
      }
    } else if (country || stuDeptKey) {
      // Auto-assign by Priority: 1. Country + Dept -> 2. Country -> 3. Dept fallback
      const loadCountMap = new Map();
      adminRosterMentors.forEach((m) => {
        const mId = String(m._id || "").toLowerCase();
        const currentLoad = adminRosterStudents.filter(
          (s) => String(s.mentorId || "").toLowerCase() === mId
        ).length;
        loadCountMap.set(mId, currentLoad);
      });
      mentorId = pickBalancedMentorForStudent({
        studentCountry: country,
        studentDepartment: department,
        mentors: adminRosterMentors.map((m) => ({
          id: String(m._id || "").toLowerCase(),
          name: m.name,
          country: m.country,
          department: m.department,
          active: true
        })),
        loadCountMap
      });
    }
  }

  const nowIso = new Date().toISOString();
  const record = {
    role,
    name,
    country,
    department,
    email,
    phone: role === "mentor" ? phone : "",
    mentorId: role === "student" ? mentorId : "",
    createdAt: nowIso
  };

  const performAddPerson = async () => {
    try {
      await dbSetDoc("roster", userId, record, true, { onRetry: performAddPerson });
      if (role === "student") {
        const existingCl = await dbGetDoc("checklists", userId);
        if (!existingCl) {
          await dbSetDoc(
            "checklists",
            userId,
            {
              name,
              role: "student",
              mentorId,
              tasks: {},
              taskDocs: {},
              arc_received: false,
              arcReceivedAt: null,
              createdAt: nowIso
            },
            true,
            { onRetry: performAddPerson }
          );
        } else {
          await dbSetDoc("checklists", userId, { mentorId }, true, { onRetry: performAddPerson });
        }
      }

      if (role === "mentor") {
        await ensureMentorGroupChatSynced(userId, { mentorName: name, assignedStudentIds: [] });
      } else if (role === "student" && mentorId) {
        await ensureMentorGroupChatSynced(mentorId);
      }

      document.getElementById("add-person-form")?.reset();
      closeAddPersonModal();

      // Automatically provision Firebase Auth account with deterministic `<id>@ks` password
      try {
        await invokeAdminAccountCallable("provisionAccounts", { ids: [userId] });
      } catch (provErr) {
        console.warn("[AddPerson] Auto-provision skipped:", provErr?.message || provErr);
      }

      activePeopleTab = role === "mentor" ? "mentors" : "students";
      await loadAdminDashboard();

      if (deptWarningMsg) {
        showToast(t("toastDeptMismatchWarningTitle"), deptWarningMsg, "warning");
      } else {
        const deptPart = department ? t("deptPartFormat", { dept: department }) : "";
        const mentorPart =
          role === "student"
            ? t("mentorPartFormat", { mentor: mentorId || t("unassignedLabel") })
            : "";
        showToast(
          role === "mentor"
            ? t("toastAddedMentorTitle", { name })
            : t("toastAddedStudentTitle", { name }),
          t("toastAddedPersonDetailsMsg", { id: userId, deptPart, mentorPart }),
          "success"
        );
      }
    } catch (_) {}
  };

  await performAddPerson();
});

// ---------- DUAL-ROLE CSV IMPORT (STUDENTS | MENTORS), HEADER AUTO-DETECTION & DEPARTMENT ROUND-ROBIN ----------
function syncImportRosterCardUI() {
  const isMentors = activeImportRole === "mentors";

  const stuBtn = document.getElementById("import-role-btn-students");
  const menBtn = document.getElementById("import-role-btn-mentors");
  if (stuBtn) {
    stuBtn.classList.toggle("active", !isMentors);
    stuBtn.setAttribute("aria-selected", String(!isMentors));
  }
  if (menBtn) {
    menBtn.classList.toggle("active", isMentors);
    menBtn.setAttribute("aria-selected", String(isMentors));
  }

  document.querySelectorAll("[data-import-role]").forEach((btn) => {
    const roleAttr = btn.getAttribute("data-import-role");
    const isActive = roleAttr === activeImportRole;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", String(isActive));
  });

  const titleEl = document.getElementById("import-roster-title");
  const subEl = document.getElementById("import-roster-sub");
  const schemaHintEl = document.getElementById("csv-schema-hint");
  const templateLinkEl = document.getElementById("link-download-csv-template");

  if (isMentors) {
    if (titleEl) titleEl.textContent = t("importMentorRosterTitle");
    if (subEl) subEl.textContent = t("importMentorRosterSub");
    if (schemaHintEl) schemaHintEl.textContent = "mentor_id,name,country,department,phone";
    if (templateLinkEl) templateLinkEl.textContent = t("downloadMentorCsvTemplate");
  } else {
    if (titleEl) titleEl.textContent = t("importRosterTitle");
    if (subEl) subEl.textContent = t("importRosterSub");
    if (schemaHintEl) schemaHintEl.textContent = "student_id,name,country,department,mentor_id";
    if (templateLinkEl) templateLinkEl.textContent = t("downloadCsvTemplate");
  }
}

function setImportRosterRole(role) {
  activeImportRole = role === "mentors" ? "mentors" : "students";
  syncImportRosterCardUI();
}

function getCsvTemplateForRole(role = activeImportRole) {
  if (role === "mentors") {
    return [
      "mentor_id,name,country,department,phone",
      "m01,Test Mentor One,India,Global Business,01012345678",
      "m02,Test Mentor Two,Bangladesh,Computer Science,01023456789",
      "m03,Test Mentor Three,Pakistan,Media & Communication,01034567890"
    ].join("\n");
  }
  return [
    "student_id,name,country,department,mentor_id",
    "a2024691204,Test Student One,India,Global Business,",
    "a2024691205,Test Student Two,Bangladesh,Computer Science,",
    "a2024691206,Test Student Three,Sri Lanka,Media & Communication,"
  ].join("\n");
}

function isValidMentorPhone(phone) {
  return /^010\d{8}$/.test(String(phone || "").trim());
}

function parseCsvRow(line) {
  const result = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  result.push(cur.trim());
  return result.map((c) => c.replace(/^"|"$/g, "").trim());
}

function openCsvImportFeedbackModal(summary) {
  if (!summary) return;
  const modalEl = document.getElementById("csv-import-feedback-modal");
  const titleEl = document.getElementById("csv-feedback-modal-title");
  const msgEl = document.getElementById("csv-feedback-modal-message");
  const metaEl = document.getElementById("csv-feedback-modal-meta");

  if (titleEl) {
    titleEl.textContent =
      summary.detectedRole === "mentors"
        ? t("mentorRosterImportCompleteTitle")
        : t("studentRosterImportCompleteTitle");
  }
  if (msgEl) {
    msgEl.textContent = summary.confirmationMessage || "";
  }
  if (metaEl) {
    const warnings = [
      ...(summary.departmentMismatchWarnings || []),
      ...(summary.phoneValidationErrors || [])
    ];
    const deptItems = Object.entries(summary.departmentBreakdown || {})
      .map(([dept, info]) =>
        summary.detectedRole === "mentors"
          ? escapeHtml(t("deptMentorsCountItem", { dept, total: info.total }))
          : escapeHtml(t("deptAssignedCountItem", { dept, assigned: info.assigned, total: info.total }))
      )
      .join(" · ");

    const warningsHtml =
      warnings.length > 0
        ? `<ul class="csv-import-warnings-list" style="margin-top: 8px;">${warnings
            .map((w) => `<li>${escapeHtml(w)}</li>`)
            .join("")}</ul>`
        : "";

    metaEl.innerHTML = `${deptItems ? `<div>${deptItems}</div>` : ""}${warningsHtml}`;
  }
  const importedIds = Array.isArray(summary.importedIds) ? summary.importedIds : [];
  pendingCsvProvisionIds = importedIds;
  const promptEl = document.getElementById("csv-feedback-provision-prompt");
  const provisionBtn = document.getElementById("btn-csv-provision-accounts");
  const showPrompt = importedIds.length > 0 && !summary.autoProvisioned;
  if (promptEl) promptEl.style.display = showPrompt ? "block" : "none";
  if (provisionBtn) provisionBtn.style.display = showPrompt ? "inline-flex" : "none";
  if (modalEl) {
    modalEl.style.display = "flex";
    if (typeof navHistory !== "undefined") navHistory.pushModal("csv-feedback");
  }
}

function closeCsvImportFeedbackModal({ syncHistory = true } = {}) {
  pendingCsvProvisionIds = [];
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "csv-feedback")
  ) {
    navHistory.dismissModal("csv-feedback");
    return;
  }
  const modalEl = document.getElementById("csv-import-feedback-modal");
  if (modalEl) modalEl.style.display = "none";
}

function renderCsvImportSummaryBanner(summary) {
  const bannerEl = document.getElementById("csv-import-summary-banner");
  if (!bannerEl) return;
  if (!summary) {
    bannerEl.style.display = "none";
    bannerEl.innerHTML = "";
    return;
  }

  const allWarnings = [
    ...(summary.departmentMismatchWarnings || []),
    ...(summary.phoneValidationErrors || [])
  ];
  const hasWarnings = allWarnings.length > 0;
  bannerEl.className = `csv-import-summary-banner${hasWarnings ? " has-warnings" : ""}`;
  bannerEl.style.display = "block";

  const deptBreakdownItems = Object.entries(summary.departmentBreakdown || {})
    .map(([dept, info]) =>
      summary.detectedRole === "mentors"
        ? escapeHtml(t("deptMentorsCountItem", { dept, total: info.total }))
        : escapeHtml(t("deptAssignedCountItem", { dept, assigned: info.assigned, total: info.total }))
    )
    .join(" · ");

  const warningListHtml = hasWarnings
    ? `<ul class="csv-import-warnings-list">
        ${allWarnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}
      </ul>`
    : "";

  bannerEl.innerHTML = `
    <strong>${escapeHtml(summary.confirmationMessage || t("bulkCsvImportSummaryTitle"))}</strong>
    ${
      summary.detectedRole === "students"
        ? `<div>
            ${escapeHtml(t("csvSummaryAutoAssignedLabel"))} <b>${summary.autoAssignedCount}</b> ·
            ${escapeHtml(t("csvSummaryExplicitMatchesLabel"))} <b>${summary.explicitValidAssignedCount}</b> ·
            ${escapeHtml(t("csvSummaryUnassignedFallbackLabel"))} <b>${summary.unassignedFallbackCount}</b>
            ${hasWarnings ? ` · ${escapeHtml(t("csvSummaryWarningsLabel"))} <b>${allWarnings.length}</b>` : ""}
          </div>`
        : hasWarnings
          ? `<div>${escapeHtml(t("csvSummaryValidationWarningsLabel"))} <b>${allWarnings.length}</b></div>`
          : ""
    }
    ${deptBreakdownItems ? `<div style="font-size: 11.5px; margin-top: 3px; opacity: 0.9;">${deptBreakdownItems}</div>` : ""}
    ${warningListHtml}
  `;
}

function isValidFirestoreDocId(id) {
  const s = String(id || "").trim();
  if (!s || s === "." || s === ".." || s.includes("/")) return false;
  if (/^__.*__$/.test(s)) return false;
  return new TextEncoder().encode(s).length <= 1500;
}

// Header-Based Auto-Detection & Department-Matching Round-Robin Engine
async function importRosterCsvText(text, options = {}) {
  const { onProgress = null } = options || {};
  const cleanText = String(text || "").replace(/^\uFEFF/, "");
  const lines = cleanText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error(t("errCsvNoRows"));
  }

  const firstRowCols = parseCsvRow(lines[0]);
  const firstRowLower = firstRowCols.map((c) => c.toLowerCase().trim());
  const isHeaderRow =
    firstRowLower.includes("student_id") ||
    firstRowLower.includes("mentor_id") ||
    firstRowLower.includes("country") ||
    firstRowLower.includes("phone") ||
    firstRowLower.includes("department") ||
    firstRowLower.includes("id") ||
    firstRowLower.includes("role") ||
    (firstRowLower[1] === "name" && firstRowLower.length >= 2);

  const headerMap = {};
  if (isHeaderRow) {
    firstRowLower.forEach((h, idx) => {
      headerMap[h] = idx;
    });
  }

  // Header-Based Auto-Detection:
  // 1. If headers include `phone` and `mentor_id` (and not `student_id`) -> Mentors CSV
  // 2. If headers include `student_id` and `department` -> Students CSV
  const isMentorCsvHeader =
    isHeaderRow &&
    "mentor_id" in headerMap &&
    "phone" in headerMap &&
    !("student_id" in headerMap);
  const isStudentCsvHeader =
    isHeaderRow && ("student_id" in headerMap || ("department" in headerMap && !isMentorCsvHeader));

  const startIdx = isHeaderRow ? 1 : 0;
  const parsedMentorsById = new Map();
  const parsedStudentsById = new Map();
  const phoneValidationErrors = [];
  const departmentMismatchWarnings = [];

  const pushMentorRow = (rowObj) => {
    if (!isValidFirestoreDocId(rowObj.id)) {
      departmentMismatchWarnings.push(t("errInvalidCsvIdSkipped", { id: rowObj.id || "(empty)" }));
      return;
    }
    parsedMentorsById.set(rowObj.id, rowObj);
  };

  const pushStudentRow = (rowObj) => {
    if (!isValidFirestoreDocId(rowObj.id)) {
      departmentMismatchWarnings.push(t("errInvalidCsvIdSkipped", { id: rowObj.id || "(empty)" }));
      return;
    }
    parsedStudentsById.set(rowObj.id, rowObj);
  };

  for (let i = startIdx; i < lines.length; i++) {
    const cols = parseCsvRow(lines[i]);
    if (cols.length < 2) continue;

    // Case 1: Header-Detected Mentor CSV (`mentor_id,name,country,department,phone` or legacy without country)
    if (isMentorCsvHeader) {
      const idIdx = headerMap.mentor_id ?? headerMap.id ?? 0;
      const nameIdx = headerMap.name ?? 1;
      const countryIdx = headerMap.country;
      const deptIdx = headerMap.department ?? headerMap.dept ?? (countryIdx !== undefined ? 3 : 2);
      const phoneIdx = headerMap.phone ?? (countryIdx !== undefined ? 4 : 3);
      const emailIdx = headerMap.email;

      const id = (cols[idIdx] || "").trim().toLowerCase();
      if (!id) continue;
      const name = (cols[nameIdx] || id).trim();
      const country = countryIdx !== undefined ? formatCountryLabel(cols[countryIdx] || "") : "";
      const department = deptIdx !== undefined ? formatDepartmentLabel(cols[deptIdx] || "") : "";
      const phone = (cols[phoneIdx] || "").trim();
      const email = emailIdx !== undefined ? (cols[emailIdx] || "").trim() : "";

      if (!isValidMentorPhone(phone)) {
        phoneValidationErrors.push(
          t("errInvalidMentorPhoneCsv", { name, id, phone })
        );
        continue;
      }

      pushMentorRow({ id, name, email, country, department, phone });
      continue;
    }

    // Case 2: Header-Detected Student CSV (`student_id,name,country,department,mentor_id` or legacy without country)
    if (isStudentCsvHeader) {
      const roleColIdx = headerMap.role;
      const rowRole =
        roleColIdx !== undefined && (cols[roleColIdx] || "").toLowerCase() === "mentor"
          ? "mentor"
          : "student";
      const idIdx = headerMap.student_id ?? headerMap.id ?? 0;
      const nameIdx = headerMap.name ?? 1;
      const emailIdx = headerMap.email;
      const countryIdx = headerMap.country;
      const deptIdx = headerMap.department ?? headerMap.dept;
      const mentorIdx = headerMap.mentor_id ?? headerMap.mentorid ?? headerMap.mentorid_or_phone;
      const phoneIdx = headerMap.phone;

      const id = (cols[idIdx] || "").trim().toLowerCase();
      if (!id) continue;
      const name = (cols[nameIdx] || id).trim();
      const email = emailIdx !== undefined ? (cols[emailIdx] || "").trim() : "";
      const country = countryIdx !== undefined ? formatCountryLabel(cols[countryIdx] || "") : "";
      const department = deptIdx !== undefined ? formatDepartmentLabel(cols[deptIdx] || "") : "";

      if (rowRole === "mentor") {
        const phone = phoneIdx !== undefined ? (cols[phoneIdx] || "").trim() : "";
        if (phone && !isValidMentorPhone(phone)) {
          phoneValidationErrors.push(
            t("errInvalidMentorPhoneCsv", { name, id, phone })
          );
          continue;
        }
        pushMentorRow({ id, name, email, country, department, phone });
      } else {
        const requestedMentorId = mentorIdx !== undefined ? (cols[mentorIdx] || "").trim().toLowerCase() : "";
        pushStudentRow({ id, name, email, country, department, requestedMentorId });
      }
      continue;
    }

    // Case 3: Role-first fallback format: Role,ID,Name,Department,Phone_or_MentorID
    const firstLower = (cols[0] || "").toLowerCase();
    if (firstLower === "mentor" || firstLower === "student") {
      const id = (cols[1] || "").trim().toLowerCase();
      if (!id) continue;
      const name = cols[2] || id;
      if (firstLower === "mentor") {
        const col3 = cols[3] || "";
        const col4 = cols[4] || "";
        const isCol3Phone = /^[0-9+\-() ]{7,}$/.test(col3);
        const phone = (isCol3Phone ? col3 : col4).trim();
        const department = formatDepartmentLabel(isCol3Phone ? col4 : col3);
        pushMentorRow({ id, name, email: "", department, phone });
      } else {
        let department = "";
        let requestedMentorId = "";
        if (cols.length >= 5) {
          department = formatDepartmentLabel(cols[3] || "");
          requestedMentorId = (cols[4] || "").trim().toLowerCase();
        } else {
          requestedMentorId = (cols[3] || "").trim().toLowerCase();
        }
        pushStudentRow({ id, name, email: "", department, requestedMentorId });
      }
      continue;
    }

    // Case 4: Positional fallback based on activeImportRole
    const id = (cols[0] || "").trim().toLowerCase();
    if (!id) continue;
    const name = cols[1] || id;
    if (activeImportRole === "mentors" && cols.length >= 5 && isValidMentorPhone(cols[4])) {
      pushMentorRow({
        id,
        name,
        email: "",
        country: formatCountryLabel(cols[2] || ""),
        department: formatDepartmentLabel(cols[3] || ""),
        phone: cols[4].trim()
      });
    } else if (activeImportRole === "mentors" && cols.length >= 4 && isValidMentorPhone(cols[3])) {
      pushMentorRow({
        id,
        name,
        email: "",
        country: "",
        department: formatDepartmentLabel(cols[2] || ""),
        phone: cols[3].trim()
      });
    } else if (cols.length >= 5) {
      const parsedStu = parseStudentCsvColumns(cols);
      pushStudentRow({
        id: parsedStu.id.toLowerCase(),
        name: parsedStu.name || id,
        email: "",
        country: parsedStu.country,
        department: formatDepartmentLabel(parsedStu.department),
        requestedMentorId: parsedStu.mentorId.toLowerCase()
      });
    } else if (cols.length >= 4) {
      pushStudentRow({
        id,
        name,
        email: "",
        country: "",
        department: formatDepartmentLabel(cols[2] || ""),
        requestedMentorId: (cols[3] || "").trim().toLowerCase()
      });
    } else {
      pushStudentRow({
        id,
        name,
        email: "",
        country: "",
        department: "",
        requestedMentorId: (cols[2] || "").trim().toLowerCase()
      });
    }
  }

  const parsedMentors = Array.from(parsedMentorsById.values());
  const parsedStudents = Array.from(parsedStudentsById.values());

  const departmentBreakdown = {};
  const mentorDepartmentsSet = new Set();

  // Pass 1: Persist mentors in Firestore writeBatch chunks (<= 400 writes/batch)
  let importedMentors = 0;
  const MENTOR_BATCH_SIZE = 400;
  for (let start = 0; start < parsedMentors.length; start += MENTOR_BATCH_SIZE) {
    const chunk = parsedMentors.slice(start, start + MENTOR_BATCH_SIZE);
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();

    chunk.forEach((m) => {
      const countryLabel = formatCountryLabel(m.country);
      const deptLabel = formatDepartmentLabel(m.department);
      const deptKey = normalizeDepartmentKey(deptLabel);
      if (deptKey) {
        mentorDepartmentsSet.add(deptKey);
      }
      const deptDisplay = deptLabel || t("unspecifiedDepartment");
      if (isMentorCsvHeader) {
        if (!departmentBreakdown[deptDisplay]) {
          departmentBreakdown[deptDisplay] = { total: 0, assigned: 0, unassigned: 0 };
        }
        departmentBreakdown[deptDisplay].total++;
      }

      const payload = {
        role: "mentor",
        name: m.name || m.id,
        email: m.email || "",
        country: countryLabel,
        department: deptLabel,
        phone: m.phone || "",
        mentorId: "",
        updatedAt: nowIso
      };
      batch.set(doc(db, "roster", m.id), payload, { merge: true });
      scopedRosterCache.set(m.id.toLowerCase(), { ...payload, _id: m.id.toLowerCase() });
    });

    await batch.commit();
    importedMentors += chunk.length;
    if (typeof onProgress === "function") {
      onProgress({ phase: "mentors", done: importedMentors, total: parsedMentors.length });
    }
  }

  const [currentRoster, existingChecklists] = await Promise.all([
    dbGetAll("roster"),
    parsedStudents.length > 0 ? dbGetAll("checklists") : Promise.resolve([])
  ]);
  const existingChecklistIdSet = new Set(
    existingChecklists.map((c) => String(c?._id || "").trim().toLowerCase()).filter(Boolean)
  );
  const mentorMap = new Map();
  const activeMentorsList = [];
  const mentorLoadCountMap = new Map();

  currentRoster
    .filter((r) => r && r.role === "mentor" && r._id)
    .sort((a, b) => String(a._id).localeCompare(String(b._id)))
    .forEach((m) => {
      const mKey = String(m._id).toLowerCase();
      mentorMap.set(mKey, m);
      activeMentorsList.push({
        id: mKey,
        name: m.name || m._id,
        country: m.country || "",
        department: m.department || "",
        active: true
      });
      mentorLoadCountMap.set(mKey, 0);
    });

  // Seed mentor load map with existing students so batch auto-assignment balances evenly
  currentRoster
    .filter((r) => r && r.role === "student" && r.mentorId)
    .forEach((s) => {
      const mKey = String(s.mentorId).toLowerCase();
      if (mentorLoadCountMap.has(mKey)) {
        mentorLoadCountMap.set(mKey, mentorLoadCountMap.get(mKey) + 1);
      }
    });

  const pickPriorityMentor = (countryLabel, deptLabel) =>
    pickBalancedMentorForStudent({
      studentCountry: countryLabel,
      studentDepartment: deptLabel,
      mentors: activeMentorsList,
      loadCountMap: mentorLoadCountMap
    });

  // Pass 2: Allocate mentors (Priority 1: Country + Dept -> 2: Country -> 3: Dept fallback) and persist students
  let importedStudents = 0;
  let autoAssignedCount = 0;
  let explicitValidAssignedCount = 0;
  let unassignedFallbackCount = 0;

  const preparedStudents = parsedStudents.map((stu) => {
    const countryLabel = formatCountryLabel(stu.country);
    const countryKey = normalizeCountryKey(countryLabel);
    const deptLabel = formatDepartmentLabel(stu.department);
    const deptKey = normalizeDepartmentKey(deptLabel);
    const deptDisplay = deptLabel || t("unspecifiedDepartment");
    if (!departmentBreakdown[deptDisplay]) {
      departmentBreakdown[deptDisplay] = { total: 0, assigned: 0, unassigned: 0 };
    }
    departmentBreakdown[deptDisplay].total++;

    const reqMentorClean = normalizeMentorIdValue(stu.requestedMentorId);
    let finalMentorId = "";

    if (reqMentorClean) {
      const targetMentor = mentorMap.get(reqMentorClean.toLowerCase());
      if (!targetMentor) {
        departmentMismatchWarnings.push(
          t("errSpecifiedMentorNotExistCsv", {
            name: stu.name,
            id: stu.id,
            dept: deptDisplay,
            mentor: reqMentorClean
          })
        );
        finalMentorId = pickPriorityMentor(countryLabel, deptLabel);
        if (finalMentorId) autoAssignedCount++;
        else unassignedFallbackCount++;
      } else {
        const mentorCountryKey = normalizeCountryKey(targetMentor.country);
        const mentorDeptLabel = formatDepartmentLabel(targetMentor.department);
        const mentorDeptKey = normalizeDepartmentKey(mentorDeptLabel);
        const sameCountry = Boolean(countryKey && mentorCountryKey && countryKey === mentorCountryKey);

        // Allow same-country mentor even across departments; warn only if neither country nor dept matches
        if (!sameCountry && deptKey && mentorDeptKey && deptKey !== mentorDeptKey) {
          departmentMismatchWarnings.push(
            t("errDeptMismatchCsv", {
              name: stu.name,
              id: stu.id,
              stuDept: deptLabel,
              mentorName: targetMentor.name || targetMentor._id,
              mentorId: targetMentor._id,
              mentorDept: mentorDeptLabel
            })
          );
          finalMentorId = pickPriorityMentor(countryLabel, deptLabel);
          if (finalMentorId) autoAssignedCount++;
          else unassignedFallbackCount++;
        } else {
          finalMentorId = String(targetMentor._id).toLowerCase();
          mentorLoadCountMap.set(finalMentorId, (mentorLoadCountMap.get(finalMentorId) || 0) + 1);
          explicitValidAssignedCount++;
        }
      }
    } else {
      // Blank mentor_id -> Priority 1 (Country + Dept) -> Priority 2 (Country) -> Priority 3 (Dept fallback)
      finalMentorId = pickPriorityMentor(countryLabel, deptLabel);
      if (finalMentorId) {
        autoAssignedCount++;
      } else {
        unassignedFallbackCount++;
      }
    }

    if (finalMentorId) {
      departmentBreakdown[deptDisplay].assigned++;
    } else {
      departmentBreakdown[deptDisplay].unassigned++;
    }

    return { stu, countryLabel, deptLabel, finalMentorId };
  });

  const STUDENT_BATCH_SIZE = 200; // 200 * 2 docs = 400 writes (safely below Firestore's 500-op batch limit)
  for (let start = 0; start < preparedStudents.length; start += STUDENT_BATCH_SIZE) {
    const chunk = preparedStudents.slice(start, start + STUDENT_BATCH_SIZE);
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();

    chunk.forEach(({ stu, countryLabel, deptLabel, finalMentorId }) => {
      const rosterPayload = {
        role: "student",
        name: stu.name || stu.id,
        email: stu.email || "",
        country: countryLabel,
        department: deptLabel,
        phone: "",
        mentorId: finalMentorId,
        updatedAt: nowIso
      };
      batch.set(doc(db, "roster", stu.id), rosterPayload, { merge: true });
      scopedRosterCache.set(stu.id.toLowerCase(), { ...rosterPayload, _id: stu.id.toLowerCase() });

      const stuIdLower = stu.id.toLowerCase();
      if (!existingChecklistIdSet.has(stuIdLower)) {
        batch.set(
          doc(db, "checklists", stu.id),
          {
            name: stu.name || stu.id,
            role: "student",
            mentorId: finalMentorId,
            tasks: {},
            taskDocs: {},
            arc_received: false,
            arcReceivedAt: null,
            createdAt: nowIso
          },
          { merge: true }
        );
        existingChecklistIdSet.add(stuIdLower);
      } else {
        batch.set(doc(db, "checklists", stu.id), { mentorId: finalMentorId }, { merge: true });
      }
    });

    await batch.commit();
    importedStudents += chunk.length;
    if (typeof onProgress === "function") {
      onProgress({ phase: "students", done: importedStudents, total: preparedStudents.length });
    }
  }

  const detectedRole =
    isMentorCsvHeader || (importedMentors > 0 && importedStudents === 0) ? "mentors" : "students";
  const mentorDepartmentsCount = mentorDepartmentsSet.size;
  const confirmationMessage =
    detectedRole === "mentors"
      ? t("csvConfirmMentorsImported", {
          count: importedMentors,
          depts: mentorDepartmentsCount
        })
      : t("csvConfirmStudentsImported", {
          count: importedStudents,
          assigned: autoAssignedCount
        });

  const importedIds = Array.from(
    new Set(
      [
        ...parsedMentors.map((m) => String(m.id || "").trim().toLowerCase()),
        ...preparedStudents.map(({ stu }) => String(stu.id || "").trim().toLowerCase())
      ].filter(Boolean)
    )
  );

  // Automatically provision Firebase Auth accounts with `<id>@ks` for newly imported people
  let autoProvisioned = false;
  if (importedIds.length > 0 && currentRole === "admin") {
    try {
      await invokeAdminAccountCallable("provisionAccounts", { ids: importedIds });
      autoProvisioned = true;
    } catch (provErr) {
      console.warn("[CSV Import] Auto-provision skipped:", provErr?.message || provErr);
    }
  }

  const touchedMentorIds = Array.from(
    new Set(
      [
        ...parsedMentors.map((m) => String(m.id || "").trim().toLowerCase()),
        ...preparedStudents.map(({ finalMentorId }) => String(finalMentorId || "").trim().toLowerCase())
      ].filter(Boolean)
    )
  );
  if (currentRole === "admin" && touchedMentorIds.length > 0) {
    await Promise.all(touchedMentorIds.map((mId) => ensureMentorGroupChatSynced(mId)));
  }

  const summary = {
    detectedRole,
    importedStudents,
    importedMentors,
    importedIds,
    autoProvisioned,
    mentorDepartmentsCount,
    autoAssignedCount,
    explicitValidAssignedCount,
    unassignedFallbackCount,
    departmentMismatchWarnings,
    phoneValidationErrors,
    departmentBreakdown,
    confirmationMessage
  };
  lastCsvImportSummary = summary;
  renderCsvImportSummaryBanner(summary);
  openCsvImportFeedbackModal(summary);
  return summary;
}

// Role Switcher Inside the Upload Card ([ Students ] | [ Mentors ])
document.getElementById("import-role-btn-students")?.addEventListener("click", () => {
  setImportRosterRole("students");
});
document.getElementById("import-role-btn-mentors")?.addEventListener("click", () => {
  setImportRosterRole("mentors");
});

["csv-feedback-modal-close", "csv-feedback-modal-ok"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", closeCsvImportFeedbackModal);
});

document.getElementById("btn-csv-provision-accounts")?.addEventListener("click", async (e) => {
  const targetIds = [...pendingCsvProvisionIds];
  const btn = e.currentTarget;
  closeCsvImportFeedbackModal();
  if (targetIds.length > 0) {
    await runAdminCredentialsAction({
      fnName: "provisionAccounts",
      payload: { ids: targetIds },
      mode: "provision",
      triggerBtn: btn,
      busyKey: "provisioningAccountsBtnBusy"
    });
  }
});

syncImportRosterCardUI();

let isCsvImportRunning = false;

document.getElementById("btn-import-csv")?.addEventListener("click", () => {
  if (!isCsvImportRunning) {
    document.getElementById("roster-csv-input")?.click();
  }
});
document.getElementById("csv-drag-drop-zone")?.addEventListener("click", () => {
  if (!isCsvImportRunning) {
    document.getElementById("roster-csv-input")?.click();
  }
});

const csvDropZone = document.getElementById("csv-drag-drop-zone");
if (csvDropZone) {
  csvDropZone.addEventListener("dragover", (e) => {
    e.preventDefault();
    csvDropZone.style.borderColor = "#3b50b2";
  });
  csvDropZone.addEventListener("dragleave", () => {
    csvDropZone.style.borderColor = "#cbd5e1";
  });
  csvDropZone.addEventListener("drop", async (e) => {
    e.preventDefault();
    csvDropZone.style.borderColor = "#cbd5e1";
    const file = e.dataTransfer?.files?.[0];
    if (file) await processRosterCsvFile(file);
  });
}

document.getElementById("roster-csv-input")?.addEventListener("change", async (e) => {
  const file = e.target.files?.[0];
  e.target.value = "";
  if (file) await processRosterCsvFile(file);
});

async function processRosterCsvFile(file) {
  if (isCsvImportRunning) return;
  isCsvImportRunning = true;
  const importBtn = document.getElementById("btn-import-csv");
  const prevBtnHtml = importBtn ? importBtn.innerHTML : "";
  if (importBtn) importBtn.disabled = true;

  try {
    const text = await file.text();
    const summary = await importRosterCsvText(text, {
      onProgress: ({ done, total }) => {
        if (importBtn) {
          importBtn.textContent = t("csvImportingProgress", { done, total });
        }
      }
    });

    setImportRosterRole(summary.detectedRole);
    await loadAdminDashboard();

    const totalWarnings =
      (summary.departmentMismatchWarnings?.length || 0) + (summary.phoneValidationErrors?.length || 0);
    if (totalWarnings > 0) {
      showToast(t("toastCsvImportedWarningsTitle"), summary.confirmationMessage, "warning");
    } else {
      showToast(t("toastCsvImportCompleteTitle"), summary.confirmationMessage, "success");
    }
  } catch (err) {
    console.error("[CSV Import] failed:", err);
    if (!err?._syncToastShown) {
      showToast(t("toastCsvImportErrorTitle"), err.message || t("toastCsvImportErrorMsg"), "error");
    }
  } finally {
    isCsvImportRunning = false;
    if (importBtn) {
      importBtn.disabled = false;
      importBtn.innerHTML = prevBtnHtml;
    }
  }
}

// Download CSV Template (Dynamic per Selected Role: Students vs. Mentors)
document.getElementById("link-download-csv-template")?.addEventListener("click", (e) => {
  e.preventDefault();
  const sampleCsv = getCsvTemplateForRole(activeImportRole);
  const filename =
    activeImportRole === "mentors"
      ? "ksu_compass_mentor_roster_template.csv"
      : "ksu_compass_student_roster_template.csv";

  const blob = new Blob([sampleCsv], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
});

// Export Data to CSV
document.getElementById("btn-export-csv")?.addEventListener("click", () => {
  const activeMentorIdSet = getActiveMentorIdSet(adminRosterMentors);
  const rows = [
    [
      "Role",
      "ID",
      "Name",
      "Email",
      "Country",
      "Department",
      "MentorID_or_Phone",
      "CompletedTasks",
      "CompletionPct",
      "ARC_Status"
    ]
  ];

  adminRosterMentors.forEach((m) => {
    rows.push([
      "mentor",
      m._id,
      m.name || m._id,
      m.email || "",
      formatCountryLabel(m.country),
      m.department || "",
      m.phone || "",
      "-",
      "-",
      "-"
    ]);
  });

  adminRosterStudents.forEach((s) => {
    const cl = adminChecklistsMap[s._id] || { tasks: {}, taskDocs: {} };
    const doneCount = CORE_TASKS.filter((k) => Boolean(cl.tasks?.[k])).length;
    const pct = Math.round((doneCount / CORE_TASKS.length) * 100);
    const arcSt = isStudentArcReceived(cl) ? "received" : "not_received";
    const exportedMentorId = isStudentUnassigned(s, activeMentorIdSet) ? "" : s.mentorId || "";
    rows.push([
      "student",
      s._id,
      s.name || s._id,
      s.email || "",
      formatCountryLabel(s.country),
      s.department || "",
      exportedMentorId,
      `${doneCount}/${CORE_TASKS.length}`,
      `${pct}%`,
      arcSt
    ]);
  });

  const csvContent = rows.map((r) => r.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")).join("\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `ksu_compass_export_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
});

// ---------- ADMIN MENTOR MONTHLY REPORTS MANAGEMENT (SEMESTER MULTI-SELECT MONTH CHECKLIST + X/2 QUOTA) ----------
function buildUnifiedMentorDirectory() {
  const mentorDirectoryMap = {};
  adminRosterMentors.forEach((m) => {
    mentorDirectoryMap[String(m._id).toLowerCase()] = {
      id: m._id,
      name: m.name || m._id
    };
  });
  return Object.values(mentorDirectoryMap).sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function formatFileSizeShort(bytes) {
  const n = Number(bytes || 0);
  if (!n || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function renderAdminMonthlyReports() {
  const badge = document.getElementById("admin-reports-count-badge");
  const semesterBarEl = document.getElementById("admin-semester-selector-bar");
  const checklistEl = document.getElementById("admin-semester-month-checklist");
  const breadcrumbEl = document.getElementById("admin-reports-breadcrumb-bar");
  const listEl = document.getElementById("admin-monthly-reports-list");

  const activeReports = filterActiveMentorReports(adminReportsList, adminRosterMentors);
  const totalSessionsAcrossAll = activeReports.reduce((s, r) => s + getReportSessionCount(r), 0);
  const totalFilesAcrossAll = activeReports.reduce(
    (s, r) => s + (Array.isArray(r.files) ? r.files.length : 0),
    0
  );
  if (badge) {
    badge.textContent = t("adminReportsCountBadge", {
      files: totalFilesAcrossAll,
      sessions: totalSessionsAcrossAll
    });
  }
  if (!listEl) return;

  // If a month is currently open, sync Semester & Academic Year to that month
  if (adminSelectedReportMonth) {
    const inferred = inferSemesterAndYearFromMonth(adminSelectedReportMonth);
    adminSelectedSemester = inferred.semester;
    adminSelectedAcademicYear = inferred.year;
  }

  const allMentors = buildUnifiedMentorDirectory();
  const availableYears = getAvailableAcademicYears(activeReports);
  if (!availableYears.includes(adminSelectedAcademicYear)) {
    availableYears.push(adminSelectedAcademicYear);
    availableYears.sort((a, b) => a - b);
  }

  const fallMonthsForYear = getSemesterMonths("fall", adminSelectedAcademicYear);
  const springMonthsForYear = getSemesterMonths("spring", adminSelectedAcademicYear);
  const semesterMonths =
    adminSelectedSemester === "spring" ? springMonthsForYear : fallMonthsForYear;
  const activeSemesterMeta = getSemesterDefinition(adminSelectedSemester);

  // Retrieve ONLY the months checked/selected by the Admin for this semester
  const selectedMonths = getActiveCheckedMonthsForSemester(
    adminSelectedSemester,
    adminSelectedAcademicYear,
    activeReports
  );
  const selectedMonthsSet = new Set(selectedMonths);

  if (adminSelectedReportMonth && !selectedMonthsSet.has(adminSelectedReportMonth)) {
    adminSelectedReportMonth = null;
  }

  // Count stored PDFs per semester for the active academic year (excluding orphaned reports)
  const fallFilesCount = activeReports
    .filter((r) => fallMonthsForYear.includes(r.month))
    .reduce((sum, r) => sum + getReportSessionCount(r), 0);
  const springFilesCount = activeReports
    .filter((r) => springMonthsForYear.includes(r.month))
    .reduce((sum, r) => sum + getReportSessionCount(r), 0);

  // =========================================================================
  // LEVEL 1: PRIMARY SEMESTER SELECTOR (FALL SEMESTER vs. SPRING SEMESTER)
  // =========================================================================
  if (semesterBarEl) {
    const yearOptionsHtml = availableYears
      .map(
        (yr) =>
          `<option value="${yr}" ${yr === adminSelectedAcademicYear ? "selected" : ""}>${escapeHtml(
            t("academicYearOption", { start: yr, end: yr + 1 })
          )}</option>`
      )
      .join("");

    semesterBarEl.innerHTML = `
      <div class="semester-toggle-group" role="tablist" aria-label="${escapeHtml(t("selectSemesterAria"))}">
        <button
          type="button"
          class="semester-toggle-btn ${adminSelectedSemester === "fall" ? "active" : ""}"
          data-select-semester="fall"
          role="tab"
          aria-selected="${adminSelectedSemester === "fall"}"
        >
          <span>🍂 ${escapeHtml(t("fallSemesterLabel"))}</span>
          <span class="semester-toggle-sub">${escapeHtml(t("fallSemesterShortRange"))}</span>
          <span class="semester-toggle-badge">${escapeHtml(t("pdfsCountBadge", { count: fallFilesCount }))}</span>
        </button>
        <button
          type="button"
          class="semester-toggle-btn ${adminSelectedSemester === "spring" ? "active" : ""}"
          data-select-semester="spring"
          role="tab"
          aria-selected="${adminSelectedSemester === "spring"}"
        >
          <span>🌱 ${escapeHtml(t("springSemesterLabel"))}</span>
          <span class="semester-toggle-sub">${escapeHtml(t("springSemesterShortRange"))}</span>
          <span class="semester-toggle-badge">${escapeHtml(t("pdfsCountBadge", { count: springFilesCount }))}</span>
        </button>
      </div>
      <div class="semester-year-control">
        <label for="admin-reports-year-select">${escapeHtml(t("academicYearLabel"))}</label>
        <select id="admin-reports-year-select" class="checklist-filter-select" style="padding: 6px 10px; font-size: 12.5px;">
          ${yearOptionsHtml}
        </select>
      </div>
    `;

    semesterBarEl.querySelectorAll("[data-select-semester]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextSem = btn.getAttribute("data-select-semester") === "spring" ? "spring" : "fall";
        if (nextSem !== adminSelectedSemester || adminSelectedReportMonth !== null) {
          adminSelectedSemester = nextSem;
          adminSelectedReportMonth = null;
          renderAdminMonthlyReports();
          if (activePeopleTab === "mentors") {
            renderDetailedRosterTable();
          }
        }
      });
    });

    document.getElementById("admin-reports-year-select")?.addEventListener("change", (e) => {
      adminSelectedAcademicYear = Number(e.target.value) || 2026;
      adminSelectedReportMonth = null;
      renderAdminMonthlyReports();
      if (activePeopleTab === "mentors") {
        renderDetailedRosterTable();
      }
    });
  }

  // =========================================================================
  // LEVEL 2: MULTI-SELECT MONTH PICKER / CHECKLIST PER SEMESTER
  // =========================================================================
  if (checklistEl) {
    checklistEl.style.display = adminSelectedReportMonth ? "none" : "block";
    if (!adminSelectedReportMonth) {
      const checklistItemsHtml = semesterMonths
        .map((mk) => {
          const isChecked = selectedMonthsSet.has(mk);
          const calName = getCalendarMonthName(mk);
          const monthPdfCount = activeReports
            .filter((r) => r.month === mk)
            .reduce((sum, r) => sum + getReportSessionCount(r), 0);

          return `
            <label class="month-check-option ${isChecked ? "checked" : ""}">
              <span class="month-check-left">
                <input
                  type="checkbox"
                  data-toggle-active-month="${escapeHtml(mk)}"
                  ${isChecked ? "checked" : ""}
                />
                <span class="month-check-label-text">
                  <span class="month-check-name">${escapeHtml(calName)}</span>
                  <span class="month-check-sub">${escapeHtml(mk)}</span>
                </span>
              </span>
              ${
                monthPdfCount > 0
                  ? `<span class="month-check-pdf-badge">${escapeHtml(
                      monthPdfCount === 1
                        ? t("onePdfBadge")
                        : t("pdfsCountBadge", { count: monthPdfCount })
                    )}</span>`
                  : ""
              }
            </label>
          `;
        })
        .join("");

      checklistEl.innerHTML = `
        <div class="month-checklist-top">
          <div class="month-checklist-title-wrap">
            <strong>${escapeHtml(
              t("selectActiveMonthsHeading", {
                semester: activeSemesterMeta.label,
                range: activeSemesterMeta.rangeLabel
              })
            )}</strong>
            <span class="month-checklist-count-pill">${escapeHtml(
              t("selectedMonthsCountPill", {
                selected: selectedMonths.length,
                total: semesterMonths.length
              })
            )}</span>
          </div>
          <div class="month-checklist-actions">
            <button type="button" class="btn-table-action" id="btn-check-all-semester-months" style="padding: 4px 10px; font-size: 11.5px;">
              ${escapeHtml(t("btnSelectAllSix"))}
            </button>
            <button type="button" class="btn-table-action" id="btn-clear-all-semester-months" style="padding: 4px 10px; font-size: 11.5px;">
              ${escapeHtml(t("btnClearAll"))}
            </button>
          </div>
        </div>
        <div class="month-checklist-grid">
          ${checklistItemsHtml}
        </div>
      `;

      checklistEl.querySelectorAll("[data-toggle-active-month]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const mk = cb.getAttribute("data-toggle-active-month");
          const nextSet = new Set(selectedMonths);
          if (cb.checked) {
            nextSet.add(mk);
          } else {
            nextSet.delete(mk);
          }
          setActiveCheckedMonthsForSemester(
            adminSelectedSemester,
            adminSelectedAcademicYear,
            Array.from(nextSet)
          );
          renderAdminMonthlyReports();
          if (activePeopleTab === "mentors") {
            renderDetailedRosterTable();
          }
        });
      });

      document.getElementById("btn-check-all-semester-months")?.addEventListener("click", () => {
        setActiveCheckedMonthsForSemester(
          adminSelectedSemester,
          adminSelectedAcademicYear,
          semesterMonths
        );
        renderAdminMonthlyReports();
        if (activePeopleTab === "mentors") {
          renderDetailedRosterTable();
        }
      });

      document.getElementById("btn-clear-all-semester-months")?.addEventListener("click", () => {
        setActiveCheckedMonthsForSemester(
          adminSelectedSemester,
          adminSelectedAcademicYear,
          []
        );
        renderAdminMonthlyReports();
        if (activePeopleTab === "mentors") {
          renderDetailedRosterTable();
        }
      });
    }
  }

  // =========================================================================
  // DYNAMIC CARD GENERATION (SELECTED MONTHS ONLY — UNSELECTED NEVER RENDER)
  // =========================================================================
  if (!adminSelectedReportMonth) {
    if (breadcrumbEl) {
      breadcrumbEl.style.display = "none";
      breadcrumbEl.innerHTML = "";
    }

    if (selectedMonths.length === 0) {
      const exampleNames = semesterMonths
        .slice(0, 3)
        .map((mk) => getCalendarMonthName(mk))
        .join(", ");
      listEl.innerHTML = `
        <div class="month-empty-selection-box">
          <h4>${escapeHtml(t("noActiveMonthsSelectedHeading", { semester: activeSemesterMeta.label }))}</h4>
          <p>${escapeHtml(t("noActiveMonthsSelectedSub", { examples: exampleNames }))}</p>
        </div>
      `;
      return;
    }

    listEl.innerHTML = `
      <div class="month-folders-grid">
        ${selectedMonths
          .map((mKey) => {
            const groupName = getMonthGroupDisplayName(mKey);
            let mentorsWithAnyFiles = 0;
            let mentorsCompletedMonth = 0;
            let totalMonthFiles = 0;

            allMentors.forEach((m) => {
              const agg = getMentorMonthAggregatedData(m.id, mKey, activeReports);
              if (agg.filesCount > 0) mentorsWithAnyFiles += 1;
              if (agg.filesCount >= MONTH_MAX_SESSIONS) mentorsCompletedMonth += 1;
              totalMonthFiles += agg.filesCount;
            });

            const expectedMonthFiles = allMentors.length * MONTH_MAX_SESSIONS;
            const completionPct =
              expectedMonthFiles > 0 ? Math.min(100, Math.round((totalMonthFiles / expectedMonthFiles) * 100)) : 0;
            const isAllDone = expectedMonthFiles > 0 && totalMonthFiles >= expectedMonthFiles;

            return `
              <div class="month-folder-card" data-open-month="${escapeHtml(mKey)}">
                <div>
                  <div class="month-folder-card-top">
                    <div style="display: flex; align-items: center; gap: 12px;">
                      <div class="month-folder-icon-wrap">📁</div>
                      <div class="month-folder-title-group">
                        <h4>${escapeHtml(groupName)}</h4>
                        <span class="report-month-period-tag">${escapeHtml(mKey)}</span>
                      </div>
                    </div>
                  </div>

                  <div class="month-folder-stats" style="margin-top: 16px;">
                    <div class="month-folder-stat-row">
                      <span>${escapeHtml(t("mentorsSubmittedLabel"))}</span>
                      <strong>${escapeHtml(
                        t("mentorsSubmittedValue", {
                          withFiles: mentorsWithAnyFiles,
                          total: allMentors.length,
                          completed: mentorsCompletedMonth
                        })
                      )}</strong>
                    </div>
                    <div class="month-folder-stat-row">
                      <span>${escapeHtml(t("storedSessionPdfsLabel"))}</span>
                      <strong>${escapeHtml(t("storedSessionPdfsValue", { count: totalMonthFiles }))}</strong>
                    </div>
                    <div class="cycle-bar-mini" style="margin-top: 2px;">
                      <div class="cycle-bar-mini-fill ${isAllDone ? "done" : ""}" style="width: ${completionPct}%;"></div>
                    </div>
                  </div>
                </div>

                <div class="month-folder-cta">
                  <span>${escapeHtml(t("openMentorDirectoryCta"))}</span>
                  <span>→</span>
                </div>
              </div>
            `;
          })
          .join("")}
      </div>
    `;

    listEl.querySelectorAll("[data-open-month]").forEach((card) => {
      card.addEventListener("click", () => {
        const mk = card.getAttribute("data-open-month");
        adminSelectedReportMonth = mk;
        if (typeof navHistory !== "undefined") {
          navHistory.push({
            section: "reports",
            reportMonth: mk || null,
            drawerOpen: false,
            chatOpen: false,
            chatThreadOpen: false,
            modals: []
          });
          syncActiveSectionTabHighlight("reports");
        }
        renderAdminMonthlyReports();
        if (activePeopleTab === "mentors") {
          renderDetailedRosterTable();
        }
      });
    });
    return;
  }

  // =========================================================================
  // LEVEL 3: MENTOR DIRECTORY INSIDE ACTIVE MONTH BOX (STRICT X/2 QUOTA)
  // =========================================================================
  const activeMonth = adminSelectedReportMonth;
  const activeMonthLabel = getMonthGroupDisplayName(activeMonth);

  // Pre-compute localized monthly status across all mentors in this active month
  const allMentorMonthRecords = allMentors.map((m) => ({
    mentor: m,
    monthAgg: getMentorMonthAggregatedData(m.id, activeMonth, activeReports)
  }));
  const pendingMentorsInMonth = allMentorMonthRecords.filter(
    ({ monthAgg }) => monthAgg.filesCount < MONTH_MAX_SESSIONS
  );
  const completedMentorsInMonth = allMentorMonthRecords.filter(
    ({ monthAgg }) => monthAgg.filesCount >= MONTH_MAX_SESSIONS
  );
  const pendingCount = pendingMentorsInMonth.length;
  const completedCount = completedMentorsInMonth.length;

  if (breadcrumbEl) {
    breadcrumbEl.style.display = "flex";
    const activeMonthPillsHtml = selectedMonths
      .map((mk) => {
        const isCurrent = mk === activeMonth;
        const mFiles = activeReports
          .filter((r) => r.month === mk)
          .reduce((sum, r) => sum + getReportSessionCount(r), 0);
        return `
          <button type="button" class="month-tab-pill ${isCurrent ? "active" : ""}" data-switch-month="${escapeHtml(mk)}">
            <span>📁 ${escapeHtml(getMonthGroupDisplayName(mk))}</span>
            <span class="tab-count">${escapeHtml(t("pdfsCountBadge", { count: mFiles }))}</span>
          </button>
        `;
      })
      .join("");

    breadcrumbEl.innerHTML = `
      <div class="month-tabs-switcher">
        <button type="button" class="btn-back-months" id="btn-back-to-month-folders">
          ${escapeHtml(t("btnBackActiveMonths", { count: selectedMonths.length }))}
        </button>
        ${activeMonthPillsHtml}
      </div>
      <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
        <input
          type="text"
          id="admin-month-mentor-search"
          class="mentee-search-input"
          placeholder="${escapeHtml(t("searchMentorNameOrIdPlaceholder"))}"
          value="${escapeHtml(adminMonthMentorSearch)}"
          style="width: 195px; padding: 6px 11px; font-size: 12.5px;"
        />
        <select id="admin-month-status-filter" class="checklist-filter-select" style="padding: 6px 10px; font-size: 12.5px;">
          <option value="all" ${adminMonthMentorStatusFilter === "all" ? "selected" : ""}>${escapeHtml(
            t("filterAllMentorsCount", { count: allMentors.length })
          )}</option>
          <option value="submitted" ${adminMonthMentorStatusFilter === "submitted" ? "selected" : ""}>${escapeHtml(
            t("filterSubmittedMentorsCount", { max: MONTH_MAX_SESSIONS, count: completedCount })
          )}</option>
          <option value="pending" ${adminMonthMentorStatusFilter === "pending" ? "selected" : ""}>${escapeHtml(
            t("filterPendingMentorsCount", { max: MONTH_MAX_SESSIONS, count: pendingCount })
          )}</option>
        </select>
      </div>
    `;

    document.getElementById("btn-back-to-month-folders")?.addEventListener("click", () => {
      if (typeof navHistory !== "undefined" && navHistory.getState().reportMonth) {
        navHistory.dismissReportMonth();
        return;
      }
      adminSelectedReportMonth = null;
      renderAdminMonthlyReports();
      if (activePeopleTab === "mentors") {
        renderDetailedRosterTable();
      }
    });

    breadcrumbEl.querySelectorAll("[data-switch-month]").forEach((tab) => {
      tab.addEventListener("click", () => {
        const nextMonth = tab.getAttribute("data-switch-month");
        adminSelectedReportMonth = nextMonth;
        if (typeof navHistory !== "undefined") {
          navHistory.replace((state) => ({
            ...state,
            section: "reports",
            reportMonth: nextMonth || null
          }));
        }
        renderAdminMonthlyReports();
        if (activePeopleTab === "mentors") {
          renderDetailedRosterTable();
        }
      });
    });

    const searchEl = document.getElementById("admin-month-mentor-search");
    if (searchEl) {
      searchEl.addEventListener("input", (e) => {
        adminMonthMentorSearch = e.target.value || "";
        const cursorPos = e.target.selectionStart || adminMonthMentorSearch.length;
        renderAdminMonthlyReports();
        const refocused = document.getElementById("admin-month-mentor-search");
        if (refocused) {
          refocused.focus();
          refocused.setSelectionRange(cursorPos, cursorPos);
        }
      });
    }

    document.getElementById("admin-month-status-filter")?.addEventListener("change", (e) => {
      adminMonthMentorStatusFilter = e.target.value || "all";
      renderAdminMonthlyReports();
    });
  }

  // Filter & sort mentors strictly on localized monthly progress (0/2, 1/2, 2/2)
  const mentorRowsData = allMentorMonthRecords
    .filter(({ mentor, monthAgg }) => {
      const q = adminMonthMentorSearch.trim().toLowerCase();
      if (q) {
        const matchesName = String(mentor.name || "").toLowerCase().includes(q);
        const matchesId = String(mentor.id || "").toLowerCase().includes(q);
        if (!matchesName && !matchesId) return false;
      }
      if (adminMonthMentorStatusFilter === "submitted" && monthAgg.filesCount < MONTH_MAX_SESSIONS) return false;
      if (adminMonthMentorStatusFilter === "pending" && monthAgg.filesCount >= MONTH_MAX_SESSIONS) return false;
      return true;
    })
    .sort((a, b) => {
      if (b.monthAgg.filesCount !== a.monthAgg.filesCount) {
        return b.monthAgg.filesCount - a.monthAgg.filesCount;
      }
      return String(a.mentor.name).localeCompare(String(b.mentor.name));
    });

  const totalMonthFilesAll = allMentorMonthRecords.reduce(
    (s, item) => s + item.monthAgg.filesCount,
    0
  );

  if (allMentors.length === 0) {
    listEl.innerHTML = `
      <div style="text-align: center; padding: 28px; color: #94a3b8; font-size: 13.5px; border: 1px solid #e2e8f0; border-radius: 12px;">
        ${escapeHtml(t("noMentorsRegisteredYet"))}
      </div>
    `;
    return;
  }

  const monthWarnInfo = portalConfigCache?.mentorReportWarnings?.[activeMonth] || null;
  let lastMentorWarnHtml = "";
  if (monthWarnInfo && monthWarnInfo.sentAt) {
    const sentStamp = String(monthWarnInfo.sentAt).slice(0, 16).replace("T", " ");
    lastMentorWarnHtml = `<span class="warning-dispatch-badge sent">${escapeHtml(
      t("lastMentorWarningSentBadge", {
        date: sentStamp,
        count: monthWarnInfo.recipientCount ?? 0
      })
    )}</span>`;
  }

  listEl.innerHTML = `
    <div class="report-month-group-card">
      <div class="report-month-group-header">
        <div class="report-month-folder-title">
          <span>📂</span>
          <h4>${escapeHtml(t("mentorDirectoryFolderTitle", { group: activeMonthLabel }))}</h4>
          <span class="report-month-period-tag">${escapeHtml(activeSemesterMeta.label)} · ${escapeHtml(activeMonth)}</span>
          <span class="status-pill-badge approved" style="font-size: 11px;">
            ${escapeHtml(t("sessionPdfsStoredBadge", { count: totalMonthFilesAll }))}
          </span>
        </div>
      </div>

      <div class="month-warning-action-bar ${pendingCount === 0 ? "all-clear" : ""}">
        <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
          <span
            class="pending-mentors-count-badge ${pendingCount === 0 ? "all-clear" : ""}"
            id="badge-pending-mentors-count"
            title="${escapeHtml(t("isolatePendingMentorsTitle"))}"
            style="cursor: ${pendingCount > 0 ? "pointer" : "default"};"
          >
            ${pendingCount === 0 ? "✓" : "⏳"} ${escapeHtml(
              t("mentorsPendingSubmissionBadge", { count: pendingCount })
            )}
          </span>
          <span style="font-size: 12px; color: #475569;">
            ${
              pendingCount === 0
                ? escapeHtml(
                    t("allMentorsCompletedMonthMsg", {
                      total: allMentors.length,
                      max: MONTH_MAX_SESSIONS,
                      group: activeMonthLabel
                    })
                  )
                : escapeHtml(
                    t("submittedAndPendingSummaryMsg", {
                      completed: completedCount,
                      max: MONTH_MAX_SESSIONS,
                      pending: pendingCount
                    })
                  )
            }
          </span>
          ${lastMentorWarnHtml}
        </div>
        <button
          type="button"
          class="btn-urgent-warning"
          id="btn-warn-unsubmitted-mentors"
          ${pendingCount === 0 || isSendingMentorReportWarning ? "disabled" : ""}
        >
          <span class="btn-warning-label">${escapeHtml(t("btnSendWarningUnsubmittedMentors"))}</span>
        </button>
      </div>

      <div class="report-month-body">
        <table class="clean-admin-table">
          <thead>
            <tr>
              <th>${escapeHtml(t("thMentorNameAndId"))}</th>
              <th>${escapeHtml(t("thMonthStatus"))}</th>
              <th>${escapeHtml(t("thProgress"))}</th>
              <th>${escapeHtml(t("thAction"))}</th>
            </tr>
          </thead>
          <tbody>
            ${
              mentorRowsData.length === 0
                ? `<tr><td colspan="4" style="text-align: center; padding: 24px; color: #94a3b8;">${escapeHtml(
                    t("noMentorsMatchFilter", { group: activeMonthLabel })
                  )}</td></tr>`
                : mentorRowsData
                    .map(({ mentor, monthAgg }) => {
                      const mFiles = Math.min(MONTH_MAX_SESSIONS, monthAgg.filesCount);
                      const monthPct = Math.min(100, Math.round((mFiles / MONTH_MAX_SESSIONS) * 100));
                      const isMonthComplete = monthAgg.filesCount >= MONTH_MAX_SESSIONS;

                      let monthStatusHtml = "";
                      if (isMonthComplete) {
                        monthStatusHtml = `
                          <span class="status-pill-badge approved">✓ ${escapeHtml(
                            t("filesSubmittedCount", {
                              count: monthAgg.filesCount,
                              max: MONTH_MAX_SESSIONS
                            })
                          )}</span>
                          ${
                            monthAgg.status === "reviewed"
                              ? `<span class="status-pill-badge approved" style="margin-left: 4px; font-size: 10.5px;">${escapeHtml(
                                  t("reviewedShortBadge")
                                )}</span>`
                              : ""
                          }
                        `;
                      } else if (monthAgg.filesCount > 0) {
                        monthStatusHtml = `<span class="status-pill-badge pending">• ${escapeHtml(
                          t("filesSubmittedCount", {
                            count: monthAgg.filesCount,
                            max: MONTH_MAX_SESSIONS
                          })
                        )}</span>`;
                      } else {
                        monthStatusHtml = `<span class="status-pill-badge" style="background: #f1f5f9; color: #64748b; border: 1px solid #e2e8f0;">${escapeHtml(
                          t("pendingZeroOfMaxBadge", { max: MONTH_MAX_SESSIONS })
                        )}</span>`;
                      }

                      const latestSubNote = monthAgg.latestSubmissionAt
                        ? `<div style="font-size: 11px; color: #64748b; margin-top: 3px;">${escapeHtml(
                            t("lastUploadTimestamp", {
                              date: monthAgg.latestSubmissionAt.slice(0, 16).replace("T", " ")
                            })
                          )}</div>`
                        : "";

                      return `
                        <tr class="mentor-directory-row" data-inspect-mentor="${escapeHtml(mentor.id)}" data-inspect-month="${escapeHtml(activeMonth)}">
                          <td>
                            <strong style="font-size: 13.5px; color: #0f172a;">${escapeHtml(mentor.name)}</strong>
                            <div style="font-size: 11.5px; color: #64748b;">${escapeHtml(
                              t("idLabel", { id: mentor.id })
                            )}</div>
                          </td>
                          <td>
                            <div>${monthStatusHtml}</div>
                            ${latestSubNote}
                          </td>
                          <td>
                            <div class="inline-cycle-progress">
                              <span class="inline-cycle-progress-label">${escapeHtml(
                                t("filesSubmittedCount", {
                                  count: monthAgg.filesCount,
                                  max: MONTH_MAX_SESSIONS
                                })
                              )}</span>
                              <div class="cycle-bar-mini">
                                <div class="cycle-bar-mini-fill ${isMonthComplete ? "done" : ""}" style="width: ${monthPct}%;"></div>
                              </div>
                            </div>
                          </td>
                          <td>
                            <button type="button" class="btn-table-action" data-inspect-btn="${escapeHtml(mentor.id)}" style="font-weight: 700;">
                              ${
                                monthAgg.filesCount > 0
                                  ? escapeHtml(
                                      t("btnInspectPdfsCount", { count: monthAgg.filesCount })
                                    )
                                  : escapeHtml(t("btnInspectEmpty"))
                              }
                            </button>
                          </td>
                        </tr>
                      `;
                    })
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  document.getElementById("badge-pending-mentors-count")?.addEventListener("click", () => {
    if (pendingCount === 0) return;
    adminMonthMentorStatusFilter = adminMonthMentorStatusFilter === "pending" ? "all" : "pending";
    renderAdminMonthlyReports();
  });

  document.getElementById("btn-warn-unsubmitted-mentors")?.addEventListener("click", () => {
    dispatchWarningToUnsubmittedMentors(activeMonth);
  });

  listEl.querySelectorAll("[data-inspect-mentor]").forEach((row) => {
    row.addEventListener("click", () => {
      const mId = row.getAttribute("data-inspect-mentor");
      const mKey = row.getAttribute("data-inspect-month");
      openMentorMonthSubmissionModal(mId, mKey);
    });
  });
}

// Targeted Warning Dispatch strictly to Unsubmitted / Incomplete Mentors for the active month
async function dispatchWarningToUnsubmittedMentors(monthKey) {
  if (!FILES_ENABLED) return;
  const btnEl = document.getElementById("btn-warn-unsubmitted-mentors");
  if (!monthKey || isSendingMentorReportWarning || (btnEl && btnEl.disabled)) return;

  const allMentors = buildUnifiedMentorDirectory();
  const pendingMentors = allMentors.filter((m) => {
    const agg = getMentorMonthAggregatedData(m.id, monthKey, adminReportsList);
    return agg.filesCount < MONTH_MAX_SESSIONS;
  });

  if (pendingMentors.length === 0) {
    showToast(t("toastNoPendingMentorsTitle"), t("toastNoPendingMentorsMsg"), "info");
    return;
  }

  // Immediate loading spinner & debounce lock to prevent accidental double-sends
  isSendingMentorReportWarning = true;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = `<span class="btn-spinner"></span><span>${escapeHtml(t("sendingWarningSpinner"))}</span>`;
  }

  try {
    await new Promise((resolve) => setTimeout(resolve, 400));

    const nowIso = new Date().toISOString();
    const warningMessage = t("defaultMentorReportWarningMsg");
    const monthLabel = getMonthGroupDisplayName(monthKey);

    // System A: High-Priority Urgent Institutional Warning (strictly separated from System B casual Messenger)
    const batchId = `mentor_warn_${monthKey}_${Date.now()}`;
    const nextMentorWarnings = {
      ...(portalConfigCache?.mentorReportWarnings || {}),
      [monthKey]: {
        id: batchId,
        active: true,
        monthKey,
        monthLabel,
        message: warningMessage,
        targetMentorIds: pendingMentors.map((m) => String(m.id).toLowerCase()),
        recipientCount: pendingMentors.length,
        sentAt: nowIso,
        acknowledgedBy: []
      }
    };
    await Promise.all([
      savePortalConfig({ mentorReportWarnings: nextMentorWarnings }),
      ...pendingMentors.map((m) => {
        const mentorIdLower = String(m.id).toLowerCase();
        const warnDocId = `${batchId}__${mentorIdLower}`;
        return dbSetDoc("urgentWarnings", warnDocId, {
          recipientId: mentorIdLower,
          role: "mentor",
          kind: "mentor_report",
          monthKey,
          monthLabel,
          batchId,
          message: warningMessage,
          sentAt: nowIso,
          acknowledged: false,
          acknowledgedAt: null
        });
      })
    ]);

    const count = pendingMentors.length;
    const feedbackText = t("toastUrgentWarningSentMsg", { count });

    showToast(t("toastUrgentWarningSentTitle"), feedbackText, "success");

    const confirmModal = document.getElementById("arc-warning-confirm-modal");
    const confirmTitle = document.getElementById("arc-warning-confirm-title");
    const confirmMsg = document.getElementById("arc-warning-confirm-message");
    const confirmMeta = document.getElementById("arc-warning-confirm-meta");
    if (confirmTitle) confirmTitle.textContent = t("modalMentorWarningSentTitle");
    if (confirmMsg) confirmMsg.textContent = feedbackText;
    if (confirmMeta) {
      confirmMeta.textContent = t("modalMentorWarningSentMeta", {
        message: warningMessage,
        month: monthLabel,
        max: MONTH_MAX_SESSIONS
      });
    }
    if (confirmModal) {
      confirmModal.style.display = "flex";
      if (typeof navHistory !== "undefined") navHistory.pushModal("arc-warning-confirm");
    }
  } catch (err) {
    if (!err?._syncToastShown) {
      showToast(
        t("toastFailedToSendWarningTitle"),
        err.message || t("toastPleaseTryAgainMsg"),
        "error"
      );
    }
  } finally {
    isSendingMentorReportWarning = false;
    renderAdminMonthlyReports();
  }
}

// Export Grouped PDFs (Scoped to Selected Month if viewing a month, or Active Checked Months if at Semester Overview)
document.getElementById("btn-export-mentor-pdfs")?.addEventListener("click", async () => {
  if (!FILES_ENABLED) return;
  const checkedMonths = getActiveCheckedMonthsForSemester(
    adminSelectedSemester,
    adminSelectedAcademicYear,
    adminReportsList
  );
  const matchingReports = adminReportsList.filter((rep) => {
    if (adminSelectedReportMonth) {
      return rep.month === adminSelectedReportMonth;
    }
    return checkedMonths.includes(rep.month);
  });

  const candidates = [];
  matchingReports.forEach((rep) => {
    const files = Array.isArray(rep.files) ? rep.files : [];
    files.forEach((f, idx) => {
      if (hasStoredFile(f)) {
        const safeMentor = String(rep.mentorName || rep.mentorId || "Mentor").replace(/[^a-zA-Z0-9_-]/g, "_");
        const safeMonth = String(rep.month || "Month").replace(/[^a-zA-Z0-9_-]/g, "_");
        const origName = f.name || `Session_${idx + 1}.pdf`;
        candidates.push({
          fileEntry: f,
          downloadName: `${safeMentor}_${safeMonth}_Session${idx + 1}_${origName}`
        });
      }
    });
  });

  if (candidates.length === 0) {
    showToast(t("toastNoPdfsToExportTitle"), t("toastNoPdfsToExportMsg"), "info");
    return;
  }

  const downloadableFiles = [];
  for (const item of candidates) {
    try {
      const payload = await resolveFilePayload(item.fileEntry, "application/pdf");
      if (payload && (payload.blob || payload.url)) {
        downloadableFiles.push({
          payload,
          downloadName: normalizeDownloadFileName(item.downloadName, "report.pdf", "application/pdf")
        });
      }
    } catch (err) {
      console.warn(`[Storage] Export PDF failed for ${item.downloadName}:`, err?.code, err?.message);
    }
  }

  if (downloadableFiles.length === 0) {
    showToast(t("toastNoPdfsToExportTitle"), t("toastNoPdfsToExportMsg"), "error");
    return;
  }

  downloadableFiles.forEach((item, index) => {
    setTimeout(() => {
      void downloadResolvedPayload(item.payload, item.downloadName, {
        blobRegistry: activeBlobUrls,
        preferShare: false
      });
    }, index * 180);
  });

  const semesterLabel = getSemesterDefinition(adminSelectedSemester).label;
  const scopeLabel = adminSelectedReportMonth
    ? getMonthGroupDisplayName(adminSelectedReportMonth)
    : t("activeSemesterMonthsScope", { semester: semesterLabel });
  showToast(
    t("toastExportingPdfsTitle"),
    t("toastExportingPdfsMsg", {
      count: downloadableFiles.length,
      scope: scopeLabel
    }),
    "success"
  );
});

// ===========================================================================
// SESSION & FILE VIEW (DRILL-DOWN MODAL PER MENTOR & ACTIVE MONTH)
// ===========================================================================
async function openMentorMonthSubmissionModal(mentorId, monthKey, { historyMode = "push" } = {}) {
  if (!FILES_ENABLED) return;
  const modal = document.getElementById("report-detail-modal");
  const titleEl = document.getElementById("report-detail-title");
  const subEl = document.getElementById("report-detail-subtitle");
  const body = document.getElementById("report-detail-body");
  const footer = document.getElementById("report-detail-footer");
  if (!modal || !body || !footer) return;

  const allMentors = buildUnifiedMentorDirectory();
  const mentorObj = allMentors.find((m) => String(m.id).toLowerCase() === String(mentorId).toLowerCase()) || {
    id: mentorId,
    name: mentorId
  };

  const inferred = inferSemesterAndYearFromMonth(monthKey);
  const checkedSemesterMonths = getActiveCheckedMonthsForSemester(
    inferred.semester,
    inferred.year,
    adminReportsList
  );
  const modalMonthsList = checkedSemesterMonths.includes(monthKey)
    ? checkedSemesterMonths
    : getSemesterMonths(inferred.semester, inferred.year).filter(
        (mk) => mk === monthKey || checkedSemesterMonths.includes(mk)
      );
  const semesterLabel = getSemesterDefinition(inferred.semester).label;
  const agg = getMentorMonthAggregatedData(mentorObj.id, monthKey, adminReportsList);
  const groupName = getMonthGroupDisplayName(monthKey);

  if (titleEl) {
    titleEl.textContent = `📂 ${mentorObj.name} — ${groupName}`;
  }
  if (subEl) {
    subEl.textContent = t("reportDetailModalSubDynamic", {
      id: mentorObj.id,
      semester: semesterLabel,
      count: agg.filesCount,
      max: MONTH_MAX_SESSIONS,
      month: monthKey
    });
  }

  // Active-months switcher strip inside modal (shows only active checked months for this semester)
  const modalMonthTabsHtml = modalMonthsList
    .map((mk) => {
      const mAgg = getMentorMonthAggregatedData(mentorObj.id, mk, adminReportsList);
      const isCur = mk === monthKey;
      return `
        <button type="button" class="month-tab-pill ${isCur ? "active" : ""}" data-modal-switch-month="${escapeHtml(mk)}" style="padding: 5px 11px; font-size: 12px;">
          <span>${escapeHtml(getMonthGroupDisplayName(mk))}</span>
          <span class="tab-count">${mAgg.filesCount}/${MONTH_MAX_SESSIONS}</span>
        </button>
      `;
    })
    .join("");

  // Build exact 2 Session PDF Slots for the selected month
  const slotsHtml = [0, 1]
    .map((slotIdx) => {
      const fileEntry = agg.files[slotIdx] || null;
      const sessionNumInMonth = slotIdx + 1;

      if (!fileEntry) {
        return `
          <div class="session-file-slot-card empty">
            <div>
              <div class="session-slot-eyebrow" style="color: #94a3b8;">
                <span>${escapeHtml(
                  t("sessionOfMaxLabel", {
                    num: sessionNumInMonth,
                    max: MONTH_MAX_SESSIONS,
                    context: monthKey
                  })
                )}</span>
                <span>${escapeHtml(t("statusPending"))}</span>
              </div>
              <div class="session-slot-filename" style="color: #94a3b8; margin-top: 6px;">
                ${escapeHtml(t("sessionNotYetUploaded", { num: sessionNumInMonth }))}
              </div>
              <div class="session-slot-meta" style="margin-top: 4px;">
                ${escapeHtml(t("awaitingMentorPdfUpload", { group: groupName }))}
              </div>
            </div>
          </div>
        `;
      }

      const tsFormatted = fileEntry.uploadedAt
        ? fileEntry.uploadedAt.slice(0, 19).replace("T", " ")
        : t("recentlyLabel");
      const sizeStr = formatFileSizeShort(fileEntry.size);
      const hasData = hasStoredFile(fileEntry);

      return `
        <div class="session-file-slot-card uploaded">
          <div>
            <div class="session-slot-eyebrow">
              <span>${escapeHtml(
                t("sessionOfMaxLabel", {
                  num: sessionNumInMonth,
                  max: MONTH_MAX_SESSIONS,
                  context: groupName
                })
              )}</span>
              <span class="status-pill-badge approved" style="font-size: 10.5px; padding: 2px 7px;">${escapeHtml(
                t("uploadedCountBadge", {
                  num: sessionNumInMonth,
                  max: MONTH_MAX_SESSIONS
                })
              )}</span>
            </div>
            <div class="session-slot-filename" style="margin-top: 6px;">
              📄 ${escapeHtml(
                t("sessionFileLabel", {
                  num: sessionNumInMonth,
                  name: fileEntry.name
                })
              )}
            </div>
            <div class="session-slot-meta" style="margin-top: 5px;">
              <div><strong>${escapeHtml(t("submittedTimestampLabel"))}</strong> ${escapeHtml(tsFormatted)}</div>
              ${
                sizeStr
                  ? `<div><strong>${escapeHtml(t("sizeLabel"))}</strong> ${escapeHtml(sizeStr)} · ${escapeHtml(
                      t("permanentlyStoredLabel")
                    )}</div>`
                  : `<div>${escapeHtml(t("permanentlyStoredLabel"))}</div>`
              }
            </div>
          </div>
          <div class="session-slot-actions">
            <button
              type="button"
              class="btn-primary-action"
              style="padding: 6px 12px; font-size: 12px;"
              data-preview-slot="${slotIdx}"
              ${hasData ? "" : "disabled"}
            >
              ${escapeHtml(t("btnViewPdf"))}
            </button>
            ${
              hasData
                ? `<button
                    type="button"
                    class="btn-secondary-action"
                    style="padding: 6px 12px; font-size: 12px;"
                    data-download-slot="${slotIdx}"
                  >
                    ${escapeHtml(t("btnDownloadShort"))}
                  </button>`
                : ""
            }
          </div>
        </div>
      `;
    })
    .join("");

  const submissionStatusBadge =
    agg.status === "reviewed"
      ? `<span class="status-pill-badge approved">${escapeHtml(t("reviewedByAdminBadge"))}</span>`
      : agg.status === "pending"
      ? `<span class="status-pill-badge pending">${escapeHtml(t("submittedPendingReviewBadge"))}</span>`
      : `<span class="status-pill-badge" style="background: #f1f5f9; color: #64748b;">${escapeHtml(
          t("noUploadYetForMonthBadge", { month: monthKey })
        )}</span>`;

  const latestTsDisplay = agg.latestSubmissionAt
    ? agg.latestSubmissionAt.slice(0, 19).replace("T", " ")
    : "—";

  body.innerHTML = `
    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid #e2e8f0;">
      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
        ${modalMonthTabsHtml}
      </div>
      ${submissionStatusBadge}
    </div>

    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; background: #f8fafc; border: 1px solid #e2e8f0; padding: 12px 14px; border-radius: 10px; margin-bottom: 14px; font-size: 12.5px;">
      <div><strong>${escapeHtml(t("mentorLabelStrong"))}</strong> ${escapeHtml(mentorObj.name)} (${escapeHtml(
        t("idLabel", { id: mentorObj.id })
      )})</div>
      <div><strong>${escapeHtml(t("selectedMonthLabelStrong"))}</strong> ${escapeHtml(groupName)} (${escapeHtml(semesterLabel)} · ${escapeHtml(monthKey)})</div>
      <div><strong>${escapeHtml(t("monthlyProgressLabelStrong"))}</strong> ${escapeHtml(
        t("filesSubmittedCount", { count: agg.filesCount, max: MONTH_MAX_SESSIONS })
      )}</div>
      <div><strong>${escapeHtml(t("exactSubmissionTimestampLabel"))}</strong> ${escapeHtml(latestTsDisplay)}</div>
    </div>

    <strong style="font-size: 13px; color: #0f172a; display: block; margin-bottom: 8px;">
      ${escapeHtml(t("twoMonthlySessionPdfsHeading", { group: groupName }))}
    </strong>
    <div class="session-files-grid">
      ${slotsHtml}
    </div>

    ${
      agg.notesText
        ? `<div style="margin-bottom: 12px;">
            <strong style="font-size: 12.5px; color: #0f172a;">${escapeHtml(t("mentorActivitySummaryHeading"))}</strong>
            <p style="background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 10px 12px; font-size: 12.5px; margin: 5px 0 0; white-space: pre-wrap;">${escapeHtml(agg.notesText)}</p>
          </div>`
        : ""
    }

    ${
      agg.concernsText
        ? `<div style="margin-bottom: 12px;">
            <strong style="font-size: 12.5px; color: #b45309;">${escapeHtml(t("studentConcernsDifficultiesHeading"))}</strong>
            <p style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 10px 12px; font-size: 12.5px; margin: 5px 0 0; white-space: pre-wrap;">${escapeHtml(agg.concernsText)}</p>
          </div>`
        : ""
    }

    ${
      agg.reports.length > 0
        ? `<div style="margin-top: 10px;">
            <label style="font-size: 12.5px; font-weight: 700; color: #334155; display: block; margin-bottom: 6px;">${escapeHtml(
              t("adminRemarksForGroupLabel", { group: groupName })
            )}</label>
            <textarea id="admin-report-remarks-input" class="auth-input" rows="2" placeholder="${escapeHtml(
              t("adminRemarksPlaceholder", { name: mentorObj.name })
            )}">${escapeHtml(agg.adminRemarks || "")}</textarea>
          </div>`
        : ""
    }
  `;

  footer.innerHTML = `
    ${
      agg.reports.length > 0
        ? `<button type="button" class="btn-primary-action" id="btn-approve-report">${escapeHtml(
            t("btnSaveRemarksMarkReviewed")
          )}</button>`
        : ""
    }
    <button type="button" class="btn-secondary-action" id="btn-chat-report-mentor">${escapeHtml(
      t("btnMessageMentor")
    )}</button>
    <button type="button" class="modal-btn" id="btn-close-report-detail">${escapeHtml(t("closeBtn"))}</button>
  `;

  modal.style.display = "flex";
  if (historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("report-detail", { mentorId: mentorObj.id, monthKey });
  } else if (historyMode === "replace" && typeof navHistory !== "undefined") {
    navHistory.replace((state) => {
      const hasDetail = state.modals?.some((m) => m.type === "report-detail");
      const nextModals = hasDetail
        ? state.modals.map((m) =>
            m.type === "report-detail" ? { type: "report-detail", meta: { mentorId: mentorObj.id, monthKey } } : m
          )
        : [...(state.modals || []), { type: "report-detail", meta: { mentorId: mentorObj.id, monthKey } }];
      return { ...state, modals: nextModals };
    });
  }

  // Quietly pre-warm PDF payloads for uploaded slots so subsequent Download taps stay synchronous on iOS/PWA
  [0, 1].forEach((slotIdx) => {
    const f = agg.files[slotIdx];
    if (f?.storagePath) {
      void resolveFilePayload(f, "application/pdf").catch(() => {});
    }
  });

  // Switch between months for this same mentor inside the modal (replace history entry rather than stacking tabs)
  body.querySelectorAll("[data-modal-switch-month]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextMonth = btn.getAttribute("data-modal-switch-month");
      const nextInferred = inferSemesterAndYearFromMonth(nextMonth);
      adminSelectedSemester = nextInferred.semester;
      adminSelectedAcademicYear = nextInferred.year;
      adminSelectedReportMonth = nextMonth;
      renderAdminMonthlyReports();
      openMentorMonthSubmissionModal(mentorObj.id, nextMonth, { historyMode: "replace" });
    });
  });

  // View PDF handler -> Full-screen in-app PDF.js Viewer Modal (mobile PWA + desktop compatible)
  body.querySelectorAll("[data-preview-slot]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.getAttribute("data-preview-slot"));
      const fileEntry = agg.files[idx];
      if (!hasStoredFile(fileEntry)) return;

      const fileName = normalizeDownloadFileName(
        `Session_${idx + 1}_${fileEntry.name || fileEntry.fileName || "report.pdf"}`,
        "report.pdf",
        "application/pdf"
      );
      await openPdfViewerModal({
        fileEntry,
        fileName,
        title: t("sessionFileLabel", { num: idx + 1, name: fileEntry.name || fileEntry.fileName || fileName })
      });
    });
  });

  body.querySelectorAll("[data-download-slot]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const idx = Number(btn.getAttribute("data-download-slot"));
      const fileEntry = agg.files[idx];
      if (!hasStoredFile(fileEntry)) return;
      const downloadName = normalizeDownloadFileName(
        `Session_${idx + 1}_${fileEntry.name || fileEntry.fileName || "report.pdf"}`,
        "report.pdf",
        "application/pdf"
      );
      await downloadFileEntry(fileEntry, downloadName);
    });
  });

  document.getElementById("btn-close-report-detail")?.addEventListener("click", () => {
    closeReportDetailModal();
  });
  document.getElementById("btn-chat-report-mentor")?.addEventListener("click", () => {
    modal.style.display = "none";
    openChatModal(mentorObj.id, mentorObj.name, t("mentorRoleLabelShort"), { historyMode: "replace" });
  });
  document.getElementById("btn-approve-report")?.addEventListener("click", async () => {
    const remarks = (document.getElementById("admin-report-remarks-input")?.value || "").trim();
    const reviewedAt = new Date().toISOString();
    const performReportApprove = async () => {
      try {
        // Update review metadata on this month's report docs WITHOUT ever touching or overwriting `files`
        for (const rep of agg.reports) {
          await dbSetDoc(
            "monthlyReports",
            rep._id,
            {
              status: "reviewed",
              adminRemarks: remarks,
              reviewedAt
            },
            true,
            { onRetry: performReportApprove }
          );
        }
        await loadAdminDashboard();
        await openMentorMonthSubmissionModal(mentorObj.id, monthKey, { historyMode: "replace" });
        showToast(
          t("toastMonthSubmissionReviewedTitle"),
          t("toastMonthSubmissionReviewedMsg", {
            name: mentorObj.name,
            group: groupName
          }),
          "success"
        );
      } catch (_) {}
    };
    await performReportApprove();
  });
}

function closeReportDetailModal({ syncHistory = true } = {}) {
  const modal = document.getElementById("report-detail-modal");
  if (
    syncHistory &&
    typeof navHistory !== "undefined" &&
    navHistory.getState().modals?.some((m) => m.type === "report-detail")
  ) {
    navHistory.dismissModal("report-detail");
    return;
  }
  if (modal) modal.style.display = "none";
}

document.getElementById("report-detail-close")?.addEventListener("click", () => {
  closeReportDetailModal();
});
document.getElementById("report-detail-close-btn")?.addEventListener("click", () => {
  closeReportDetailModal();
});

// ---------- ADMIN DYNAMIC PORTAL & ARC DEADLINE SETTINGS PANEL ----------
function updateAdminDeadlinePreviewUI(rawDeadlineValue, rawCustomMessage) {
  const previewEl = document.getElementById("admin-arc-deadline-preview");
  if (!previewEl) return;
  const deadlineVal =
    rawDeadlineValue !== undefined
      ? rawDeadlineValue
      : document.getElementById("admin-arc-deadline-input")?.value;
  const customMsgVal =
    rawCustomMessage !== undefined
      ? rawCustomMessage
      : document.getElementById("admin-arc-custom-message-input")?.value;

  const info = computeArcDeadlineInfo(deadlineVal, customMsgVal);
  const dueBadgePreview =
    info.daysRemaining === 1
      ? t("arcPillDueOneDay", { due: info.formattedDue })
      : t("arcPillDueDays", { due: info.formattedDue, days: info.daysRemaining });

  previewEl.innerHTML = `
    <div style="margin-bottom: 4px; color: #64748b; font-weight: 600;">${escapeHtml(
      t("checklistDueBadgePreviewLabel")
    )} <strong style="color: #1d4ed8;">${escapeHtml(dueBadgePreview)}</strong></div>
    <div>${escapeHtml(t("studentUrgentBannerPreviewLabel"))} <strong>"${escapeHtml(info.personalizedMessage)}"</strong></div>
  `;
}

function renderAdminSettingsPanel() {
  const deadlineInput = document.getElementById("admin-arc-deadline-input");
  const customMsgInput = document.getElementById("admin-arc-custom-message-input");
  const savedTemplate =
    portalConfigCache?.arcCustomMessage && String(portalConfigCache.arcCustomMessage).trim()
      ? String(portalConfigCache.arcCustomMessage)
      : t("defaultStudentArcUrgentText");
  const info = computeArcDeadlineInfo(portalConfigCache?.arcDeadline, savedTemplate);

  if (deadlineInput && document.activeElement !== deadlineInput) {
    deadlineInput.value = info.inputVal;
  }
  if (customMsgInput && document.activeElement !== customMsgInput) {
    customMsgInput.value = savedTemplate;
  }
  updateAdminDeadlinePreviewUI(
    deadlineInput?.value || info.inputVal,
    customMsgInput?.value ?? savedTemplate
  );

  // Populate ARC Distribution Date & Office Pick-Up Info Card
  const distDateInput = document.getElementById("admin-arc-distribution-date-input");
  const officeNameInput = document.getElementById("admin-office-name-input");
  const officeAddressInput = document.getElementById("admin-office-address-input");
  const officeHoursInput = document.getElementById("admin-office-hours-input");

  if (distDateInput && document.activeElement !== distDateInput) {
    distDateInput.value = portalConfigCache?.arcDistributionDate || "";
  }
  if (officeNameInput && document.activeElement !== officeNameInput) {
    officeNameInput.value = portalConfigCache?.officeName || DEFAULT_OFFICE_NAME;
  }
  if (officeAddressInput && document.activeElement !== officeAddressInput) {
    officeAddressInput.value = portalConfigCache?.officeAddress || DEFAULT_OFFICE_ADDRESS;
  }
  if (officeHoursInput && document.activeElement !== officeHoursInput) {
    officeHoursInput.value = portalConfigCache?.officeHours || "";
  }
}

document.getElementById("btn-close-admin-settings")?.addEventListener("click", () => {
  if (typeof navHistory !== "undefined" && navHistory.getState().section === "settings") {
    navHistory.dismissSection("settings");
    return;
  }
  isAdminSettingsOpen = false;
  syncAdminSettingsVisibility(false);
});

document.getElementById("admin-arc-deadline-input")?.addEventListener("input", (e) => {
  updateAdminDeadlinePreviewUI(e.target.value, undefined);
});

document.getElementById("admin-arc-custom-message-input")?.addEventListener("input", (e) => {
  updateAdminDeadlinePreviewUI(undefined, e.target.value);
});

document.querySelectorAll("[data-insert-arc-token]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const token = btn.getAttribute("data-insert-arc-token") || "";
    const msgInput = document.getElementById("admin-arc-custom-message-input");
    if (!msgInput || !token) return;
    const start = msgInput.selectionStart ?? msgInput.value.length;
    const end = msgInput.selectionEnd ?? msgInput.value.length;
    const before = msgInput.value.slice(0, start);
    const after = msgInput.value.slice(end);
    const spacer = before.length > 0 && !/\s$/.test(before) ? " " : "";
    msgInput.value = `${before}${spacer}${token}${after}`;
    const nextPos = (before + spacer + token).length;
    msgInput.focus();
    msgInput.setSelectionRange(nextPos, nextPos);
    updateAdminDeadlinePreviewUI(undefined, msgInput.value);
  });
});

document.getElementById("btn-reset-arc-message-template")?.addEventListener("click", () => {
  const msgInput = document.getElementById("admin-arc-custom-message-input");
  if (!msgInput) return;
  msgInput.value = t("defaultStudentArcUrgentText");
  updateAdminDeadlinePreviewUI(undefined, msgInput.value);
  showToast(t("toastDefaultMsgRestoredTitle"), t("toastDefaultMsgRestoredMsg"), "info");
});

document.querySelectorAll("[data-deadline-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const addDays = Number(btn.getAttribute("data-deadline-preset") || 14);
    const target = new Date(Date.now() + addDays * 24 * 60 * 60 * 1000);
    const yyyy = target.getFullYear();
    const mm = String(target.getMonth() + 1).padStart(2, "0");
    const dd = String(target.getDate()).padStart(2, "0");
    const val = `${yyyy}-${mm}-${dd}T17:00`;
    const input = document.getElementById("admin-arc-deadline-input");
    if (input) input.value = val;
    updateAdminDeadlinePreviewUI(val, undefined);
  });
});

document.getElementById("btn-save-arc-deadline")?.addEventListener("click", async () => {
  const input = document.getElementById("admin-arc-deadline-input");
  const msgInput = document.getElementById("admin-arc-custom-message-input");
  const rawVal = (input?.value || "").trim();
  if (!rawVal || Number.isNaN(new Date(rawVal).getTime())) {
    showToast(t("toastInvalidDateTimeTitle"), t("toastInvalidDateTimeMsg"), "error");
    return;
  }

  const rawCustomMsg = (msgInput?.value || "").trim() || t("defaultStudentArcUrgentText");

  const performSaveArcDeadline = async () => {
    const saveBtn = document.getElementById("btn-save-arc-deadline");
    if (saveBtn) saveBtn.disabled = true;
    try {
      await savePortalConfig(
        {
          arcDeadline: rawVal,
          arcCustomMessage: rawCustomMsg
        },
        { onRetry: performSaveArcDeadline }
      );
      const info = computeArcDeadlineInfo(rawVal, rawCustomMsg);
      renderAdminAll();
      showToast(
        t("toastArcSettingsSavedTitle"),
        t("toastArcSettingsSavedMsg", {
          due: info.formattedDue,
          days: info.daysRemaining
        }),
        "success"
      );
    } catch (_) {
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  };

  await performSaveArcDeadline();
});

document.getElementById("btn-clear-arc-distribution-date")?.addEventListener("click", () => {
  const distDateInput = document.getElementById("admin-arc-distribution-date-input");
  if (distDateInput) distDateInput.value = "";
});

document.getElementById("btn-save-arc-distribution-settings")?.addEventListener("click", async () => {
  const distDateInput = document.getElementById("admin-arc-distribution-date-input");
  const officeNameInput = document.getElementById("admin-office-name-input");
  const officeAddressInput = document.getElementById("admin-office-address-input");
  const officeHoursInput = document.getElementById("admin-office-hours-input");

  const arcDistributionDate = String(distDateInput?.value || "").trim();
  const officeName = String(officeNameInput?.value || "").trim() || DEFAULT_OFFICE_NAME;
  const officeAddress = String(officeAddressInput?.value || "").trim() || DEFAULT_OFFICE_ADDRESS;
  const officeHours = String(officeHoursInput?.value || "").trim();

  const performSaveArcDistSettings = async () => {
    const saveBtn = document.getElementById("btn-save-arc-distribution-settings");
    if (saveBtn) saveBtn.disabled = true;
    try {
      await savePortalConfig(
        {
          arcDistributionDate,
          officeName,
          officeAddress,
          officeHours
        },
        { onRetry: performSaveArcDistSettings }
      );
      renderAdminAll();
      showToast(
        t("toastArcDistributionSavedTitle"),
        t("toastArcDistributionSavedMsg"),
        "success"
      );
    } catch (_) {
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  };

  await performSaveArcDistSettings();
});

// ---------- CAMPUS ANNOUNCEMENTS & BROADCAST SYSTEM ----------
document.getElementById("admin-announcement-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const title = (document.getElementById("announcement-title")?.value || "").trim();
  const category = document.getElementById("announcement-category")?.value || "General";
  const body = (document.getElementById("announcement-body")?.value || "").trim();
  if (!title || !body) return;

  const annId = `ann_${Date.now()}`;
  const createdAt = new Date().toISOString();

  const performPostAnnouncement = async () => {
    try {
      await dbSetDoc(
        "announcements",
        annId,
        {
          title,
          category,
          body,
          createdAt
        },
        true,
        { onRetry: performPostAnnouncement }
      );

      document.getElementById("admin-announcement-form")?.reset();
      await loadAdminDashboard();
      showToast(
        t("toastAnnouncementPostedTitle"),
        category === "Immigration"
          ? t("toastAnnouncementPostedImmMsg")
          : t("toastAnnouncementPostedGenMsg"),
        "success"
      );
    } catch (_) {}
  };

  await performPostAnnouncement();
});

function renderAdminAnnouncements() {
  const listEl = document.getElementById("admin-announcements-list");
  if (!listEl) return;

  if (adminAnnouncementsList.length === 0) {
    listEl.innerHTML = `<div style="text-align: center; padding: 14px; color: #94a3b8; font-size: 13px;">${escapeHtml(
      t("zeroActiveAnnouncements")
    )}</div>`;
    return;
  }

  listEl.innerHTML = adminAnnouncementsList
    .map((a) => {
      const catBadge =
        a.category === "Urgent"
          ? `<span class="status-pill-badge rejected">${escapeHtml(t("catUrgentBadge"))}</span>`
          : a.category === "Immigration"
          ? `<span class="status-pill-badge pending">${escapeHtml(t("catImmigrationBadge"))}</span>`
          : `<span class="status-pill-badge approved">${escapeHtml(t("catGeneralBadge"))}</span>`;
      return `
        <div style="display: flex; justify-content: space-between; align-items: flex-start; padding: 12px 14px; border: 1px solid #e2e8f0; border-radius: 10px; background: #f8fafc;">
          <div>
            <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 4px; flex-wrap: wrap;">
              ${catBadge}
              <strong style="font-size: 13.5px; color: #0f172a;">${escapeHtml(a.title)}</strong>
              <span style="font-size: 11px; color: #94a3b8;">${escapeHtml((a.createdAt || "").slice(0, 10))}</span>
            </div>
            <p style="margin: 0; font-size: 12.5px; color: #475569;">${escapeHtml(a.body)}</p>
          </div>
          <button type="button" class="btn-table-action" style="color: #dc2626;" data-del-ann="${escapeHtml(a._id)}">🗑️</button>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-del-ann]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.getAttribute("data-del-ann");
      const performDeleteAnn = async () => {
        try {
          await dbDeleteDoc("announcements", id, { onRetry: performDeleteAnn });
          await loadAdminDashboard();
          showToast(t("toastAnnouncementRemovedTitle"), "", "info");
        } catch (_) {}
      };
      await performDeleteAnn();
    });
  });
}

async function renderAnnouncementsForStudentAndMentor() {
  const rawAnn = await dbGetAll("announcements");
  // Ignore any legacy `arc_warn_*` duplicates
  const allAnn = rawAnn
    .filter((a) => !String(a._id || "").startsWith("arc_warn_"))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));

  // Student Widget (Receives all official student notices)
  const stuSub = document.getElementById("student-notice-sub");
  const stuList = document.getElementById("student-announcements-list");
  if (stuList) {
    if (allAnn.length === 0) {
      if (stuSub) stuSub.textContent = t("noAnnouncementsPosted");
      stuList.innerHTML = "";
    } else {
      if (stuSub) stuSub.textContent = t("officialUpdatesCount", { count: allAnn.length });
      stuList.innerHTML = allAnn
        .slice(0, 4)
        .map(
          (a) => `
          <div style="padding: 8px 10px; background: #f8fafc; border-left: 3px solid #3b50b2; border-radius: 6px; font-size: 12px;">
            <strong style="display: block; color: #0f172a;">${escapeHtml(a.title)}</strong>
            <span style="color: #475569;">${escapeHtml(a.body)}</span>
          </div>
        `
        )
        .join("");
    }
  }

  // Mentor Banner — Strictly exclude all Immigration / ARC urgency notifications from Mentor view
  const mentorSafeAnnouncements = allAnn.filter((a) => {
    if (a.category === "Immigration") return false;
    const textCombined = `${a.title || ""} ${a.body || ""}`.toLowerCase();
    if (textCombined.includes("alien registration") || /\barc\b/.test(textCombined)) return false;
    return true;
  });

  const mentorBanner = document.getElementById("mentor-announcements-banner");
  if (mentorBanner) {
    if (mentorSafeAnnouncements.length === 0 || currentRole !== "mentor") {
      mentorBanner.style.display = "none";
      mentorBanner.innerHTML = "";
    } else {
      const latest = mentorSafeAnnouncements[0];
      mentorBanner.style.display = "block";
      mentorBanner.innerHTML = `
        <div style="background: #eef2ff; border: 1px solid #c7d2fe; border-radius: 12px; padding: 12px 18px; display: flex; justify-content: space-between; align-items: center;">
          <div>
            <strong style="font-size: 13.5px; color: #1e3a8a;">📢 ${escapeHtml(latest.title)}</strong>
            <p style="margin: 2px 0 0; font-size: 12.5px; color: #3b50b2;">${escapeHtml(latest.body)}</p>
          </div>
          <span style="font-size: 11.5px; color: #64748b;">${escapeHtml((latest.createdAt || "").slice(0, 10))}</span>
        </div>
      `;
    }
  }
}

// ============================================================
// 9. DOCUMENT PROOF PREVIEW & VERIFICATION MODAL
let docModalLoadSeq = 0;

function closeDocModal({ syncHistory = true } = {}) {
  const modal = document.getElementById("doc-modal");
  if (syncHistory && typeof navHistory !== "undefined" && navHistory.getState().modals?.some((m) => m.type === "doc-modal")) {
    navHistory.dismissModal("doc-modal");
    return;
  }
  if (modal) modal.style.display = "none";
}

async function openDocumentModal({ studentId, studentName, taskId, docInfo, viewerRole, historyMode = "push" }) {
  if (!FILES_ENABLED) return;
  const modal = document.getElementById("doc-modal");
  const studentEl = document.getElementById("doc-modal-student");
  const taskEl = document.getElementById("doc-modal-task");
  const badgeEl = document.getElementById("doc-modal-status-badge");
  const previewEl = document.getElementById("doc-preview-container");
  const noteRow = document.getElementById("doc-modal-note-row");
  const noteText = document.getElementById("doc-modal-feedback-text");
  const reviewerSection = document.getElementById("doc-reviewer-feedback-section");
  const reviewerInput = document.getElementById("doc-reviewer-note-input");
  const actionsEl = document.getElementById("doc-modal-actions");

  if (!modal || !previewEl || !actionsEl) return;

  const loadSeq = ++docModalLoadSeq;

  if (studentEl) studentEl.textContent = `${studentName} (${studentId})`;
  if (taskEl) taskEl.textContent = getTaskLabel(taskId);

  const st = docInfo?.status || "pending";
  if (badgeEl) {
    badgeEl.className = `status-pill-badge ${st}`;
    badgeEl.textContent =
      st === "approved" ? t("statusApproved") : st === "rejected" ? t("statusRejected") : t("statusPending");
  }

  const isPdf = isPdfFileEntry(docInfo);
  const pdfFileName = normalizeDownloadFileName(docInfo?.fileName || docInfo?.name || "proof.pdf", "proof.pdf", "application/pdf");

  if (isPdf) {
    previewEl.innerHTML = `
      <div style="padding: 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px;">
        <p style="margin: 0 0 12px; font-weight: 600; color: #0f172a; word-break: break-word;">📄 ${escapeHtml(pdfFileName)}</p>
        <div style="display: flex; gap: 8px; justify-content: center; flex-wrap: wrap;">
          <button type="button" id="btn-doc-view-pdf" class="btn-primary-action">${escapeHtml(t("btnViewPdf"))}</button>
          <button type="button" id="btn-doc-download-pdf" class="btn-secondary-action">${escapeHtml(t("btnDownloadShort"))}</button>
        </div>
      </div>
    `;
    document.getElementById("btn-doc-view-pdf")?.addEventListener("click", () => {
      openPdfViewerModal({
        fileEntry: docInfo,
        fileName: pdfFileName,
        title: `${studentName || studentId} — ${getTaskLabel(taskId)}`
      });
    });
    document.getElementById("btn-doc-download-pdf")?.addEventListener("click", () => {
      downloadFileEntry(docInfo, pdfFileName);
    });
    // Pre-warm Storage payload quietly so synchronous tap on Download/View works even faster on iOS
    void resolveFilePayload(docInfo, "application/pdf").catch(() => {});
  } else {
    previewEl.innerHTML = `
      <div style="padding: 16px; text-align: center; color: #64748b; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px;">
        ${escapeHtml(t("loadingDocumentPreview"))}
      </div>
    `;

    resolveFileObjectUrl(docInfo, docInfo?.contentType || docInfo?.fileType || "image/png")
      .then((fileUrl) => {
        if (loadSeq !== docModalLoadSeq) return;
        if (!fileUrl) {
          previewEl.innerHTML = `<div style="padding: 16px; color: #b91c1c;">${escapeHtml(t("noStoragePdfToView"))}</div>`;
          return;
        }
        previewEl.innerHTML = `
          <img src="${escapeHtml(fileUrl)}" alt="${escapeHtml(t("docModalTitle"))}" style="max-width: 100%; max-height: 280px; border-radius: 8px; border: 1px solid #e2e8f0;" />
        `;
      })
      .catch((err) => {
        console.error("[Storage] openDocumentModal preview failed:", err?.code, err?.message, err);
        if (loadSeq !== docModalLoadSeq) return;
        previewEl.innerHTML = `
          <div style="padding: 14px; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px;">
            ${escapeHtml(t("filePreviewLoadFailed", { code: err?.code || err?.message || "unknown" }))}
          </div>
        `;
      });
  }

  if (noteRow && noteText) {
    if (docInfo.note) {
      noteRow.style.display = "block";
      noteText.textContent = docInfo.note;
    } else {
      noteRow.style.display = "none";
    }
  }

  // Non-ARC proofs can be reviewed by Mentor or Admin; manual ARC proof review workflow is retired
  const canVerify = taskId !== "arc" && (viewerRole === "mentor" || viewerRole === "admin");

  if (reviewerSection) {
    reviewerSection.style.display = canVerify ? "block" : "none";
    if (reviewerInput) reviewerInput.value = docInfo.note || "";
  }

  if (canVerify) {
    actionsEl.innerHTML = `
      <button type="button" class="btn-primary-action" id="btn-doc-approve" style="background: #16a34a;">${escapeHtml(
        t("btnApproveShort")
      )}</button>
      <button type="button" class="modal-btn danger" id="btn-doc-reject">${escapeHtml(t("btnRejectShort"))}</button>
      <button type="button" class="modal-btn" id="btn-doc-close-dyn">${escapeHtml(t("closeBtn"))}</button>
    `;
    document.getElementById("btn-doc-approve")?.addEventListener("click", async () => {
      const note = (reviewerInput?.value || "").trim();
      closeDocModal();
      await updateDocumentReviewStatus(studentId, taskId, "approved", note);
    });
    document.getElementById("btn-doc-reject")?.addEventListener("click", async () => {
      const note = (reviewerInput?.value || "").trim() || t("defaultRejectNote");
      closeDocModal();
      await updateDocumentReviewStatus(studentId, taskId, "rejected", note);
    });
  } else if (viewerRole === "student") {
    actionsEl.innerHTML = `
      <button type="button" class="btn-secondary-action" id="btn-doc-replace">${escapeHtml(
        t("btnReplaceDocument")
      )}</button>
      <button type="button" class="modal-btn" id="btn-doc-close-dyn">${escapeHtml(t("closeBtn"))}</button>
    `;
    document.getElementById("btn-doc-replace")?.addEventListener("click", () => {
      closeDocModal();
      pendingUploadTaskId = taskId;
      document.getElementById("task-doc-input")?.click();
    });
  } else {
    actionsEl.innerHTML = `<button type="button" class="modal-btn" id="btn-doc-close-dyn">${escapeHtml(
      t("closeBtn")
    )}</button>`;
  }

  document.getElementById("btn-doc-close-dyn")?.addEventListener("click", () => {
    closeDocModal();
  });

  modal.style.display = "flex";
  if (historyMode === "push" && typeof navHistory !== "undefined") {
    navHistory.pushModal("doc-modal", { studentId, studentName, taskId, docInfo, viewerRole });
  }
}

["doc-modal-close", "doc-modal-close-btn"].forEach((id) => {
  document.getElementById(id)?.addEventListener("click", () => {
    closeDocModal();
  });
});

async function updateDocumentReviewStatus(studentId, taskId, newStatus, note) {
  if (!FILES_ENABLED) return;
  const performReviewUpdate = async () => {
    try {
      const cl = (await dbGetDoc("checklists", studentId)) || { tasks: {}, taskDocs: {} };
      const tasks = { ...(cl.tasks || {}) };
      const taskDocs = { ...(cl.taskDocs || {}) };

      if (!taskDocs[taskId]) return;
      taskDocs[taskId] = {
        ...taskDocs[taskId],
        status: newStatus,
        note: note || "",
        reviewedAt: new Date().toISOString()
      };
      tasks[taskId] = newStatus === "approved";

      await dbSetDoc(
        "checklists",
        studentId,
        {
          tasks,
          taskDocs,
          updatedAt: new Date().toISOString()
        },
        true,
        { onRetry: performReviewUpdate }
      );

      showToast(
        newStatus === "approved" ? t("toastDocApprovedTitle") : t("toastDocRejectedTitle"),
        t("toastDocStatusUpdatedMsg", {
          task: getTaskLabel(taskId),
          id: studentId
        }),
        newStatus === "approved" ? "success" : "warning"
      );

      if (currentRole === "admin") await loadAdminDashboard();
      if (currentRole === "mentor") await loadMentorDashboard(currentUserId, currentUserName);
    } catch (_) {}
  };

  await performReviewUpdate();
}

// ============================================================
// 10. LIVE 1:1 CHAT & BELL NOTIFICATION SYSTEM
// ============================================================
let knownUnreadMsgSignatures = new Set();

function getMyChatKey() {
  if (!currentRole) return "";
  return String(currentRole === "admin" ? "admin" : currentUserId || "").toLowerCase();
}

function getChatChannelId(idA, idB) {
  const a = String(idA || "user").toLowerCase();
  const b = String(idB || "admin").toLowerCase();
  return [a, b].sort().join("__");
}

async function markChannelMessagesAsRead(channelId, minWatermark = "") {
  const myKey = getMyChatKey();
  if (!myKey || !channelId) return;

  const isGroup = isGroupChatId(channelId);
  const collectionName = isGroup ? "groupChats" : "chats";
  const channelLower = String(channelId).toLowerCase();
  const chatDoc = isGroup
    ? getLatestSnapshotGroupDoc(channelId) ||
      (await dbGetDoc("groupChats", String(channelId), { silent: true }))
    : getLatestSnapshotChatDoc(channelId) ||
      (await dbGetDoc("chats", String(channelId), { silent: true }));
  if (!chatDoc) return;

  const activeLatestMsg =
    activeChannelSubscribedId === channelLower && activeChannelMessages.length > 0
      ? activeChannelMessages[activeChannelMessages.length - 1]
      : null;
  const activeLatest = String(activeLatestMsg?.createdAt || activeLatestMsg?.sentAt || "");
  const docLastAt = String(chatDoc.lastSentAt || chatDoc.lastMessageAt || "");

  const candidates = [
    new Date().toISOString(),
    docLastAt,
    activeLatest,
    String(minWatermark || "")
  ].filter(Boolean);
  const watermark = candidates.sort().pop() || new Date().toISOString();

  optimisticChannelReadAt.set(channelLower, watermark);

  const existingDocReadAt =
    chatDoc.lastReadAt && typeof chatDoc.lastReadAt === "object"
      ? String(chatDoc.lastReadAt[myKey] || "")
      : "";
  if (
    existingDocReadAt &&
    (!docLastAt || existingDocReadAt >= docLastAt) &&
    (!activeLatest || existingDocReadAt >= activeLatest) &&
    (!minWatermark || existingDocReadAt >= String(minWatermark))
  ) {
    return;
  }

  // Un-migrated legacy docs cannot pass strict parent-only rules until migrateLegacyChats strips messages[]
  if (!isGroup && "messages" in chatDoc) {
    return;
  }

  try {
    await updateDoc(doc(db, collectionName, String(channelId)), {
      [`lastReadAt.${myKey}`]: watermark,
      updatedAt: isGroup ? serverTimestamp() : watermark
    });
  } catch (err) {
    console.error(
      `[Messenger] markChannelMessagesAsRead(${channelId}) failed:`,
      err?.code || "unknown",
      err?.message || err,
      err
    );
  }
}

// ============================================================
// 9A. SYSTEM A: HIGH-PRIORITY URGENT WARNINGS (POPUPS + WEB PUSH)
// ============================================================
let activeUrgentAlertQueue = [];
let currentDisplayedUrgentAlert = null;

function getLocalAcknowledgedUrgentIds() {
  return acknowledgedUrgentIdsInMemory;
}

function saveLocalAcknowledgedUrgentId(alertId) {
  if (!alertId) return;
  acknowledgedUrgentIdsInMemory.add(alertId);
}

function getLocalPushedUrgentIds() {
  return pushedUrgentIdsInMemory;
}

function saveLocalPushedUrgentId(alertId) {
  if (!alertId) return;
  pushedUrgentIdsInMemory.add(alertId);
}

let swRegistrationCache = null;
let mobileAlertsBannerDismissed = false;

function isIosDevice() {
  if (typeof navigator === "undefined") return false;
  return /iphone|ipad|ipod/i.test(navigator.userAgent || "");
}

function isRunningStandalonePwa() {
  if (typeof window === "undefined") return false;
  return Boolean(
    window.matchMedia?.("(display-mode: standalone)")?.matches || window.navigator?.standalone === true
  );
}

async function registerKsuServiceWorker() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (swRegistrationCache) return swRegistrationCache;
  try {
    const reg = await navigator.serviceWorker.register("sw.js", {
      scope: "./",
      updateViaCache: "none"
    });
    swRegistrationCache = reg;
    try {
      reg.update().catch(() => {});
    } catch (_) {}
    return reg;
  } catch (_) {
    return null;
  }
}

async function getActiveSwRegistration() {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return null;
  if (swRegistrationCache) return swRegistrationCache;
  try {
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) {
      swRegistrationCache = existing;
      return existing;
    }
  } catch (_) {}
  return await registerKsuServiceWorker();
}

function syncPushPermissionBannerUI() {
  const bellPermBar = document.getElementById("browser-push-permission-bar");
  const bellPermText = document.getElementById("browser-push-permission-text");
  const bellActiveBar = document.getElementById("browser-push-active-bar");
  const ctaBanner = document.getElementById("mobile-alerts-cta-banner");
  const ctaBannerText = document.getElementById("mobile-alerts-cta-text");
  const mobileDrawerBtn = document.getElementById("btn-mobile-enable-alerts");

  const hasNotificationApi = typeof window !== "undefined" && "Notification" in window;
  const perm = hasNotificationApi ? window.Notification.permission : "unsupported";
  const needsIosInstall = isIosDevice() && !isRunningStandalonePwa() && !hasNotificationApi;
  const isGranted = perm === "granted";
  const promptKey = needsIosInstall ? "enablePushPromptIosHomeScreen" : "enablePushPrompt";

  if (bellPermText) bellPermText.textContent = t(promptKey);
  if (ctaBannerText) ctaBannerText.textContent = t(promptKey);

  if (bellPermBar) {
    bellPermBar.style.display = !isGranted && (perm === "default" || needsIosInstall) ? "flex" : "none";
  }
  if (bellActiveBar) {
    bellActiveBar.style.display = isGranted ? "flex" : "none";
  }
  if (ctaBanner) {
    const showTopCta =
      Boolean(currentRole) &&
      !mobileAlertsBannerDismissed &&
      !isGranted &&
      (perm === "default" || needsIosInstall);
    ctaBanner.style.display = showTopCta ? "flex" : "none";
  }
  if (mobileDrawerBtn) {
    if (!hasNotificationApi && !needsIosInstall) {
      mobileDrawerBtn.style.display = "none";
    } else {
      mobileDrawerBtn.style.display = "";
      mobileDrawerBtn.textContent = isGranted ? t("mobileAlertsActiveLabel") : t("btnEnableMobileAlerts");
    }
  }
}

function getCurrentUserSettingsDocId() {
  if (!currentRole || !currentUserId) return "";
  return currentRole === "admin"
    ? auth.currentUser?.uid || String(currentUserId)
    : String(currentUserId).toLowerCase();
}

function mergeFcmTokenList(existingTokens, newToken, maxDevices = 5) {
  const list = Array.isArray(existingTokens) ? existingTokens : [];
  const cleaned = [];
  const seen = new Set();
  for (const item of list) {
    const val = String(item || "").trim();
    if (val && !seen.has(val)) {
      seen.add(val);
      cleaned.push(val);
    }
  }
  const tok = String(newToken || "").trim();
  if (!tok) {
    return cleaned.slice(-maxDevices);
  }
  const withoutNew = cleaned.filter((tItem) => tItem !== tok);
  withoutNew.push(tok);
  return withoutNew.slice(-maxDevices);
}

async function syncUserLanguageSetting(langCode = getLang()) {
  const docId = getCurrentUserSettingsDocId();
  if (!docId) return;
  const safeLang = String(langCode || "").toLowerCase() === "ko" ? "ko" : "en";
  try {
    await dbSetDoc(
      "userSettings",
      docId,
      {
        lang: safeLang,
        updatedAt: new Date().toISOString()
      },
      true,
      { silent: true }
    );
  } catch (_) {}
}

let fcmOnMessageUnsubscribe = null;

function initForegroundFcmListener(messaging) {
  if (!messaging || fcmOnMessageUnsubscribe) return;
  try {
    fcmOnMessageUnsubscribe = onMessage(messaging, async (payload) => {
      if (!currentRole || !currentUserId) return;
      const data = payload?.data || {};
      if (data.alertId) {
        // Keep blocking in-app urgent modal as foreground fallback without duplicate OS push
        await checkAndDisplayUrgentSystemAlerts(false);
        return;
      }
      if (data.type === "chat") {
        await refreshMessengerUnreadBadges(false, { useSnapshot: true });
      }
    });
  } catch (err) {
    console.warn("[Push/FCM] Failed to attach foreground onMessage listener:", err?.code || err?.message);
  }
}

async function savePushSubscriptionRecord(permissionState, fcmToken) {
  const docId = getCurrentUserSettingsDocId();
  if (!docId) return;

  try {
    let existingTokens = [];
    try {
      const existingSnap = await getDoc(doc(db, "userSettings", docId));
      if (existingSnap.exists()) {
        existingTokens = existingSnap.data()?.fcmTokens;
      }
    } catch (_) {}

    const nextTokens = mergeFcmTokenList(existingTokens, fcmToken, 5);
    const safeLang = getLang() === "ko" ? "ko" : "en";
    await dbSetDoc(
      "userSettings",
      docId,
      {
        fcmTokens: nextTokens,
        lang: safeLang,
        pushPermission: permissionState,
        pushEnabled: permissionState === "granted",
        pushUpdatedAt: new Date().toISOString()
      },
      true,
      { silent: true }
    );
  } catch (err) {
    console.warn("[Push/FCM] Could not save FCM token to userSettings:", err?.code || err?.message);
  }
}

async function ensurePushSubscription(swReg) {
  const vapidKey = typeof WEB_PUSH_VAPID_PUBLIC_KEY === "string" ? WEB_PUSH_VAPID_PUBLIC_KEY.trim() : "";
  if (!vapidKey) {
    console.warn("[Push/FCM] WEB_PUSH_VAPID_PUBLIC_KEY is empty in firebase-init.js; skipping FCM getToken.");
    return null;
  }

  const messaging = await getKsuMessaging();
  if (!messaging) {
    console.warn("[Push/FCM] Firebase Cloud Messaging is not supported in this browser environment.");
    return null;
  }

  initForegroundFcmListener(messaging);

  const reg = swReg || (await getActiveSwRegistration());
  if (!reg) {
    console.warn("[Push/FCM] Active service worker registration unavailable; skipping getToken.");
    return null;
  }

  try {
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: reg
    });
    return token || null;
  } catch (err) {
    console.warn("[Push/FCM] getToken failed:", err?.code || err?.message || err);
    return null;
  }
}

async function dispatchSystemBarNotification(title, options) {
  const swReg = await getActiveSwRegistration();
  if (swReg && typeof swReg.showNotification === "function") {
    try {
      await swReg.showNotification(title, options);
      return true;
    } catch (_) {}
  }

  if (swReg?.active && typeof swReg.active.postMessage === "function") {
    try {
      swReg.active.postMessage({
        type: "KSU_SHOW_NOTIFICATION",
        payload: { title, ...options }
      });
      return true;
    } catch (_) {}
  }

  if (typeof window !== "undefined" && "Notification" in window) {
    try {
      const n = new window.Notification(title, options);
      n.onclick = () => {
        try {
          window.focus();
        } catch (_) {}
        n.close();
      };
      return true;
    } catch (_) {}
  }
  return false;
}

async function requestUrgentPushPermission(interactive = false) {
  if (isIosDevice() && !isRunningStandalonePwa() && (typeof window === "undefined" || !("Notification" in window))) {
    syncPushPermissionBannerUI();
    if (interactive) {
      showToast(t("toastIosHomeScreenRequiredTitle"), t("toastIosHomeScreenRequiredMsg"), "info");
    }
    return "ios_install_required";
  }

  if (typeof window === "undefined" || !("Notification" in window)) {
    syncPushPermissionBannerUI();
    if (interactive) {
      showToast(t("toastPushUnsupportedTitle"), t("toastPushUnsupportedMsg"), "warning");
    }
    return "unsupported";
  }

  const swReg = await getActiveSwRegistration();
  let result = window.Notification.permission;

  if (result === "denied") {
    syncPushPermissionBannerUI();
    if (interactive) {
      showToast(t("toastPushBlockedTitle"), t("toastPushBlockedMsg"), "warning");
    }
    return "denied";
  }

  if (result === "default" && interactive) {
    try {
      result = await window.Notification.requestPermission();
    } catch (_) {
      result = window.Notification.permission || "default";
    }
  }

  if (result === "granted") {
    const fcmToken = await ensurePushSubscription(swReg);
    await savePushSubscriptionRecord(result, fcmToken);
    if (interactive) {
      mobileAlertsBannerDismissed = true;
      showToast(t("toastPushAlertsEnabledTitle"), t("toastPushAlertsEnabledMsg"), "success");
      await dispatchSystemBarNotification(t("testAlertTitle"), {
        body: t("testAlertBody"),
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        tag: "ksu-compass-push-ready",
        renotify: true,
        vibrate: [200, 100, 200]
      });
    }
    syncPushPermissionBannerUI();
  } else {
    syncPushPermissionBannerUI();
    if (interactive && result === "denied") {
      showToast(t("toastPushBlockedTitle"), t("toastPushBlockedMsg"), "warning");
    }
  }

  return result;
}

document.querySelectorAll(".enable-mobile-alerts-trigger").forEach((btn) => {
  btn.addEventListener("click", async (e) => {
    e.stopPropagation();
    closeMobileNavDrawer();
    await requestUrgentPushPermission(true);
  });
});

document.getElementById("btn-test-browser-push")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  if (typeof window !== "undefined" && "Notification" in window && window.Notification.permission === "granted") {
    await dispatchSystemBarNotification(t("testAlertTitle"), {
      body: t("testAlertBody"),
      icon: "/icons/icon-192.png",
      badge: "/icons/icon-192.png",
      tag: `ksu-compass-test-${Date.now()}`,
      renotify: true,
      vibrate: [200, 100, 200]
    });
  } else {
    await requestUrgentPushPermission(true);
  }
});

document.getElementById("btn-dismiss-mobile-alerts-banner")?.addEventListener("click", () => {
  mobileAlertsBannerDismissed = true;
  syncPushPermissionBannerUI();
});

async function triggerNativeUrgentPushNotification(alertItem) {
  if (!alertItem || !alertItem.id) return;
  const pushedSet = getLocalPushedUrgentIds();
  if (pushedSet.has(alertItem.id)) return;

  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (window.Notification.permission !== "granted") {
    syncPushPermissionBannerUI();
    return;
  }

  saveLocalPushedUrgentId(alertItem.id);

  const options = {
    body: alertItem.pushBody || alertItem.message,
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    tag: alertItem.id,
    renotify: true,
    requireInteraction: true,
    vibrate: [200, 100, 200],
    data: {
      url: "/",
      alertId: alertItem.id
    }
  };

  await dispatchSystemBarNotification(alertItem.title, options);
}

async function collectActiveUrgentAlertsForCurrentUser() {
  if (!currentRole || !currentUserId || currentRole === "admin") return [];

  const cfg = portalConfigCache || (await loadPortalConfig());
  const myIdLower = String(currentUserId || "").toLowerCase();
  const ackSet = getLocalAcknowledgedUrgentIds();
  const myWarningDocs = await dbQuery("urgentWarnings", where("recipientId", "==", myIdLower));
  const warningDocByBatch = new Map();
  myWarningDocs.forEach((wDoc) => {
    if (wDoc && wDoc._id) {
      warningDocByBatch.set(wDoc.batchId || wDoc._id, wDoc);
    }
  });
  const alerts = [];

  if (currentRole === "student") {
    const arcWarn = cfg?.arcWarning;
    if (arcWarn && arcWarn.active) {
      const targetIds = Array.isArray(arcWarn.targetStudentIds) ? arcWarn.targetStudentIds : null;
      const isTargeted =
        !targetIds || targetIds.some((tid) => String(tid).toLowerCase() === myIdLower);

      if (isTargeted) {
        const checklistDoc = (await dbGetDoc("checklists", currentUserId)) || {};
        const hasConfirmedReceipt = isStudentArcReceived(checklistDoc);

        if (!hasConfirmedReceipt) {
          const dlInfo = computeArcDeadlineInfo(cfg?.arcDeadline, cfg?.arcCustomMessage);
          const alertId = arcWarn.id || `arc_warn_${arcWarn.lastSentAt || "active"}`;
          const matchedWarnDoc =
            warningDocByBatch.get(alertId) ||
            myWarningDocs.find((d) => d._id === `${alertId}__${myIdLower}`);
          const configAck =
            Boolean(matchedWarnDoc?.acknowledged) ||
            (Array.isArray(arcWarn.acknowledgedBy)
              ? arcWarn.acknowledgedBy.some((u) => String(u).toLowerCase() === myIdLower)
              : false);

          alerts.push({
            id: alertId,
            warningDocId: matchedWarnDoc?._id || `${alertId}__${myIdLower}`,
            kind: "student_arc",
            title: t("urgentArcAlertTitle"),
            sender: t("internationalOfficeSender"),
            message: arcWarn.customMessage || dlInfo.personalizedMessage,
            meta: t("urgentArcAlertMeta", { due: dlInfo.formattedDue }),
            pushBody: `${dlInfo.personalizedMessage} (${dlInfo.formattedDue})`,
            sentAt: arcWarn.lastSentAt || cfg?.updatedAt || "",
            ctaLabel: t("urgentArcAlertCta"),
            isAcknowledged: ackSet.has(alertId) || configAck
          });
        }
      }
    }
  } else if (currentRole === "mentor" && FILES_ENABLED) {
    const warningsMap = cfg?.mentorReportWarnings || {};
    const allReports = await dbQuery("monthlyReports", where("mentorId", "==", myIdLower));
    const myReports = allReports.filter(
      (r) => String(r.mentorId || "").toLowerCase() === myIdLower
    );

    Object.entries(warningsMap).forEach(([mKey, wObj]) => {
      if (!wObj || wObj.active === false || !Array.isArray(wObj.targetMentorIds)) return;
      const isTargeted = wObj.targetMentorIds.some((tid) => String(tid).toLowerCase() === myIdLower);
      if (!isTargeted) return;

      const filesCount = getMentorMonthAggregatedData(currentUserId, mKey, myReports).filesCount;
      if (filesCount >= MONTH_MAX_SESSIONS) return;

      const monthLabel = getMonthGroupDisplayName(mKey);
      const alertId = wObj.id || `mentor_warn_${mKey}_${wObj.sentAt || "active"}`;
      const matchedWarnDoc =
        warningDocByBatch.get(alertId) ||
        myWarningDocs.find((d) => d._id === `${alertId}__${myIdLower}`);
      const configAck =
        Boolean(matchedWarnDoc?.acknowledged) ||
        (Array.isArray(wObj.acknowledgedBy)
          ? wObj.acknowledgedBy.some((u) => String(u).toLowerCase() === myIdLower)
          : false);
      const msg = wObj.message || t("defaultMentorReportWarningMsg");

      alerts.push({
        id: alertId,
        warningDocId: matchedWarnDoc?._id || `${alertId}__${myIdLower}`,
        kind: "mentor_report",
        monthKey: mKey,
        title: t("urgentMentorAlertTitle", { month: monthLabel }),
        sender: t("internationalOfficeSender"),
        message: msg,
        meta: t("urgentMentorAlertMeta", {
          monthLabel,
          monthKey: mKey,
          count: filesCount,
          max: MONTH_MAX_SESSIONS
        }),
        pushBody: `${msg} — ${monthLabel} (${filesCount}/${MONTH_MAX_SESSIONS})`,
        sentAt: wObj.sentAt || cfg?.updatedAt || "",
        ctaLabel: t("urgentMentorAlertCta"),
        isAcknowledged: ackSet.has(alertId) || configAck
      });
    });
  }

  alerts.sort((a, b) => String(b.sentAt).localeCompare(String(a.sentAt)));
  return alerts;
}

async function acknowledgeUrgentAlertItem(alertItem, options = {}) {
  if (!alertItem || !alertItem.id) return;

  const myIdLower = String(currentUserId || "").toLowerCase();
  const warnDocId = alertItem.warningDocId || `${alertItem.id}__${myIdLower}`;
  const nowIso = new Date().toISOString();

  // Student/Mentor updates ONLY their own urgentWarnings doc (acknowledged & acknowledgedAt)
  const existingWarn = await dbGetDoc("urgentWarnings", warnDocId, options);
  if (existingWarn) {
    const retryFn = options?.onRetry || (() => acknowledgeUrgentAlertItem(alertItem, options));
    await dbSetDoc(
      "urgentWarnings",
      warnDocId,
      {
        acknowledged: true,
        acknowledgedAt: nowIso
      },
      true,
      { ...options, onRetry: retryFn }
    );
  }
  saveLocalAcknowledgedUrgentId(alertItem.id);
}

function renderUrgentBlockingModalFromQueue() {
  const modal = document.getElementById("urgent-system-alert-modal");
  if (!modal) return;

  if (!activeUrgentAlertQueue.length) {
    currentDisplayedUrgentAlert = null;
    modal.style.display = "none";
    return;
  }

  const nextAlert = activeUrgentAlertQueue[0];
  currentDisplayedUrgentAlert = nextAlert;

  const queueBadge = document.getElementById("urgent-alert-queue-count");
  const titleEl = document.getElementById("urgent-alert-title");
  const senderEl = document.getElementById("urgent-alert-sender");
  const msgEl = document.getElementById("urgent-alert-message");
  const metaEl = document.getElementById("urgent-alert-meta");
  const actionBtn = document.getElementById("btn-urgent-alert-action");

  if (queueBadge) {
    if (activeUrgentAlertQueue.length > 1) {
      queueBadge.style.display = "inline-block";
      queueBadge.textContent = t("urgentQueueCountBadge", {
        count: activeUrgentAlertQueue.length
      });
    } else {
      queueBadge.style.display = "none";
    }
  }
  if (titleEl) titleEl.textContent = nextAlert.title;
  if (senderEl) senderEl.textContent = t("issuedBySender", { sender: nextAlert.sender });
  if (msgEl) msgEl.textContent = nextAlert.message;
  if (metaEl) metaEl.textContent = nextAlert.meta;

  if (actionBtn) {
    if (nextAlert.ctaLabel) {
      actionBtn.style.display = "inline-flex";
      actionBtn.style.alignItems = "center";
      actionBtn.style.justifyContent = "center";
      actionBtn.textContent = nextAlert.ctaLabel;
    } else {
      actionBtn.style.display = "none";
    }
  }

  modal.style.display = "flex";
}

document.getElementById("btn-acknowledge-urgent-alert")?.addEventListener("click", async () => {
  if (!currentDisplayedUrgentAlert) {
    const modal = document.getElementById("urgent-system-alert-modal");
    if (modal) modal.style.display = "none";
    return;
  }
  const acked = currentDisplayedUrgentAlert;
  const performAck = async () => {
    try {
      await acknowledgeUrgentAlertItem(acked, { onRetry: performAck });
      activeUrgentAlertQueue = activeUrgentAlertQueue.filter((a) => a.id !== acked.id);
      renderUrgentBlockingModalFromQueue();
      await renderUrgentAlertsBellDropdown();
      showToast(t("toastAlertAcknowledgedTitle"), t("toastAlertAcknowledgedMsg"), "info");
    } catch (_) {}
  };
  await performAck();
});

document.getElementById("btn-urgent-alert-action")?.addEventListener("click", async () => {
  if (!currentDisplayedUrgentAlert) return;
  const targetAlert = currentDisplayedUrgentAlert;
  const performAckAndAct = async () => {
    try {
      await acknowledgeUrgentAlertItem(targetAlert, { onRetry: performAckAndAct });
      activeUrgentAlertQueue = activeUrgentAlertQueue.filter((a) => a.id !== targetAlert.id);
      renderUrgentBlockingModalFromQueue();
      await renderUrgentAlertsBellDropdown();

      if (targetAlert.kind === "student_arc" && currentRole === "student") {
        const receiptBox = document.getElementById("student-arc-receipt-box");
        const receiptCb = document.getElementById("student-arc-received-cb");
        receiptBox?.scrollIntoView({ behavior: "smooth", block: "center" });
        receiptCb?.focus();
      } else if (FILES_ENABLED && targetAlert.kind === "mentor_report" && currentRole === "mentor") {
        const reportModal = document.getElementById("monthly-report-modal");
        const monthInput = document.getElementById("report-month-input");
        if (monthInput && targetAlert.monthKey) monthInput.value = targetAlert.monthKey;
        if (reportModal) reportModal.style.display = "flex";
        if (typeof navHistory !== "undefined") navHistory.pushModal("monthly-report");
        await refreshMentorReportModalState();
      }
    } catch (_) {}
  };
  await performAckAndAct();
});

async function renderUrgentAlertsBellDropdown() {
  const bellDot = document.getElementById("nav-unread-dot");
  const listEl = document.getElementById("nav-notifications-list");
  syncPushPermissionBannerUI();

  if (!currentRole || currentRole === "admin") {
    if (bellDot) bellDot.style.display = "none";
    if (listEl) {
      listEl.innerHTML =
        currentRole === "admin"
          ? `<div class="notif-empty-state">${escapeHtml(t("adminUrgentBellNote"))}</div>`
          : `<div class="notif-empty-state">${escapeHtml(t("noActiveUrgentAlerts"))}</div>`;
    }
    return [];
  }

  const allUrgent = await collectActiveUrgentAlertsForCurrentUser();
  const unackCount = allUrgent.filter((a) => !a.isAcknowledged).length;

  if (bellDot) {
    if (unackCount > 0) {
      bellDot.style.display = "inline-flex";
      bellDot.textContent = unackCount > 99 ? "99+" : String(unackCount);
    } else {
      bellDot.style.display = "none";
      bellDot.textContent = "";
    }
  }

  if (listEl) {
    if (allUrgent.length === 0) {
      listEl.innerHTML = `<div class="notif-empty-state">${escapeHtml(t("noActiveUrgentInstitutionalAlerts"))}</div>`;
    } else {
      listEl.innerHTML = allUrgent
        .map((item) => {
          const timeStr = item.sentAt ? item.sentAt.slice(5, 16).replace("T", " ") : t("activeTimeLabel");
          return `
            <div class="notif-item-row ${!item.isAcknowledged ? "unread" : ""}" data-urgent-alert-id="${escapeHtml(item.id)}">
              <div class="notif-avatar-circle" style="background: #fee2e2; color: #b91c1c;">🚨</div>
              <div class="notif-content-col">
                <div class="notif-top-line">
                  <span class="notif-sender-name">${escapeHtml(item.title)}</span>
                  <span class="notif-time-label">${escapeHtml(timeStr)}</span>
                </div>
                <p class="notif-msg-preview">${escapeHtml(item.message)}</p>
                <span style="font-size: 11px; color: ${item.isAcknowledged ? "#16a34a" : "#b91c1c"}; font-weight: 700;">
                  ${escapeHtml(item.isAcknowledged ? t("acknowledgedStatusText") : t("requiresAcknowledgmentText"))}
                </span>
              </div>
            </div>
          `;
        })
        .join("");

      listEl.querySelectorAll("[data-urgent-alert-id]").forEach((row) => {
        row.addEventListener("click", () => {
          const id = row.getAttribute("data-urgent-alert-id");
          const found = allUrgent.find((a) => a.id === id);
          const dropdown = document.getElementById("nav-notifications-dropdown");
          if (dropdown) dropdown.style.display = "none";
          if (found) {
            activeUrgentAlertQueue = [found, ...activeUrgentAlertQueue.filter((a) => a.id !== found.id)];
            renderUrgentBlockingModalFromQueue();
          }
        });
      });
    }
  }

  return allUrgent;
}

async function checkAndDisplayUrgentSystemAlerts(allowPush = true) {
  const allUrgent = await renderUrgentAlertsBellDropdown();
  const unacknowledged = allUrgent.filter((a) => !a.isAcknowledged);

  if (unacknowledged.length > 0) {
    if (allowPush) {
      for (const alertItem of unacknowledged) {
        await triggerNativeUrgentPushNotification(alertItem);
      }
    }
    activeUrgentAlertQueue = unacknowledged;
    renderUrgentBlockingModalFromQueue();
  } else if (!currentDisplayedUrgentAlert) {
    const modal = document.getElementById("urgent-system-alert-modal");
    if (modal) modal.style.display = "none";
  }
}

// Toggle Urgent System Alerts Bell Dropdown on Click
document.getElementById("nav-bell-btn")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  const dropdown = document.getElementById("nav-notifications-dropdown");
  if (!dropdown) return;
  const isOpening = dropdown.style.display === "none";
  dropdown.style.display = isOpening ? "block" : "none";
  if (isOpening) {
    await renderUrgentAlertsBellDropdown();
  }
});

// Acknowledge All Urgent Alerts from Bell Header
document.getElementById("btn-mark-all-read")?.addEventListener("click", async (e) => {
  e.stopPropagation();
  const performMarkAllAck = async () => {
    try {
      const allUrgent = await collectActiveUrgentAlertsForCurrentUser();
      const unack = allUrgent.filter((a) => !a.isAcknowledged);
      for (const item of unack) {
        await acknowledgeUrgentAlertItem(item, { onRetry: performMarkAllAck });
      }
      activeUrgentAlertQueue = [];
      renderUrgentBlockingModalFromQueue();
      await renderUrgentAlertsBellDropdown();
      showToast(t("toastAllUrgentAlertsAckTitle"), t("toastAllUrgentAlertsAckMsg"), "info");
    } catch (_) {}
  };
  await performMarkAllAck();
});

// Close Bell Dropdown When Clicking Outside
document.addEventListener("click", (e) => {
  const dropdown = document.getElementById("nav-notifications-dropdown");
  const wrapper = document.querySelector(".nav-bell-wrapper");
  if (dropdown && dropdown.style.display !== "none" && wrapper && !wrapper.contains(e.target)) {
    dropdown.style.display = "none";
  }
});

// ============================================================
// 9B. SYSTEM B: STANDARD IN-APP MESSENGER (CASUAL CHAT DRAWER)
// Strict Role Permission Matrix:
//   - Student -> Assigned Mentor ONLY (Admin/Office & all others blocked)
//   - Mentor  -> Assigned Students + Admin ONLY
//   - Admin   -> Mentors ONLY (Students blocked; Admin->Student is Urgent Warnings only)
// ============================================================
let activeChatRecipientRoleLabel = "";
let cachedMessengerThreads = [];
let activeThreadsUnsubscribe = null;
let activeThreadsSubscriptionKey = "";
let latestChatsSnapshotDocs = [];
let latestChatsSnapshotReady = false;
let activeGroupThreadsUnsubscribe = null;
let latestGroupChatDocs = [];
let isFirstGroupThreadsSnapshot = true;
let activeChannelSubscribedId = "";
let activeChannelMessages = [];
let activeChannelMessagesLoaded = false;
let activeChannelLastError = null;
let optimisticChannelReadAt = new Map();
let unreadCountCache = new Map();
let isFirstThreadsSnapshot = true;

function stopMessengerSubscriptions() {
  if (activeThreadsUnsubscribe) {
    activeThreadsUnsubscribe();
    activeThreadsUnsubscribe = null;
  }
  if (activeGroupThreadsUnsubscribe) {
    activeGroupThreadsUnsubscribe();
    activeGroupThreadsUnsubscribe = null;
  }
  if (activeChatUnsubscribe) {
    activeChatUnsubscribe();
    activeChatUnsubscribe = null;
  }
  activeThreadsSubscriptionKey = "";
  activeChannelSubscribedId = "";
  activeChannelMessages = [];
  activeChannelMessagesLoaded = false;
  activeChannelLastError = null;
  latestChatsSnapshotDocs = [];
  latestChatsSnapshotReady = false;
  latestGroupChatDocs = [];
  isFirstGroupThreadsSnapshot = true;
  optimisticChannelReadAt.clear();
  unreadCountCache.clear();
  isFirstThreadsSnapshot = true;
}

function getEffectiveMyLastReadAt(chatDoc, myKey) {
  const channelLower = String(chatDoc?._id || "").toLowerCase();
  const fromDoc =
    chatDoc?.lastReadAt && typeof chatDoc.lastReadAt === "object"
      ? String(chatDoc.lastReadAt[myKey] || "")
      : "";
  const fromOpt = String(optimisticChannelReadAt.get(channelLower) || "");
  return fromOpt > fromDoc ? fromOpt : fromDoc;
}

function getLatestSnapshotChatDoc(channelId) {
  const target = String(channelId || "").toLowerCase();
  return latestChatsSnapshotDocs.find((d) => String(d?._id || "").toLowerCase() === target) || null;
}

function getLatestSnapshotGroupDoc(groupId) {
  const target = String(groupId || "").toLowerCase();
  return latestGroupChatDocs.find((d) => String(d?._id || "").toLowerCase() === target) || null;
}

async function ensureMentorGroupChatSynced(mentorId, options = {}) {
  const mKey = String(mentorId || "").trim().toLowerCase();
  if (!mKey) return null;
  if (currentRole !== "admin" && currentRole !== "mentor") return null;
  if (currentRole === "mentor" && mKey !== getMyChatKey()) return null;

  const groupId = getGroupChatId(mKey);
  if (!groupId) return null;

  try {
    let assignedStudentIds = Array.isArray(options.assignedStudentIds)
      ? options.assignedStudentIds
      : null;

    if (!assignedStudentIds) {
      const assignedChecklists = await dbQuery(
        "checklists",
        where("mentorId", "==", mKey),
        { silent: true }
      );
      assignedStudentIds = (assignedChecklists || [])
        .filter((c) => c && c._id && String(c.mentorId || "").toLowerCase() === mKey)
        .map((c) => String(c._id).toLowerCase());
    }

    const existingDoc = await dbGetDoc("groupChats", groupId, { silent: true });
    const nextMembers = computeSyncedGroupMembers({
      mentorId: mKey,
      assignedStudentIds,
      existingMemberIds: existingDoc?.memberIds || [],
      removedStudentIds: existingDoc?.removedStudentIds || []
    });

    const rosterMentor =
      scopedRosterCache.get(mKey) ||
      (typeof adminRosterMentors !== "undefined" && Array.isArray(adminRosterMentors)
        ? adminRosterMentors.find((m) => String(m?._id || "").toLowerCase() === mKey)
        : null) ||
      (await dbGetDoc("roster", mKey, { silent: true }));
    const mentorDisplayName = String(
      options.mentorName || rosterMentor?.name || currentUserName || mKey
    ).trim();

    if (!existingDoc) {
      const nowIso = new Date().toISOString();
      const payload = {
        id: groupId,
        type: "group",
        title: t("groupDefaultTitle", { name: mentorDisplayName }),
        mentorId: mKey,
        adminIds: [mKey],
        memberIds: nextMembers,
        removedStudentIds: [],
        mutedBy: {},
        lastReadAt: {},
        lastMessage: "",
        lastSenderId: "",
        lastSenderName: "",
        lastSentAt: "",
        createdAt: nowIso,
        updatedAt: serverTimestamp()
      };
      await setDoc(doc(db, "groupChats", groupId), payload);
      const created = { ...payload, _id: groupId };
      latestGroupChatDocs = [
        created,
        ...latestGroupChatDocs.filter((g) => String(g?._id || "").toLowerCase() !== groupId.toLowerCase())
      ];
      return created;
    }

    const prevMembers = Array.isArray(existingDoc.memberIds)
      ? existingDoc.memberIds.map((id) => String(id || "").toLowerCase())
      : [];
    const changed =
      prevMembers.length !== nextMembers.length ||
      nextMembers.some((id, idx) => prevMembers[idx] !== id);
    if (changed) {
      await updateDoc(doc(db, "groupChats", groupId), {
        memberIds: nextMembers,
        updatedAt: serverTimestamp()
      });
    }
    const synced = { ...existingDoc, _id: groupId, memberIds: nextMembers };
    latestGroupChatDocs = [
      synced,
      ...latestGroupChatDocs.filter((g) => String(g?._id || "").toLowerCase() !== groupId.toLowerCase())
    ];
    return synced;
  } catch (err) {
    console.warn(`[GroupChat] Sync skipped for ${groupId}:`, err?.code || err?.message || err);
    return null;
  }
}

async function computeChannelUnreadInfo(chatDoc, myKey) {
  const channelId = String(chatDoc?._id || "");
  const channelLower = channelId.toLowerCase();
  const myLastReadAt = getEffectiveMyLastReadAt(chatDoc, myKey);
  const legacyMsgs = Array.isArray(chatDoc?.messages) ? chatDoc.messages : [];
  const parentLastAt = String(chatDoc?.lastMessageAt || "");

  if (legacyMsgs.length === 0) {
    if (!parentLastAt || (myLastReadAt && parentLastAt <= myLastReadAt)) {
      return { count: 0, latestSig: "", latestSender: "", latestSenderName: "", latestText: "" };
    }

    if (activeChannelSubscribedId === channelLower && activeChannelMessagesLoaded) {
      const unreadMsgs = activeChannelMessages.filter((m) => {
        const sLower = String(m.senderId || "").toLowerCase();
        if (!sLower || sLower === myKey) return false;
        if (!isMessengerPairAuthorized(currentRole, currentUserId, sLower)) return false;
        return !myLastReadAt || String(m.sentAt || "") > myLastReadAt;
      });
      const lastU = unreadMsgs[unreadMsgs.length - 1];
      return {
        count: unreadMsgs.length,
        latestSig: lastU ? `${channelLower}_${lastU.sentAt || ""}_${lastU.senderId || ""}` : "",
        latestSender: lastU ? String(lastU.senderId || "").toLowerCase() : "",
        latestSenderName: lastU?.senderName || "",
        latestText: lastU?.text || ""
      };
    }

    const cacheKey = `${parentLastAt}|${myLastReadAt}`;
    const cached = unreadCountCache.get(channelLower);
    if (cached && cached.key === cacheKey) {
      return cached.result;
    }

    try {
      const subRef = collection(db, "chats", channelId, "messages");
      const q = myLastReadAt ? query(subRef, where("sentAt", ">", myLastReadAt)) : subRef;
      const snap = await getDocs(q);
      const unreadMsgs = [];
      snap.forEach((docSnap) => {
        const m = docSnap.data() || {};
        const sLower = String(m.senderId || "").toLowerCase();
        if (!sLower || sLower === myKey) return;
        if (!isMessengerPairAuthorized(currentRole, currentUserId, sLower)) return;
        if (!myLastReadAt || String(m.sentAt || "") > myLastReadAt) {
          unreadMsgs.push(m);
        }
      });
      unreadMsgs.sort((a, b) => String(a.sentAt || "").localeCompare(String(b.sentAt || "")));
      const lastU = unreadMsgs[unreadMsgs.length - 1];
      const result = {
        count: unreadMsgs.length,
        latestSig: lastU ? `${channelLower}_${lastU.sentAt || ""}_${lastU.senderId || ""}` : "",
        latestSender: lastU ? String(lastU.senderId || "").toLowerCase() : "",
        latestSenderName: lastU?.senderName || "",
        latestText: lastU?.text || ""
      };
      unreadCountCache.set(channelLower, { key: cacheKey, result });
      return result;
    } catch (err) {
      console.warn(`[Messenger] Unread query failed for ${channelId}:`, err?.code, err?.message);
      const lastSenderLower = String(chatDoc?.lastSenderId || "").toLowerCase();
      const isUnread =
        Boolean(lastSenderLower) &&
        lastSenderLower !== myKey &&
        isMessengerPairAuthorized(currentRole, currentUserId, lastSenderLower) &&
        (!myLastReadAt || parentLastAt > myLastReadAt);
      return {
        count: isUnread ? 1 : 0,
        latestSig: isUnread ? `${channelLower}_${parentLastAt}_${lastSenderLower}` : "",
        latestSender: lastSenderLower,
        latestSenderName: lastSenderLower,
        latestText: String(chatDoc?.lastMessageText || "")
      };
    }
  }

  // Read-only fallback for un-migrated legacy chats storing messages[]
  const unreadLegacy = legacyMsgs.filter((m) => {
    const sLower = String(m.senderId || "").toLowerCase();
    if (!sLower || sLower === myKey) return false;
    if (!isMessengerPairAuthorized(currentRole, currentUserId, sLower)) return false;
    if (myLastReadAt && String(m.sentAt || "") <= myLastReadAt) return false;
    const readBy = Array.isArray(m.readBy) ? m.readBy : [];
    return !readBy.includes(myKey);
  });
  const lastU = unreadLegacy[unreadLegacy.length - 1];
  return {
    count: unreadLegacy.length,
    latestSig: lastU ? `${channelLower}_${lastU.sentAt || ""}_${lastU.senderId || ""}` : "",
    latestSender: lastU ? String(lastU.senderId || "").toLowerCase() : "",
    latestSenderName: lastU?.senderName || "",
    latestText: lastU?.text || ""
  };
}

async function getScopedChatsForThreadsAndBadges(options = {}) {
  if (options?.useSnapshot && latestChatsSnapshotReady) {
    return latestChatsSnapshotDocs;
  }
  if (latestChatsSnapshotReady && activeThreadsUnsubscribe) {
    return latestChatsSnapshotDocs;
  }
  return await loadScopedChatsForCurrentUser(options);
}

async function startMessengerThreadsSubscription() {
  const myKey = getMyChatKey();
  if (!myKey || !currentRole) {
    stopMessengerSubscriptions();
    return;
  }

  if (scopedRosterCache.size === 0) {
    await loadScopedRosterDocsForCurrentUser({ silent: true });
  }

  let resolvedStudentMentor = "";
  if (currentRole === "student") {
    const stuDoc = scopedRosterCache.get(myKey);
    resolvedStudentMentor =
      getDocMentorRef(stuDoc) || cleanMentorRefValue(currentStudentMentorId);
    if (!resolvedStudentMentor) {
      const chkDoc = await dbGetDoc("checklists", myKey, { silent: true }).catch(() => null);
      resolvedStudentMentor = getDocMentorRef(chkDoc);
    }
    if (resolvedStudentMentor) {
      currentStudentMentorId = resolvedStudentMentor;
    }
  }

  const nextKey = `${currentRole}::${myKey}::${resolvedStudentMentor.toLowerCase()}`;
  if (activeThreadsUnsubscribe && activeThreadsSubscriptionKey === nextKey) {
    return;
  }

  if (activeThreadsUnsubscribe) {
    activeThreadsUnsubscribe();
    activeThreadsUnsubscribe = null;
  }
  if (activeGroupThreadsUnsubscribe) {
    activeGroupThreadsUnsubscribe();
    activeGroupThreadsUnsubscribe = null;
  }
  activeThreadsSubscriptionKey = nextKey;
  isFirstThreadsSnapshot = true;
  isFirstGroupThreadsSnapshot = true;

  if (currentRole === "mentor") {
    ensureMentorGroupChatSynced(myKey);
  }

  const groupQuery = query(
    collection(db, "groupChats"),
    where("memberIds", "array-contains", myKey)
  );
  activeGroupThreadsUnsubscribe = onSnapshot(
    groupQuery,
    async (snap) => {
      const nextGroups = [];
      snap.forEach((docSnap) => {
        nextGroups.push({ ...docSnap.data(), _id: docSnap.id });
      });
      latestGroupChatDocs = nextGroups;

      const showToastOnNew = !isFirstGroupThreadsSnapshot;
      isFirstGroupThreadsSnapshot = false;

      await refreshMessengerUnreadBadges(showToastOnNew, { useSnapshot: true });
      const chatModal = document.getElementById("chat-modal");
      if (chatModal && chatModal.style.display === "flex") {
        await renderMessengerThreadsList();
        if (activeChatRecipientId && isGroupChatId(activeChatRecipientId)) {
          await renderChatMessages();
        }
      }
    },
    (err) => {
      console.error("[GroupChat] Group threads listener failed:", err?.code, err?.message, err);
    }
  );

  const handleSnapshotDocs = async (rawDocs) => {
    const hydrated = await hydrateMissingMentorChatPartners(rawDocs);
    latestChatsSnapshotDocs = hydrated.filter((d) =>
      isChatChannelAuthorizedForCurrentSession(d._id)
    );
    latestChatsSnapshotReady = true;

    const showToastOnNew = !isFirstThreadsSnapshot;
    isFirstThreadsSnapshot = false;

    await refreshMessengerUnreadBadges(showToastOnNew, { useSnapshot: true });
    const chatModal = document.getElementById("chat-modal");
    if (chatModal && chatModal.style.display === "flex") {
      await renderMessengerThreadsList();
      if (activeChatRecipientId) {
        await renderChatMessages();
      }
    }
  };

  if (currentRole === "student") {
    if (!resolvedStudentMentor) {
      latestChatsSnapshotDocs = [];
      latestChatsSnapshotReady = true;
      await refreshMessengerUnreadBadges(false, { useSnapshot: true });
      return;
    }
    const channelId = getChatChannelId(myKey, resolvedStudentMentor);
    activeThreadsUnsubscribe = onSnapshot(
      doc(db, "chats", channelId),
      (docSnap) => {
        const rawDocs = docSnap.exists() ? [{ ...docSnap.data(), _id: docSnap.id }] : [];
        handleSnapshotDocs(rawDocs);
      },
      (err) => {
        console.error(
          `[Messenger] Student thread listener (${channelId}) failed:`,
          err?.code,
          err?.message,
          err
        );
      }
    );
    return;
  }

  const chatsQuery = query(collection(db, "chats"), where("participants", "array-contains", myKey));
  activeThreadsUnsubscribe = onSnapshot(
    chatsQuery,
    (snap) => {
      const rawDocs = [];
      snap.forEach((docSnap) => {
        rawDocs.push({ ...docSnap.data(), _id: docSnap.id });
      });
      handleSnapshotDocs(rawDocs);
    },
    (err) => {
      console.error("[Messenger] Threads collection listener failed:", err?.code, err?.message, err);
    }
  );
}

function subscribeToActiveChatMessages(channelId, forceResubscribe = false) {
  if (!channelId) {
    if (activeChatUnsubscribe) {
      activeChatUnsubscribe();
      activeChatUnsubscribe = null;
    }
    activeChannelSubscribedId = "";
    activeChannelMessages = [];
    activeChannelMessagesLoaded = false;
    activeChannelLastError = null;
    return;
  }

  const targetLower = String(channelId).toLowerCase();
  if (!forceResubscribe && activeChatUnsubscribe && activeChannelSubscribedId === targetLower) {
    return;
  }

  if (activeChatUnsubscribe) {
    activeChatUnsubscribe();
    activeChatUnsubscribe = null;
  }

  activeChannelSubscribedId = targetLower;
  activeChannelMessages = [];
  activeChannelMessagesLoaded = false;
  activeChannelLastError = null;

  const isGroup = isGroupChatId(channelId);
  const subQuery = isGroup
    ? query(collection(db, "groupChats", String(channelId), "messages"), orderBy("createdAt", "asc"))
    : query(collection(db, "chats", String(channelId), "messages"), orderBy("sentAt", "asc"));

  activeChatUnsubscribe = onSnapshot(
    subQuery,
    (snap) => {
      if (activeChannelSubscribedId !== targetLower) return;
      activeChannelLastError = null;
      const nextMsgs = [];
      snap.forEach((d) => {
        nextMsgs.push({ ...d.data(), _id: d.id });
      });
      activeChannelMessages = nextMsgs;
      activeChannelMessagesLoaded = true;
      renderChatMessages();

      const myKey = getMyChatKey();
      const lastOther = [...nextMsgs]
        .reverse()
        .find((m) => String(m.senderId || "").toLowerCase() !== myKey);
      const lastOtherTime = lastOther?.createdAt || lastOther?.sentAt || "";
      if (lastOtherTime) {
        markChannelMessagesAsRead(channelId, lastOtherTime).then(() => {
          renderMessengerThreadsList();
          refreshMessengerUnreadBadges(false, { useSnapshot: true });
        });
      }
    },
    (err) => {
      console.error(
        `[Messenger] onSnapshot(${isGroup ? "groupChats" : "chats"}/${channelId}/messages) failed:`,
        err?.code || "unknown",
        err?.message || err,
        err
      );
      if (activeChannelSubscribedId !== targetLower) return;
      activeChannelLastError = err;
      activeChannelMessagesLoaded = false;
      renderChatMessages();
    }
  );
}

function syncMessengerRoleChromeAndComposer(hasAuthorizedTarget = false) {
  const scopeEl = document.getElementById("messenger-subtitle-scope");
  const searchInput = document.getElementById("messenger-search-input");
  const textInput = document.getElementById("chat-text-input");
  const sendBtn = document.getElementById("chat-send-btn");
  const titleEl = document.getElementById("chat-modal-recipient");
  const roleEl = document.getElementById("chat-modal-role");
  const avatarEl = document.getElementById("chat-modal-avatar");

  if (scopeEl) {
    if (currentRole === "student") {
      scopeEl.textContent = t("messengerScopeStudent");
    } else if (currentRole === "mentor") {
      scopeEl.textContent = t("messengerScopeMentor");
    } else if (currentRole === "admin") {
      scopeEl.textContent = t("messengerScopeAdmin");
    } else {
      scopeEl.textContent = t("messengerScopeFallback");
    }
  }

  if (searchInput) {
    if (currentRole === "student") {
      searchInput.placeholder = t("searchMentorMessagesPlaceholder");
    } else if (currentRole === "admin") {
      searchInput.placeholder = t("searchMentorsPlaceholder");
    } else {
      searchInput.placeholder = t("searchMenteesOrAdminPlaceholder");
    }
  }

  if (textInput) {
    textInput.disabled = !hasAuthorizedTarget;
    textInput.placeholder = hasAuthorizedTarget
      ? t("writeMessagePlaceholder")
      : currentRole === "student"
        ? t("waitingMentorPlaceholder")
        : t("selectAuthorizedChatPlaceholder");
  }
  if (sendBtn) {
    sendBtn.disabled = !hasAuthorizedTarget;
  }

  if (!hasAuthorizedTarget) {
    if (titleEl) titleEl.textContent = t("selectConversationHeading");
    if (roleEl) {
      roleEl.textContent =
        currentRole === "student"
          ? t("assignedMentorChatRole")
          : currentRole === "admin"
            ? t("mentorDirectoryChatRole")
            : t("directMessageRole");
    }
    if (avatarEl) avatarEl.textContent = "💬";
  }
}

async function buildMessengerThreadsForCurrentUser() {
  const myKey = getMyChatKey();
  if (!myKey || !currentRole) return [];

  // Load role-scoped roster and live/scoped chats without unfiltered reads
  const allRoster = await loadScopedRosterDocsForCurrentUser();
  const allChats = await getScopedChatsForThreadsAndBadges();

  const rosterById = new Map();
  allRoster.forEach((person) => {
    if (person && person._id) {
      rosterById.set(String(person._id).toLowerCase(), person);
    }
  });

  if (currentRole === "student" && currentUserId) {
    const meDoc = rosterById.get(String(currentUserId).toLowerCase());
    const candId = getDocMentorRef(meDoc) || cleanMentorRefValue(currentStudentMentorId);
    const candDoc = candId ? rosterById.get(candId.toLowerCase()) : null;
    if (candId && candDoc && candDoc.role !== "student") {
      currentStudentMentorId = candId;
    } else if (!candId) {
      currentStudentMentorId = null;
    }
  } else if (currentRole === "mentor" && Array.isArray(allChats) && allChats.length > 0) {
    const hydratedExtra = await hydrateMissingMentorChatPartners(allChats);
    hydratedExtra.forEach(() => {});
    scopedRosterCache.forEach((cachedDoc, cachedKey) => {
      if (!rosterById.has(cachedKey) && cachedDoc?.role === "student" && getDocMentorRef(cachedDoc) === myKey) {
        allRoster.push({ ...cachedDoc, _id: cachedKey });
        rosterById.set(cachedKey, { ...cachedDoc, _id: cachedKey });
      }
    });
  }

  const threadsMap = new Map();
  const ensureContact = (id, name, roleTag) => {
    const key = String(id || "").trim().toLowerCase();
    if (!key || key === myKey) return;
    if (!isMessengerPairAuthorized(currentRole, currentUserId, key, rosterById)) {
      return;
    }
    if (!threadsMap.has(key)) {
      threadsMap.set(key, {
        contactId: id,
        contactKey: key,
        contactName: name || id,
        roleTag: roleTag || t("directMessageRole"),
        channelId: getChatChannelId(myKey, key),
        lastMessageText: "",
        lastSenderKey: "",
        lastSentAt: "",
        unreadCount: 0,
        totalMessages: 0
      });
    }
  };

  if (currentRole === "student") {
    if (currentStudentMentorId) {
      const mDoc = rosterById.get(String(currentStudentMentorId).toLowerCase());
      if (mDoc && mDoc.role !== "student") {
        ensureContact(
          currentStudentMentorId,
          mDoc.name || currentStudentMentorId,
          t("assignedMentorRole")
        );
      }
    }
  } else if (currentRole === "mentor") {
    ensureContact("admin", t("internationalOfficeSender"), t("adminSupportRole"));
    allRoster
      .filter(
        (r) =>
          r.role === "student" &&
          cleanMentorRefValue(r.mentorId ?? r.mentor_id).toLowerCase() === String(currentUserId || "").trim().toLowerCase()
      )
      .forEach((stu) => {
        ensureContact(stu._id, stu.name || stu._id, t("assignedMenteeRole"));
      });
  } else if (currentRole === "admin") {
    allRoster
      .filter((r) => r.role === "mentor")
      .forEach((m) => ensureContact(m._id, m.name || m._id, t("mentorRoleLabelShort")));
  }

  for (const chatDoc of allChats) {
    const chIdLower = String(chatDoc._id || "").toLowerCase();
    const parts = chIdLower.split("__").filter(Boolean);
    const isParticipant =
      parts.includes(myKey) ||
      (Array.isArray(chatDoc.participants) &&
        chatDoc.participants.some((p) => String(p).toLowerCase() === myKey));
    if (!isParticipant) continue;

    let otherKey = parts.find((p) => p && p !== myKey) || "";
    if (!otherKey && Array.isArray(chatDoc.participants)) {
      otherKey =
        chatDoc.participants.map((p) => String(p).toLowerCase()).find((p) => p && p !== myKey) || "";
    }
    if (!otherKey) continue;

    if (!isMessengerPairAuthorized(currentRole, currentUserId, otherKey, rosterById)) {
      continue;
    }

    const rPerson = rosterById.get(otherKey);
    const inferredRole =
      otherKey === "admin"
        ? t("adminSupportRole")
        : rPerson?.role === "mentor"
          ? currentRole === "student"
            ? t("assignedMentorRole")
            : t("mentorRoleLabelShort")
          : rPerson?.role === "student"
            ? t("assignedMenteeRole")
            : t("directMessageRole");

    let inferredName =
      otherKey === "admin" ? t("internationalOfficeSender") : rPerson?.name || otherKey;
    const legacyMessages = Array.isArray(chatDoc.messages) ? chatDoc.messages : [];
    for (let i = legacyMessages.length - 1; i >= 0; i--) {
      const m = legacyMessages[i];
      if (String(m.senderId || "").toLowerCase() === otherKey && m.senderName) {
        inferredName = m.senderName;
        break;
      }
      if (String(m.recipientId || "").toLowerCase() === otherKey && m.recipientName) {
        inferredName = m.recipientName;
        break;
      }
    }

    ensureContact(rPerson?._id || otherKey, inferredName, inferredRole);
    const entry = threadsMap.get(otherKey);
    if (!entry) continue;

    entry.channelId = chatDoc._id;
    const unreadInfo = await computeChannelUnreadInfo(chatDoc, myKey);
    entry.unreadCount = unreadInfo.count;

    if (legacyMessages.length > 0 && chatDoc.lastMessageAt === undefined) {
      const lastMsg = legacyMessages[legacyMessages.length - 1];
      entry.lastMessageText = lastMsg.text || "";
      entry.lastSenderKey = String(lastMsg.senderId || "").toLowerCase();
      entry.lastSentAt = lastMsg.sentAt || chatDoc.updatedAt || "";
      entry.totalMessages = legacyMessages.length;
    } else {
      entry.lastMessageText = String(chatDoc.lastMessageText || "");
      entry.lastSenderKey = String(chatDoc.lastSenderId || "").toLowerCase();
      entry.lastSentAt = String(chatDoc.lastMessageAt || chatDoc.updatedAt || "");
      entry.totalMessages = entry.lastSentAt ? 1 : legacyMessages.length;
    }
  }

  if (currentRole === "mentor") {
    const myGroupId = getGroupChatId(myKey);
    const hasMyGroup = latestGroupChatDocs.some(
      (g) => String(g?._id || "").toLowerCase() === myGroupId.toLowerCase()
    );
    if (!hasMyGroup) {
      await ensureMentorGroupChatSynced(myKey);
    }
  }

  for (const gDoc of latestGroupChatDocs) {
    const gId = String(gDoc?._id || "").trim();
    if (!gId) continue;
    const gKey = gId.toLowerCase();
    const gMembers = Array.isArray(gDoc.memberIds) ? gDoc.memberIds : [];
    const isMember =
      currentRole === "admin" || gMembers.some((id) => String(id).toLowerCase() === myKey);
    if (!isMember) continue;

    const unreadInfo = computeGroupUnreadInfo(gDoc, myKey);
    threadsMap.set(gKey, {
      isGroup: true,
      contactId: gId,
      contactKey: gKey,
      contactName: gDoc.title || t("groupDefaultTitle", { name: gDoc.mentorId || "" }),
      roleTag: t("groupChatBadge"),
      memberCount: gMembers.length,
      mentorId: String(gDoc.mentorId || "").toLowerCase(),
      isMuted: unreadInfo.isMuted,
      lastMessageText: String(gDoc.lastMessage || ""),
      lastSenderKey: String(gDoc.lastSenderId || "").toLowerCase(),
      lastSentAt: String(gDoc.lastSentAt || ""),
      unreadCount: unreadInfo.count,
      totalMessages: gDoc.lastSentAt ? 1 : 0
    });
  }

  const threads = Array.from(threadsMap.values());
  threads.sort((a, b) => {
    if (a.isGroup && !b.isGroup) return -1;
    if (!a.isGroup && b.isGroup) return 1;
    if (a.unreadCount > 0 && b.unreadCount === 0) return -1;
    if (b.unreadCount > 0 && a.unreadCount === 0) return 1;
    if (a.lastSentAt && b.lastSentAt) return String(b.lastSentAt).localeCompare(String(a.lastSentAt));
    if (a.lastSentAt) return -1;
    if (b.lastSentAt) return 1;
    if (a.contactKey === "admin") return -1;
    if (b.contactKey === "admin") return 1;
    return String(a.contactName).localeCompare(String(b.contactName));
  });

  cachedMessengerThreads = threads;
  return threads;
}

function isGroupChatAuthorizedForCurrentSession(groupId) {
  if (!groupId || !isGroupChatId(groupId)) return false;
  const myKey = getMyChatKey();
  if (!myKey) return false;
  if (currentRole === "admin") return true;
  const gDoc = getLatestSnapshotGroupDoc(groupId);
  if (!gDoc) return false;
  return (
    Array.isArray(gDoc.memberIds) &&
    gDoc.memberIds.some((id) => String(id).toLowerCase() === myKey)
  );
}

function computeGroupUnreadInfo(groupDoc, myKey) {
  const groupId = String(groupDoc?._id || "");
  const groupLower = groupId.toLowerCase();
  const myLastReadAt = getEffectiveMyLastReadAt(groupDoc, myKey);
  const lastSentAt = String(groupDoc?.lastSentAt || "");
  const lastSenderKey = String(groupDoc?.lastSenderId || "").toLowerCase();
  const isMuted = isGroupMutedForUser(groupDoc?.mutedBy, myKey);

  if (activeChannelSubscribedId === groupLower && activeChannelMessagesLoaded) {
    const unreadMsgs = activeChannelMessages.filter((m) => {
      const sLower = String(m.senderId || "").toLowerCase();
      if (!sLower || sLower === myKey) return false;
      const msgTime = String(m.createdAt || m.sentAt || "");
      return !myLastReadAt || msgTime > myLastReadAt;
    });
    const lastU = unreadMsgs[unreadMsgs.length - 1];
    return {
      count: unreadMsgs.length,
      isMuted,
      latestSig: lastU
        ? `${groupLower}_${lastU.createdAt || lastU.sentAt || ""}_${lastU.senderId || ""}`
        : "",
      latestSenderName: lastU?.senderName || "",
      latestText: lastU?.text || ""
    };
  }

  if (!lastSentAt || !lastSenderKey || lastSenderKey === myKey) {
    return { count: 0, isMuted, latestSig: "", latestSenderName: "", latestText: "" };
  }
  if (myLastReadAt && lastSentAt <= myLastReadAt) {
    return { count: 0, isMuted, latestSig: "", latestSenderName: "", latestText: "" };
  }
  return {
    count: 1,
    isMuted,
    latestSig: `${groupLower}_${lastSentAt}_${lastSenderKey}`,
    latestSenderName: String(groupDoc?.lastSenderName || lastSenderKey),
    latestText: String(groupDoc?.lastMessage || "")
  };
}

function formatMessengerShortTime(isoStr) {
  if (!isoStr) return "";
  const todayStr = new Date().toISOString().slice(0, 10);
  if (isoStr.slice(0, 10) === todayStr) {
    return isoStr.slice(11, 16);
  }
  return isoStr.slice(5, 10);
}

async function renderMessengerThreadsList() {
  const listEl = document.getElementById("messenger-threads-list");
  if (!listEl) return;

  const threads = await buildMessengerThreadsForCurrentUser();
  const queryText = (document.getElementById("messenger-search-input")?.value || "").trim().toLowerCase();
  const myKey = getMyChatKey();

  if (
    activeChatRecipientId &&
    !isGroupChatAuthorizedForCurrentSession(activeChatRecipientId) &&
    !isMessengerPairAuthorized(currentRole, currentUserId, activeChatRecipientId)
  ) {
    activeChatRecipientId = null;
    activeChatRecipientName = "";
    subscribeToActiveChatMessages(null);
  }
  const activeKey = String(activeChatRecipientId || "").toLowerCase();
  syncMessengerRoleChromeAndComposer(Boolean(activeChatRecipientId));

  if (threads.length === 0) {
    const emptyMsg =
      currentRole === "student"
        ? t("emptyThreadsStudentUnassigned")
        : currentRole === "admin"
          ? t("emptyThreadsAdminNoMentors")
          : t("emptyThreadsDefault");
    listEl.innerHTML = `<div class="messenger-empty-threads">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  const filtered = threads.filter((th) => {
    if (!queryText) return true;
    return (
      String(th.contactName).toLowerCase().includes(queryText) ||
      String(th.contactId).toLowerCase().includes(queryText) ||
      String(th.roleTag).toLowerCase().includes(queryText) ||
      String(th.lastMessageText).toLowerCase().includes(queryText)
    );
  });

  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="messenger-empty-threads">${escapeHtml(t("noMatchingConversations"))}</div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((th) => {
      const isSelected = activeKey && th.contactKey === activeKey;
      const isUnread = th.unreadCount > 0;
      const isAdminAvatar = th.contactKey === "admin";
      const snippet = th.lastMessageText
        ? `${th.lastSenderKey === myKey ? t("youPrefix") : ""}${th.lastMessageText}`
        : th.isGroup
          ? t("sayHelloSub")
          : t("startConversationSnippet");
      const timeLabel = formatMessengerShortTime(th.lastSentAt);

      return `
        <button
          type="button"
          class="messenger-thread-item ${isSelected ? "active" : ""} ${isUnread ? "unread" : ""} ${th.isGroup ? "group-thread" : ""}"
          data-thread-id="${escapeHtml(th.contactId)}"
          data-thread-name="${escapeHtml(th.contactName)}"
          data-thread-role="${escapeHtml(th.roleTag)}"
        >
          <div class="messenger-thread-avatar ${isAdminAvatar ? "admin-avatar" : th.isGroup ? "group-avatar" : ""}">
            ${isAdminAvatar ? "🏛️" : th.isGroup ? "👥" : escapeHtml(getInitials(th.contactName))}
            ${th.isGroup ? "" : '<span class="messenger-online-dot"></span>'}
          </div>
          <div class="messenger-thread-body">
            <span class="messenger-thread-role-pill ${th.isGroup ? "group-pill" : ""}">${escapeHtml(th.roleTag)}${th.isGroup ? ` · ${th.memberCount}` : ""}</span>
            <div class="messenger-thread-top">
              <span class="messenger-thread-name">${escapeHtml(th.contactName)}${th.isMuted ? `<span class="messenger-muted-icon" title="${escapeHtml(t("groupMutedToastTitle"))}">🔕</span>` : ""}</span>
              <span class="messenger-thread-time">${escapeHtml(timeLabel)}</span>
            </div>
            <div class="messenger-thread-bottom">
              <span class="messenger-thread-snippet">${escapeHtml(snippet)}</span>
              ${
                isUnread
                  ? `<span class="messenger-thread-unread-pill ${th.isMuted ? "muted-unread" : ""}">${th.isMuted ? "🔕" : th.unreadCount > 99 ? "99+" : th.unreadCount}</span>`
                  : ""
              }
            </div>
          </div>
        </button>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-thread-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cId = btn.getAttribute("data-thread-id");
      const cName = btn.getAttribute("data-thread-name");
      const cRole = btn.getAttribute("data-thread-role");
      await selectMessengerConversation(cId, cName, cRole, true, { historyMode: "push" });
    });
  });
}

document.getElementById("messenger-search-input")?.addEventListener("input", () => {
  renderMessengerThreadsList();
});

let selectConversationSeq = 0;

function syncGroupHeaderControls() {
  const actionsEl = document.getElementById("group-chat-header-actions");
  const muteBtn = document.getElementById("btn-group-mute-toggle");
  const isGroup = isGroupChatId(activeChatRecipientId);
  if (actionsEl) {
    actionsEl.style.display = isGroup ? "flex" : "none";
  }
  if (isGroup && muteBtn) {
    const gDoc = getLatestSnapshotGroupDoc(activeChatRecipientId);
    const muted = isGroupMutedForUser(gDoc?.mutedBy, getMyChatKey());
    muteBtn.classList.toggle("is-muted", muted);
    muteBtn.textContent = muted ? t("groupUnmuteBtn") : t("groupMuteBtn");
  }
}

async function selectMessengerConversation(
  recipientId,
  recipientName,
  roleLabel = "",
  openMobilePane = true,
  { historyMode = "push" } = {}
) {
  if (!recipientId) return false;
  const seq = ++selectConversationSeq;
  const isGroup = isGroupChatId(recipientId);

  const allRoster = await loadScopedRosterDocsForCurrentUser();
  if (seq !== selectConversationSeq) return false;
  const isAuthorized = isGroup
    ? isGroupChatAuthorizedForCurrentSession(recipientId)
    : isMessengerPairAuthorized(currentRole, currentUserId, recipientId, allRoster);

  if (!isAuthorized) {
    activeChatRecipientId = null;
    activeChatRecipientName = "";
    subscribeToActiveChatMessages(null);
    syncMessengerRoleChromeAndComposer(false);
    syncGroupHeaderControls();
    await renderChatMessages();
    showToast(
      t("toastAccessRestrictedTitle"),
      currentRole === "student"
        ? t("toastStudentOnlyMentorMsg")
        : currentRole === "admin"
          ? t("toastAdminNoStudentChatMsg")
          : t("toastNotAuthorizedToMessageUser"),
      "error"
    );
    return false;
  }

  const groupDoc = isGroup ? getLatestSnapshotGroupDoc(recipientId) : null;
  activeChatRecipientId = recipientId;
  activeChatRecipientName = (isGroup ? groupDoc?.title : recipientName) || recipientName || recipientId;
  activeChatRecipientRoleLabel = isGroup
    ? `${t("groupChatBadge")} · ${t("groupMembersCountLabel", { count: Array.isArray(groupDoc?.memberIds) ? groupDoc.memberIds.length : 0 })}`
    : roleLabel || t("directMessageRole");
  syncMessengerRoleChromeAndComposer(true);
  syncGroupHeaderControls();

  const drawerCard = document.getElementById("messenger-drawer");
  const titleEl = document.getElementById("chat-modal-recipient");
  const roleEl = document.getElementById("chat-modal-role");
  const avatarEl = document.getElementById("chat-modal-avatar");
  const inputEl = document.getElementById("chat-text-input");

  if (titleEl) titleEl.textContent = activeChatRecipientName;
  if (roleEl) roleEl.textContent = activeChatRecipientRoleLabel;
  if (avatarEl) {
    avatarEl.textContent = isGroup
      ? "👥"
      : String(recipientId).toLowerCase() === "admin"
        ? "🏛️"
        : getInitials(activeChatRecipientName);
  }
  const isMobileViewport = typeof window !== "undefined" && window.innerWidth <= 768;
  if (drawerCard && openMobilePane) {
    drawerCard.classList.add("mobile-thread-open");
  }

  if (historyMode !== "none" && typeof navHistory !== "undefined") {
    const threadOpen = Boolean(openMobilePane && isMobileViewport);
    if (historyMode === "replace") {
      navHistory.replace((state) => ({
        ...state,
        drawerOpen: false,
        modals: [],
        chatOpen: true,
        chatThreadOpen: threadOpen,
        chatRecipientId: recipientId,
        chatRecipientName: activeChatRecipientName,
        chatRoleLabel: activeChatRecipientRoleLabel
      }));
    } else if (historyMode === "push") {
      navHistory.pushChat({
        chatOpen: true,
        chatThreadOpen: threadOpen,
        recipientId,
        recipientName: activeChatRecipientName,
        roleLabel: activeChatRecipientRoleLabel,
        isMobile: isMobileViewport
      });
    }
  }

  const senderKey = getMyChatKey();
  const channelId = isGroup ? String(recipientId) : getChatChannelId(senderKey, activeChatRecipientId);
  subscribeToActiveChatMessages(channelId);
  await markChannelMessagesAsRead(channelId);
  if (seq !== selectConversationSeq) return false;
  await renderChatMessages();
  if (seq !== selectConversationSeq) return false;
  await renderMessengerThreadsList();
  if (seq !== selectConversationSeq) return false;
  await refreshMessengerUnreadBadges(false, { useSnapshot: true });

  if (seq === selectConversationSeq && inputEl && !inputEl.disabled && typeof window !== "undefined" && window.innerWidth > 768) {
    inputEl.focus();
  }
  return true;
}

async function openMessengerDrawer(
  recipientId = null,
  recipientName = null,
  roleLabel = "",
  { historyMode = "push" } = {}
) {
  const modal = document.getElementById("chat-modal");
  const drawerCard = document.getElementById("messenger-drawer");
  if (!modal) return false;

  const openSeq = selectConversationSeq;
  await startMessengerThreadsSubscription();
  const threads = await buildMessengerThreadsForCurrentUser();

  if (recipientId) {
    if (!isMessengerPairAuthorized(currentRole, currentUserId, recipientId)) {
      showToast(
        t("toastAccessRestrictedTitle"),
        currentRole === "student"
          ? t("toastStudentOnlyMentorMsg")
          : currentRole === "admin"
            ? t("toastAdminNoStudentChatMsg")
            : t("toastNotAuthorizedToMessageUser"),
        "error"
      );
      return false;
    }

    modal.style.display = "flex";
    const matched = threads.find(
      (th) => th.contactKey === String(recipientId).toLowerCase()
    );
    await selectMessengerConversation(
      recipientId,
      recipientName || matched?.contactName || recipientId,
      roleLabel || matched?.roleTag || t("directMessageRole"),
      true,
      { historyMode }
    );
    return true;
  }

  modal.style.display = "flex";
  if (activeChatRecipientId && !isMessengerPairAuthorized(currentRole, currentUserId, activeChatRecipientId)) {
    activeChatRecipientId = null;
    activeChatRecipientName = "";
    subscribeToActiveChatMessages(null);
  }

  const isMobileViewport = typeof window !== "undefined" && window.innerWidth <= 768;
  if (historyMode !== "none" && typeof navHistory !== "undefined") {
    if (historyMode === "replace") {
      navHistory.replace((state) => ({
        ...state,
        drawerOpen: false,
        modals: [],
        chatOpen: true,
        chatThreadOpen: false,
        chatRecipientId: null,
        chatRecipientName: null,
        chatRoleLabel: null
      }));
    } else if (historyMode === "push") {
      navHistory.pushChat({
        chatOpen: true,
        chatThreadOpen: false,
        isMobile: isMobileViewport
      });
    }
  }

  if (isMobileViewport) {
    if (drawerCard) drawerCard.classList.remove("mobile-thread-open");
    await renderMessengerThreadsList();
    await renderChatMessages();
    await refreshMessengerUnreadBadges(false, { useSnapshot: true });
  } else if (selectConversationSeq === openSeq) {
    if (activeChatRecipientId) {
      await selectMessengerConversation(
        activeChatRecipientId,
        activeChatRecipientName,
        activeChatRecipientRoleLabel,
        false,
        { historyMode: "none" }
      );
    } else if (threads.length > 0) {
      const first = threads[0];
      await selectMessengerConversation(first.contactId, first.contactName, first.roleTag, false, {
        historyMode: "none"
      });
    } else {
      syncMessengerRoleChromeAndComposer(false);
      await renderMessengerThreadsList();
      await renderChatMessages();
    }
  }
  return true;
}

async function openChatModal(recipientId, recipientName, roleLabel = "", options = {}) {
  return await openMessengerDrawer(recipientId, recipientName, roleLabel, options);
}

function closeMessengerDrawerDom() {
  const modal = document.getElementById("chat-modal");
  const drawerCard = document.getElementById("messenger-drawer");
  if (modal) modal.style.display = "none";
  if (drawerCard) drawerCard.classList.remove("mobile-thread-open");
  subscribeToActiveChatMessages(null);
}

function closeMessengerDrawer() {
  if (typeof navHistory !== "undefined" && navHistory.getState().chatOpen) {
    navHistory.dismissChatModal();
  } else {
    closeMessengerDrawerDom();
  }
}

document.getElementById("nav-messenger-btn")?.addEventListener("click", () => {
  openMessengerDrawer();
});
document.getElementById("floating-messenger-fab")?.addEventListener("click", () => {
  openMessengerDrawer();
});
document.getElementById("messenger-back-btn")?.addEventListener("click", () => {
  if (typeof navHistory !== "undefined" && navHistory.getState().chatThreadOpen) {
    navHistory.dismissChatThread();
    return;
  }
  const drawerCard = document.getElementById("messenger-drawer");
  if (drawerCard) drawerCard.classList.remove("mobile-thread-open");
  renderMessengerThreadsList();
});
document.getElementById("chat-modal-close")?.addEventListener("click", closeMessengerDrawer);
document.getElementById("messenger-sidebar-close")?.addEventListener("click", closeMessengerDrawer);
document.getElementById("chat-modal")?.addEventListener("click", (e) => {
  if (e.target && e.target.id === "chat-modal") {
    closeMessengerDrawer();
  }
});

document.getElementById("messenger-mark-all-read")?.addEventListener("click", async () => {
  const myKey = getMyChatKey();
  if (!myKey) return;
  const allChats = await getScopedChatsForThreadsAndBadges();
  for (const chatDoc of allChats) {
    const channelId = String(chatDoc._id || "").toLowerCase();
    if (channelId.split("__").includes(myKey) && isChatChannelAuthorizedForCurrentSession(channelId)) {
      await markChannelMessagesAsRead(chatDoc._id);
    }
  }
  await renderMessengerThreadsList();
  await refreshMessengerUnreadBadges(false, { useSnapshot: true });
  showToast(t("toastMessengerUpdatedTitle"), t("toastMessengerUpdatedMsg"), "info");
});

async function renderChatMessages() {
  const listEl = document.getElementById("chat-messages-list");
  if (!listEl) return;
  const isGroup = isGroupChatId(activeChatRecipientId);
  const isAuthorized = isGroup
    ? isGroupChatAuthorizedForCurrentSession(activeChatRecipientId)
    : isMessengerPairAuthorized(currentRole, currentUserId, activeChatRecipientId);

  if (!activeChatRecipientId || !isAuthorized) {
    const hintText =
      currentRole === "student"
        ? currentStudentMentorId
          ? t("chatHintStudentAssigned")
          : t("chatHintStudentUnassigned")
        : currentRole === "admin"
          ? t("chatHintAdmin")
          : t("chatHintMentor");

    listEl.innerHTML = `
      <div class="messenger-placeholder-state">
        <span>💬</span>
        <strong>${escapeHtml(t("welcomeMessengerHeading"))}</strong>
        <p>${escapeHtml(hintText)}</p>
      </div>
    `;
    return;
  }

  syncGroupHeaderControls();
  const senderKey = getMyChatKey();
  const channelId = isGroup
    ? String(activeChatRecipientId)
    : getChatChannelId(senderKey, activeChatRecipientId);
  subscribeToActiveChatMessages(channelId);

  if (activeChannelLastError) {
    const errCode = activeChannelLastError?.code || activeChannelLastError?.message || "unknown";
    listEl.innerHTML = `
      <div class="messenger-placeholder-state">
        <span>⚠️</span>
        <strong>${escapeHtml(t("syncErrorTitle"))}</strong>
        <p>${escapeHtml(t("chatThreadLoadErrorMsg", { code: errCode }))}</p>
        <button type="button" class="btn-table-action" id="btn-retry-chat-thread" style="margin-top: 8px;">${escapeHtml(t("retryBtn"))}</button>
      </div>
    `;
    document.getElementById("btn-retry-chat-thread")?.addEventListener("click", () => {
      subscribeToActiveChatMessages(channelId, true);
    });
    return;
  }

  if (!activeChannelMessagesLoaded) {
    listEl.innerHTML = `
      <div class="messenger-placeholder-state">
        <span>💬</span>
        <p>${escapeHtml(t("loadingConversations"))}</p>
      </div>
    `;
    return;
  }

  let messages = [...activeChannelMessages];
  if (!isGroup && messages.length === 0) {
    const parentDoc = getLatestSnapshotChatDoc(channelId);
    if (Array.isArray(parentDoc?.messages) && parentDoc.messages.length > 0) {
      messages = [...parentDoc.messages].sort((a, b) =>
        String(a.sentAt || "").localeCompare(String(b.sentAt || ""))
      );
    }
  }

  if (messages.length === 0) {
    listEl.innerHTML = `
      <div class="messenger-placeholder-state">
        <span>👋</span>
        <strong>${escapeHtml(
          t("sayHelloToHeading", {
            name: activeChatRecipientName || activeChatRecipientId
          })
        )}</strong>
        <p>${escapeHtml(t("sayHelloSub"))}</p>
      </div>
    `;
    return;
  }

  listEl.innerHTML = messages
    .map((m) => {
      if (isGroup && String(m.senderRole || "").toLowerCase() === "system") {
        return `<div class="chat-system-notice">${escapeHtml(m.text)}</div>`;
      }
      const isMine = String(m.senderId).toLowerCase() === String(senderKey).toLowerCase();
      const rawStamp = m.createdAt || m.sentAt || "";
      const stamp = rawStamp ? rawStamp.slice(5, 16).replace("T", " ") : "";
      const senderLabel = isMine ? t("youLabel") : m.senderName || m.senderId;
      const isMentorSender = isGroup && !isMine && String(m.senderRole || "").toLowerCase() === "mentor";
      const senderHeaderHtml =
        isGroup && !isMine
          ? `<div class="chat-sender-header"><span>${escapeHtml(m.senderName || m.senderId)}</span>${
              isMentorSender
                ? `<span class="chat-sender-role-badge mentor">${escapeHtml(t("mentorRoleLabelShort"))}</span>`
                : ""
            }</div>`
          : "";
      return `
        <div class="chat-bubble-row ${isMine ? "mine" : "theirs"}">
          ${senderHeaderHtml}
          <div class="chat-bubble-pill">${escapeHtml(m.text)}</div>
          <span class="chat-bubble-meta">${escapeHtml(senderLabel)} · ${escapeHtml(stamp)}</span>
        </div>
      `;
    })
    .join("");

  listEl.scrollTop = listEl.scrollHeight;
}

document.getElementById("chat-input-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const inputEl = document.getElementById("chat-text-input");
  const sendBtn = document.getElementById("chat-send-btn");
  const text = (inputEl?.value || "").trim();
  if (!text || !activeChatRecipientId) return;

  const isGroup = isGroupChatId(activeChatRecipientId);
  const isAuthorized = isGroup
    ? isGroupChatAuthorizedForCurrentSession(activeChatRecipientId)
    : isMessengerPairAuthorized(currentRole, currentUserId, activeChatRecipientId);

  if (!isAuthorized) {
    showToast(t("toastAccessRestrictedTitle"), t("toastNotAuthorizedToMessageUser"), "error");
    return;
  }

  const senderKey = String(currentRole === "admin" ? "admin" : currentUserId || "").toLowerCase();
  const recipientKey = String(activeChatRecipientId || "").toLowerCase();
  const channelId = isGroup ? String(activeChatRecipientId) : getChatChannelId(senderKey, recipientKey);
  const nowIso = new Date().toISOString();
  const senderDisplayName = currentRole === "admin" ? t("internationalOfficeName") : currentUserName || senderKey;

  const performSendChatMessage = async () => {
    if (sendBtn) sendBtn.disabled = true;
    try {
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        throw new Error("Network is offline.");
      }

      const batch = writeBatch(db);
      if (isGroup) {
        const msgRef = doc(collection(db, "groupChats", channelId, "messages"));
        batch.set(msgRef, {
          senderId: senderKey,
          senderName: senderDisplayName,
          senderRole: currentRole || "student",
          text,
          createdAt: nowIso
        });
        batch.update(doc(db, "groupChats", channelId), {
          lastMessage: text,
          lastSenderId: senderKey,
          lastSenderName: senderDisplayName,
          lastSentAt: nowIso,
          updatedAt: serverTimestamp(),
          [`lastReadAt.${senderKey}`]: nowIso
        });
      } else {
        const msgRef = doc(collection(db, "chats", channelId, "messages"));
        batch.set(msgRef, {
          senderId: senderKey,
          senderName: senderDisplayName,
          recipientId: recipientKey,
          recipientName: activeChatRecipientName,
          text,
          sentAt: nowIso
        });

        const parentRef = doc(db, "chats", channelId);
        const existingParent =
          getLatestSnapshotChatDoc(channelId) ||
          (await dbGetDoc("chats", channelId, { silent: true }).catch(() => null));

        if (existingParent && !("messages" in existingParent)) {
          batch.update(parentRef, {
            lastMessageText: text,
            lastSenderId: senderKey,
            lastMessageAt: nowIso,
            updatedAt: nowIso,
            [`lastReadAt.${senderKey}`]: nowIso
          });
        } else {
          const existingLastRead =
            existingParent?.lastReadAt && typeof existingParent.lastReadAt === "object"
              ? existingParent.lastReadAt
              : {};
          batch.set(parentRef, {
            participants:
              Array.isArray(existingParent?.participants) && existingParent.participants.length === 2
                ? existingParent.participants
                : [senderKey, recipientKey].sort(),
            lastMessageText: text,
            lastSenderId: senderKey,
            lastMessageAt: nowIso,
            updatedAt: nowIso,
            lastReadAt: {
              ...existingLastRead,
              [senderKey]: nowIso
            }
          });
        }
      }

      optimisticChannelReadAt.set(channelId.toLowerCase(), nowIso);
      await batch.commit();

      if (inputEl) inputEl.value = "";
      await renderMessengerThreadsList();
      await refreshMessengerUnreadBadges(false, { useSnapshot: true });
    } catch (err) {
      console.error(`[Messenger] send batch (${channelId}) failed:`, err?.code || "unknown", err?.message || err, err);
      if (!err?._syncToastShown) {
        showToast(t("toastMessageBlockedTitle"), err.message || t("toastMessageBlockedMsg"), "error");
      }
    } finally {
      if (sendBtn) {
        sendBtn.disabled = !activeChatRecipientId;
      }
    }
  };

  await performSendChatMessage();
});

// System B Unread Counter & Lightweight Toast Refresh (onSnapshot + per-user lastReadAt)
async function refreshMessengerUnreadBadges(showToastOnNew = false, options = {}) {
  const myKey = getMyChatKey();
  const navBadge = document.getElementById("nav-messenger-unread-badge");
  const fabBadge = document.getElementById("floating-messenger-unread-badge");
  const studentMentorDot = document.getElementById("student-mentor-unread-dot");
  const mentorAdminDot = document.getElementById("mentor-admin-unread-dot");

  if (!myKey) {
    if (navBadge) navBadge.style.display = "none";
    if (fabBadge) fabBadge.style.display = "none";
    if (studentMentorDot) studentMentorDot.style.display = "none";
    if (mentorAdminDot) mentorAdminDot.style.display = "none";
    return;
  }

  const allChats = await getScopedChatsForThreadsAndBadges(options);
  let unreadCount = 0;
  let unreadFromMentor = 0;
  let unreadFromAdmin = 0;

  for (const chatDoc of allChats) {
    const channelId = String(chatDoc._id || "").toLowerCase();
    if (!isChatChannelAuthorizedForCurrentSession(channelId)) continue;

    const parts = channelId.split("__").filter(Boolean);
    const isParticipant =
      parts.includes(myKey) ||
      (Array.isArray(chatDoc.participants) &&
        chatDoc.participants.some((p) => String(p).toLowerCase() === myKey));
    if (!isParticipant) continue;

    const info = await computeChannelUnreadInfo(chatDoc, myKey);
    if (info.count > 0) {
      unreadCount += info.count;
      const senderLower = info.latestSender;
      if (currentStudentMentorId && senderLower === String(currentStudentMentorId).toLowerCase()) {
        unreadFromMentor += info.count;
      }
      if (currentRole === "mentor" && senderLower === "admin") {
        unreadFromAdmin += info.count;
      }

      if (showToastOnNew && info.latestSig && !knownUnreadMsgSignatures.has(info.latestSig)) {
        const chatModal = document.getElementById("chat-modal");
        const isChatOpenWithSender =
          chatModal?.style.display === "flex" &&
          String(activeChatRecipientId || "").toLowerCase() === senderLower;

        if (!isChatOpenWithSender) {
          showToast(
            `💬 ${info.latestSenderName || info.latestSender || t("messengerHeading")}`,
            info.latestText || t("newMessageInMessenger"),
            "info"
          );
        }
      }
      if (info.latestSig) {
        knownUnreadMsgSignatures.add(info.latestSig);
      }
    }
  }

  for (const gDoc of latestGroupChatDocs) {
    const gId = String(gDoc?._id || "");
    const gMembers = Array.isArray(gDoc?.memberIds) ? gDoc.memberIds : [];
    const isMember =
      currentRole === "admin" || gMembers.some((id) => String(id).toLowerCase() === myKey);
    if (!gId || !isMember) continue;

    const gInfo = computeGroupUnreadInfo(gDoc, myKey);
    if (gInfo.count > 0) {
      if (!gInfo.isMuted) {
        unreadCount += gInfo.count;
        if (showToastOnNew && gInfo.latestSig && !knownUnreadMsgSignatures.has(gInfo.latestSig)) {
          const chatModal = document.getElementById("chat-modal");
          const isChatOpenWithGroup =
            chatModal?.style.display === "flex" &&
            String(activeChatRecipientId || "").toLowerCase() === gId.toLowerCase();
          if (!isChatOpenWithGroup) {
            showToast(
              `👥 ${gDoc.title || t("groupChatBadge")}`,
              `${gInfo.latestSenderName ? `${gInfo.latestSenderName}: ` : ""}${gInfo.latestText || t("newMessageInMessenger")}`,
              "info"
            );
          }
        }
      }
      if (gInfo.latestSig) {
        knownUnreadMsgSignatures.add(gInfo.latestSig);
      }
    }
  }

  const badgeLabel = unreadCount > 99 ? "99+" : String(unreadCount);
  [navBadge, fabBadge].forEach((badgeEl) => {
    if (!badgeEl) return;
    if (unreadCount > 0) {
      badgeEl.style.display = "inline-flex";
      badgeEl.textContent = badgeLabel;
    } else {
      badgeEl.style.display = "none";
      badgeEl.textContent = "0";
    }
  });

  if (studentMentorDot) {
    studentMentorDot.style.display =
      currentRole === "student" && currentStudentMentorId && unreadFromMentor > 0 ? "inline-block" : "none";
  }
  if (mentorAdminDot) {
    mentorAdminDot.style.display = currentRole === "mentor" && unreadFromAdmin > 0 ? "inline-block" : "none";
  }
}

// ============================================================
// 8A. MENTOR GROUP CHAT MUTE & MEMBERS MODALS
// ============================================================
function openGroupMuteModal({ skipHistory = false } = {}) {
  const modal = document.getElementById("group-mute-modal");
  if (!modal || !isGroupChatId(activeChatRecipientId)) return;
  const gDoc = getLatestSnapshotGroupDoc(activeChatRecipientId);
  const myKey = getMyChatKey();
  const muted = isGroupMutedForUser(gDoc?.mutedBy, myKey);
  const unmuteBtn = document.getElementById("btn-group-unmute-confirm");
  if (unmuteBtn) {
    unmuteBtn.style.display = muted ? "block" : "none";
  }
  modal.style.display = "flex";
  if (!skipHistory && typeof navHistory !== "undefined") {
    navHistory.pushModal("group-mute");
  }
}

function closeGroupMuteModal(options = {}) {
  const { fromPopState = false } = options;
  const modal = document.getElementById("group-mute-modal");
  if (modal) modal.style.display = "none";
  if (!fromPopState && typeof navHistory !== "undefined") {
    navHistory.popModal("group-mute");
  }
}

async function applyGroupMuteSetting(durationKey) {
  if (!isGroupChatId(activeChatRecipientId)) return;
  const myKey = getMyChatKey();
  if (!myKey) return;
  const groupId = String(activeChatRecipientId);
  const muteVal = durationKey === "unmute" ? null : getMuteExpiryValue(durationKey);

  try {
    await updateDoc(doc(db, "groupChats", groupId), {
      [`mutedBy.${myKey}`]: muteVal
    });
    const gDoc = getLatestSnapshotGroupDoc(groupId);
    if (gDoc) {
      gDoc.mutedBy = { ...(gDoc.mutedBy || {}), [myKey]: muteVal };
    }
    syncGroupHeaderControls();
    await renderMessengerThreadsList();
    await refreshMessengerUnreadBadges(false, { useSnapshot: true });
    closeGroupMuteModal();
    const durationLabelMap = {
      "1h": t("groupMute1h"),
      "8h": t("groupMute8h"),
      "24h": t("groupMute24h"),
      forever: t("groupMuteForever")
    };
    showToast(
      muteVal ? t("groupMutedToastTitle") : t("groupUnmutedToastTitle"),
      muteVal
        ? t("groupMutedToastMsg", { label: durationLabelMap[durationKey] || durationKey })
        : t("groupUnmutedToastMsg"),
      "success"
    );
  } catch (err) {
    console.error("[GroupChat] Mute update failed:", err);
    showToast(t("syncErrorTitle"), err?.message || "Failed to update mute setting", "error");
  }
}

function openGroupMembersModal({ skipHistory = false } = {}) {
  const modal = document.getElementById("group-members-modal");
  if (!modal || !isGroupChatId(activeChatRecipientId)) return;
  renderGroupMembersModalContent();
  modal.style.display = "flex";
  if (!skipHistory && typeof navHistory !== "undefined") {
    navHistory.pushModal("group-members");
  }
}

function closeGroupMembersModal(options = {}) {
  const { fromPopState = false } = options;
  const modal = document.getElementById("group-members-modal");
  if (modal) modal.style.display = "none";
  if (!fromPopState && typeof navHistory !== "undefined") {
    navHistory.popModal("group-members");
  }
}

async function renderGroupMembersModalContent() {
  if (!isGroupChatId(activeChatRecipientId)) return;
  const gDoc = getLatestSnapshotGroupDoc(activeChatRecipientId);
  if (!gDoc) return;

  const myKey = getMyChatKey();
  const isGroupAdmin =
    currentRole === "admin" ||
    myKey === String(gDoc.mentorId || "").toLowerCase();
  const memberIds = Array.isArray(gDoc.memberIds) ? gDoc.memberIds : [];

  const titleEl = document.getElementById("group-members-group-title");
  const subtitleEl = document.getElementById("group-members-count-text");
  const addSection = document.getElementById("group-admin-add-section");
  const selectEl = document.getElementById("group-add-student-select");
  const listEl = document.getElementById("group-members-list");
  const muteShortcut = document.getElementById("btn-group-members-mute-toggle");

  if (titleEl) titleEl.textContent = gDoc.title || t("groupMembersModalTitle");
  if (subtitleEl) subtitleEl.textContent = t("groupMembersCountLabel", { count: memberIds.length });
  if (muteShortcut) {
    const muted = isGroupMutedForUser(gDoc.mutedBy, myKey);
    muteShortcut.classList.toggle("is-muted", muted);
    muteShortcut.textContent = muted ? t("groupUnmuteBtn") : t("groupMuteBtn");
  }

  await loadScopedRosterDocsForCurrentUser();
  const memberLowerSet = new Set(memberIds.map((id) => String(id).toLowerCase()));

  if (addSection) {
    addSection.style.display = isGroupAdmin ? "block" : "none";
  }
  if (isGroupAdmin && selectEl) {
    let rosterStudents = Array.from(scopedRosterCache.values()).filter(
      (r) => String(r?.role || "").toLowerCase() === "student"
    );
    if (rosterStudents.length === 0 && currentRole === "admin") {
      const snapStudents = await dbQuery("roster", where("role", "==", "student"), { silent: true });
      rosterStudents = snapStudents || [];
    }
    const candidates = rosterStudents
      .filter((s) => !memberLowerSet.has(String(s._id || "").toLowerCase()))
      .sort((a, b) => String(a.name || a._id).localeCompare(String(b.name || b._id)));

    selectEl.innerHTML =
      `<option value="">${escapeHtml(t("groupAddStudentPlaceholder"))}</option>` +
      candidates
        .map(
          (s) =>
            `<option value="${escapeHtml(String(s._id).toLowerCase())}">${escapeHtml(s.name || s._id)} (${escapeHtml(s._id)})</option>`
        )
        .join("");
  }

  if (listEl) {
    listEl.innerHTML = memberIds
      .map((mId) => {
        const mKey = String(mId).toLowerCase();
        const rDoc = scopedRosterCache.get(mKey);
        const displayName = rDoc?.name || (mKey === myKey ? currentUserName : mId) || mId;
        const isMentor = mKey === String(gDoc.mentorId || "").toLowerCase();
        const isSelf = mKey === myKey;
        return `
          <div class="group-member-row">
            <div class="group-member-info">
              <div class="group-member-name">
                ${escapeHtml(displayName)}${isSelf ? ` <span style="color:#64748b;font-weight:500;">(${escapeHtml(t("youLabel"))})</span>` : ""}
                ${isMentor ? `<span class="chat-sender-role-badge mentor">${escapeHtml(t("mentorRoleLabelShort"))}</span>` : ""}
              </div>
              <div class="group-member-id">${escapeHtml(mKey)}</div>
            </div>
            ${
              isGroupAdmin && !isMentor
                ? `<button type="button" class="btn-group-member-remove" data-remove-group-member="${escapeHtml(mKey)}" data-remove-member-name="${escapeHtml(displayName)}">${escapeHtml(t("groupRemoveBtn"))}</button>`
                : ""
            }
          </div>
        `;
      })
      .join("");

    listEl.querySelectorAll("[data-remove-group-member]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const targetId = btn.getAttribute("data-remove-group-member");
        const targetName = btn.getAttribute("data-remove-member-name") || targetId;
        await removeStudentFromGroupChat(String(activeChatRecipientId), targetId, targetName);
      });
    });
  }
}

async function addStudentToGroupChat(groupId, studentId, studentName) {
  const gDoc = getLatestSnapshotGroupDoc(groupId);
  if (!gDoc || !studentId) return;
  const sKey = String(studentId).trim().toLowerCase();
  const prevMembers = Array.isArray(gDoc.memberIds) ? gDoc.memberIds.map((x) => String(x).toLowerCase()) : [];
  if (prevMembers.includes(sKey)) return;

  const nextMembers = [...prevMembers, sKey];
  const nextRemoved = (Array.isArray(gDoc.removedStudentIds) ? gDoc.removedStudentIds : []).filter(
    (x) => String(x).toLowerCase() !== sKey
  );
  const nowIso = new Date().toISOString();
  const actorName = currentUserName || currentUserId || "Mentor";
  const noticeText = t("groupSystemAddedMsg", { mentor: actorName, student: studentName || sKey });

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "groupChats", groupId), {
      memberIds: nextMembers,
      removedStudentIds: nextRemoved,
      lastMessage: noticeText,
      lastSenderId: getMyChatKey(),
      lastSenderName: actorName,
      lastSentAt: nowIso,
      updatedAt: serverTimestamp()
    });
    batch.set(doc(collection(db, "groupChats", groupId, "messages")), {
      senderId: getMyChatKey(),
      senderName: actorName,
      senderRole: "system",
      text: noticeText,
      createdAt: nowIso
    });
    await batch.commit();
    await renderGroupMembersModalContent();
  } catch (err) {
    console.error("[GroupChat] Add student failed:", err);
    showToast(t("syncErrorTitle"), err?.message || "Failed to add student", "error");
  }
}

async function removeStudentFromGroupChat(groupId, studentId, studentName) {
  const gDoc = getLatestSnapshotGroupDoc(groupId);
  if (!gDoc || !studentId) return;
  const sKey = String(studentId).trim().toLowerCase();
  if (sKey === String(gDoc.mentorId || "").toLowerCase()) return;
  if (!confirm(t("groupConfirmRemoveMsg", { name: studentName || sKey }))) return;

  const nextMembers = (Array.isArray(gDoc.memberIds) ? gDoc.memberIds : []).filter(
    (x) => String(x).toLowerCase() !== sKey
  );
  const nextRemoved = Array.from(
    new Set([
      ...(Array.isArray(gDoc.removedStudentIds) ? gDoc.removedStudentIds : []).map((x) =>
        String(x).toLowerCase()
      ),
      sKey
    ])
  );
  const nowIso = new Date().toISOString();
  const actorName = currentUserName || currentUserId || "Mentor";
  const noticeText = t("groupSystemRemovedMsg", { student: studentName || sKey });

  try {
    const batch = writeBatch(db);
    batch.update(doc(db, "groupChats", groupId), {
      memberIds: nextMembers,
      removedStudentIds: nextRemoved,
      lastMessage: noticeText,
      lastSenderId: getMyChatKey(),
      lastSenderName: actorName,
      lastSentAt: nowIso,
      updatedAt: serverTimestamp()
    });
    batch.set(doc(collection(db, "groupChats", groupId, "messages")), {
      senderId: getMyChatKey(),
      senderName: actorName,
      senderRole: "system",
      text: noticeText,
      createdAt: nowIso
    });
    await batch.commit();
    await renderGroupMembersModalContent();
  } catch (err) {
    console.error("[GroupChat] Remove student failed:", err);
    showToast(t("syncErrorTitle"), err?.message || "Failed to remove student", "error");
  }
}

document.getElementById("btn-group-mute-toggle")?.addEventListener("click", () => {
  openGroupMuteModal();
});
document.getElementById("btn-group-members")?.addEventListener("click", () => {
  openGroupMembersModal();
});
document.getElementById("btn-group-members-mute-toggle")?.addEventListener("click", () => {
  closeGroupMembersModal();
  openGroupMuteModal();
});
document.getElementById("group-mute-modal-close")?.addEventListener("click", () => {
  closeGroupMuteModal();
});
document.getElementById("group-mute-cancel-btn")?.addEventListener("click", () => {
  closeGroupMuteModal();
});
document.getElementById("group-members-modal-close")?.addEventListener("click", () => {
  closeGroupMembersModal();
});
document.getElementById("group-members-close-btn")?.addEventListener("click", () => {
  closeGroupMembersModal();
});
document.getElementById("group-mute-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "group-mute-modal") closeGroupMuteModal();
});
document.getElementById("group-members-modal")?.addEventListener("click", (e) => {
  if (e.target.id === "group-members-modal") closeGroupMembersModal();
});
document.querySelectorAll("[data-mute-duration]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    await applyGroupMuteSetting(btn.getAttribute("data-mute-duration"));
  });
});
document.getElementById("btn-group-unmute-confirm")?.addEventListener("click", async () => {
  await applyGroupMuteSetting("unmute");
});
document.getElementById("btn-group-add-student")?.addEventListener("click", async () => {
  const selectEl = document.getElementById("group-add-student-select");
  const sId = String(selectEl?.value || "").trim().toLowerCase();
  if (!sId || !isGroupChatId(activeChatRecipientId)) return;
  const sName = selectEl.options[selectEl.selectedIndex]?.textContent?.split(" (")[0] || sId;
  await addStudentToGroupChat(String(activeChatRecipientId), sId, sName);
});

// Unified Notification Refresh Helper (Refreshes System A Bell + System B Messenger Badges)
async function refreshBellNotifications(showToastOnNew = false) {
  await Promise.all([
    renderUrgentAlertsBellDropdown(),
    refreshMessengerUnreadBadges(showToastOnNew)
  ]);
}

// Periodic Portal Config Sync (Chats now sync live via onSnapshot)
let lastSyncedConfigUpdatedAt = null;

async function syncLivePortalConfig(forceReloadView = false, options = {}) {
  if (!currentRole) return;
  const prevUpdatedAt =
    lastSyncedConfigUpdatedAt !== null
      ? lastSyncedConfigUpdatedAt
      : (portalConfigCache?.updatedAt ?? null);
  const cfg = await loadPortalConfig(options);
  const cfgUpdatedAt = cfg?.updatedAt || "";
  const changed = prevUpdatedAt !== null && cfgUpdatedAt !== prevUpdatedAt;
  lastSyncedConfigUpdatedAt = cfgUpdatedAt;

  if (!forceReloadView && !changed) {
    if (currentRole === "student" && currentUserId) {
      const checklistDoc = (await dbGetDoc("checklists", currentUserId, options)) || {};
      renderStudentArcDeadlineAndBanner(
        checklistDoc.tasks || {},
        checklistDoc.taskDocs || {},
        cfg,
        checklistDoc.arc_received === true
      );
    }
    return;
  }

  if (currentRole === "student" && currentUserId) {
    await loadStudentDashboard(currentUserId, currentUserName);
  } else if (currentRole === "mentor" && currentUserId) {
    const urgentBanner = document.getElementById("student-arc-urgent-banner");
    if (urgentBanner) urgentBanner.style.display = "none";
    await loadMentorDashboard(currentUserId, currentUserName);
  } else if (currentRole === "admin") {
    renderAdminAll();
  }
}

setInterval(() => {
  if (currentRole) {
    syncLivePortalConfig(false, { silent: true });
  }
}, 4000);

// Initialize Translations & Register Service Worker for Mobile Notification Bar Alerts
applyTranslations();
registerKsuServiceWorker();
syncPushPermissionBannerUI();


