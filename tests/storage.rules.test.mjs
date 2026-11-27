import { readFileSync } from "node:fs";
import { describe, it, before, after, beforeEach } from "node:test";
import {
  initializeTestEnvironment,
  assertSucceeds,
  assertFails
} from "@firebase/rules-unit-testing";
import { doc, setDoc } from "firebase/firestore";

const PROJECT_ID = "demo-ksu-compass-test";

let testEnv;

function ksuStorage(personId) {
  return testEnv
    .authenticatedContext(`uid_${personId}`, {
      email: `${personId}@ksu.local`
    })
    .storage();
}

function adminStorage(uid = "uid_admin_fake_01") {
  return testEnv
    .authenticatedContext(uid, {
      email: "admin_fake@ksu.example.org"
    })
    .storage();
}

function gmailStorage(localPart) {
  return testEnv
    .authenticatedContext(`uid_gmail_${localPart}`, {
      email: `${localPart}@gmail.com`
    })
    .storage();
}

function unauthStorage() {
  return testEnv.unauthenticatedContext().storage();
}

async function seedRosterAndAdmins() {
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    await setDoc(doc(db, "admins", "uid_admin_fake_01"), {
      email: "admin_fake@ksu.example.org",
      name: "Admin"
    });
    await setDoc(doc(db, "roster", "m0001"), {
      role: "mentor",
      name: "Mentor One",
      mentorId: ""
    });
    await setDoc(doc(db, "roster", "m0002"), {
      role: "mentor",
      name: "Mentor Two",
      mentorId: ""
    });
    await setDoc(doc(db, "roster", "a2024691204"), {
      role: "student",
      name: "Student One",
      mentorId: "m0001"
    });
    await setDoc(doc(db, "roster", "a2024100103"), {
      role: "student",
      name: "Student Snake",
      mentor_id: "M0001"
    });
    await setDoc(doc(db, "roster", "s0002"), {
      role: "student",
      name: "Student Two",
      mentorId: "m0002"
    });
  });
}

describe("KSU Compass Cloud Storage Security Rules (Phase 2A)", () => {
  before(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      firestore: {
        rules: readFileSync("firestore.rules", "utf8"),
        host: "127.0.0.1",
        port: 8080
      },
      storage: {
        rules: readFileSync("storage.rules", "utf8"),
        host: "127.0.0.1",
        port: 9199
      }
    });
  });

  after(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.clearStorage();
    await seedRosterAndAdmins();
  });

  it("1. taskProofs: student can upload/read/update image & PDF <= 8MB; assigned mentor (incl. mentor_id) & admin can read; outsiders & oversized/disallowed types rejected", async () => {
    const stu1 = ksuStorage("a2024691204");
    const stuSnake = ksuStorage("a2024100103");
    const stu2 = ksuStorage("s0002");
    const mentor1 = ksuStorage("m0001");
    const mentor2 = ksuStorage("m0002");
    const admin = adminStorage("uid_admin_fake_01");
    const gmail = gmailStorage("a2024691204");
    const unauth = unauthStorage();

    const smallPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const smallPdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);

    // Student can upload image & PDF to own path
    await assertSucceeds(
      stu1.ref("taskProofs/a2024691204/housing/lease.png").put(smallPng, { contentType: "image/png" })
    );
    await assertSucceeds(
      stuSnake.ref("taskProofs/a2024100103/bank/passbook.pdf").put(smallPdf, { contentType: "application/pdf" })
    );

    // Owner, assigned mentor (including snake_case uppercase M0001), and admin can read
    await assertSucceeds(stu1.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());
    await assertSucceeds(mentor1.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());
    await assertSucceeds(mentor1.ref("taskProofs/a2024100103/bank/passbook.pdf").getDownloadURL());
    await assertSucceeds(admin.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());

    // Unassigned mentor, other student, non-@ksu.local, unauthenticated cannot read
    await assertFails(mentor2.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());
    await assertFails(stu2.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());
    await assertFails(gmail.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());
    await assertFails(unauth.ref("taskProofs/a2024691204/housing/lease.png").getDownloadURL());

    // Cross-student write, mentor write, non-image/pdf, > 8MB write rejected
    await assertFails(
      stu2.ref("taskProofs/a2024691204/housing/hijack.png").put(smallPng, { contentType: "image/png" })
    );
    await assertFails(
      mentor1.ref("taskProofs/a2024691204/housing/mentor_upload.png").put(smallPng, { contentType: "image/png" })
    );
    await assertFails(
      stu1.ref("taskProofs/a2024691204/housing/script.txt").put(new Uint8Array([97, 98]), { contentType: "text/plain" })
    );
    const over8Mb = new Uint8Array(8 * 1024 * 1024 + 1);
    await assertFails(
      stu1.ref("taskProofs/a2024691204/housing/huge.png").put(over8Mb, { contentType: "image/png" })
    );
  });

  it("2. mentorReports: mentor create-only PDF <= 10MB (no overwrite/delete); mentor & admin can read; other mentor/student/invalid files rejected", async () => {
    const mentor1 = ksuStorage("m0001");
    const mentor2 = ksuStorage("m0002");
    const stu1 = ksuStorage("a2024691204");
    const admin = adminStorage("uid_admin_fake_01");
    const smallPdf = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 52]);
    const smallPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    const repPath = "mentorReports/m0001/2026-10/pdf_m0001_1.pdf";

    // Mentor can create PDF <= 10MB
    await assertSucceeds(mentor1.ref(repPath).put(smallPdf, { contentType: "application/pdf" }));

    // Mentor and Admin can read
    await assertSucceeds(mentor1.ref(repPath).getDownloadURL());
    await assertSucceeds(admin.ref(repPath).getDownloadURL());

    // Overwrite and Delete strictly denied even by owning mentor or admin (create-only)
    await assertFails(mentor1.ref(repPath).put(smallPdf, { contentType: "application/pdf" }));
    await assertFails(mentor1.ref(repPath).delete());
    await assertFails(admin.ref(repPath).delete());

    // Other mentor & student denied read & create
    await assertFails(mentor2.ref(repPath).getDownloadURL());
    await assertFails(stu1.ref(repPath).getDownloadURL());
    await assertFails(
      mentor2.ref("mentorReports/m0001/2026-10/spoof.pdf").put(smallPdf, { contentType: "application/pdf" })
    );
    await assertFails(
      stu1.ref("mentorReports/m0001/2026-10/stu.pdf").put(smallPdf, { contentType: "application/pdf" })
    );

    // Non-PDF extension, non-PDF contentType, and > 10MB denied
    await assertFails(
      mentor1.ref("mentorReports/m0001/2026-10/img.png").put(smallPng, { contentType: "image/png" })
    );
    await assertFails(
      mentor1.ref("mentorReports/m0001/2026-10/fake_ext.pdf").put(smallPng, { contentType: "image/png" })
    );
    const over10Mb = new Uint8Array(10 * 1024 * 1024 + 1);
    await assertFails(
      mentor1.ref("mentorReports/m0001/2026-10/huge.pdf").put(over10Mb, { contentType: "application/pdf" })
    );

    // Unlisted arbitrary paths denied
    await assertFails(admin.ref("randomBucketFile.txt").put(smallPng, { contentType: "image/png" }));
  });
});
