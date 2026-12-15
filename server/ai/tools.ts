/**
 * Components 6 & 7: Controlled Backend Tools, Deterministic Calculations & Verification
 *
 * Every tool executes strictly parameterized SQLite queries and deterministic
 * TypeScript math — the LLM never runs raw SQL and never mutates academic records.
 */

import { db } from '../db.ts';
import {
  AKNU_CATALOG,
  AKNU_READMISSION_NOTES,
  AKNU_RULES,
  isBatchValidForCourse,
} from '../../src/data/aknuCatalog.ts';
import {
  executeUniversalStudentQuery,
  type LoadedDatabaseDataset,
  type UniversalStudentFilter,
} from '../localAiAnalytics.ts';
import {
  callOllamaGenerateSafe,
  draftCollegeNotice,
  formatOllamaErrorMessage,
  generateAcademicSummary,
  ollamaCall,
  type AggregateSnapshot,
} from '../localLlm.ts';
import { searchLocalWebKnowledge } from '../webKnowledgeEngine.ts';
import { extractUploadedDocument } from './documentExtractor.ts';
import { searchLocalRagKnowledge } from './ragEngine.ts';
import type {
  AiKeyMetric,
  DocumentAnalysisFinding,
  QueryPlan,
  SourceReference,
  StructuredTable,
  ToolExecutionBundle,
  UploadedAttachmentInput,
} from './types.ts';

const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

/* ─────────────────── Tool 1: Curriculum & Evaluation Search ─────────────────── */

export function runCurriculumSearchTool(plan: QueryPlan): ToolExecutionBundle {
  const courseKeys: Array<'LLB' | 'BALLB'> =
    plan.courseHint === 'LL.B. (3-Year)'
      ? ['LLB']
      : plan.courseHint === 'B.A. LL.B. (5-Year)'
        ? ['BALLB']
        : ['LLB', 'BALLB'];

  const tables: StructuredTable[] = [];
  const metrics: AiKeyMetric[] = [];
  const summaryParts: string[] = [];

  for (const ck of courseKeys) {
    const cat = AKNU_CATALOG[ck];
    const totalPapers = cat.sems.reduce((sum, s) => sum + s.length, 0);
    const totalCredits = cat.sems.reduce(
      (sum, s) => sum + s.reduce((a, p) => a + p.credits, 0),
      0,
    );
    const theoryCount = cat.sems.reduce(
      (sum, s) => sum + s.filter((p) => p.ext === 75 && p.int === 25).length,
      0,
    );
    const seminarCount = cat.sems.reduce(
      (sum, s) => sum + s.filter((p) => /seminar/i.test(p.name)).length,
      0,
    );
    const practicalCount = totalPapers - theoryCount - seminarCount;

    metrics.push({
      label: `${cat.programme} Total Subjects`,
      value: `${totalPapers} papers`,
      sublabel: `${cat.sems.length} semesters · ${totalCredits} credits`,
    });

    if (plan.semesterHint && plan.semesterHint >= 1 && plan.semesterHint <= cat.sems.length) {
      const semIdx = plan.semesterHint - 1;
      const semPapers = cat.sems[semIdx];
      const semCredits = semPapers.reduce((a, p) => a + p.credits, 0);
      summaryParts.push(
        `${cat.label} Semester ${ROMAN[plan.semesterHint]} has ${semPapers.length} papers totaling ${semCredits} credits.`,
      );
      tables.push({
        title: `${cat.programme} — Semester ${ROMAN[plan.semesterHint]} Subjects`,
        subtitle: `${semPapers.length} papers · ${semCredits} credits`,
        columns: [
          { key: 'no', label: '#', align: 'center' },
          { key: 'subject', label: 'Subject / Paper' },
          { key: 'marks', label: 'Marks Split (Int / Ext)', align: 'center' },
          { key: 'credits', label: 'Credits', align: 'right' },
        ],
        rows: semPapers.map((p, idx) => ({
          no: idx + 1,
          subject: p.name,
          marks: `${p.int} Int + ${p.ext} Ext (${p.int + p.ext})`,
          credits: p.credits,
        })),
        collapsible: false,
        defaultExpanded: true,
      });
    } else {
      summaryParts.push(
        `The ${cat.label} curriculum comprises **${totalPapers} total papers** across **${cat.sems.length} semesters** (${totalCredits} credits): ${theoryCount} core/optional theory papers, ${seminarCount} Seminar & Clinical Legal Education papers, and ${practicalCount} practical/language papers.`,
      );

      tables.push({
        title: `${cat.label} — Semester-wise Subject Count`,
        subtitle: `${totalPapers} total papers · ${totalCredits} total credits`,
        columns: [
          { key: 'semester', label: 'Semester' },
          { key: 'papers', label: 'Papers', align: 'right' },
          { key: 'credits', label: 'Credits', align: 'right' },
          { key: 'subjects', label: 'Subjects Included' },
        ],
        rows: cat.sems.map((sem, idx) => ({
          semester: `Semester ${ROMAN[idx + 1]}`,
          papers: sem.length,
          credits: sem.reduce((a, p) => a + p.credits, 0),
          subjects: sem.map((p) => p.name.replace(/\s*\([^)]*\)/g, '')).join('; '),
        })),
        collapsible: true,
        defaultExpanded: courseKeys.length === 1,
      });
    }
  }

  const sources: SourceReference[] = [
    {
      id: 'src_aknu_catalog',
      title: 'AKNU Law Official Course Curriculum Catalog',
      sourceType: 'curriculum',
      section: courseKeys.map((k) => AKNU_CATALOG[k].label).join(' & '),
      detail: 'Verified semester-by-semester papers, credit weights, and internal/external mark splits.',
      confidence: 1,
    },
  ];

  const rulesContext = /\b(rule|mark|pass|cgpa|sgpa|credit|internal|external|class|distinction)\b/i.test(
    plan.resolvedQuery,
  )
    ? `\n\nKey Evaluation Rules:\n${AKNU_RULES.map((r) => `• ${r}`).join('\n')}`
    : '';

  return {
    tool: 'curriculum_search',
    ok: true,
    summary: `${summaryParts.join(' ')}${rulesContext}`,
    methodology: 'Counted directly from the verified AKNU Law semester-by-semester paper catalog stored in the portal.',
    metrics,
    tables,
    sources,
    rawContextForLlm: `${summaryParts.join('\n')}${rulesContext}`,
  };
}

/* ─────────────────── Tool 2: Student Search (Controlled Directory Query) ─────────────────── */

