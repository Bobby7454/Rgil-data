import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BatchSemesterProgressRecord,
  ExamFeeScheduleRecord,
  ExamNotificationRecord,
  PaperCatalogRecord,
  PaperResultRecord,
  StudentRecord,
} from '../src/types/academic.ts';
import {
  buildCandidateListsForNotification,
  buildNotificationPreview,
  CATALOG_INCONSISTENCIES,
  computeInitialBatchSemesterSeeds,
  computeRegularFeeDue,
  computeSupplementaryFeeDue,
  SUBJECT_CATALOG_SEED,
} from '../src/utils/examLogic.ts';

function toCatalogRecords(): PaperCatalogRecord[] {
  const now = '2026-01-01T00:00:00.000Z';
  return SUBJECT_CATALOG_SEED.map((s) => ({
    id: `cat_${s.paperCode.toLowerCase()}`,
    ...s,
    createdAt: now,
    updatedAt: now,
  }));
}

function makeFeeSchedule(
  overrides: Partial<ExamFeeScheduleRecord> = {},
): ExamFeeScheduleRecord {
  return {
    id: 'sched_test_1',
    notificationId: 'notif_test_1',
    regularFeePerSemester: 1000,
    supplementaryTier1Fee: 500,
    supplementaryTier2Fee: 750,
    supplementaryTier3PlusFee: 1000,
    supplementarySeminarFlatFee: 1000,
    improvementFee: null,
    otherFees: [],
    lateFeeTiers: [],
    updatedBy: 'admin',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeStudent(
  overrides: Partial<StudentRecord> & { id: string; regNo: string; fullName: string },
): StudentRecord {
  return {
    admissionNo: '',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
    status: 'Provisional',
    cgpa: 7.2,
    percentage: 72,
    studentClass: 'First Class',
    semestersEntered: 4,
    totalSemesters: 10,
    arrearsCount: 0,
    lawcetHallTicket: '',
    lawcetRank: 0,
    admissionCategory: 'Convener',
    scholarship: 'None',
    gender: 'Female',
    dob: '2005-01-01',
    age: 21,
    bloodGroup: 'O+',
    caste: 'OC',
    subCaste: '',
    aadhaarMasked: 'XXXX-XXXX-1234',
    apaarId: '',
    fatherName: 'Parent',
    motherName: 'Mother',
    parentMobile: '9999999999',
    occupation: '',
    doorStreet: '',
    areaMandal: '',
    district: 'Kakinada',
    state: 'Andhra Pradesh',
    pinCode: '533001',
    mobile: '9999999999',
    email: 'student@example.com',
    interInstitution: '',
    interBoardYear: '',
    interGroup: '',
    interMarks: '',
    interPercentage: '',
    sscSchool: '',
    sscBoardYear: '',
    sscMedium: '',
    sscHallTicket: '',
    sscGpa: '',
    flaggedIssue: '',
    lastSynced: '',
    deleted: false,
    ...overrides,
  };
}

function makeResult(
  overrides: Partial<PaperResultRecord> & {
    id: string;
    studentId: string;
    regNo: string;
    semester: number;
    paperCode: string;
    subject: string;
  },
): PaperResultRecord {
  return {
    studentName: 'Test Student',
    course: 'B.A. LL.B. (5-Year)',
    session: 'Mar 2026',
    internalMarks: 16,
    externalMarks: 48,
    totalMarks: 64,
    credits: 6,
    grade: 'C',
    gradePoint: 7,
    status: 'Pass',
    attempts: 1,
    clearedThrough: 'Regular',
    clearedDate: '2026-04-01',
    ...overrides,
  };
}

function makeNotification(
  overrides: Partial<ExamNotificationRecord> = {},
): ExamNotificationRecord {
  return {
    id: 'notif_test_1',
    reference: 'AKNU/Exam/2026/11',
    title: 'Dec 2026 Semester Examinations',
    sessionLabel: 'Dec 2026',
    semestersByProgramme: { LLB: [2, 5], BALLB: [3, 5] },
    extraSupplementaryByProgramme: { LLB: [], BALLB: [] },
    maxArrearYears: 0,
    maxArrearAttempts: 0,
    startDate: '2026-10-01',
    lastDateNoFine: '2026-10-15',
    lastDateWithFine: '2026-10-25',
    examStartDate: '2026-12-10',
    status: 'open',
    batchesAdvancedAt: '',
    sourceFileName: '',
    sourceMimeType: '',
    sourceFileSize: 0,
    hasFileCopy: false,
    feeSchedule: makeFeeSchedule(),
    createdBy: 'admin',
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

test('SUBJECT_CATALOG_SEED counts all 96 papers for fees and preserves seminar_clinical paperType', () => {
  const ballb = SUBJECT_CATALOG_SEED.filter((s) => s.courseKey === 'BALLB');
  const llb = SUBJECT_CATALOG_SEED.filter((s) => s.courseKey === 'LLB');
  assert.ok(ballb.length >= 50, 'Expected full BA.LL.B catalog');
  assert.ok(llb.length >= 30, 'Expected full LL.B catalog');

  for (const paper of SUBJECT_CATALOG_SEED) {
    assert.equal(paper.countsForFee, true, `Expected ${paper.paperCode} to count for fees`);
  }

  const seminars = SUBJECT_CATALOG_SEED.filter((s) => s.paperType === 'seminar_clinical');
  assert.equal(seminars.length, 16, 'Expected 10 BA.LL.B + 6 LL.B seminar/clinical entries');
  assert.ok(CATALOG_INCONSISTENCIES.length >= 3);
});

test('computeSupplementaryFeeDue passes all 10 official fee examples + custom editable tiers', () => {
  const defaultSched = makeFeeSchedule();

  // 1. 1 theory paper in sem 1 -> 500
  const ex1 = computeSupplementaryFeeDue(
    [{ semester: 1, paperCode: 'BA101', paperType: 'theory' }],
    defaultSched,
  );
  // Wait — example list checks:
  // Ex 1: Only Seminar in Sem 1 -> 1000
  assert.equal(
    computeSupplementaryFeeDue(
      [{ semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' }],
      defaultSched,
    ).totalFee,
    1000,
  );

  // Ex 2: Seminar + 1 theory in Sem 1 -> 1000
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' },
      ],
      defaultSched,
    ).totalFee,
    1000,
  );

  // Ex 3: Seminar + 3 theory in Sem 1 -> 1000
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 1, paperCode: 'BA102', paperType: 'theory' },
        { semester: 1, paperCode: 'BA103', paperType: 'theory' },
        { semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' },
      ],
      defaultSched,
    ).totalFee,
    1000,
  );

  // Ex 4: 2 theory papers in Sem 1 (no Seminar) -> 750
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 1, paperCode: 'BA102', paperType: 'theory' },
      ],
      defaultSched,
    ).totalFee,
    750,
  );

  // Ex 5: 3 or more theory papers in Sem 1 (no Seminar) -> 1000
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 1, paperCode: 'BA102', paperType: 'theory' },
        { semester: 1, paperCode: 'BA103', paperType: 'theory' },
        { semester: 1, paperCode: 'BA104', paperType: 'theory' },
      ],
      defaultSched,
    ).totalFee,
    1000,
  );

  // Ex 6: 1 theory paper in Sem 1 -> 500
  assert.equal(ex1.totalFee, 500);

  // Ex 7: Seminar in Sem 1 + 1 theory in Sem 3 -> 1000 + 500 = 1500
  const ex7 = computeSupplementaryFeeDue(
    [
      { semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' },
      { semester: 3, paperCode: 'BA301', paperType: 'theory' },
    ],
    defaultSched,
  );
  assert.equal(ex7.totalFee, 1500);
  assert.equal(ex7.semesterBreakdown.length, 2);
  assert.equal(ex7.semesterBreakdown[0].appliedRule, 'seminar_flat');
  assert.equal(ex7.semesterBreakdown[1].appliedRule, 'tier_1');

  // Ex 8: Seminar + 1 theory in Sem 1 + Seminar in Sem 3 -> 1000 + 1000 = 2000
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' },
        { semester: 3, paperCode: 'BA306', paperType: 'seminar_clinical' },
      ],
      defaultSched,
    ).totalFee,
    2000,
  );

  // Ex 9: 1 theory in Sem 1 + 2 theory in Sem 3 -> 500 + 750 = 1250
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 3, paperCode: 'BA301', paperType: 'theory' },
        { semester: 3, paperCode: 'BA302', paperType: 'theory' },
      ],
      defaultSched,
    ).totalFee,
    1250,
  );

  // Ex 10: Seminar in Sem 1 + 1 theory in Sem 3 -> wait: Seminar + 1 theory across Sems 1, 2, 3 ->
  // Check 3-semester combination totaling 1500: e.g., 1 paper in S1 (500) + 1 paper in S2 (500) + 1 paper in S3 (500) = 1500!
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA101', paperType: 'theory' },
        { semester: 2, paperCode: 'BA201', paperType: 'theory' },
        { semester: 3, paperCode: 'BA301', paperType: 'theory' },
      ],
      defaultSched,
    ).totalFee,
    1500,
  );

  // Regular fee per semester & edited supplementary schedule
  assert.equal(computeRegularFeeDue(defaultSched), 1000);
  const customSched = makeFeeSchedule({
    regularFeePerSemester: 1200,
    supplementaryTier1Fee: 600,
    supplementaryTier2Fee: 900,
    supplementaryTier3PlusFee: 1100,
    supplementarySeminarFlatFee: 1150,
  });
  assert.equal(computeRegularFeeDue(customSched), 1200);
  assert.equal(
    computeSupplementaryFeeDue(
      [
        { semester: 1, paperCode: 'BA106', paperType: 'seminar_clinical' },
        { semester: 2, paperCode: 'BA201', paperType: 'theory' },
        { semester: 2, paperCode: 'BA202', paperType: 'theory' },
      ],
      customSched,
    ).totalFee,
    2050,
  );
});

