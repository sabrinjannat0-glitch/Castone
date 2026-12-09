/**
 * Pure helper utilities for KSU Compass roster country normalization,
 * priority-based mentor matching (Country #1, Department #2),
 * and backward-compatible CSV parsing.
 */

const COUNTRY_ALIASES = {
  "shri lanka": "sri lanka",
  "sri lanka": "sri lanka",
  "srilanka": "sri lanka",
  "shrilanka": "sri lanka",
  "india": "india",
  "pakistan": "pakistan",
  "bangladesh": "bangladesh",
  "nepal": "nepal",
  "uzbekistan": "uzbekistan",
  "vietnam": "vietnam",
  "viet nam": "vietnam",
  "china": "china",
  "mongolia": "mongolia",
  "indonesia": "indonesia",
  "myanmar": "myanmar",
  "philippines": "philippines",
  "thailand": "thailand",
  "kazakhstan": "kazakhstan",
  "kyrgyzstan": "kyrgyzstan",
  "japan": "japan",
  "south korea": "south korea",
  "korea": "south korea",
  "usa": "usa",
  "united states": "usa"
};

const COUNTRY_DISPLAY_LABELS = {
  "sri lanka": "Sri Lanka",
  "india": "India",
  "pakistan": "Pakistan",
  "bangladesh": "Bangladesh",
  "nepal": "Nepal",
  "uzbekistan": "Uzbekistan",
  "vietnam": "Vietnam",
  "china": "China",
  "mongolia": "Mongolia",
  "indonesia": "Indonesia",
  "myanmar": "Myanmar",
  "philippines": "Philippines",
  "thailand": "Thailand",
  "kazakhstan": "Kazakhstan",
  "kyrgyzstan": "Kyrgyzstan",
  "japan": "Japan",
  "south korea": "South Korea",
  "usa": "USA"
};

/**
 * Normalize a country string into a canonical lowercase comparison key.
 * Collapses whitespace, strips punctuation noise, and maps aliases like "Shri Lanka" -> "sri lanka".
 * @param {string} raw
 * @returns {string}
 */
export function normalizeCountryKey(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  if (!cleaned) return "";
  return COUNTRY_ALIASES[cleaned] || cleaned;
}

/**
 * Format a country string into a clean display label (e.g., "shri lanka" -> "Sri Lanka").
 * @param {string} raw
 * @returns {string}
 */
export function formatCountryLabel(raw) {
  const key = normalizeCountryKey(raw);
  if (!key) return "";
  if (COUNTRY_DISPLAY_LABELS[key]) return COUNTRY_DISPLAY_LABELS[key];
  return key
    .split(" ")
    .map((word) => (word ? word.charAt(0).toUpperCase() + word.slice(1) : ""))
    .join(" ");
}

/**
 * Normalize a department string for case-insensitive matching.
 * @param {string} raw
 * @returns {string}
 */
