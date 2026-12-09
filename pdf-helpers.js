// Mobile-safe PDF, Blob, and file download utilities for KSU Compass

export function isIosOrIpadOs(nav = typeof navigator !== "undefined" ? navigator : null) {
  if (!nav) return false;
  const ua = String(nav.userAgent || "");
  if (/iphone|ipad|ipod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh in userAgent with multi-touch points
  return nav.platform === "MacIntel" && Number(nav.maxTouchPoints || 0) > 1;
}

export function isStandalonePwaMode(
  win = typeof window !== "undefined" ? window : null,
  nav = typeof navigator !== "undefined" ? navigator : null
) {
  if (!win && !nav) return false;
  try {
    if (win?.matchMedia?.("(display-mode: standalone)")?.matches) return true;
  } catch (_) {}
  return nav?.standalone === true;
}

export function isPdfFileEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const mime = String(entry.contentType || entry.fileType || entry.type || "").toLowerCase();
  if (mime.includes("pdf")) return true;
  const name = String(entry.fileName || entry.name || "").toLowerCase();
  if (name.endsWith(".pdf")) return true;
  const path = String(entry.storagePath || "").toLowerCase();
  if (path.endsWith(".pdf")) return true;
  const dataUrl = String(entry.dataUrl || "");
  if (dataUrl.startsWith("data:application/pdf") || dataUrl.startsWith("JVBERi")) return true;
  return false;
}

export function normalizeDownloadFileName(rawName, fallback = "document.pdf", mimeType = "") {
  const cleaned = String(rawName || "")
    .replace(/[\x00-\x1f/\\:*?"<>|]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const base = cleaned || fallback;
  const isPdf = String(mimeType || "").toLowerCase().includes("pdf") || String(fallback).toLowerCase().endsWith(".pdf");
  if (isPdf && !base.toLowerCase().endsWith(".pdf") && !/\.[a-z0-9]{2,5}$/i.test(base)) {
    return `${base}.pdf`;
  }
  return base;
}

export function decodeDataUrlToBytes(rawInput, fallbackMime = "application/pdf") {
  if (!rawInput || typeof rawInput !== "string") return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  let mime = fallbackMime || "application/pdf";
  let payload = trimmed;
  let isBase64 = true;

  if (trimmed.startsWith("data:")) {
    const commaIdx = trimmed.indexOf(",");
    if (commaIdx === -1) return null;
    const header = trimmed.slice(5, commaIdx);
    payload = trimmed.slice(commaIdx + 1);
    const parts = header.split(";").map((p) => p.trim()).filter(Boolean);
    if (parts[0] && parts[0].includes("/")) {
      mime = parts[0].toLowerCase();
    }
    isBase64 = parts.some((p) => p.toLowerCase() === "base64");
  } else if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith("blob:")) {
    return null;
  }

  try {
    if (!isBase64) {
      const decoded = decodeURIComponent(payload);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) {
        bytes[i] = decoded.charCodeAt(i) & 0xff;
      }
      return { bytes, mime };
    }

    // Normalize whitespace and URL-safe base64 variants
    let cleanB64 = payload.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
    if (!cleanB64) return null;
    const rem = cleanB64.length % 4;
    if (rem === 2) cleanB64 += "==";
    else if (rem === 3) cleanB64 += "=";
    else if (rem === 1) return null;

    if (typeof atob === "function") {
      const binary = atob(cleanB64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return { bytes, mime };
    }

    if (typeof Buffer !== "undefined") {
      const buf = Buffer.from(cleanB64, "base64");
      return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mime };
    }
  } catch (_) {
    return null;
  }

  return null;
}

export function createBlobPayloadFromDataUrl(
  rawInput,
  fallbackMime = "application/pdf",
  { URLImpl = globalThis.URL, blobRegistry = null } = {}
) {
  const decoded = decodeDataUrlToBytes(rawInput, fallbackMime);
  if (!decoded || decoded.bytes.length === 0) return null;

  const mime =
    decoded.mime === "application/octet-stream" && fallbackMime
      ? fallbackMime
      : decoded.mime || fallbackMime || "application/pdf";
  const blob = new Blob([decoded.bytes], { type: mime });
  const url = URLImpl?.createObjectURL ? URLImpl.createObjectURL(blob) : "";
  if (url && blobRegistry) {
    blobRegistry.add(url);
  }
  return {
    blob,
    bytes: decoded.bytes,
    url,
    mime,
    isCrossOrigin: false
  };
}