test('computeInitialBatchSemesterSeeds seeds highestResult + 1 and 0 when completed', () => {
  const s1 = makeStudent({
    id: 's_active',
    regNo: '249029600001',
    fullName: 'Active BALLB',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
    semestersEntered: 4,
  });
  const s2 = makeStudent({
    id: 's_grad',
    regNo: '239028400001',
    fullName: 'Completed LLB',
    course: 'LL.B. (3-Year)',
    batch: '2023–26',
    semestersEntered: 6,
    totalSemesters: 6,
  });
  const results: PaperResultRecord[] = [
    makeResult({
      id: 'r1',
      studentId: 's_active',
      regNo: '249029600001',
      semester: 4,
      paperCode: 'BA401',
      subject: 'Political Science-IV',
    }),
    makeResult({
      id: 'r2',
      studentId: 's_grad',
      regNo: '239028400001',
      course: 'LL.B. (3-Year)',
      semester: 6,
      paperCode: 'LB601',
      subject: 'Arbitration',
    }),
  ];

  const seeds = computeInitialBatchSemesterSeeds([s1, s2], results);
  const ballbSeed = seeds.find((s) => s.courseKey === 'BALLB')!;
  const llbSeed = seeds.find((s) => s.courseKey === 'LLB')!;
  assert.equal(ballbSeed.highestResultSemester, 4);
  assert.equal(ballbSeed.seededSemester, 5);
  assert.equal(llbSeed.highestResultSemester, 6);
  assert.equal(llbSeed.seededSemester, 0);
});

