import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const TEST_AADHAAR_KEY = crypto.randomBytes(32).toString('base64');
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function runProbe(dbFile: string, probeCode: string): Record<string, any> {
  const out = execFileSync(
    process.execPath,
    [...process.execArgv, '--input-type=module', '-e', probeCode],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        DB_PATH: dbFile,
        AADHAAR_KEY: TEST_AADHAAR_KEY,
      },
      encoding: 'utf8',
    },
  );
  const lines = out.trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('makeId() works without crypto.randomUUID (HTTP getRandomValues & Math.random fallbacks) and src/ uses no secure-context-only APIs', async () => {
  const { makeId } = await import('../src/utils/id.ts');

  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  try {
    // 1) Simulate plain HTTP browser context: getRandomValues exists, randomUUID is missing
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      writable: true,
      value: {
        getRandomValues(arr: Uint8Array) {
          return crypto.randomFillSync(arr);
        },
      },
    });
    const httpIds = Array.from({ length: 25 }, () => makeId());
    for (const id of httpIds) {
      assert.match(id, UUID_V4_RE);
    }
    assert.equal(new Set(httpIds).size, 25);

    // 2) Simulate environment with no Web Crypto at all (Math.random last resort)
    Object.defineProperty(globalThis, 'crypto', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const fallbackIds = Array.from({ length: 25 }, () => makeId());
    for (const id of fallbackIds) {
      assert.match(id, UUID_V4_RE);
    }
    assert.equal(new Set(fallbackIds).size, 25);
  } finally {
    if (origCryptoDesc) {
      Object.defineProperty(globalThis, 'crypto', origCryptoDesc);
    }
  }

  // Static audit on src/: zero crypto.randomUUID, zero crypto.subtle, zero mediaDevices/showSaveFilePicker
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) out.push(full);
    }
    return out;
  };
  for (const file of walk(path.join(process.cwd(), 'src'))) {
    if (file.endsWith(`${path.sep}id.ts`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(
      /randomUUID|crypto\.subtle|mediaDevices|showSaveFilePicker/.test(text),
      false,
      `Found secure-context-only API in ${file}`,
    );
  }
});