export function runStudentSearchTool(
  dataset: LoadedDatabaseDataset,
  filters: UniversalStudentFilter,
): ToolExecutionBundle {
  const exec = executeUniversalStudentQuery(dataset, filters);

  const metrics: AiKeyMetric[] = [
    { label: 'Matched Students', value: String(exec.totalMatched) },
    {
      label: 'Average CGPA',
      value: exec.matchedStats.avgCgpa > 0 ? exec.matchedStats.avgCgpa.toFixed(2) : '—',
      sublabel:
        exec.matchedStats.highestCgpa > 0
          ? `Range ${exec.matchedStats.lowestCgpa.toFixed(2)}–${exec.matchedStats.highestCgpa.toFixed(2)}`
          : 'No evaluated CGPA',
    },
    {
      label: 'All-Clear',
      value: String(exec.matchedStats.allClearCount),
      sublabel: `${exec.matchedStats.withArrearsCount} with arrears`,
    },
    {
      label: 'Scholarship Eligible',
      value: String(exec.matchedStats.scholarshipCount),
    },
  ];

  const tables: StructuredTable[] = [];
  if (exec.breakdown.length > 0) {
    tables.push({
      title: `Breakdown by ${exec.groupBy || 'Group'}`,
      columns: [
        { key: 'label', label: 'Group' },
        { key: 'count', label: 'Count', align: 'right' },
        { key: 'avgCgpa', label: 'Avg CGPA', align: 'right' },
        { key: 'allClear', label: 'All Clear', align: 'right' },
        { key: 'withArrears', label: 'With Arrears', align: 'right' },
      ],
      rows: exec.breakdown.map((b) => ({
        label: b.label,
        count: b.count,
        avgCgpa: b.avgCgpa > 0 ? b.avgCgpa.toFixed(2) : '—',
        allClear: b.allClear,
        withArrears: b.withArrears,
      })),
      collapsible: true,
      defaultExpanded: true,
    });
  }

  return {
    tool: 'student_search',
    ok: true,
    summary: exec.deterministicAnswer,
    methodology: `Filtered ${dataset.profile.totalStudents} active SQLite student records deterministically against exact validated criteria.`,
    metrics,
    tables,
    students: exec.students,
    totalMatchedStudents: exec.totalMatched,
    appliedFilters: filters,
    sources: [
      {
        id: 'src_db_students',
        title: 'RGIL Students Database Table',
        sourceType: 'database',
        section: `${dataset.profile.totalStudents} total students`,
        detail: `Matched ${exec.totalMatched} student record(s) deterministically.`,
        confidence: 1,
      },
    ],
    rawContextForLlm: `${exec.deterministicAnswer} (Matched ${exec.totalMatched} of ${dataset.profile.totalStudents} students.)`,
  };
}

/* ─────────────────── Tool 3: Database Academic Analytics & Comparisons ─────────────────── */

export function runDatabaseAnalyticsTool(
  dataset: LoadedDatabaseDataset,
  plan: QueryPlan,
): ToolExecutionBundle {
  const f: UniversalStudentFilter = {
    ...plan.studentFilters,
    intent: plan.intent === 'comparison' ? 'compare' : 'aggregate',
    groupBy:
      plan.studentFilters.groupBy ||
      (plan.intent === 'comparison'
        ? 'course'
        : /\bcaste\b/i.test(plan.resolvedQuery)
          ? 'caste'
          : /\bgender|male|female\b/i.test(plan.resolvedQuery)
            ? 'gender'
            : /\bdistrict\b/i.test(plan.resolvedQuery)
              ? 'district'
              : /\bquota|convener|management\b/i.test(plan.resolvedQuery)
                ? 'admissionCategory'
                : /\bstatus\b/i.test(plan.resolvedQuery)
                  ? 'status'
                  : 'batch'),
  };

  const exec = executeUniversalStudentQuery(dataset, f);
  const activeMatched = exec.students.filter((s) => s.status !== 'Discontinued');
  const passPct =
    activeMatched.length > 0
      ? ((exec.matchedStats.allClearCount / Math.max(1, exec.totalMatched)) * 100).toFixed(1)
      : '0.0';
  const failPct =
    activeMatched.length > 0
      ? ((exec.matchedStats.withArrearsCount / Math.max(1, exec.totalMatched)) * 100).toFixed(1)
      : '0.0';

  // Compute all-clear topper & lowest evaluated student for precision
  const evaluated = exec.students.filter((s) => s.cgpa > 0 && s.status !== 'Discontinued');
  const allClearTopper = evaluated
    .filter((s) => s.arrearsCount === 0)
    .sort((a, b) => b.cgpa - a.cgpa)[0];
  const lowestCgpaStudent = [...evaluated].sort((a, b) => a.cgpa - b.cgpa)[0];

  const metrics: AiKeyMetric[] = [
    {
      label: 'Analyzed Students',
      value: String(exec.totalMatched),
      sublabel: `${activeMatched.length} active`,
    },
    {
      label: 'Average CGPA',
      value: exec.matchedStats.avgCgpa > 0 ? exec.matchedStats.avgCgpa.toFixed(2) : '—',
      sublabel: `Evaluated: ${evaluated.length}`,
    },
    {
      label: 'All-Clear Rate',
      value: `${passPct}%`,
      sublabel: `${exec.matchedStats.allClearCount} clear · ${exec.matchedStats.withArrearsCount} arrears (${failPct}%)`,
    },
    {
      label: 'Highest / Lowest CGPA',
      value:
        evaluated.length > 0
          ? `${exec.matchedStats.highestCgpa.toFixed(2)} / ${exec.matchedStats.lowestCgpa.toFixed(2)}`
          : '—',
      sublabel: allClearTopper ? `Top all-clear: ${allClearTopper.cgpa.toFixed(2)}` : undefined,
    },
  ];

  const tables: StructuredTable[] = [];
  if (exec.breakdown.length > 0) {
    const dimLabel =
      f.groupBy === 'admissionCategory'
        ? 'Admission Quota'
        : f.groupBy === 'studentClass'
          ? 'Division / Class'
          : f.groupBy
            ? f.groupBy.charAt(0).toUpperCase() + f.groupBy.slice(1)
            : 'Cohort';

    tables.push({
      title: `Academic Performance Breakdown by ${dimLabel}`,
      subtitle: `${exec.totalMatched} students analyzed across ${exec.breakdown.length} groups`,
      columns: [
        { key: 'label', label: dimLabel },
        { key: 'count', label: 'Students', align: 'right' },
        { key: 'avgCgpa', label: 'Avg CGPA', align: 'right' },
        { key: 'allClear', label: 'All-Clear', align: 'right' },
        { key: 'withArrears', label: 'With Arrears', align: 'right' },
        { key: 'clearPct', label: 'All-Clear %', align: 'right' },
      ],
      rows: exec.breakdown.map((b) => ({
        label: b.label,
        count: b.count,
        avgCgpa: b.avgCgpa > 0 ? b.avgCgpa.toFixed(2) : '—',
        allClear: b.allClear,
        withArrears: b.withArrears,
        clearPct: b.count > 0 ? `${((b.allClear / b.count) * 100).toFixed(1)}%` : '0.0%',
      })),
      collapsible: true,
      defaultExpanded: true,
    });
  }

  const limitations: string[] = [];
  const unevaluated = exec.totalMatched - evaluated.length;
  if (unevaluated > 0) {
    limitations.push(
      `${unevaluated} student(s) currently have no evaluated CGPA (0.00) and were excluded from the average CGPA denominator.`,
    );
  }

  const extraTopNote = allClearTopper
    ? ` Highest all-clear CGPA is ${allClearTopper.cgpa.toFixed(2)} (${allClearTopper.course}, ${allClearTopper.batch})${lowestCgpaStudent ? `; lowest evaluated CGPA is ${lowestCgpaStudent.cgpa.toFixed(2)}` : ''}.`
    : '';

  return {
    tool: 'database_analytics',
    ok: true,
    summary: `${exec.deterministicAnswer}${extraTopNote}`,
    methodology: `Aggregated ${exec.totalMatched} verified student records in SQLite grouped by ${f.groupBy || 'batch'}. Averages exclude students with 0.00 CGPA.`,
    limitations,
    metrics,
    tables,
    // Do NOT attach 500 raw student rows unless explicitly asked!
    students: plan.shouldShowStudentList ? exec.students : [],
    totalMatchedStudents: exec.totalMatched,
    appliedFilters: f,
    sources: [
      {
        id: 'src_analytics_students',
        title: 'RGIL Live Student & CGPA Analytics',
        sourceType: 'database',
        section: `Grouped by ${f.groupBy || 'batch'}`,
        detail: `${exec.totalMatched} matching students analyzed deterministically.`,
        confidence: 1,
      },
    ],
    rawContextForLlm: [
      `Analyzed Students: ${exec.totalMatched} (Active: ${activeMatched.length})`,
      `Avg CGPA: ${exec.matchedStats.avgCgpa.toFixed(2)} | Highest: ${exec.matchedStats.highestCgpa.toFixed(2)} | Lowest: ${exec.matchedStats.lowestCgpa.toFixed(2)}`,
      `All-Clear: ${exec.matchedStats.allClearCount} (${passPct}%) | With Arrears: ${exec.matchedStats.withArrearsCount} (${failPct}%)`,
      `Groups (${f.groupBy}): ${exec.breakdown
        .slice(0, 10)
        .map((b) => `${b.label}=${b.count} (avg ${b.avgCgpa.toFixed(2)}, ${b.allClear} clear, ${b.withArrears} arrears)`)
        .join('; ')}`,
    ].join('\n'),
  };
}

