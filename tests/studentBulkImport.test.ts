import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  cleanAdmissionCategory,
  normKey,
  STUDENT_FORM_HEADERS,
  STUDENT_HEADER_RULES,
} from '../src/data/aknuCatalog.ts';
import { mapStudentSpreadsheetRows } from '../src/utils/spreadsheet.ts';

test('every STUDENT_FORM_HEADERS entry maps to its exact canonical field in STUDENT_HEADER_RULES', () => {
  for (const [field, header] of Object.entries(STUDENT_FORM_HEADERS)) {
    const normalized = normKey(header);
    const match = STUDENT_HEADER_RULES.find(([, re]) => re.test(normalized));
    assert.ok(match, `Expected header "${header}" (norm: "${normalized}") to match a rule`);
    assert.equal(
      match[0],
      field,
      `Header "${header}" mapped to "${match[0]}" instead of "${field}"`,
    );
  }
});

test('maps 5-Year B.A. LL.B. admission sheet headers including FULL NAME AS PER SSC (IN CAPITAL LETTERS) and NAME AS PER AADHAAR CARD', () => {
  const rawRows: Record<string, unknown>[] = [
    {
      'Register Number': 239029600001,
      'Admission Number': 'RGIL/2023/BALLB/001',
      COURSE: 'B.A. LL.B. (5-Year)',
      Batch: '2023-2028',
      'AP LAWCET HALL TICKET NUMBER': '',
      'AP LAWCET RANK': '',
      'FULL NAME AS PER SSC (IN CAPITAL LETTERS)': 'ANIL NALLAPATI',
      GENDER: 'MALE',
      'DATE OF BIRTH (DD/MM/YYYY)': '18-06-1990',
      'AADHAAR NUMBER': 462456706629,
      'NAME AS PER AADHAAR CARD': 'ANIL NALLAPATI',
      'IDENTIFICATION MARKS (Moles as per SSC)': '',
      'APAAR ID': '',
      'BLOOD GROUP': '',
      CASTE: 'OC',
      'SUB-CASTE': 'KAPU',
      'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)': '',
      'ADMISSION QUOTA': 'MGT',
      'SPECIAL CATEGORY': '',
      "FATHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD": 'SREENIVASULU NALLAPATI',
      "MOTHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD": 'RATTAMMA NALLAPATI',
      'PARENT MOBILE NUMBER': 9032749999,
    },
    {
      'Register Number': 239029600002,
      'Admission Number': 'RGIL/2023/BALLB/002',
      COURSE: 'B.A. LL.B. (5-Year)',
      Batch: '2023-2028',
      'AP LAWCET HALL TICKET NUMBER': '',
      'AP LAWCET RANK': '',
      'FULL NAME AS PER SSC (IN CAPITAL LETTERS)': 'Aratakatla Sharath Chandra',
      GENDER: 'Male',
      'DATE OF BIRTH (DD/MM/YYYY)': '31-01-1999',
      'AADHAAR NUMBER': 360950825621,
      'NAME AS PER AADHAAR CARD': 'Aratakatla Sharath Chandra',
      'IDENTIFICATION MARKS (Moles as per SSC)': '',
      'APAAR ID': 968740311235,
      'BLOOD GROUP': '',
      CASTE: 'OC',
      'SUB-CASTE': 'KAPU',
      'ELIGIBLE FOR SCHOLARSHIP? (Yes/No)': '',
      'ADMISSION QUOTA': 'Convenor',
      'SPECIAL CATEGORY': '',
      "FATHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD": 'ARATAKATLA RAVI',
      "MOTHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD": 'ARATAKATLA RANI',
      'PARENT MOBILE NUMBER': 9100494761,
    },
  ];

  // Round-trip through XLSX buffer to verify real Excel parsing
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rawRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Students');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const readWb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const parsedRaw = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    readWb.Sheets[readWb.SheetNames[0]],
    { defval: '' },
  );

  const mapped = mapStudentSpreadsheetRows(parsedRaw);
  assert.equal(mapped.length, 2);

  assert.equal(mapped[0].regNo, '239029600001');
  assert.equal(mapped[0].admissionNo, 'RGIL/2023/BALLB/001');
  assert.equal(mapped[0].course, 'B.A. LL.B. (5-Year)');
  assert.equal(mapped[0].batch, '2023-2028');
  assert.equal(mapped[0].fullName, 'ANIL NALLAPATI');
  assert.equal(mapped[0].aadhaarMasked, '462456706629');
  assert.equal(mapped[0].aadhaarName, 'ANIL NALLAPATI');
  assert.equal(mapped[0].fatherName, 'SREENIVASULU NALLAPATI');
  assert.equal(mapped[0].motherName, 'RATTAMMA NALLAPATI');
  assert.equal(mapped[0].parentMobile, '9032749999');
  assert.equal(cleanAdmissionCategory(mapped[0].admissionCategory), 'Management');

  assert.equal(mapped[1].regNo, '239029600002');
  assert.equal(mapped[1].fullName, 'Aratakatla Sharath Chandra');
  assert.equal(mapped[1].aadhaarName, 'Aratakatla Sharath Chandra');
  assert.equal(mapped[1].apaarId, '968740311235');
  assert.equal(cleanAdmissionCategory(mapped[1].admissionCategory), 'Convener');
});