test('Creating students (with & without Aadhaar), bulk upload, Undo, and reg-no mapping work with crypto.randomUUID deleted', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rgil-http-fallback-'));
  const dbFile = path.join(workDir, 'rgil.sqlite');

  try {
    const probeCode = `
      import crypto from 'node:crypto';
      // Delete crypto.randomUUID from globalThis before running workflows
      const webCrypto = globalThis.crypto ? { getRandomValues: globalThis.crypto.getRandomValues?.bind(globalThis.crypto) } : {
        getRandomValues(arr) { return crypto.randomFillSync(arr); },
      };
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        writable: true,
        value: webCrypto,
      });

      import { makeId } from './src/utils/id.ts';
      import { db, runInTransaction } from './server/db.ts';
      import { makeVerhoeffAadhaar, decryptAadhaar } from './server/aadhaarCrypto.ts';
      import {
        syncStudentIdentifiers,
        getStudentIdentifiersMasked,
        importFirstYearStudents,
        undoFirstYearUploadBatch,
        previewRegNoMappings,
        applyRegNoMappings,
        undoRegNoMappingBatch,
      } from './server/studentIdentity.ts';

      const actor = { id: 'usr_admin', username: 'admin', role: 'admin' };
      const aad1 = makeVerhoeffAadhaar('23456789012');

      const createPendingStudent = ({ fullName, admissionNo, rawAadhaar }) => {
        const id = 'stu_' + makeId();
        const now = new Date().toISOString();
        const record = {
          id,
          regNo: '',
          regNoPending: true,
          admissionNo,
          fullName,
          fatherName: 'PARENT',
          dob: '2003-08-14',
          course: 'LL.B. (3-Year)',
          batch: '2026–29',
          status: 'Provisional',
          cgpa: 0,
          percentage: 0,
          studentClass: '1st Year (Sem 1)',
          semestersEntered: 0,
          totalSemesters: 6,
          arrearsCount: 0,
          deleted: false,
        };
        runInTransaction(() => {
          db.prepare(\`
            INSERT INTO students (id, reg_no, admission_no, course, batch, status, deleted, data_json, owner_id, created_at, updated_at)
            VALUES (?, NULL, ?, ?, ?, 'Provisional', 0, ?, 'usr_admin', ?, ?)
          \`).run(id, admissionNo, record.course, record.batch, JSON.stringify(record), now, now);
          const synced = syncStudentIdentifiers({
            studentId: id,
            regNo: '',
            admissionNo,
            rawAadhaar,
            source: 'manual_add',
          });
          if (synced.aadhaarMasked) {
            record.aadhaarMasked = synced.aadhaarMasked;
            db.prepare('UPDATE students SET data_json = ? WHERE id = ?').run(JSON.stringify(record), id);
          }
        });
        return id;
      };

      // 1. Create pending student WITH Aadhaar and WITHOUT Aadhaar using makeId() (crypto.randomUUID deleted)
      const idWithAad = createPendingStudent({
        fullName: 'ZZ TEST STUDENT',
        admissionNo: 'RGIL/2026/01',
        rawAadhaar: aad1,
      });
      const idWithoutAad = createPendingStudent({
        fullName: 'ZZ NO AADHAAR STUDENT',
        admissionNo: 'RGIL/2026/02',
        rawAadhaar: '',
      });

      const stuWithAadRow = db.prepare('SELECT id, reg_no, admission_no, aadhaar_enc, aadhaar_last4, data_json FROM students WHERE id = ?').get(idWithAad);
      const stuWithoutAadRow = db.prepare('SELECT id, reg_no, admission_no, aadhaar_enc, data_json FROM students WHERE id = ?').get(idWithoutAad);
      const decryptedAad = stuWithAadRow.aadhaar_enc ? decryptAadhaar(stuWithAadRow.aadhaar_enc) : '';

      // 2. Bulk upload (1st-year import) + Undo
      const aadBulk = makeVerhoeffAadhaar('34567890123');
      const bulkApply = importFirstYearStudents({
        rows: [
          {
            rowNumber: 1,
            admission_no: 'RGIL/2026/03',
            name: 'BULK STUDENT ONE',
            father_name: 'FATHER ONE',
            dob: '2004-05-10',
            gender: 'Male',
            course: 'LL.B. (3-Year)',
            batch: '2026-29',
            aadhaar: aadBulk,
          },
        ],
        fileName: 'fy-http-test.xlsx',
        actor,
      });
      const bulkAfterApply = db.prepare("SELECT id, reg_no, admission_no FROM students WHERE admission_no = 'RGIL/2026/03'").get();

      const bulkUndo = undoFirstYearUploadBatch({
        batchId: bulkApply.batchId,
        reason: 'Test undo without randomUUID',
        actor,
      });
      const bulkAfterUndo = db.prepare("SELECT deleted FROM students WHERE admission_no = 'RGIL/2026/03'").get();

      // 3. Register number mapping preview + apply + undo
      const mapPreview = previewRegNoMappings([
        { rowNumber: 1, admission_no: 'RGIL/2026/01', register_no: '269029700101' },
        { rowNumber: 2, admission_no: 'RGIL/2026/02', register_no: '269029700102' },
      ]);
      const mapApply = applyRegNoMappings({
        rows: [
          { rowNumber: 1, admission_no: 'RGIL/2026/01', register_no: '269029700101' },
          { rowNumber: 2, admission_no: 'RGIL/2026/02', register_no: '269029700102' },
        ],
        fileName: 'reg-map-http-test.xlsx',
        actor,
      });
      const stu1AfterMap = db.prepare('SELECT reg_no FROM students WHERE id = ?').get(idWithAad);
      const stu1Ids = getStudentIdentifiersMasked(idWithAad);
      const mapUndo = undoRegNoMappingBatch({
        batchId: mapApply.batchId,
        reason: 'Undo map test',
        actor,
      });
      const stu1AfterMapUndo = db.prepare('SELECT reg_no FROM students WHERE id = ?').get(idWithAad);

      console.log(JSON.stringify({
        hasRandomUuidInProbe: typeof globalThis.crypto?.randomUUID,
        idWithAad,
        idWithoutAad,
        aad1,
        decryptedAad,
        stuWithAadMasked: JSON.parse(stuWithAadRow.data_json).aadhaarMasked,
        stuWithoutAadEnc: stuWithoutAadRow.aadhaar_enc,
        bulkImportedCount: bulkApply.importedCount,
        bulkAdmissionFound: Boolean(bulkAfterApply?.id),
        bulkUndoOk: bulkUndo.ok,
        bulkAfterUndoExists: Boolean(bulkAfterUndo),
        mapPreviewMatched: mapPreview.matchedCount,
        mapApplyMatched: mapApply.matchedCount,
        stu1RegAfterMap: stu1AfterMap?.reg_no,
        stu1HasRegIdentifier: stu1Ids.identifiers.some((i) => i.type === 'register_no'),
        mapUndoOk: mapUndo.ok,
        stu1RegAfterMapUndo: stu1AfterMapUndo?.reg_no ?? null,
      }));
    `;

    const res = runProbe(dbFile, probeCode);
    assert.equal(res.hasRandomUuidInProbe, 'undefined');
    assert.match(res.idWithAad, /^stu_[0-9a-f-]{36}$/);
    assert.match(res.idWithoutAad, /^stu_[0-9a-f-]{36}$/);
    assert.notEqual(res.idWithAad, res.idWithoutAad);
    assert.equal(res.decryptedAad, res.aad1);
    assert.match(res.stuWithAadMasked, /^XXXX XXXX \d{4}$/);
    assert.equal(res.stuWithoutAadEnc, '');

    assert.equal(res.bulkImportedCount, 1);
    assert.equal(res.bulkAdmissionFound, true);
    assert.equal(res.bulkUndoOk, true);
    assert.equal(res.bulkAfterUndoExists, false);

    assert.equal(res.mapPreviewMatched, 2);
    assert.equal(res.mapApplyMatched, 2);
    assert.equal(res.stu1RegAfterMap, '269029700101');
    assert.equal(res.stu1HasRegIdentifier, true);
    assert.equal(res.mapUndoOk, true);
    assert.equal(res.stu1RegAfterMapUndo, null);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