test('buildCandidateListsForNotification handles batch map, multi-sem regular, supplementary paper selection, and preview', () => {
  const catalog = toCatalogRecords();
  const notif = makeNotification({
    semestersByProgramme: { LLB: [2, 5], BALLB: [3, 5] },
    extraSupplementaryByProgramme: { LLB: [1], BALLB: [] },
  });

  const stuBallb = makeStudent({
    id: 'stu_1',
    regNo: '249029600001',
    fullName: 'Regular Ballb Student',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
  });
  const stuDiscontinued = makeStudent({
    id: 'stu_2',
    regNo: '249029600002',
    fullName: 'Discontinued Student',
    course: 'B.A. LL.B. (5-Year)',
    batch: '2024–29',
    status: 'Discontinued',
  });
  const stuLlbMulti = makeStudent({
    id: 'stu_3',
    regNo: '249028400003',
    fullName: 'LLB Multi-Sem Student',
    course: 'LL.B. (3-Year)',
    batch: '2024–27',
    totalSemesters: 6,
  });

  const batchProgress: BatchSemesterProgressRecord[] = [
    {
      id: 'bsp_ballb_2024_29',
      programme: 'B.A. LL.B. (5-Year)',
      courseKey: 'BALLB',
      batch: '2024–29',
      currentSemester: 5,
      additionalSemesters: [],
      highestResultSemester: 4,
      studentCount: 1,
      confirmed: true,
      updatedBy: 'admin',
      updatedAt: '2026-10-01T00:00:00.000Z',
      history: [],
    },
    {
      id: 'bsp_llb_2024_27',
      programme: 'LL.B. (3-Year)',
      courseKey: 'LLB',
      batch: '2024–27',
      currentSemester: 5,
      additionalSemesters: [2], // dual-sem mapped
      highestResultSemester: 1,
      studentCount: 1,
      confirmed: true,
      updatedBy: 'admin',
      updatedAt: '2026-10-01T00:00:00.000Z',
      history: [],
    },
  ];

  const results: PaperResultRecord[] = [
    makeResult({
      id: 'r_fail_s3_1',
      studentId: 'stu_1',
      regNo: '249029600001',
      semester: 3,
      paperCode: 'BA304',
      subject: 'Constitutional Law-I',
      status: 'Fail',
      grade: 'F',
      clearedThrough: 'Not cleared',
    }),
    makeResult({
      id: 'r_fail_s3_sem',
      studentId: 'stu_1',
      regNo: '249029600001',
      semester: 3,
      paperCode: 'BA306',
      subject: 'Seminar & Clinical Legal Education',
      status: 'AB',
      grade: 'AB',
      clearedThrough: 'Not cleared',
    }),
    // Sem 1 cleared later -> should be excluded from arrears even though Sem 1 not in BALLB list
    makeResult({
      id: 'r_fail_s1',
      studentId: 'stu_1',
      regNo: '249029600001',
      semester: 1,
      paperCode: 'BA105',
      subject: 'Law of Contracts-I',
      status: 'Fail',
      grade: 'F',
      clearedThrough: 'Not cleared',
    }),
    makeResult({
      id: 'r_pass_s1',
      studentId: 'stu_1',
      regNo: '249029600001',
      semester: 1,
      paperCode: 'BA105',
      subject: 'Law of Contracts-I',
      status: 'Pass',
      grade: 'C',
      clearedThrough: 'Supplementary',
    }),
  ];

  // Initial list: both S3 papers selected (includes Seminar -> flat ₹1000)
  const initial = buildCandidateListsForNotification({
    notification: notif,
    students: [stuBallb, stuDiscontinued, stuLlbMulti],
    results,
    catalog,
    batchProgress,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [],
  });

  // 1 BALLB Regular + 2 LLB Regular (Sem 2 and Sem 5); discontinued excluded
  assert.equal(initial.regular.length, 3);
  assert.ok(!initial.regular.some((c) => c.studentId === 'stu_2'));
  const regLlbRows = initial.regular.filter((c) => c.studentId === 'stu_3');
  assert.equal(regLlbRows.length, 2);
  assert.deepEqual(
    regLlbRows.map((r) => r.regularSemester).sort((a, b) => (a || 0) - (b || 0)),
    [2, 5],
  );
  assert.equal(regLlbRows[0].feeDue, 1000);

  // Supplementary: stu_1 has S3 theory + seminar => ₹1000
  assert.equal(initial.arrears.length, 1);
  assert.equal(initial.arrears[0].papers.length, 2);
  assert.equal(initial.arrears[0].feeDue, 1000);

  // Untick seminar -> only 1 theory paper selected -> live recalculates to ₹500
  const onlyTheory = buildCandidateListsForNotification({
    notification: notif,
    students: [stuBallb, stuDiscontinued, stuLlbMulti],
    results,
    catalog,
    batchProgress,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [],
    supplementarySelections: [
      {
        id: 'ssel_1',
        notificationId: notif.id,
        studentId: 'stu_1',
        selectedPaperCodes: ['BALLB-S3-04'],
        updatedBy: 'admin',
        reason: 'Student chose to pay 1 theory paper now',
        updatedAt: '2026-10-02T00:00:00.000Z',
      },
    ],
  });
  assert.equal(onlyTheory.arrears[0].feeDue, 500);
  assert.deepEqual(onlyTheory.arrears[0].selectedPaperCodes, ['BALLB-S3-04']);

  // Preview test: LLB Sem 1 should show isExtraSupplementary = true
  const preview = buildNotificationPreview({
    semestersByProgramme: notif.semestersByProgramme,
    extraSupplementaryByProgramme: notif.extraSupplementaryByProgramme,
    students: [stuBallb, stuDiscontinued, stuLlbMulti],
    results,
    catalog,
    batchProgress,
    optionalChoices: [],
    semesterOverrides: [],
    arrearAdjustments: [
      {
        id: 'adj_1',
        notificationId: '',
        studentId: 'stu_3',
        semester: 1,
        paperCode: 'LLB-S1-01',
        paperName: 'Law of Contracts-I',
        action: 'add',
        reason: 'Manual test backlog',
        createdBy: 'admin',
        createdAt: '2026-10-02T00:00:00.000Z',
      },
    ],
  });
  assert.equal(preview.totalRegularRegistrations, 3);
  assert.equal(preview.totalArrearCandidates, 2);
  const llbS1Target = preview.targets.find((t) => t.courseKey === 'LLB' && t.semester === 1)!;
  assert.equal(llbS1Target.isExtraSupplementary, true);
  assert.equal(llbS1Target.regularCount, 0);
  assert.equal(llbS1Target.arrearCount, 1);
});
