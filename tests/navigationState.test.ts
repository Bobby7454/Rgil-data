import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NavigationController,
  buildHashUrl,
  clearRouteFiltersFromSession,
  loadOpenGroupsFromSession,
  loadRouteFiltersFromSession,
  parseEnumParam,
  parseHashUrl,
  parsePositiveIntParam,
  parseSemPagesParam,
  saveOpenGroupsToSession,
  serializeSemPagesParam,
  type RouteStateAdapter,
} from '../src/utils/navigationState.ts';

interface MockHistoryEntry {
  data: unknown;
  hash: string;
}

function createMockEnv(initialHash = '#/dashboard') {
  const historyStack: MockHistoryEntry[] = [{ data: null, hash: initialHash }];
  let cursor = 0;
  let scrollY = 0;
  const sessionMap = new Map<string, string>();

  const adapter: RouteStateAdapter = {
    getLocationHash: () => historyStack[cursor]?.hash ?? '',
    getHistoryState: () => historyStack[cursor]?.data ?? null,
    pushState: (data, hash) => {
      historyStack.splice(cursor + 1);
      historyStack.push({ data, hash });
      cursor = historyStack.length - 1;
    },
    replaceState: (data, hash) => {
      historyStack[cursor] = { data, hash };
    },
    historyBack: () => {
      if (cursor > 0) {
        cursor -= 1;
      }
    },
    getHistoryLength: () => historyStack.length,
    getSessionItem: (key) => sessionMap.get(key) ?? null,
    setSessionItem: (key, value) => {
      sessionMap.set(key, value);
    },
    removeSessionItem: (key) => {
      sessionMap.delete(key);
    },
    getScrollY: () => scrollY,
  };

  return {
    adapter,
    sessionMap,
    historyStack,
    getCursor: () => cursor,
    setScrollY: (y: number) => {
      scrollY = y;
    },
    setHashDirectly: (hash: string) => {
      historyStack[cursor] = { data: null, hash };
    },
  };
}

test('Candidates filter -> open student -> browser Back restores exact URL, scrollY, highlightId & openGroups', () => {
  const env = createMockEnv('#/exams/candidates?notif=notif_nov26');
  const controller = new NavigationController(env.adapter);
  controller.initializeFromLocation();

  const semPages = serializeSemPagesParam({ 'sem:BALLB:2024–29:5': 2 });
  assert.equal(semPages, 'sem:BALLB:2024–29:5=2');

  const updated = controller.updateCurrentQuery({
    notif: 'notif_nov26',
    tab: 'supp',
    prog: 'BALLB',
    batch: '2024–29',
    status: 'PAID',
    q: '2490296',
    sp: semPages,
  });

  assert.equal(updated.routeKey, 'exams/candidates');
  assert.equal(updated.query.tab, 'supp');
  assert.equal(updated.query.prog, 'BALLB');
  assert.equal(updated.query.status, 'PAID');
  assert.equal(updated.query.sp, 'sem:BALLB:2024–29:5=2');

  // Scroll down and expand nested groups before opening a student
  env.setScrollY(640);
  const openGroups = ['prog:BALLB', 'batch:BALLB:2024–29', 'sem:BALLB:2024–29:5'];
  const pushed = controller.navigate('student-details', {
    studentId: 'stu_poojitha_008',
    rowId: 'stu_poojitha_008',
    openGroups,
    peerStudentIds: ['stu_poojitha_008', 'stu_other_009'],
  });

  assert.equal(pushed.route.routeKey, 'student-details');
  assert.equal(pushed.route.studentId, 'stu_poojitha_008');
  assert.equal(pushed.historyState.fromRouteKey, 'exams/candidates');
  assert.equal(controller.getPushDepth(), 1);

  // Origin entry in history stack should now hold the snapshotted scrollY, highlightId & openGroups
  const originHist = env.historyStack[0].data as {
    scrollY: number;
    highlightId: string;
    openGroups: string[];
  };
  assert.equal(originHist.scrollY, 640);
  assert.equal(originHist.highlightId, 'stu_poojitha_008');
  assert.deepEqual(originHist.openGroups, openGroups);

  // Simulate browser Back (or goBack)
  const backRes = controller.goBack('exams/candidates');
  assert.equal(backRes.usedHistoryBack, true);
  const popped = controller.handlePopState();

  assert.equal(popped.route.routeKey, 'exams/candidates');
  assert.equal(popped.route.query.notif, 'notif_nov26');
  assert.equal(popped.route.query.tab, 'supp');
  assert.equal(popped.route.query.prog, 'BALLB');
  assert.equal(popped.route.query.batch, '2024–29');
  assert.equal(popped.route.query.status, 'PAID');
  assert.equal(popped.route.query.q, '2490296');
  assert.equal(popped.route.query.sp, 'sem:BALLB:2024–29:5=2');
  assert.equal(popped.historyState?.scrollY, 640);
  assert.equal(popped.historyState?.highlightId, 'stu_poojitha_008');
  assert.deepEqual(popped.historyState?.openGroups, openGroups);
  assert.equal(controller.getPushDepth(), 0);
});

