import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCountryKey,
  formatCountryLabel,
  getMentorMatchTier,
  sortMentorsForStudent,
  pickBalancedMentorForStudent,
  splitCsvLine,
  inspectCsvHeader,
  parseStudentCsvColumns,
  parseMentorCsvColumns,
  filterActiveMentorReports,
  findOrphanedMentorReports
} from "../roster-helpers.js";

test("Country normalization handles whitespace, case, and Shri Lanka alias", () => {
  assert.equal(normalizeCountryKey("  bangladesh "), "bangladesh");
  assert.equal(normalizeCountryKey("BANGLADESH"), "bangladesh");
  assert.equal(normalizeCountryKey("Shri Lanka"), "sri lanka");
  assert.equal(normalizeCountryKey("  sri   lanka "), "sri lanka");

  assert.equal(formatCountryLabel("  shri lanka "), "Sri Lanka");
  assert.equal(formatCountryLabel("india"), "India");
  assert.equal(formatCountryLabel("pakistan"), "Pakistan");
  assert.equal(formatCountryLabel("nepal"), "Nepal");
  assert.equal(formatCountryLabel("uzbekistan"), "Uzbekistan");
});

test("Priority-based mentor assignment chooses Country+Dept (P1) -> Country (P2) -> Dept Fallback (P3)", () => {
  const mentors = [
    { id: "m_in_cs", name: "Rahul", country: "India", department: "Computer Science", active: true },
    { id: "m_in_gb", name: "Priya", country: "India", department: "Global Business", active: true },
    { id: "m_pk_gb", name: "Ali", country: "Pakistan", department: "Global Business", active: true },
    { id: "m_bd_media", name: "Tanvir", country: "Bangladesh", department: "Media & Communication", active: true },
    { id: "m_np_cs", name: "Sita", country: "Nepal", department: "Computer Science", active: true },
    { id: "m_sl_gb", name: "Kasun", country: "Sri Lanka", department: "Global Business", active: true }
  ];

  // Priority 1: Exact Country + Exact Department
  assert.equal(
    pickBalancedMentorForStudent({
      studentCountry: "India",
      studentDepartment: "Computer Science",
      mentors
    }),
    "m_in_cs"
  );

  // Priority 2: Exact Country, Any Department (Bangladesh student in Computer Science -> m_bd_media instead of m_in_cs!)
  assert.equal(
    pickBalancedMentorForStudent({
      studentCountry: "bangladesh",
      studentDepartment: "Computer Science",
      mentors
    }),
    "m_bd_media"
  );

  // Priority 2 with Shri Lanka alias: Sri Lanka student in Computer Science -> m_sl_gb
  assert.equal(
    pickBalancedMentorForStudent({
      studentCountry: "Shri Lanka",
      studentDepartment: "Computer Science",
      mentors
    }),
    "m_sl_gb"
  );

  // Priority 3: Fallback — No mentor from Uzbekistan, so match Department ("Global Business")
  const uzbekMatch = pickBalancedMentorForStudent({
    studentCountry: "Uzbekistan",
    studentDepartment: "Global Business",
    mentors
  });
  assert.ok(["m_in_gb", "m_pk_gb", "m_sl_gb"].includes(uzbekMatch));

  // No country & no department match -> returns ""
  assert.equal(
    pickBalancedMentorForStudent({
      studentCountry: "Uzbekistan",
      studentDepartment: "Architecture",
      mentors
    }),
    ""
  );
});

test("Batch auto-assignment balances workload evenly across same-country+dept mentors", () => {
  const mentors = [
    { id: "m_np_1", name: "Nepal 1", country: "Nepal", department: "Global Business", active: true },
    { id: "m_np_2", name: "Nepal 2", country: "Nepal", department: "Global Business", active: true }
  ];
  const loadCountMap = new Map([
    ["m_np_1", 0],
    ["m_np_2", 0]
  ]);

  const assigned = [];
  for (let i = 0; i < 4; i++) {
    assigned.push(
      pickBalancedMentorForStudent({
        studentCountry: "Nepal",
        studentDepartment: "Global Business",
        mentors,
        loadCountMap
      })
    );
  }
  assert.deepEqual(assigned, ["m_np_1", "m_np_2", "m_np_1", "m_np_2"]);
  assert.equal(loadCountMap.get("m_np_1"), 2);
  assert.equal(loadCountMap.get("m_np_2"), 2);
});