/* ─────────────────── Tool 4: Examination Results Analysis (Semester / Subject / Grades) ─────────────────── */

export function runResultsAnalysisTool(
  dataset: LoadedDatabaseDataset,
  plan: QueryPlan,
): ToolExecutionBundle {
  const rows = db
    .prepare('SELECT student_id, reg_no, semester, paper_code, status, data_json FROM results')
    .all() as unknown as Array<{
    student_id: string;
    reg_no: string;
    semester: number;
    paper_code: string;
    status: string;
    data_json: string;
  }>;

  // Map student course & batch for scoped filtering
  const studentMeta = new Map<string, { course: string; batch: string }>();
  for (const s of dataset.students) {
    const id = String(s.id || '');
    const regNo = String(s.regNo || '');
    const meta = { course: String(s.course || ''), batch: String(s.batch || '') };
    if (id) studentMeta.set(id, meta);
    if (regNo) studentMeta.set(regNo, meta);
  }

  const scoped = rows
    .map((r) => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(String(r.data_json || '{}')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const sm = studentMeta.get(r.student_id) || studentMeta.get(r.reg_no);
      return {
        regNo: String(r.reg_no || ''),
        course: String(parsed.course || sm?.course || ''),
        batch: sm?.batch || '',
        semester: Number(r.semester || parsed.semester || 0),
        subject: String(parsed.subject || r.paper_code || 'Unknown').trim(),
        grade: String(parsed.grade || '').trim().toUpperCase(),
        status: String(r.status || parsed.status || ''),
        clearedThrough: String(parsed.clearedThrough || ''),
        totalMarks: Number(parsed.totalMarks || 0),
      };
    })
    .filter((r) => {
      if (plan.courseHint && r.course && r.course !== plan.courseHint) return false;
      if (plan.batchHint && r.batch && r.batch !== plan.batchHint) return false;
      if (plan.semesterHint && r.semester !== plan.semesterHint) return false;
      return true;
    });

  if (scoped.length === 0) {
    return {
      tool: 'results_analysis',
      ok: true,
      summary: 'No examination result papers matched the selected course, batch, or semester scope in the database.',
      limitations: ['Upload result spreadsheets or run Fetch from AKNU to populate paper-level result data.'],
      sources: [
        {
          id: 'src_results_empty',
          title: 'RGIL Examination Results Table',
          sourceType: 'database',
          detail: '0 matching result records found for the requested scope.',
        },
      ],
      rawContextForLlm: '0 matching result papers found.',
    };
  }

  const totalPapers = scoped.length;
  const passCount = scoped.filter((r) => r.status === 'Pass').length;
  const failCount = scoped.filter((r) => r.status === 'Fail').length;
  const abCount = scoped.filter((r) => r.status === 'AB').length;
  const passPct = ((passCount / totalPapers) * 100).toFixed(1);

  // Semester-wise aggregation
  const bySem = new Map<number, { total: number; pass: number; fail: number; ab: number }>();
  const bySubject = new Map<string, { total: number; pass: number; fail: number; ab: number }>();
  const byGrade = new Map<string, number>();

  for (const r of scoped) {
    if (r.semester > 0) {
      const s = bySem.get(r.semester) || { total: 0, pass: 0, fail: 0, ab: 0 };
      s.total++;
      if (r.status === 'Pass') s.pass++;
      else if (r.status === 'AB') s.ab++;
      else s.fail++;
      bySem.set(r.semester, s);
    }
    const subj = bySubject.get(r.subject) || { total: 0, pass: 0, fail: 0, ab: 0 };
    subj.total++;
    if (r.status === 'Pass') subj.pass++;
    else if (r.status === 'AB') subj.ab++;
    else subj.fail++;
    bySubject.set(r.subject, subj);

    if (r.grade) {
      byGrade.set(r.grade, (byGrade.get(r.grade) || 0) + 1);
    }
  }

  const semRows = Array.from(bySem.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([sem, d]) => ({
      semester: `Semester ${ROMAN[sem] || sem}`,
      total: d.total,
      pass: d.pass,
      fail: d.fail,
      ab: d.ab,
      passPct: `${((d.pass / Math.max(1, d.total)) * 100).toFixed(1)}%`,
    }));

  const subjectRows = Array.from(bySubject.entries())
    .map(([subject, d]) => ({
      subject,
      total: d.total,
      pass: d.pass,
      nonPass: d.fail + d.ab,
      passPct: `${((d.pass / Math.max(1, d.total)) * 100).toFixed(1)}%`,
      failPct: `${(((d.fail + d.ab) / Math.max(1, d.total)) * 100).toFixed(1)}%`,
    }))
    .sort((a, b) => b.nonPass - a.nonPass || b.total - a.total);

  const tables: StructuredTable[] = [];
  const wantsSubjectFirst = /\b(subject|hardest|toughest|most\s+fail|backlog)\b/i.test(plan.resolvedQuery);
  const wantsGrade = /\bgrade\b/i.test(plan.resolvedQuery);

  if (semRows.length > 0 && !wantsSubjectFirst) {
    tables.push({
      title: 'Semester-wise Result Performance',
      subtitle: `${totalPapers.toLocaleString()} archived paper attempts across ${semRows.length} semester(s)`,
      columns: [
        { key: 'semester', label: 'Semester' },
        { key: 'total', label: 'Total Papers', align: 'right' },
        { key: 'pass', label: 'Pass', align: 'right' },
        { key: 'fail', label: 'Fail', align: 'right' },
        { key: 'ab', label: 'Absent (AB)', align: 'right' },
        { key: 'passPct', label: 'Pass %', align: 'right' },
      ],
      rows: semRows,
      collapsible: true,
      defaultExpanded: true,
    });
  }

  if (subjectRows.length > 0) {
    tables.push({
      title: 'Subject-wise Pass & Failure Analysis (Highest Backlogs First)',
      subtitle: `Top ${Math.min(15, subjectRows.length)} subjects by non-pass count`,
      columns: [
        { key: 'subject', label: 'Subject' },
        { key: 'total', label: 'Attempts', align: 'right' },
        { key: 'pass', label: 'Pass', align: 'right' },
        { key: 'nonPass', label: 'Fail / AB', align: 'right' },
        { key: 'passPct', label: 'Pass %', align: 'right' },
      ],
      rows: subjectRows.slice(0, 15),
      collapsible: true,
      defaultExpanded: wantsSubjectFirst || semRows.length === 0,
    });
  }

  if (wantsGrade && byGrade.size > 0) {
    const gradeOrder = ['O', 'A+', 'A', 'B+', 'B', 'C', 'P', 'F', 'AB'];
    const gradeRows = Array.from(byGrade.entries())
      .sort((a, b) => {
        const ia = gradeOrder.indexOf(a[0]);
        const ib = gradeOrder.indexOf(b[0]);
        return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      })
      .map(([grade, count]) => ({
        grade,
        count,
        share: `${((count / totalPapers) * 100).toFixed(1)}%`,
      }));
    tables.push({
      title: 'Grade Distribution',
      columns: [
        { key: 'grade', label: 'Grade', align: 'center' },
        { key: 'count', label: 'Papers', align: 'right' },
        { key: 'share', label: 'Share %', align: 'right' },
      ],
      rows: gradeRows,
      collapsible: true,
      defaultExpanded: true,
    });
  }

  const hardest = subjectRows[0];
  const summary = `Analyzed ${totalPapers.toLocaleString()} archived examination paper records: overall pass rate is ${passPct}% (${passCount.toLocaleString()} Pass, ${failCount.toLocaleString()} Fail, ${abCount.toLocaleString()} AB).${
    hardest && hardest.nonPass > 0
      ? ` Highest non-pass volume is in "${hardest.subject}" (${hardest.nonPass} of ${hardest.total} attempts, ${hardest.passPct} pass rate).`
      : ''
  }`;

  return {
    tool: 'results_analysis',
    ok: true,
    summary,
    methodology: 'Aggregated directly from the SQLite `results` table joined with student cohort metadata.',
    metrics: [
      { label: 'Papers Analyzed', value: totalPapers.toLocaleString() },
      { label: 'Overall Pass Rate', value: `${passPct}%`, sublabel: `${passCount.toLocaleString()} passed` },
      { label: 'Fail / Absent', value: `${(failCount + abCount).toLocaleString()}`, sublabel: `${failCount} Fail · ${abCount} AB` },
      { label: 'Subjects Covered', value: String(bySubject.size) },
    ],
    tables,
    sources: [
      {
        id: 'src_results_table',
        title: 'RGIL Paper-Level Examination Results Table',
        sourceType: 'database',
        section: `${totalPapers.toLocaleString()} records`,
        detail: `Semester, subject, and grade breakdowns computed deterministically.`,
        confidence: 1,
      },
    ],
    rawContextForLlm: [
      summary,
      semRows.length > 0
        ? `Semesters: ${semRows.map((s) => `${s.semester}: ${s.passPct} (${s.pass}/${s.total})`).join('; ')}`
        : '',
      hardest ? `Top backlog subjects: ${subjectRows.slice(0, 5).map((s) => `${s.subject} (${s.nonPass}/${s.total} non-pass)`).join('; ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/* ─────────────────── Tool 5: Examination Schedules & Turnaround Analysis ─────────────────── */

export function runExaminationAnalysisTool(plan: QueryPlan): ToolExecutionBundle {
  const rows = db
    .prepare(
      `SELECT id, title, course, batch, semester, exam_session, exam_time, first_exam_date, last_exam_date,
              result_declaration_date, days_to_result, status, papers_json
       FROM exam_schedules
       ORDER BY last_exam_date DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;

  const filtered = rows.filter((r) => {
    if (plan.courseHint && String(r.course || '') !== plan.courseHint) return false;
    if (plan.batchHint && String(r.batch || '') !== plan.batchHint) return false;
    if (plan.semesterHint && Number(r.semester || 0) !== plan.semesterHint) return false;
    return true;
  });

  if (filtered.length === 0) {
    return {
      tool: 'examination_analysis',
      ok: true,
      summary: 'No examination schedules were found matching that course, batch, or semester in the Examinations tracker.',
      limitations: ['Upload university examination timetables under the Examinations page to enable schedule and turnaround analytics.'],
      sources: [
        {
          id: 'src_exams_empty',
          title: 'RGIL Examination Schedules Table',
          sourceType: 'exam_schedule',
          detail: '0 schedules matched the requested scope.',
        },
      ],
      rawContextForLlm: '0 exam schedules matched.',
    };
  }

  const declared = filtered.filter(
    (r) => r.days_to_result !== null && r.days_to_result !== undefined && Number(r.days_to_result) >= 0,
  );
  const turnaroundValues = declared.map((r) => Number(r.days_to_result));
  const avgDays =
    turnaroundValues.length > 0
      ? Math.round(turnaroundValues.reduce((a, b) => a + b, 0) / turnaroundValues.length)
      : null;
  const minDays = turnaroundValues.length > 0 ? Math.min(...turnaroundValues) : null;
  const maxDays = turnaroundValues.length > 0 ? Math.max(...turnaroundValues) : null;
  const awaitingCount = filtered.filter((r) => String(r.status || '') === 'Completed').length;
  const scheduledCount = filtered.filter(
    (r) => String(r.status || '') === 'Scheduled' || String(r.status || '') === 'Ongoing',
  ).length;

  const tableRows = filtered.map((r) => {
    let paperCount = 0;
    try {
      const p = JSON.parse(String(r.papers_json || '[]'));
      if (Array.isArray(p)) paperCount = p.length;
    } catch {
      paperCount = 0;
    }
    return {
      courseBatch: `${String(r.course || '')} · ${String(r.batch || '')}`,
      semester: `Sem ${ROMAN[Number(r.semester) || 0] || String(r.semester || '')}`,
      session: String(r.exam_session || '—'),
      dates: `${String(r.first_exam_date || '—')} → ${String(r.last_exam_date || '—')}`,
      papers: paperCount,
      resultDate: String(r.result_declaration_date || 'Pending'),
      turnaround:
        r.days_to_result !== null && r.days_to_result !== undefined
          ? `${Number(r.days_to_result)} days`
          : '—',
      status: String(r.status || 'Scheduled'),
    };
  });

  const summary = `Found ${filtered.length} examination schedule(s): ${scheduledCount} upcoming/ongoing, ${awaitingCount} completed awaiting results, and ${declared.length} with declared results.${
    avgDays !== null
      ? ` Average exam-to-result publication turnaround is ${avgDays} days (fastest: ${minDays} days, slowest: ${maxDays} days).`
      : ' No declared exam-to-result turnaround cycles have been recorded in this scope yet.'
  }`;

  return {
    tool: 'examination_analysis',
    ok: true,
    summary,
    methodology: 'Computed from `exam_schedules` comparing `last_exam_date` against `result_declaration_date`.',
    metrics: [
      { label: 'Exam Schedules', value: String(filtered.length) },
      { label: 'Upcoming / Ongoing', value: String(scheduledCount) },
      { label: 'Awaiting Results', value: String(awaitingCount) },
      {
        label: 'Avg Turnaround',
        value: avgDays !== null ? `${avgDays} days` : '—',
        sublabel: minDays !== null && maxDays !== null ? `${minDays}–${maxDays} days` : undefined,
      },
    ],
    tables: [
      {
        title: 'Examination Schedules & Result Publication Timeline',
        subtitle: `${filtered.length} schedule(s) ordered by latest exam date`,
        columns: [
          { key: 'courseBatch', label: 'Course & Batch' },
          { key: 'semester', label: 'Semester', align: 'center' },
          { key: 'session', label: 'Session' },
          { key: 'dates', label: 'Exam Window' },
          { key: 'papers', label: 'Papers', align: 'right' },
          { key: 'resultDate', label: 'Result Date' },
          { key: 'turnaround', label: 'Turnaround', align: 'right' },
          { key: 'status', label: 'Status' },
        ],
        rows: tableRows,
        collapsible: true,
        defaultExpanded: true,
      },
    ],
    sources: [
      {
        id: 'src_exam_schedules',
        title: 'RGIL Examination Schedules & Timetables',
        sourceType: 'exam_schedule',
        section: `${filtered.length} recorded schedule(s)`,
        detail: 'Live examination dates, paper counts, and AKNU result turnaround records.',
        confidence: 1,
      },
    ],
    rawContextForLlm: summary,
  };
}

/* ─────────────────── Tool 6: Data Verification & Duplicate Audit ─────────────────── */

export function runDataVerificationTool(dataset: LoadedDatabaseDataset): ToolExecutionBundle {
  const students = dataset.students;
  const regCounts = new Map<string, number>();
  const nameDobCounts = new Map<string, Array<{ regNo: string; fullName: string; batch: string }>>();

  let missingMobile = 0;
  let missingAadhaar = 0;
  let missingCaste = 0;
  let missingBatch = 0;
  let aadhaarNameMismatches = 0;
  let invalidCourseBatch = 0;
  const flaggedRows: Array<Record<string, string | number>> = [];

  for (const s of students) {
    const regNo = String(s.regNo || '').trim();
    const fullName = String(s.fullName || '').trim();
    const aadhaarName = String(s.aadhaarName || '').trim();
    const course = String(s.course || '').trim();
    const batch = String(s.batch || '').trim();
    const dob = String(s.dob || '').trim();

    if (regNo) {
      regCounts.set(regNo, (regCounts.get(regNo) || 0) + 1);
    }
    if (fullName && dob) {
      const k = `${fullName.toLowerCase().replace(/\s+/g, ' ')}|${dob}`;
      const list = nameDobCounts.get(k) || [];
      list.push({ regNo, fullName, batch });
      nameDobCounts.set(k, list);
    }

    const issues: string[] = [];
    if (!String(s.mobile || '').trim()) {
      missingMobile++;
      issues.push('Missing mobile');
    }
    if (!String(s.aadhaarMasked || '').trim() && !String(s.aadhaarNumber || '').trim()) {
      missingAadhaar++;
      issues.push('Missing Aadhaar');
    }
    if (!String(s.caste || '').trim()) {
      missingCaste++;
      issues.push('Missing caste');
    }
    if (!batch) {
      missingBatch++;
      issues.push('Missing batch');
    } else if (course && !isBatchValidForCourse(course, batch)) {
      invalidCourseBatch++;
      issues.push('Course-batch span mismatch');
    }
    if (
      aadhaarName &&
      fullName &&
      aadhaarName.toLowerCase().replace(/\s+/g, ' ') !== fullName.toLowerCase().replace(/\s+/g, ' ')
    ) {
      aadhaarNameMismatches++;
      issues.push('SSC vs Aadhaar name spelling mismatch');
    }

    if (issues.length > 0 && flaggedRows.length < 40) {
      flaggedRows.push({
        regNo: regNo || '—',
        fullName: fullName || '—',
        courseBatch: `${course} · ${batch || '—'}`,
        issues: issues.join('; '),
      });
    }
  }

  const duplicateRegNos = Array.from(regCounts.entries()).filter(([, cnt]) => cnt > 1);
  const duplicateNameDob = Array.from(nameDobCounts.values()).filter((arr) => arr.length > 1);

  const tables: StructuredTable[] = [
    {
      title: 'Record Integrity & Completeness Audit',
      subtitle: `Scanned ${students.length} non-deleted student records`,
      columns: [
        { key: 'check', label: 'Verification Check' },
        { key: 'count', label: 'Flagged Records', align: 'right' },
        { key: 'status', label: 'Status' },
      ],
      rows: [
        {
          check: 'Duplicate Register Numbers',
          count: duplicateRegNos.length,
          status: duplicateRegNos.length === 0 ? 'Clean' : 'Needs Review',
        },
        {
          check: 'Potential Duplicate Students (Same Name + DOB)',
          count: duplicateNameDob.length,
          status: duplicateNameDob.length === 0 ? 'Clean' : 'Needs Review',
        },
        {
          check: 'SSC vs. Aadhaar Name Spelling Mismatches',
          count: aadhaarNameMismatches,
          status: aadhaarNameMismatches === 0 ? 'Clean' : 'Needs Correction',
        },
        {
          check: 'Course / Batch Span Mismatches',
          count: invalidCourseBatch,
          status: invalidCourseBatch === 0 ? 'Clean' : 'Needs Review',
        },
        {
          check: 'Missing Mobile Number',
          count: missingMobile,
          status: missingMobile === 0 ? 'Complete' : 'Incomplete',
        },
        {
          check: 'Missing Aadhaar Number',
          count: missingAadhaar,
          status: missingAadhaar === 0 ? 'Complete' : 'Incomplete',
        },
        {
          check: 'Missing Caste / Category',
          count: missingCaste,
          status: missingCaste === 0 ? 'Complete' : 'Incomplete',
        },
      ],
      collapsible: false,
      defaultExpanded: true,
    },
  ];

  if (flaggedRows.length > 0) {
    tables.push({
      title: 'Sample Flagged Student Records',
      subtitle: `Showing ${flaggedRows.length} record(s) with detected issues`,
      columns: [
        { key: 'regNo', label: 'Register No.' },
        { key: 'fullName', label: 'Student Name' },
        { key: 'courseBatch', label: 'Course & Batch' },
        { key: 'issues', label: 'Detected Issues' },
      ],
      rows: flaggedRows,
      collapsible: true,
      defaultExpanded: false,
    });
  }

  const totalCritical = duplicateRegNos.length + duplicateNameDob.length + aadhaarNameMismatches + invalidCourseBatch;
  const summary = `Audited ${students.length} student records: found ${duplicateRegNos.length} duplicate register number(s), ${duplicateNameDob.length} potential name+DOB duplicate group(s), ${aadhaarNameMismatches} SSC/Aadhaar spelling mismatch(es), and ${invalidCourseBatch} course-batch mismatch(es). Missing optional/profile fields: ${missingMobile} mobile, ${missingAadhaar} Aadhaar, ${missingCaste} caste.`;

  return {
    tool: 'data_verification',
    ok: true,
    summary,
    methodology: 'Deterministic full-table scan across non-deleted SQLite student records checking uniqueness, AKNU batch-span rules, and name consistency.',
    metrics: [
      { label: 'Records Audited', value: String(students.length) },
      { label: 'Duplicate Groups', value: String(duplicateRegNos.length + duplicateNameDob.length) },
      { label: 'Spelling Mismatches', value: String(aadhaarNameMismatches) },
      { label: 'Critical Issues', value: String(totalCritical) },
    ],
    tables,
    sources: [
      {
        id: 'src_data_verification',
        title: 'RGIL Student Record Verification Audit',
        sourceType: 'database',
        section: `${students.length} records scanned`,
        detail: 'Checked duplicates, spelling/Aadhaar parity, batch span, and field completeness.',
        confidence: 1,
      },
    ],
    rawContextForLlm: summary,
  };
}

/* ─────────────────── Tool 7: Local RAG Knowledge Search ─────────────────── */

export async function runRagKnowledgeSearchTool(query: string): Promise<ToolExecutionBundle> {
  const ragHits = await searchLocalRagKnowledge(query, { limit: 4, minScore: 1.3 });
  const webHits = searchLocalWebKnowledge(query, 2);

  const sources: SourceReference[] = [];
  const contextBlocks: string[] = [];

  for (const hit of ragHits) {
    sources.push({
      id: hit.chunkId,
      title: hit.docTitle,
      sourceType: 'rag_document',
      section: hit.heading || hit.docType,
      detail: `${hit.sourceName} · ${hit.matchMethod === 'hybrid-vector' ? 'Semantic + Keyword match' : 'Offline BM25 match'}`,
      confidence: Math.min(1, Number((hit.score / 10).toFixed(2))),
    });
    contextBlocks.push(`[${hit.docTitle} — ${hit.heading}]\n${hit.chunkText}`);
  }

  for (const w of webHits) {
    sources.push({
      id: w.id,
      title: w.topic,
      sourceType: 'offline_knowledge',
      section: w.sourceName,
      detail: w.summary.slice(0, 140),
    });
    contextBlocks.push(`[${w.topic} — ${w.sourceName}]\n${w.summary}`);
  }

  if (contextBlocks.length === 0) {
    return {
      tool: 'rag_knowledge_search',
      ok: true,
      summary:
        'No matching passage was found in the local RGIL Knowledge Base (regulations, circulars, and uploaded documents). You can upload relevant university circulars or administrative PDFs into the Local Knowledge Base drawer.',
      limitations: ['Requested topic is not yet indexed in local circulars or regulations.'],
      sources: [],
      rawContextForLlm: '',
    };
  }

  const primaryText = ragHits[0]?.chunkText || webHits[0]?.summary || '';
  return {
    tool: 'rag_knowledge_search',
    ok: true,
    summary: primaryText.slice(0, 900),
    methodology: `Retrieved top ${sources.length} matching passage(s) from the local SQLite RAG knowledge index (100% offline).`,
    sources,
    rawContextForLlm: contextBlocks.join('\n\n'),
  };
}

/* ─────────────────── Tool 8: Intelligent Local Document Analysis ─────────────────── */

export async function runDocumentAnalysisTool(options: {
  attachment: UploadedAttachmentInput;
  prompt: string;
  dataset: LoadedDatabaseDataset;
  ollamaOnline: boolean;
}): Promise<ToolExecutionBundle> {
  const { attachment, prompt, dataset, ollamaOnline } = options;
  const extracted = await extractUploadedDocument(attachment);

  if (!extracted.fullText || extracted.wordCount < 5) {
    return {
      tool: 'document_analysis',
      ok: true,
      summary: `Could not extract readable text from "${extracted.fileName}". If this is a scanned PDF without embedded text, upload clear page images or a digitally generated PDF/Excel file.`,
      limitations: ['Extracted fewer than 5 readable words from the file.'],
      sources: [
        {
          id: 'src_doc_empty',
          title: extracted.fileName,
          sourceType: 'uploaded_document',
          detail: 'File contained no selectable text.',
        },
      ],
      rawContextForLlm: '',
    };
  }

  const text = extracted.fullText;

  // Detect document type semantically from actual content (not fixed templates)
  let detectedType = 'Administrative Document';
  if (/\b(readmission|break\s+of\s+study|on\s*tc|transfer\s+admission|cdc)\b/i.test(text)) {
    detectedType = 'University Readmission / Transfer Proceedings';
  } else if (/\b(time\s*table|end\s+examinations?|max\s*marks|9\.00\s*am|2\.00\s*pm)\b/i.test(text)) {
    detectedType = 'University Examination Timetable';
  } else if (/\b(circular|notification|proceedings|hereby\s+informed|controller\s+of\s+examinations)\b/i.test(text)) {
    detectedType = 'University Circular / Notification';
  } else if (/\b(cgpa|sgpa|grade|backlog|arrears|marks\s+memo)\b/i.test(text)) {
    detectedType = 'Examination Results / Marks Sheet';
  } else if (extracted.fileType === 'spreadsheet') {
    detectedType = 'Administrative Spreadsheet / Roster';
  }

  // Extract metadata dynamically from text
  const extractedMetadata: Record<string, string> = {};
  const orderNoMatch = /\b(?:No\.?\s*AKNU\/[^\s,;]+|Proc(?:eedings)?\.?\s*No\.?\s*[:\-]?\s*[^\n,;]{4,60})/i.exec(text);
  if (orderNoMatch) extractedMetadata['Reference / Order No.'] = orderNoMatch[0].trim();

  const dateMatches = Array.from(new Set(text.match(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g) || [])).slice(0, 5);
  if (dateMatches.length > 0) extractedMetadata['Dates Found'] = dateMatches.join(', ');

  const ayMatches = Array.from(new Set(text.match(/\b20\d{2}\s*[-–]\s*(?:20)?\d{2}\b/g) || [])).slice(0, 4);
  if (ayMatches.length > 0) extractedMetadata['Academic Years / Batches'] = ayMatches.join(', ');

  const courseMentions: string[] = [];
  if (/\bb\.?\s*a\.?\s*ll\.?\s*b\b/i.test(text)) courseMentions.push('B.A. LL.B. (5-Year)');
  if (/\b(?<!b\.?\s*a\.?\s*)ll\.?\s*b\b/i.test(text)) courseMentions.push('LL.B. (3-Year)');
  if (courseMentions.length > 0) extractedMetadata['Courses Mentioned'] = courseMentions.join(', ');

  // Extract 9–14 digit registration numbers & cross-check live SQLite database!
  const candidateRegs = Array.from(new Set(text.match(/\b(?:1[89]|2[0-9])\d{7,12}\b/g) || []));
  const dbStudentByReg = new Map<string, Record<string, unknown>>();
  for (const s of dataset.students) {
    const r = String(s.regNo || '').trim();
    if (r) dbStudentByReg.set(r, s);
  }

  const matchedDbRows: Array<Record<string, string | number>> = [];
  const unmatchedRegNos: string[] = [];
  for (const reg of candidateRegs) {
    const stu = dbStudentByReg.get(reg);
    if (stu) {
      matchedDbRows.push({
        regNo: reg,
        fullName: String(stu.fullName || '—'),
        courseBatch: `${String(stu.course || '')} · ${String(stu.batch || '')}`,
        status: String(stu.status || '—'),
        cgpa: Number(stu.cgpa || 0) > 0 ? Number(stu.cgpa).toFixed(2) : '—',
        arrears: Number(stu.arrearsCount || 0),
      });
    } else {
      unmatchedRegNos.push(reg);
    }
  }

  const issues: string[] = [];
  if (extracted.wordCount < 35) {
    issues.push('Document contains very little text; verify scan quality if it is an image-based PDF.');
  }
  if (unmatchedRegNos.length > 0) {
    issues.push(
      `${unmatchedRegNos.length} registration number(s) found in the document do not exist in RGIL's active student database (${unmatchedRegNos.slice(0, 6).join(', ')}${unmatchedRegNos.length > 6 ? '…' : ''}).`,
    );
  }
  if (Object.keys(extractedMetadata).length === 0) {
    issues.push('No formal order number, date, or academic year header was explicitly detected.');
  }

  const confidence = Math.min(
    0.98,
    Number(
      (
        0.55 +
        (extracted.wordCount >= 80 ? 0.15 : 0.05) +
        (Object.keys(extractedMetadata).length > 0 ? 0.12 : 0) +
        (matchedDbRows.length > 0 ? 0.14 : 0.05)
      ).toFixed(2),
    ),
  );

  const finding: DocumentAnalysisFinding = {
    fileName: extracted.fileName,
    fileType: extracted.fileType,
    pageCount: extracted.pageCount,
    wordCount: extracted.wordCount,
    detectedDocumentType: detectedType,
    confidence,
    extractedMetadata,
    matchedStudentsCount: matchedDbRows.length,
    unmatchedRegNos: unmatchedRegNos.slice(0, 20),
    issues,
    previewText: text.slice(0, 1200),
  };

  const tables: StructuredTable[] = [];
  if (Object.keys(extractedMetadata).length > 0) {
    tables.push({
      title: `Extracted Document Profile — ${extracted.fileName}`,
      subtitle: `${detectedType} · ${extracted.pageCount} page(s) · ${extracted.wordCount} words · Confidence ${Math.round(confidence * 100)}%`,
      columns: [
        { key: 'field', label: 'Detected Element' },
        { key: 'value', label: 'Extracted Value' },
      ],
      rows: [
        { field: 'Document Classification', value: detectedType },
        { field: 'Extraction Method', value: extracted.extractedVia },
        ...Object.entries(extractedMetadata).map(([field, value]) => ({ field, value })),
        {
          field: 'Database Cross-Check',
          value:
            candidateRegs.length > 0
              ? `${matchedDbRows.length} matched in RGIL DB · ${unmatchedRegNos.length} not in RGIL DB`
              : 'No student registration numbers present in document',
        },
      ],
      collapsible: false,
      defaultExpanded: true,
    });
  }

  if (matchedDbRows.length > 0) {
    tables.push({
      title: 'Students in Document Verified Against RGIL Database',
      subtitle: `${matchedDbRows.length} student(s) found in active records`,
      columns: [
        { key: 'regNo', label: 'Register No.' },
        { key: 'fullName', label: 'Student Name' },
        { key: 'courseBatch', label: 'Course & Batch' },
        { key: 'status', label: 'Current Status' },
        { key: 'cgpa', label: 'CGPA', align: 'right' },
        { key: 'arrears', label: 'Arrears', align: 'right' },
      ],
      rows: matchedDbRows.slice(0, 40),
      collapsible: true,
      defaultExpanded: true,
    });
  }

  // If local Ollama is online, ask it to answer the administrator's specific question over the extracted document text
  let narrative = `Analyzed "${extracted.fileName}" (${detectedType}, ${extracted.pageCount} page(s), ${extracted.wordCount} words, ${Math.round(confidence * 100)}% extraction confidence).${
    candidateRegs.length > 0
      ? ` Cross-checked ${candidateRegs.length} registration number(s): ${matchedDbRows.length} matched RGIL's database and ${unmatchedRegNos.length} were not found.`
      : ''
  }`;

  if (ollamaOnline) {
    const llmDoc = await callOllamaGenerateSafe({
      task: 'document',
      system:
        'You are an Academic Document Analyst for RGIL Law College. Answer the administrator question clearly and concisely using ONLY the extracted document text and verified database cross-check below. Highlight key dates, subjects, orders, and any missing or inconsistent details.',
      prompt: `Administrator request: "${prompt || 'Summarize and verify this document'}"\n\nDocument Type: ${detectedType}\nMetadata: ${JSON.stringify(extractedMetadata)}\nDB Cross-Check: ${matchedDbRows.length} matched, ${unmatchedRegNos.length} unmatched\n\nExtracted Document Text:\n${text.slice(0, 5000)}`,
      temperature: 0.2,
      maxTokens: 420,
    });
    if (llmDoc?.text) {
      narrative = llmDoc.text;
    }
  }

  return {
    tool: 'document_analysis',
    ok: true,
    summary: narrative,
    methodology: `Extracted full content offline via ${extracted.extractedVia} and cross-verified ${candidateRegs.length} registration number(s) against live SQLite records.`,
    limitations: issues,
    metrics: [
      { label: 'Document Type', value: detectedType },
      { label: 'Pages / Words', value: `${extracted.pageCount} / ${extracted.wordCount}` },
      { label: 'DB Matches', value: `${matchedDbRows.length} / ${candidateRegs.length}` },
      { label: 'Confidence', value: `${Math.round(confidence * 100)}%` },
    ],
    tables,
    documentFinding: finding,
    sources: [
      {
        id: 'src_uploaded_doc',
        title: extracted.fileName,
        sourceType: 'uploaded_document',
        section: detectedType,
        detail: `${extracted.pageCount} page(s) · ${extracted.wordCount} words · extracted locally`,
        confidence,
      },
    ],
    rawContextForLlm: narrative,
  };
}

/* ─────────────────── Tool 9: Report & Circular Generator ─────────────────── */

export async function runReportGeneratorTool(options: {
  prompt: string;
  snapshot: AggregateSnapshot;
}): Promise<ToolExecutionBundle> {
  const { prompt, snapshot } = options;
  const isNotice = /\b(notice|circular|memo|notification|advisory)\b/i.test(prompt);

  if (isNotice) {
    const noticeType = /scholarship|jvd/i.test(prompt)
      ? 'Scholarship Verification Circular'
      : /arrear|backlog|supplementary/i.test(prompt)
        ? 'Arrears / Supplementary Advisory'
        : /exam/i.test(prompt)
          ? 'Examination Notification'
          : 'General Academic Circular';
    const out = await draftCollegeNotice({
      noticeType,
      instructions: prompt,
      snapshot,
    });
    return {
      tool: 'report_generator',
      ok: true,
      summary: out.text,
      methodology: `Drafted formal RGIL circular using verified cohort figures (${snapshot.scopeLabel}).`,
      sources: [
        {
          id: 'src_report_snapshot',
          title: `RGIL Verified Institutional Snapshot (${snapshot.scopeLabel})`,
          sourceType: 'database',
          detail: `${snapshot.totalStudents} students · avg CGPA ${snapshot.avgCgpa.toFixed(2)}`,
          confidence: 1,
        },
      ],
      rawContextForLlm: out.text,
    };
  }

  const out = await generateAcademicSummary(snapshot, prompt);
  return {
    tool: 'report_generator',
    ok: true,
    summary: out.text,
    methodology: `Generated executive academic review strictly from verified SQLite aggregates (${snapshot.scopeLabel}).`,
    sources: [
      {
        id: 'src_summary_snapshot',
        title: `RGIL Verified Academic Metrics (${snapshot.scopeLabel})`,
        sourceType: 'database',
        detail: `${snapshot.totalStudents} students · ${snapshot.totalPapers} archived papers`,
        confidence: 1,
      },
    ],
    rawContextForLlm: out.text,
  };
}

/* ─────────────────── Tool 10: General Knowledge & Legal Reasoning (Offline-First) ─────────────────── */

export async function runGeneralKnowledgeTool(options: {
  prompt: string;
  ollamaOnline: boolean;
  ragBundle?: ToolExecutionBundle;
}): Promise<ToolExecutionBundle> {
  const { prompt, ollamaOnline, ragBundle } = options;

  const ragContext = ragBundle?.rawContextForLlm ? ragBundle.rawContextForLlm.slice(0, 2600) : '';
  const sources = [...(ragBundle?.sources || [])];

  // Tier 3: Use local Ollama via single unified gateway (constant num_ctx, think: false, 40s timeout)
  if (ollamaOnline) {
    const resp = await ollamaCall(
      'knowledge',
      [
        {
          role: 'system',
          content: `You are a concise, authoritative Academic & Indian Law Assistant at Rajiv Gandhi Institute of Law (RGIL), Kakinada (affiliated to Adikavi Nannaya University).
Answer the question directly and accurately in 3–6 crisp sentences or clean bullet points.
- If local reference passages are provided below, ground your answer in them and cite the source naturally.
- Do NOT mention student databases or apologize for not searching students.
- If a specific local regulation or college circular detail is not available, clearly say so instead of guessing.`,
        },
        {
          role: 'user',
          content: `${ragContext ? `Local Reference Context:\n${ragContext}\n\n` : ''}Question: "${prompt}"`,
        },
      ],
      {
        temperature: 0.25,
        maxTokens: 480,
        timeoutMs: 40_000,
      },
    );

    if (resp.ok && resp.text) {
      return {
        tool: 'general_knowledge',
        ok: true,
        summary: resp.text,
        methodology: ragContext
          ? `Answered locally by ${resp.model} grounded in ${sources.length} local RAG reference(s).`
          : `Answered directly using local offline model (${resp.model}) with no unnecessary database queries.`,
        sources:
          sources.length > 0
            ? sources
            : [
                {
                  id: 'src_ollama_local',
                  title: `Local Offline Model (${resp.model})`,
                  sourceType: 'offline_knowledge',
                  detail: 'Direct local inference via Ollama (zero cloud APIs).',
                },
              ],
        rawContextForLlm: resp.text,
      };
    }

    // Ollama was probed online, but inference failed (timeout / loading / model unavailable / bad_json).
    // NEVER say "Ollama is offline" when Ollama timed out!
    const truthfulMsg = formatOllamaErrorMessage(resp.errorKind, resp.model);
    if (ragBundle && ragBundle.sources.length > 0 && ragBundle.summary) {
      return {
        tool: 'general_knowledge',
        ok: true,
        summary: `${ragBundle.summary}\n\n_(Note: ${truthfulMsg})_`,
        methodology: 'Answered from the local offline RGIL Knowledge Base after local LLM inference did not complete.',
        limitations: [truthfulMsg],
        sources,
        rawContextForLlm: ragBundle.summary,
      };
    }

    return {
      tool: 'general_knowledge',
      ok: false,
      summary: truthfulMsg,
      methodology: `Local Ollama inference did not complete (${resp.errorKind || 'error'}).`,
      limitations: [truthfulMsg],
      sources: [],
      rawContextForLlm: '',
    };
  }

  // Ollama health probe confirmed offline: only use local RAG if it actually contains a non-syllabus reference passage
  const hasSubstantiveNonSyllabusRag = Boolean(
    ragBundle &&
      ragBundle.sources.length > 0 &&
      ragBundle.summary &&
      !/^Programme:\s*(?:B\.A\.\s*)?LL\.B\./i.test(ragBundle.summary.trim()) &&
      ragBundle.sources.some((s) => !/Official Course Curriculum/i.test(s.title)),
  );
  const offlineMsg = formatOllamaErrorMessage('ollama_offline');

  if (hasSubstantiveNonSyllabusRag && ragBundle) {
    return {
      tool: 'general_knowledge',
      ok: true,
      summary: `${ragBundle.summary}\n\n_(Answered from the local offline RGIL Knowledge Base; ${offlineMsg})_`,
      methodology: 'Answered from the local offline RGIL Knowledge Base while Ollama is offline (no student database query executed).',
      limitations: [offlineMsg],
      sources,
      rawContextForLlm: ragBundle.summary,
    };
  }

  return {
    tool: 'general_knowledge',
    ok: false,
    summary: `This topic is not stored in the local offline Knowledge Base, and ${offlineMsg}`,
    methodology: 'Local Ollama service is offline and no matching substantive passage exists in the local Knowledge Base.',
    limitations: [offlineMsg],
    sources: [],
    rawContextForLlm: '',
  };
}

export { AKNU_READMISSION_NOTES };