test('Prev/Next between students uses replaceState so a single Back returns directly to origin list', () => {
  const env = createMockEnv('#/students?course=LL.B.%20(3-Year)&page=2');
  const controller = new NavigationController(env.adapter);
  controller.initializeFromLocation();

  env.setScrollY(310);
  controller.navigate('student-details', {
    studentId: 'stu_1',
    rowId: 'stu_1',
    peerStudentIds: ['stu_1', 'stu_2', 'stu_3'],
  });
  assert.equal(env.historyStack.length, 2);

  // Step Next to Student B using replace: true
  const stepB = controller.navigate('student-details', {
    studentId: 'stu_2',
    replace: true,
  });
  assert.equal(env.historyStack.length, 2);
  assert.equal(stepB.route.studentId, 'stu_2');
  assert.equal(stepB.historyState.fromRouteKey, 'students');
  assert.equal(
    stepB.historyState.fromHash,
    '#/students?course=LL.B.+%283-Year%29&page=2',
  );
  assert.deepEqual(stepB.historyState.peerStudentIds, ['stu_1', 'stu_2', 'stu_3']);

  // One Back returns directly to #/students?course=...&page=2
  const backRes = controller.goBack('students');
  assert.equal(backRes.usedHistoryBack, true);
  const popped = controller.handlePopState();
  assert.equal(popped.route.routeKey, 'students');
  assert.equal(popped.route.query.course, 'LL.B. (3-Year)');
  assert.equal(popped.route.query.page, '2');
  assert.equal(popped.historyState?.highlightId, 'stu_1');
});

test('Direct F5 reload preserves #/students/:id and #/exams/candidates?... routes accurately', () => {
  const env = createMockEnv('#/exams/candidates?notif=n1&tab=supp&status=NOT_PAID');
  const controller = new NavigationController(env.adapter);
  const initCand = controller.initializeFromLocation();
  assert.equal(initCand.route.routeKey, 'exams/candidates');
  assert.equal(initCand.route.query.notif, 'n1');
  assert.equal(initCand.route.query.tab, 'supp');
  assert.equal(initCand.route.query.status, 'NOT_PAID');

  const envStudent = createMockEnv('#/students/stu_99?tab=results&sem=3');
  const ctrl2 = new NavigationController(envStudent.adapter);
  const initStu = ctrl2.initializeFromLocation();
  assert.equal(initStu.route.routeKey, 'student-details');
  assert.equal(initStu.route.studentId, 'stu_99');
  assert.equal(initStu.route.query.tab, 'results');
  assert.equal(initStu.route.query.sem, '3');
  assert.equal(initStu.historyState.fromRouteKey, 'students');
  assert.equal(initStu.historyState.fromHash, '#/students');
});