export function getCachedResolvedPayload(entry, cacheMap = null) {
  if (!entry || typeof entry !== "object" || !cacheMap) return null;
  if (entry.storagePath && cacheMap.has(entry.storagePath)) {
    return cacheMap.get(entry.storagePath);
  }
  return null;
}

export function withTimeout(promise, ms = 8000, errorMessage = "Operation timed out") {
  let timerId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      const err = new Error(errorMessage);
      err.code = "timeout";
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timerId !== null) clearTimeout(timerId);
  });
}

function buildBinaryPayload(bytes, mime, URLImpl, blobRegistry, extra = {}) {
  const uint8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const blob = new Blob([uint8], { type: mime });
  const blobUrl = URLImpl?.createObjectURL ? URLImpl.createObjectURL(blob) : "";
  if (blobUrl && blobRegistry) blobRegistry.add(blobUrl);
  return {
    blob,
    bytes: uint8,
    url: blobUrl,
    mime,
    isCrossOrigin: false,
    ...extra
  };
}

export async function resolveFileEntryPayload(
  entry,
  {
    storage = null,
    storageRefFn = null,
    getBytesFn = null,
    getBlobFn = null,
    getDownloadURLFn = null,
    fetchFn = typeof fetch === "function" ? fetch.bind(globalThis) : null,
    fallbackMime = "application/pdf",
    byteFetchTimeoutMs = 3000,
    cacheMap = null,
    blobRegistry = null,
    URLImpl = globalThis.URL,
    logger = console
  } = {}
) {
  if (!entry || typeof entry !== "object") return null;

  const expectedMime =
    isPdfFileEntry(entry)
      ? "application/pdf"
      : entry.contentType || entry.fileType || entry.type || fallbackMime || "application/octet-stream";

  const directEntryUrl = entry.downloadUrl || entry.url || "";

  if (entry.storagePath && storage && storageRefFn) {
    const cached = getCachedResolvedPayload(entry, cacheMap);
    if (cached && cached.url) return cached;

    const fileRef = storageRefFn(storage, entry.storagePath);

    // Kick off getDownloadURL immediately (metadata call; works with zero bucket CORS)
    const downloadUrlPromise =
      typeof getDownloadURLFn === "function"
        ? getDownloadURLFn(fileRef).catch((urlErr) => {
            logger?.warn?.(
              `[Storage] getDownloadURL failed for ${entry.storagePath}:`,
              urlErr?.code || urlErr?.message || urlErr
            );
            return directEntryUrl || "";
          })
        : Promise.resolve(directEntryUrl || "");

    // 1. Try direct binary download via getBytes (or getBlob) with strict 3s timeout
    if (typeof getBytesFn === "function") {
      try {
        const rawBuf = await withTimeout(
          getBytesFn(fileRef),
          byteFetchTimeoutMs,
          "STORAGE_GETBYTES_TIMEOUT"
        );
        const dlUrl = await downloadUrlPromise;
        const result = buildBinaryPayload(rawBuf, expectedMime, URLImpl, blobRegistry, {
          downloadUrl: dlUrl || undefined
        });
        if (cacheMap && result.url) cacheMap.set(entry.storagePath, result);
        return result;
      } catch (bytesErr) {
        logger?.warn?.(
          `[Storage] getBytes skipped/timed out for ${entry.storagePath}, falling back to downloadURL:`,
          bytesErr?.code || bytesErr?.message || bytesErr
        );
      }
    } else if (typeof getBlobFn === "function") {
      try {
        const rawBlob = await withTimeout(
          getBlobFn(fileRef),
          byteFetchTimeoutMs,
          "STORAGE_GETBLOB_TIMEOUT"
        );
        const rawType = String(rawBlob?.type || "").toLowerCase();
        const resolvedMime =
          !rawType || (rawType === "application/octet-stream" && expectedMime !== "application/octet-stream")
            ? expectedMime
            : rawBlob.type;
        const typedBlob = rawBlob.type === resolvedMime ? rawBlob : new Blob([rawBlob], { type: resolvedMime });
        const blobUrl = URLImpl?.createObjectURL ? URLImpl.createObjectURL(typedBlob) : "";
        if (blobUrl && blobRegistry) blobRegistry.add(blobUrl);
        const dlUrl = await downloadUrlPromise;

        const result = {
          blob: typedBlob,
          bytes: null,
          url: blobUrl,
          downloadUrl: dlUrl || undefined,
          mime: resolvedMime,
          isCrossOrigin: false
        };
        if (cacheMap && blobUrl) cacheMap.set(entry.storagePath, result);
        return result;
      } catch (blobErr) {
        logger?.warn?.(
          `[Storage] getBlob skipped/timed out for ${entry.storagePath}, falling back to downloadURL:`,
          blobErr?.code || blobErr?.message || blobErr
        );
      }
    }

    // 2. Fallback: use HTTPS downloadURL; try a quick 3s CORS fetch into ArrayBuffer, else return URL directly
    const downloadUrl = await downloadUrlPromise;
    if (downloadUrl && typeof fetchFn === "function") {
      try {
        const res = await withTimeout(
          fetchFn(downloadUrl, { mode: "cors", credentials: "omit" }),
          byteFetchTimeoutMs,
          "STORAGE_FETCH_TIMEOUT"
        );
        if (res?.ok) {
          if (typeof res.arrayBuffer === "function") {
            const arrBuf = await res.arrayBuffer();
            const result = buildBinaryPayload(arrBuf, expectedMime, URLImpl, blobRegistry, {
              downloadUrl
            });
            if (cacheMap && result.url) cacheMap.set(entry.storagePath, result);
            return result;
          }
          const fetchedBlob = await res.blob();
          const fetchedType = String(fetchedBlob?.type || "").toLowerCase();
          const resolvedMime =
            !fetchedType || (fetchedType === "application/octet-stream" && expectedMime !== "application/octet-stream")
              ? expectedMime
              : fetchedBlob.type;
          const typedBlob =
            fetchedBlob.type === resolvedMime ? fetchedBlob : new Blob([fetchedBlob], { type: resolvedMime });
          const blobUrl = URLImpl?.createObjectURL ? URLImpl.createObjectURL(typedBlob) : "";
          if (blobUrl && blobRegistry) blobRegistry.add(blobUrl);

          const result = {
            blob: typedBlob,
            bytes: null,
            url: blobUrl,
            mime: resolvedMime,
            downloadUrl,
            isCrossOrigin: false
          };
          if (cacheMap && blobUrl) cacheMap.set(entry.storagePath, result);
          return result;
        }
      } catch (fetchErr) {
        logger?.warn?.(
          `[Storage] fetch(downloadUrl) CORS fallback unavailable for ${entry.storagePath}, using direct downloadURL:`,
          fetchErr?.message || fetchErr
        );
      }
    }

    if (downloadUrl) {
      const urlOnlyResult = {
        blob: null,
        bytes: null,
        url: downloadUrl,
        downloadUrl,
        mime: expectedMime,
        isCrossOrigin: true
      };
      if (cacheMap) cacheMap.set(entry.storagePath, urlOnlyResult);
      return urlOnlyResult;
    }
  }

  // Direct HTTPS URL stored on the entry itself
  if (directEntryUrl && /^https?:\/\//i.test(directEntryUrl)) {
    return {
      blob: null,
      bytes: null,
      url: directEntryUrl,
      downloadUrl: directEntryUrl,
      mime: expectedMime,
      isCrossOrigin: true
    };
  }

  // Legacy Firestore Base64 dataUrl -> convert cleanly to binary Uint8Array + Blob URL
  if (entry.dataUrl) {
    const payload = createBlobPayloadFromDataUrl(entry.dataUrl, expectedMime, {
      URLImpl,
      blobRegistry
    });
    if (payload) return payload;
    // Non-base64 direct URL edge case (never return raw broken data:application/pdf if avoidable)
    if (/^https?:\/\//i.test(entry.dataUrl) || String(entry.dataUrl).startsWith("data:image/")) {
      return {
        blob: null,
        bytes: null,
        url: entry.dataUrl,
        mime: expectedMime,
        isCrossOrigin: /^https?:\/\//i.test(entry.dataUrl)
      };
    }
  }

  return null;
}