test("sortMentorsForStudent ranks Same Country+Dept (1) > Same Country (2) > Same Dept (3) > Other (4)", () => {
  const mentors = [
    { id: "m1", name: "Zara", country: "Pakistan", department: "Computer Science" },
    { id: "m2", name: "Bilal", country: "Pakistan", department: "Global Business" },
    { id: "m3", name: "Aarav", country: "India", department: "Global Business" },
    { id: "m4", name: "Nadia", country: "Bangladesh", department: "Media & Communication" }
  ];

  const sorted = sortMentorsForStudent(mentors, "Pakistan", "Global Business");
  assert.deepEqual(
    sorted.map((x) => [x.mentor.id, x.matchTier]),
    [
      ["m2", 1], // Same Country & Dept
      ["m1", 2], // Same Country
      ["m3", 3], // Same Dept
      ["m4", 4]  // Other
    ]
  );
  assert.equal(getMentorMatchTier({ country: "shri lanka", department: "IT" }, { country: "Sri Lanka", department: "it" }), 1);
});

test("CSV parsing supports new (with country) and legacy (without country) Student & Mentor formats", () => {
  const stuHeaderNew = splitCsvLine("student_id,name,country,department,mentor_id");
  assert.deepEqual(inspectCsvHeader(stuHeaderNew), { isHeader: true, kind: "student", hasCountry: true });
  assert.deepEqual(
    parseStudentCsvColumns(splitCsvLine("a2024001,Amina,Shri Lanka,Global Business,"), stuHeaderNew),
    {
      id: "a2024001",
      name: "Amina",
      country: "Sri Lanka",
      department: "Global Business",
      mentorId: ""
    }
  );

  const stuHeaderLegacy = splitCsvLine("student_id,name,department,mentor_id");
  assert.deepEqual(inspectCsvHeader(stuHeaderLegacy), { isHeader: true, kind: "student", hasCountry: false });
  assert.deepEqual(
    parseStudentCsvColumns(splitCsvLine("a2024002,John,Computer Science,m01"), stuHeaderLegacy),
    {
      id: "a2024002",
      name: "John",
      country: "",
      department: "Computer Science",
      mentorId: "m01"
    }
  );

  const menHeaderNew = splitCsvLine("mentor_id,name,country,department,phone");
  assert.deepEqual(inspectCsvHeader(menHeaderNew), { isHeader: true, kind: "mentor", hasCountry: true });
  assert.deepEqual(
    parseMentorCsvColumns(splitCsvLine("m01,Rafi,bangladesh,Computer Science,01012345678"), menHeaderNew),
    {
      id: "m01",
      name: "Rafi",
      country: "Bangladesh",
      department: "Computer Science",
      phone: "01012345678"
    }
  );

  const menHeaderLegacy = splitCsvLine("mentor_id,name,department,phone");
  assert.deepEqual(inspectCsvHeader(menHeaderLegacy), { isHeader: true, kind: "mentor", hasCountry: false });
  assert.deepEqual(
    parseMentorCsvColumns(splitCsvLine("m02,Min,Global Business,01099998888"), menHeaderLegacy),
    {
      id: "m02",
      name: "Min",
      country: "",
      department: "Global Business",
      phone: "01099998888"
    }
  );
});

test("filterActiveMentorReports & findOrphanedMentorReports exclude deleted mentors and drop counts to 0 when 0 active mentors exist", () => {
  const reports = [
    { _id: "m_deleted_2026-04", mentorId: "m_deleted", month: "2026-04", files: [{}, {}] },
    { _id: "m_deleted_2026-05", mentor_id: "M_DELETED", month: "2026-05", files: [{}, {}] },
    { _id: "m_active_2026-05", mentorId: "m_active", month: "2026-05", files: [{}] }
  ];

  // With 1 active mentor ('m_active'), only m_active's report stays and m_deleted's 2 reports are orphaned
  const activeOnly = filterActiveMentorReports(reports, [{ _id: "m_active", role: "mentor" }]);
  assert.deepEqual(
    activeOnly.map((r) => r._id),
    ["m_active_2026-05"]
  );
  const orphanedWithOneActive = findOrphanedMentorReports(reports, [{ _id: "m_active", role: "mentor" }]);
  assert.deepEqual(
    orphanedWithOneActive.map((r) => r._id),
    ["m_deleted_2026-04", "m_deleted_2026-05"]
  );

  // With 0 active mentors, 0 reports are counted (4 files · 4 sessions -> 0) and all 3 are orphaned
  assert.deepEqual(filterActiveMentorReports(reports, []), []);
  assert.equal(findOrphanedMentorReports(reports, []).length, 3);
});

