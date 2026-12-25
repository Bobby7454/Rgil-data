import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateStudentDiscontinuation,
  type MinimalPaperForEvaluation,
} from '../src/data/aknuCatalog.ts';

function paper(semester: number, status: 'Pass' | 'Fail' | 'AB'): MinimalPaperForEvaluation {
  return {
    semester,
    status,
    grade: status === 'AB' ? 'ABS' : status === 'Fail' ? 'F' : 'A',
  };
}

test('does not mark student Discontinued when earlier partial semesters are all-AB but later semesters are attended (239029600006 case)', () => {
  const papers: MinimalPaperForEvaluation[] = [
    // Sem I: 1/2 passed, 1 fail
    paper(1, 'Pass'),
    paper(1, 'Fail'),
    // Sem II: 0/2 attended (all AB)
    paper(2, 'AB'),
    paper(2, 'AB'),
    // Sem III: 0/2 attended (all AB)
    paper(3, 'AB'),
    paper(3, 'AB'),
    // Sem IV: 2/5 passed, 3 fail
    paper(4, 'Pass'),
    paper(4, 'Pass'),
    paper(4, 'Fail'),
    paper(4, 'Fail'),
    paper(4, 'AB'),
    // Sem V: 2/6 passed, 4 fail/AB
    paper(5, 'Pass'),
    paper(5, 'Pass'),
    paper(5, 'AB'),
    paper(5, 'AB'),
    paper(5, 'Fail'),
    paper(5, 'Fail'),
    // Sem VI: 4 AB, 2 Pass (BA605 & BA606)
    paper(6, 'AB'),
    paper(6, 'AB'),
    paper(6, 'AB'),
    paper(6, 'AB'),
    paper(6, 'Pass'),
    paper(6, 'Pass'),
  ];

  const evalRes = evaluateStudentDiscontinuation(papers, {
    cohortCompletedSemester: 6,
    cohortPublishedSemesters: [1, 2, 3, 4, 5, 6],
    totalSemesters: 10,
    allowZeroPaperCohortCheck: true,
  });

  assert.equal(evalRes.discontinued, false);
  assert.deepEqual(evalRes.rule9EligibleSemesters, [1, 4, 5, 6]);
});

test('still marks student Discontinued when latest semester is all-AB with no later attended semester', () => {
  const papers: MinimalPaperForEvaluation[] = [
    paper(1, 'Pass'),
    paper(1, 'Fail'),
    paper(2, 'AB'),
    paper(2, 'AB'),
    paper(2, 'AB'),
    paper(2, 'AB'),
    paper(2, 'AB'),
  ];

  const evalRes = evaluateStudentDiscontinuation(papers, {
    cohortCompletedSemester: 2,
    cohortPublishedSemesters: [1, 2],
    totalSemesters: 6,
    allowZeroPaperCohortCheck: true,
  });

  assert.equal(evalRes.discontinued, true);
  assert.equal(evalRes.semester, 2);
  assert.match(evalRes.reason, /Marked AB in all papers for Sem 2/);
});

test('still marks student Discontinued when only Sem 1 is stored and all papers are AB', () => {
  const papers: MinimalPaperForEvaluation[] = [
    paper(1, 'AB'),
    paper(1, 'AB'),
    paper(1, 'AB'),
  ];

  const evalRes = evaluateStudentDiscontinuation(papers, {
    cohortCompletedSemester: 1,
    cohortPublishedSemesters: [1],
    totalSemesters: 6,
  });

  assert.equal(evalRes.discontinued, true);
  assert.equal(evalRes.semester, 1);
});

test('does NOT mark student Discontinued when marked AB in only SOME papers of a backlog or latest semester', () => {
  const partialBacklogPapers: MinimalPaperForEvaluation[] = [
    // Sem I regular: passed 4, failed 1
    paper(1, 'Pass'),
    paper(1, 'Pass'),
    paper(1, 'Pass'),
    paper(1, 'Pass'),
    paper(1, 'Fail'),
    // Sem II backlog attempt: 1 AB, 1 Pass, 3 Pass (partial AB in backlog semester)
    {
      semester: 2,
      status: 'AB',
      grade: 'ABS',
      history: 'F (Reg) -> ABS (Supp)',
    },
    paper(2, 'Pass'),
    paper(2, 'Pass'),
    paper(2, 'Pass'),
    paper(2, 'Pass'),
  ];

  const evalRes = evaluateStudentDiscontinuation(partialBacklogPapers, {
    cohortCompletedSemester: 2,
    cohortPublishedSemesters: [1, 2],
    totalSemesters: 6,
    allowZeroPaperCohortCheck: true,
  });

  assert.equal(evalRes.discontinued, false);
});

test('does NOT mark student Discontinued when only some papers in latest semester are AB and rest are Fail/Pass', () => {
  const papers: MinimalPaperForEvaluation[] = [
    paper(1, 'Pass'),
    paper(1, 'Pass'),
    paper(2, 'Pass'),
    paper(2, 'Fail'),
    paper(2, 'AB'),
    paper(2, 'AB'),
  ];

  const evalRes = evaluateStudentDiscontinuation(papers, {
    cohortCompletedSemester: 2,
    cohortPublishedSemesters: [1, 2],
    totalSemesters: 6,
    allowZeroPaperCohortCheck: true,
  });

  assert.equal(evalRes.discontinued, false);
});