export async function payloadToUint8Array(payload) {
  if (!payload) return null;
  if (payload.bytes instanceof Uint8Array && payload.bytes.length > 0) {
    return payload.bytes;
  }
  if (payload.blob && typeof payload.blob.arrayBuffer === "function") {
    const buf = await payload.blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    payload.bytes = bytes;
    return bytes;
  }
  return null;
}

export async function downloadResolvedPayload(
  payload,
  fileName,
  {
    win = typeof window !== "undefined" ? window : null,
    doc = typeof document !== "undefined" ? document : null,
    nav = typeof navigator !== "undefined" ? navigator : null,
    URLImpl = globalThis.URL,
    blobRegistry = null,
    preferShare = null,
    setTimeoutFn = globalThis.setTimeout
  } = {}
) {
  if (!payload || (!payload.blob && !payload.url)) {
    return { ok: false, method: "none", reason: "missing-payload" };
  }

  const mime = payload.mime || payload.blob?.type || "application/pdf";
  const safeName = normalizeDownloadFileName(fileName, "document.pdf", mime);
  const useIosShare =
    preferShare !== null ? Boolean(preferShare) : isIosOrIpadOs(nav);

  // On iOS / iPadOS (especially Home Screen standalone PWAs), <a download> on Blob/HTTPS URLs
  // frequently fails to prompt file saving; navigator.share({ files }) uses native "Save to Files".
  if (useIosShare && payload.blob && typeof nav?.share === "function") {
    try {
      const FileCtor = globalThis.File;
      if (typeof FileCtor === "function") {
        const shareFile = new FileCtor([payload.blob], safeName, { type: mime });
        const canShareFiles =
          typeof nav.canShare !== "function" || nav.canShare({ files: [shareFile] });
        if (canShareFiles) {
          await nav.share({ files: [shareFile], title: safeName });
          return { ok: true, method: "share", fileName: safeName };
        }
      }
    } catch (shareErr) {
      if (shareErr?.name === "AbortError") {
        return { ok: true, method: "share-cancelled", fileName: safeName };
      }
      if (shareErr?.name === "NotAllowedError") {
        return {
          ok: false,
          method: "needs-gesture",
          reason: "gesture-expired",
          payload,
          fileName: safeName
        };
      }
      // Other unexpected share errors fall through to anchor download
    }
  }

  // Ensure a same-origin blob: URL if we have a Blob
  let href = payload.url || "";
  if (payload.blob && (!href || !href.startsWith("blob:")) && URLImpl?.createObjectURL) {
    href = URLImpl.createObjectURL(payload.blob);
    payload.url = href;
    if (blobRegistry) blobRegistry.add(href);
  }

  if (!href || !doc) {
    return { ok: false, method: "none", reason: "no-url" };
  }

  const isSameOriginBlob = href.startsWith("blob:");
  const a = doc.createElement("a");
  a.href = href;
  a.download = safeName;
  a.rel = "noopener";
  a.style.display = "none";
  // Do NOT set target="_blank" for same-origin blob URLs: on mobile browsers & PWAs,
  // target="_blank" opens blank/external tabs instead of saving the file. For cross-origin
  // HTTPS URLs (when CORS blocks Blob fetch), _blank avoids hijacking a standalone PWA window.
  if (!isSameOriginBlob) {
    a.target = "_blank";
  }

  doc.body?.appendChild?.(a);
  a.click();
  if (typeof setTimeoutFn === "function") {
    setTimeoutFn(() => {
      try {
        a.remove();
      } catch (_) {}
    }, 250);
  } else {
    a.remove();
  }

  return {
    ok: true,
    method: isSameOriginBlob ? "blob-anchor" : "external-anchor",
    fileName: safeName,
    url: href
  };
}