export function normalizeDepartmentKey(raw) {
  return String(raw || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Compute match tier between a student and a mentor:
 *   1 = Exact Country AND Exact Department
 *   2 = Exact Country, Any Department
 *   3 = Different/Missing Country, Exact Department (fallback)
 *   4 = Other / No match
 * @param {{ country?: string, department?: string }} student
 * @param {{ country?: string, department?: string }} mentor
 * @returns {1 | 2 | 3 | 4}
 */
export function getMentorMatchTier(student, mentor) {
  const sCountry = normalizeCountryKey(student?.country);
  const sDept = normalizeDepartmentKey(student?.department);
  const mCountry = normalizeCountryKey(mentor?.country);
  const mDept = normalizeDepartmentKey(mentor?.department);

  const sameCountry = Boolean(sCountry && mCountry && sCountry === mCountry);
  const sameDept = Boolean(sDept && mDept && sDept === mDept);

  if (sameCountry && sameDept) return 1;
  if (sameCountry) return 2;
  if (sameDept) return 3;
  return 4;
}

/**
 * Sort mentors for a student by match tier (1 -> 2 -> 3 -> 4), then alphabetically by name.
 * @param {Array<{ id: string, name?: string, country?: string, department?: string }>} mentors
 * @param {string} studentCountry
 * @param {string} studentDepartment
 * @returns {Array<{ mentor: object, matchTier: 1 | 2 | 3 | 4 }>}
 */
export function sortMentorsForStudent(mentors, studentCountry, studentDepartment) {
  const student = { country: studentCountry, department: studentDepartment };
  return (Array.isArray(mentors) ? mentors : [])
    .map((mentor) => ({
      mentor,
      matchTier: getMentorMatchTier(student, mentor)
    }))
    .sort((a, b) => {
      if (a.matchTier !== b.matchTier) return a.matchTier - b.matchTier;
      return String(a.mentor?.name || a.mentor?.id || "").localeCompare(
        String(b.mentor?.name || b.mentor?.id || "")
      );
    });
}

/**
 * Pick the best active mentor for an unassigned student using:
 *   Priority 1: Exact Country AND Exact Department (least-loaded for even distribution)
 *   Priority 2: Exact Country, Any Department (least-loaded)
 *   Priority 3: Fallback — Exact Department (if no mentor exists in that country)
 *   Otherwise: returns "" (leave unassigned)
 *
 * Updates `loadCountMap` (if provided) so sequential assignments distribute evenly across matching mentors.
 *
 * @param {{
 *   studentCountry?: string,
 *   studentDepartment?: string,
 *   mentors: Array<{ id: string, name?: string, country?: string, department?: string, active?: boolean }>,
 *   loadCountMap?: Map<string, number> | Record<string, number>
 * }} params
 * @returns {string} Chosen mentor ID or ""
 */
export function pickBalancedMentorForStudent({
  studentCountry = "",
  studentDepartment = "",
  mentors = [],
  loadCountMap = null
}) {
  const activeMentors = (Array.isArray(mentors) ? mentors : []).filter(
    (m) => m && m.id && m.active !== false
  );
  if (activeMentors.length === 0) return "";

  const getLoad = (id) => {
    if (!loadCountMap) return 0;
    if (loadCountMap instanceof Map) return loadCountMap.get(id) || 0;
    return Number(loadCountMap[id] || 0);
  };

  const bumpLoad = (id) => {
    if (!loadCountMap || !id) return;
    if (loadCountMap instanceof Map) {
      loadCountMap.set(id, (loadCountMap.get(id) || 0) + 1);
    } else {
      loadCountMap[id] = Number(loadCountMap[id] || 0) + 1;
    }
  };

  const student = { country: studentCountry, department: studentDepartment };
  const tier1 = [];
  const tier2 = [];
  const tier3 = [];

  for (const mentor of activeMentors) {
    const tier = getMentorMatchTier(student, mentor);
    if (tier === 1) tier1.push(mentor);
    else if (tier === 2) tier2.push(mentor);
    else if (tier === 3) tier3.push(mentor);
  }

  const pool =
    tier1.length > 0 ? tier1 : tier2.length > 0 ? tier2 : tier3.length > 0 ? tier3 : [];
  if (pool.length === 0) return "";

  // Pick the least-loaded mentor in the highest-priority pool (tie-break deterministically by id)
  let chosen = pool[0];
  let bestLoad = getLoad(chosen.id);
  for (let i = 1; i < pool.length; i++) {
    const candidate = pool[i];
    const load = getLoad(candidate.id);
    if (
      load < bestLoad ||
      (load === bestLoad && String(candidate.id).localeCompare(String(chosen.id)) < 0)
    ) {
      chosen = candidate;
      bestLoad = load;
    }
  }

  bumpLoad(chosen.id);
  return chosen.id;
}

/**
 * Parse a single CSV line respecting quoted fields and escaped quotes.
 * @param {string} line
 * @returns {string[]}
 */
export function splitCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Detect whether a parsed CSV row is a header row and determine column indices.
 * Supports:
 * - Student new: student_id,name,country,department,mentor_id
 * - Student legacy: student_id,name,department,mentor_id
 * - Mentor new: mentor_id,name,country,department,phone
 * - Mentor legacy: mentor_id,name,department,phone
 * - Combined (when role column or mixed header exists)
 *
 * @param {string[]} cols
 * @returns {{ isHeader: boolean, kind: "mentor" | "student" | "unknown", hasCountry: boolean }}
 */
export function inspectCsvHeader(cols) {
  const normalized = (cols || []).map((c) => String(c || "").trim().toLowerCase());
  const first = normalized[0] || "";
  const hasCountry = normalized.includes("country");
  const isMentor =
    first === "mentor_id" ||
    normalized.includes("mentor_id") && !normalized.includes("student_id");
  const isStudent = first === "student_id" || normalized.includes("student_id");

  if (isMentor) return { isHeader: true, kind: "mentor", hasCountry };
  if (isStudent) return { isHeader: true, kind: "student", hasCountry };
  if (first === "id" || first === "role" || normalized.includes("department")) {
    return { isHeader: true, kind: "unknown", hasCountry };
  }
  return { isHeader: false, kind: "unknown", hasCountry: false };
}

/**
 * Extract structured fields from a student CSV row, supporting both:
 *   5+ cols: student_id, name, country, department, mentor_id
 *   4 cols (legacy without country): student_id, name, department, mentor_id
 *   Or header-mapped columns when `headerCols` is provided.
 *
 * @param {string[]} cols
 * @param {string[] | null} headerCols
 * @returns {{ id: string, name: string, country: string, department: string, mentorId: string }}
 */
export function parseStudentCsvColumns(cols, headerCols = null) {
  if (Array.isArray(headerCols) && headerCols.length > 0) {
    const idx = (name) => headerCols.findIndex((h) => h.trim().toLowerCase() === name);
    const idIdx = idx("student_id") !== -1 ? idx("student_id") : 0;
    const nameIdx = idx("name") !== -1 ? idx("name") : 1;
    const countryIdx = idx("country");
    const deptIdx = idx("department") !== -1 ? idx("department") : countryIdx !== -1 ? 3 : 2;
    const mentorIdx = idx("mentor_id") !== -1 ? idx("mentor_id") : countryIdx !== -1 ? 4 : 3;
    return {
      id: (cols[idIdx] || "").trim(),
      name: (cols[nameIdx] || "").trim(),
      country: countryIdx !== -1 ? formatCountryLabel(cols[countryIdx] || "") : "",
      department: (cols[deptIdx] || "").trim(),
      mentorId: (cols[mentorIdx] || "").trim()
    };
  }

  // Heuristic for headerless student rows:
  // If 5+ columns OR column[2] is a known country while column[3] looks like a department -> new format
  if (cols.length >= 5) {
    return {
      id: (cols[0] || "").trim(),
      name: (cols[1] || "").trim(),
      country: formatCountryLabel(cols[2] || ""),
      department: (cols[3] || "").trim(),
      mentorId: (cols[4] || "").trim()
    };
  }
  return {
    id: (cols[0] || "").trim(),
    name: (cols[1] || "").trim(),
    country: "",
    department: (cols[2] || "").trim(),
    mentorId: (cols[3] || "").trim()
  };
}

/**
 * Extract structured fields from a mentor CSV row, supporting both:
 *   5+ cols: mentor_id, name, country, department, phone
 *   4 cols (legacy without country): mentor_id, name, department, phone
 *   Or header-mapped columns when `headerCols` is provided.
 *
 * @param {string[]} cols
 * @param {string[] | null} headerCols
 * @returns {{ id: string, name: string, country: string, department: string, phone: string }}
 */
export function parseMentorCsvColumns(cols, headerCols = null) {
  if (Array.isArray(headerCols) && headerCols.length > 0) {
    const idx = (name) => headerCols.findIndex((h) => h.trim().toLowerCase() === name);
    const idIdx = idx("mentor_id") !== -1 ? idx("mentor_id") : 0;
    const nameIdx = idx("name") !== -1 ? idx("name") : 1;
    const countryIdx = idx("country");
    const deptIdx = idx("department") !== -1 ? idx("department") : countryIdx !== -1 ? 3 : 2;
    const phoneIdx = idx("phone") !== -1 ? idx("phone") : countryIdx !== -1 ? 4 : 3;
    return {
      id: (cols[idIdx] || "").trim(),
      name: (cols[nameIdx] || "").trim(),
      country: countryIdx !== -1 ? formatCountryLabel(cols[countryIdx] || "") : "",
      department: (cols[deptIdx] || "").trim(),
      phone: (cols[phoneIdx] || "").trim()
    };
  }

  if (cols.length >= 5) {
    return {
      id: (cols[0] || "").trim(),
      name: (cols[1] || "").trim(),
      country: formatCountryLabel(cols[2] || ""),
      department: (cols[3] || "").trim(),
      phone: (cols[4] || "").trim()
    };
  }
  return {
    id: (cols[0] || "").trim(),
    name: (cols[1] || "").trim(),
    country: "",
    department: (cols[2] || "").trim(),
    phone: (cols[3] || "").trim()
  };
}

/**
 * Build a normalized lowercase Set of active mentor IDs from a mentor roster array.
 * @param {Array<{ _id?: string, id?: string, role?: string }>} activeMentors
 * @returns {Set<string>}
 */
export function buildActiveMentorIdSet(activeMentors = []) {
  const set = new Set();
  if (!Array.isArray(activeMentors)) return set;
  for (const m of activeMentors) {
    if (!m) continue;
    if (m.role && m.role !== "mentor") continue;
    const id = String(m._id ?? m.id ?? "")
      .trim()
      .toLowerCase();
    if (id) set.add(id);
  }
  return set;
}

/**
 * Filter monthly report documents so only reports belonging to currently active mentors are kept.
 * Supports both `mentorId` and `mentor_id` fields.
 *
 * @param {Array<object>} reports
 * @param {Array<object>} activeMentors
 * @returns {Array<object>}
 */
export function filterActiveMentorReports(reports = [], activeMentors = []) {
  if (!Array.isArray(reports) || reports.length === 0) return [];
  const activeIds = buildActiveMentorIdSet(activeMentors);
  if (activeIds.size === 0) return [];
  return reports.filter((r) => {
    if (!r) return false;
    const mId = String(r.mentorId ?? r.mentor_id ?? "")
      .trim()
      .toLowerCase();
    return Boolean(mId && activeIds.has(mId));
  });
}

/**
 * Return orphaned monthly report documents whose mentorId/mentor_id does not exist in activeMentors.
 *
 * @param {Array<object>} reports
 * @param {Array<object>} activeMentors
 * @returns {Array<object>}
 */
export function findOrphanedMentorReports(reports = [], activeMentors = []) {
  if (!Array.isArray(reports) || reports.length === 0) return [];
  const activeIds = buildActiveMentorIdSet(activeMentors);
  return reports.filter((r) => {
    if (!r) return false;
    const mId = String(r.mentorId ?? r.mentor_id ?? "")
      .trim()
      .toLowerCase();
    return !mId || !activeIds.has(mId);
  });
}