test('Bare route restores saved sessionStorage filters and clearRouteFiltersFromSession clears them', () => {
  const env = createMockEnv('#/students?course=B.A.%20LL.B.%20(5-Year)&status=Arrears&page=3');
  const controller = new NavigationController(env.adapter);
  controller.initializeFromLocation();

  saveOpenGroupsToSession('exams/candidates', 'notif_1', ['prog:BALLB'], env.adapter);
  assert.deepEqual(
    loadOpenGroupsFromSession('exams/candidates', 'notif_1', env.adapter),
    ['prog:BALLB'],
  );

  // Navigate to Dashboard, then open bare #/students -> restores session filters
  controller.navigate('dashboard');
  const backToStudents = controller.navigate('students');
  assert.equal(backToStudents.route.query.course, 'B.A. LL.B. (5-Year)');
  assert.equal(backToStudents.route.query.status, 'Arrears');
  assert.equal(backToStudents.route.query.page, '3');

  // Clear session filters & verify empty
  clearRouteFiltersFromSession('students', env.adapter);
  assert.deepEqual(loadRouteFiltersFromSession('students', env.adapter), {});

  const bareAgain = controller.navigate('students');
  assert.deepEqual(bareAgain.route.query, {});
});

test('Smart goBack() on pasted #/students/:id (pushDepth === 0) falls back to #/students with saved sessionStorage filters', () => {
  const env = createMockEnv('#/students?status=Final&q=24902');
  const ctrlFirstTab = new NavigationController(env.adapter);
  ctrlFirstTab.initializeFromLocation();

  // Simulate opening a fresh pasted #/students/stu_555 tab sharing the same sessionStorage
  const freshEnv = createMockEnv('#/students/stu_555');
  for (const [k, v] of env.sessionMap.entries()) {
    freshEnv.sessionMap.set(k, v);
  }
  const ctrlFreshTab = new NavigationController(freshEnv.adapter);
  ctrlFreshTab.initializeFromLocation();
  assert.equal(ctrlFreshTab.getPushDepth(), 0);

  const fallback = ctrlFreshTab.goBack('students');
  assert.equal(fallback.usedHistoryBack, false);
  assert.equal(fallback.route?.routeKey, 'students');
  assert.equal(fallback.route?.query.status, 'Final');
  assert.equal(fallback.route?.query.q, '24902');
});

test('Malformed query parameters, out-of-range ints, invalid enums, and blocked PII keys are safely stripped', () => {
  const dirtyHash = buildHashUrl('students', {
    query: {
      course: 'LL.B. (3-Year)',
      name: 'Should Be Stripped',
      mobile: '9876543210',
      aadhaar: '123456789012',
      token: 'secret-jwt',
      fullName: 'Another PII Key',
      page: '999999',
    },
  });
  assert.equal(dirtyHash.includes('name='), false);
  assert.equal(dirtyHash.includes('mobile='), false);
  assert.equal(dirtyHash.includes('aadhaar='), false);
  assert.equal(dirtyHash.includes('token='), false);
  assert.equal(dirtyHash.includes('fullName='), false);

  const parsedDirty = parseHashUrl(
    '#/students?name=Leak&aadhaar=1234&token=abc&status=BogusStatus&page=-4&sort=hacked',
  );
  assert.equal(parsedDirty.routeKey, 'students');
  assert.equal(parsedDirty.query.name, undefined);
  assert.equal(parsedDirty.query.aadhaar, undefined);
  assert.equal(parsedDirty.query.token, undefined);

  assert.equal(parsePositiveIntParam(parsedDirty.query.page, 1), 1);
  assert.equal(parsePositiveIntParam('999999', 1, 1, 10000), 1);
  assert.equal(parsePositiveIntParam('3', 1), 3);

  assert.equal(
    parseEnumParam(parsedDirty.query.status, ['ALL', 'Provisional', 'Final'] as const, 'ALL'),
    'ALL',
  );
  assert.equal(
    parseEnumParam('Provisional', ['ALL', 'Provisional', 'Final'] as const, 'ALL'),
    'Provisional',
  );

  // Corrupted sp param ignores bad segments and page <= 1
  const parsedSp = parseSemPagesParam('badtoken|sem:LLB:2024:3=1|sem:LLB:2024:5=3|__proto__=2');
  assert.deepEqual(parsedSp, { 'sem:LLB:2024:5': 3 });
});
