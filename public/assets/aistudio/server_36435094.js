const express = require('express');
const multer = require('multer');
const XLSX = require('xlsx');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const aknu = require('./aknu');   // fetches results from the AKNU website

// ---- Settings (change here or via environment variables) ----
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.ADMIN_PASSWORD || 'rgil@123';   // CHANGE THIS
const PASS_PERCENT = 40;          // AKNU: minimum 40% to pass a paper
const SEPARATE_MINIMUMS = false;  // true = also require 40% in external AND internal separately
const DATA_FILE = path.join(__dirname, 'data', 'db.json');

// ---- AKNU 2024-25 revised regulations: course structure ----
// ext/int = maximum external (semester-end) and internal marks; credits per paper.
const T = n => ({ name: n, ext: 75, int: 25, credits: 6 });
const SEMINAR = { name: 'Seminar & Clinical Legal Education', ext: 0, int: 100, credits: 2 };
const PT1 = { name: 'Practical Training-I (Drafting, Pleading and Conveyancing)', ext: 0, int: 100, credits: 3 };
const PT2 = { name: 'Practical Training-II (Professional Ethics and Professional Accounting System)', ext: 50, int: 50, credits: 3 };
const PT3 = { name: 'Practical Training-III (Alternate Dispute Resolution)', ext: 50, int: 50, credits: 3 };
const PT4 = { name: 'Practical Training-IV (Moot Court Exercise and Internship)', ext: 0, int: 100, credits: 3 };
const LAST = [PT1, PT2, PT3, PT4, T('Penology and Victimology /or/ Women and Criminal Law (Optional)')];
const S3 = [T('Property Laws including Transfer of Property Act and Easements Act'), T('Labour and Industrial Law-I'), T('Company Law'), T('Administrative Law'), T('Interpretation of Statutes and Principles of Legislation'), SEMINAR];
const S4 = [T('Labour and Industrial Law-II'), T('Public International Law'), T('Principles of Taxation Law'), T('Intellectual Property Rights Litigation'), T('Land Laws /or/ Investment Law (Optional)'), SEMINAR];
const S5 = [T('Civil Procedure Code and Limitation Act'), T('Law of Crimes-II (Bharatiya Nagarika Suraksha Sanhita, Juvenile Justice Act and Probation of Offenders Act)'), T('Law of Evidence (Bharatiya Sakshya Adhiniyam)'), T('Banking Law /or/ Insurance Law (Optional)'), T('Media Law including Right to Information /or/ International Human Rights (Optional)'), SEMINAR];

const CATALOG = {
  LLB: {
    label: 'LL.B. (3 Years, 6 semesters)', programme: 'LL.B.',
    classes: [[7, 'Distinction'], [6, 'First Class'], [5, 'Second Class'], [4, 'Pass']],
    sems: [
      [T('Law of Contracts-I (General Principles of Contract, Secs. 1 to 75, including Specific Relief Act)'), T('Constitutional Law-I'), T('Law of Torts including M.V. Act and Consumer Law'), T('Law of Crimes-I (Bharatiya Nyaya Sanhita)'), T('Family Law-I (Family Relations)'), SEMINAR],
      [T('Law of Contracts-II (Special Contracts)'), T('Constitutional Law-II'), T('Environmental Law'), T('Jurisprudence'), T('Family Law-II (Succession Law)'), SEMINAR],
      S3, S4, S5, LAST
    ]
  },
  BALLB: {
    label: 'B.A. LL.B. (5 Years, 10 semesters)', programme: 'B.A. LL.B.',
    classes: [[8, 'Distinction'], [6.5, 'First Class'], [5.5, 'Second Class'], [5, 'Pass']],
    sems: [
      [T('General English-I'), T('Political Science-I (Principles of Political Science Theory and Organization)'), T('Economics-I (General Principles of Economics)'), T('Law of Contracts (General Principles of Contract, Secs. 1 to 75, including Specific Relief Act)'), SEMINAR],
      [T('General English-II'), T('Political Science-II (Foundations of Political Obligations)'), T('Sociology-I (General Principles of Sociology)'), T('Law of Contracts-II (Special Contracts)'), SEMINAR],
      [T('Political Science-III (Indian Political Thought)'), T('Economics-II (Indian Economic Policy)'), T('Law of Torts including M.V. Act and Consumer Law'), T('Constitutional Law-I'), SEMINAR],
      [T('Political Science-IV (Principles of Public Administration)'), T('Sociology-II (Sociology Theories)'), T('Constitutional Law-II'), T('Law of Crimes-I (Bharatiya Nyaya Sanhita)'), SEMINAR],
      [T('Political Science-V (International Relations and Organization)'), T('Economics-III (Money, Banking and Fiscal Policy)'), T('Family Law-I (Family Relations)'), T('Environmental Law'), T('History of Courts, Legislatures and Legal Profession in India'), SEMINAR],
      [T('Political Science-VI (Local Self Government)'), T('Sociology-III (Rural, Urban and Tribal Sociology of India)'), T('Family Law-II (Succession)'), T('Jurisprudence'), { name: 'Local Legal Language (Introduction of Law in Telugu)', ext: 0, int: 100, credits: 6 }, SEMINAR],
      S3, S4, S5, LAST
    ]
  }
};
const GRADES = [[91, 'O', 10], [81, 'A', 9], [71, 'B', 8], [61, 'C', 7], [51, 'D', 6], [40, 'E', 5]]; // F = below 40
// Batches before 2024 (CBCS scale, as AKNU publishes it): O, A+, A, B+, B, C, P pass; F fail
const GRADES_OLD = [['O', 10], ['A+', 9], ['A', 8], ['B+', 7], ['B', 6], ['C', 5], ['P', 4]];
const gradeTable = scale => scale === 'old' ? GRADES_OLD.map(g => [g[0], g[1]]) : GRADES.map(g => [g[1], g[2]]);   // [letter, point]
const RULES = [
  'Theory papers: 75 external (semester-end) + 25 internal (two tests 15, assignment 5, attendance 5). Practical papers are marked as shown.',
  'Pass mark is 40% of the paper. Below 40 is grade F. Absent (ABS) counts as fail.',
  'Credits: 6 per theory paper, 2 for Seminar & Clinical Legal Education, 3 for each Practical Training paper.',
  'SGPA = sum of (credits x grade point) / sum of credits for the semester. CGPA is the same over all semesters, and CGPA x 10 is the overall percentage.',
  'CGPA is calculated from the 2nd semester onwards. A student with any failed or absent paper has no overall grade or class.'
];

// ---- Storage: one JSON file kept in memory, saved in the background (batched, atomic) ----
let db = { students: {}, results: {}, aknu: {} };   // aknu = when each student was last fetched from the AKNU website
fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
if (fs.existsSync(DATA_FILE)) {
  db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  db.aknu = db.aknu || {};
  // One automatic backup per day (kept for 14 days) before anything is touched.
  try {
    const dir = path.dirname(DATA_FILE), today = new Date().toISOString().slice(0, 10);
    const mine = fs.readdirSync(dir).filter(f => /^db-backup-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
    if (!mine.includes(`db-backup-${today}.json`)) fs.copyFileSync(DATA_FILE, path.join(dir, `db-backup-${today}.json`));
    mine.slice(0, Math.max(0, mine.length - 13)).forEach(f => fs.unlinkSync(path.join(dir, f)));
  } catch (e) { console.error('Backup skipped:', e.message); }
}

let cache = null;        // derived data (rows, metrics, issues), rebuilt lazily after every change
let dirty = false, saveTimer = null, saving = Promise.resolve();
function schedule() { dirty = true; if (!saveTimer) saveTimer = setTimeout(flush, 300); }
function save() {
  cleanAll();            // merge spelling variants before anything is written
  cache = null;
  schedule();
}
function flush() {
  saveTimer = null;
  if (!dirty) return saving;
  dirty = false;
  saving = saving
    .then(() => fs.promises.writeFile(DATA_FILE + '.tmp', JSON.stringify(db)))
    .then(() => fs.promises.rename(DATA_FILE + '.tmp', DATA_FILE))
    .catch(e => { dirty = true; console.error('Save failed:', e); });
  return saving;
}
function flushSync() {
  if (!dirty) return;
  dirty = false;
  fs.writeFileSync(DATA_FILE + '.tmp', JSON.stringify(db));
  fs.renameSync(DATA_FILE + '.tmp', DATA_FILE);
}
process.on('exit', flushSync);
['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => process.exit(0)));

const ok = (res, data) => res.json({ success: true, data });
const fail = (res, msg, code = 400) => res.status(code).json({ success: false, error: msg });

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---- Auth: single shared password, in-memory tokens ----
const tokens = new Set();
app.post('/api/login', (req, res) => {
  const a = Buffer.from(String(req.body.password || ''));
  const b = Buffer.from(PASSWORD);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(res, 'Wrong password', 401);
  const t = crypto.randomBytes(24).toString('hex');
  tokens.add(t);
  ok(res, { token: t });
});
app.use('/api', (req, res, next) => {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  if (tokens.has(t)) return next();
  fail(res, 'Login required', 401);
});

// ---- Helpers ----
const norm = h => String(h).toLowerCase().replace(/[^a-z0-9]/g, '');
const str = v => (v === undefined || v === null ? '' : String(v).trim());
const up = v => str(v).toUpperCase();
const num = v => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return isNaN(n) ? null : n;
};
const maskAadhaar = v => { const d = str(v).replace(/\D/g, ''); return d.length >= 4 ? 'XXXX XXXX ' + d.slice(-4) : (d ? 'XXXX' : ''); };
const sum = (arr, f) => arr.reduce((t, x) => t + f(x), 0);

// AKNU registration no.: YY + college(3) + course(2) + serial(5). Course 97 = LL.B, 96 = B.A. LL.B.
function decodeReg(regNo) {
  const m = /^(\d{2})(\d{3})(\d{2})(\d{5})$/.exec(regNo);
  if (!m) return {};
  return { batch: '20' + m[1], course: m[3] === '97' ? 'LLB' : m[3] === '96' ? 'BALLB' : null };
}

function courseOf(regNo) {
  const s = db.students[regNo];
  const p = str(s && s.programme).toUpperCase().replace(/[^A-Z]/g, '');
  if (p.includes('BALLB')) return 'BALLB';
  if (p.includes('LLB')) return 'LLB';
  return decodeReg(regNo).course || null;
}

const STOP = new Set(['principles', 'including', 'general']);
const tokens_ = s => (String(s).toLowerCase().match(/[a-z]{5,}/g) || []).filter(w => !STOP.has(w));

// Finds the catalog paper for a result row: by paper number, then by subject name.
function findPaper(course, sem, name, paperNo) {
  const c = CATALOG[course];
  const list = c && c.sems[sem - 1];
  if (!list) return null;
  const n = parseInt(paperNo, 10);
  if (n >= 1 && n <= list.length) return { ...list[n - 1], no: n };
  const q = norm(name || '');
  if (q.length < 4) return null;
  let i = list.findIndex(p => norm(p.name) === q);
  if (i < 0) i = list.findIndex(p => { const k = norm(p.name); return k.includes(q) || q.includes(k); });
  if (i < 0) {
    const qt = tokens_(name);
    let best = 0, tie = false;
    list.forEach((p, idx) => {
      const pt = tokens_(p.name);
      const score = qt.filter(w => pt.includes(w)).length;
      if (score > best) { best = score; i = idx; tie = false; } else if (score === best && score > 0) tie = true;
    });
    if (best === 0 || tie) i = -1;
  }
  return i < 0 ? null : { ...list[i], no: i + 1 };
}

function passes(marks, max, internal, external, paper) {
  if (marks === null || marks < (PASS_PERCENT / 100) * max) return false;
  if (SEPARATE_MINIMUMS && paper && paper.ext > 0 && external !== null && internal !== null)
    return external >= (PASS_PERCENT / 100) * paper.ext && internal >= (PASS_PERCENT / 100) * paper.int;
  return true;
}

// ---- How and when each paper was cleared (Regular / Supplementary / Revaluation + exam month and year) ----
const SHORT_MODE = { Regular: 'Reg', Supplementary: 'Supp', Revaluation: 'RV' };
const historyText = r => (r.attempts || []).map(a => `${a.grade} (${SHORT_MODE[a.mode] || a.mode}${a.exam ? ' ' + a.exam : ''})`).join(' \u2192 ');
// The first attempt that reached a passing grade
function clearedOf(r) {
  const letters = gradeTable(r.gradeScale).map(g => g[0]);
  return (r.attempts || []).find(a => letters.includes(a.grade)) || null;
}
const clearedText = e => e.clearedMode ? e.clearedMode + (e.clearedExam ? ', ' + e.clearedExam : '') : '';

function enrich(r, course) {
  const e = enrichBase(r, course);
  const c = e.status === 'P' ? clearedOf(r) : null;
  e.mode = r.mode || '';                                   // how the latest attempt was taken
  e.clearedMode = c ? c.mode : '';                         // Regular / Supplementary / Revaluation
  e.clearedExam = c ? c.exam : (e.status === 'P' && r.source === 'aknu' ? r.session || '' : '');   // e.g. "Jun 2025"
  e.history = historyText(r);
  return e;
}

// Adds credits, max marks, status, grade and grade point to a stored result row.
function enrichBase(r, course) {
  const p = findPaper(course, r.semester, r.subjectName, r.paperNo);
  const credits = r.credits ?? (p ? p.credits : 6);
  const maxMarks = r.maxMarks ?? (p ? p.ext + p.int : 100);
  const marks = r.marks ?? null;
  if (r.gradeGiven) {   // result known only as a letter grade (fetched from AKNU): no marks to work from
    const g = gradeTable(r.gradeScale).find(x => x[0] === r.gradeGiven);
    const status = g ? 'P' : r.gradeGiven === 'AB' ? 'AB' : 'F';
    return { ...r, subjectName: r.subjectName || (p && p.name) || r.subjectCode, paperTitle: p ? p.name : (r.subjectName || r.subjectCode), credits, maxMarks, status, grade: r.gradeGiven, gradePoint: g ? g[1] : 0, paperNo: p ? p.no : (r.paperNo || null) };
  }
  let status = r.statusGiven ?? r.status ?? '';
  if (status !== 'AB' && marks === null) status = 'AB';
  if (!status) status = passes(marks, maxMarks, r.internal ?? null, r.external ?? null, p) ? 'P' : 'F';
  let grade = status === 'AB' ? 'AB' : 'F', gradePoint = 0;
  if (status === 'P') {
    const pct = maxMarks ? (marks / maxMarks) * 100 : 0;
    const g = GRADES.find(x => pct >= x[0]) || GRADES[GRADES.length - 1]; // a pass below 40 (grace) lands on E
    grade = g[1]; gradePoint = g[2];
  }
  return { ...r, subjectName: r.subjectName || (p && p.name) || r.subjectCode, paperTitle: p ? p.name : (r.subjectName || r.subjectCode), credits, maxMarks, status, grade, gradePoint, paperNo: p ? p.no : (r.paperNo || null) };
}

// SGPA per semester and the overall result for one student.
function summarize(course, results) {
  const bySem = {};
  results.forEach(r => (bySem[r.semester] = bySem[r.semester] || []).push(r));
  const semesters = Object.keys(bySem).map(Number).sort((a, b) => a - b).map(sem => {
    const list = bySem[sem];
    const credits = sum(list, r => r.credits);
    const points = sum(list, r => r.credits * r.gradePoint);
    return {
      semester: sem, papers: list.length, credits, points,
      sgpa: credits ? points / credits : null,
      failed: list.filter(r => r.status !== 'P').length,
      marks: sum(list, r => r.marks || 0), max: sum(list, r => r.maxMarks), gradeOnly: list.filter(r => r.gradeGiven).length
    };
  });
  const cat = CATALOG[course];
  const failed = sum(semesters, s => s.failed);
  const complete = !!cat && cat.sems.every((list, i) => { const s = semesters.find(x => x.semester === i + 1); return s && s.papers >= list.length; });
  const overall = { semesters: semesters.length, expected: cat ? cat.sems.length : null, failed, complete, cgpa: null, percentage: null, classification: null, state: '' };
  if (!results.length) return { semesters, overall };
  if (failed) overall.state = 'Fail';                      // no overall grade for the fail category
  else if (semesters.length < 2) overall.state = 'Awaiting'; // CGPA starts from the 2nd semester
  else {
    const credits = sum(semesters, s => s.credits);
    overall.cgpa = sum(semesters, s => s.points) / credits;
    overall.percentage = overall.cgpa * 10;
    overall.state = complete ? 'Final' : 'Provisional';
    if (complete && cat) {
      const rounded = Math.floor(overall.cgpa * 10 + 0.5 + 1e-9) / 10; // 4.96 -> 5.0, 5.45 -> 5.5
      const cls = cat.classes.find(c => rounded >= c[0]);
      overall.classification = cls ? cls[1] : null;
    }
  }
  return { semesters, overall };
}

function groupResults() {
  const by = {};
  Object.values(db.results).forEach(r => (by[r.regNo] = by[r.regNo] || []).push(r));
  return by;
}
const sortResults = list => list.sort((a, b) => a.semester - b.semester || (a.paperNo || 99) - (b.paperNo || 99) || String(a.subjectCode).localeCompare(b.subjectCode));

// ---- Value helpers ----
const normGender = v => { const t = str(v); if (!t) return ''; if (/^m/i.test(t)) return 'Male'; if (/^f/i.test(t)) return 'Female'; return /^(o|t)/i.test(t) ? 'Other' : t; };
const normYesNo = v => { const t = str(v); if (!t) return ''; if (/^(y|true|1|eligible)/i.test(t)) return 'Yes'; if (/^(n|false|0|not)/i.test(t)) return 'No'; return t; };
const fv = (s, f) => f === 'gender' ? normGender(s[f]) : f === 'scholarship' ? normYesNo(s[f]) : str(s[f]);

// Accepts DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY or YYYY-MM-DD. Returns a UTC Date or null.
function parseDob(v) {
  const t = str(v);
  let m = /^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4})$/.exec(t), d, mo, y;
  if (m) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(t))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? dt : null;
}
const fmtDob = d => `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
function ageOf(dob) {
  const now = new Date();
  let a = now.getUTCFullYear() - dob.getUTCFullYear();
  if (now.getUTCMonth() < dob.getUTCMonth() || (now.getUTCMonth() === dob.getUTCMonth() && now.getUTCDate() < dob.getUTCDate())) a--;
  return a;
}
function cleanPhone(v) {
  let d = str(v).replace(/\D/g, '');
  if (d.length === 12 && d.startsWith('91')) d = d.slice(2);
  else if (d.length === 11 && d.startsWith('0')) d = d.slice(1);
  return d.length >= 10 && d.length <= 12 ? d : str(v);
}

// ---- Automatic tidy-up: spelling variants of the same value become one ----
const compact = v => String(v === undefined || v === null ? '' : v).toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m) return n; if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
// Each entry: [official name, ...other ways people write it]
const DISTRICTS = [
  ['Srikakulam'], ['Parvathipuram Manyam', 'Parvathipuram', 'Manyam'], ['Vizianagaram', 'Vijayanagaram'],
  ['Visakhapatnam', 'Vishakhapatnam', 'Visakapatnam', 'Vishakapatnam', 'Vizag'],
  ['Alluri Sitharama Raju', 'Alluri Sitarama Raju', 'Alluri Seetharama Raju', 'Alluri Sita Rama Raju', 'ASR', 'Alluri'],
  ['Anakapalli', 'Anakapalle'], ['Kakinada'], ['East Godavari', 'E Godavari'],
  ['Dr. B.R. Ambedkar Konaseema', 'Ambedkar Konaseema', 'Dr Ambedkar Konaseema', 'BR Ambedkar Konaseema', 'Konaseema'],
  ['West Godavari', 'W Godavari'], ['Eluru'], ['NTR'], ['Krishna'], ['Palnadu', 'Palanadu'], ['Guntur'], ['Bapatla'], ['Prakasam'],
  ['Sri Potti Sriramulu Nellore', 'SPSR Nellore', 'Nellore'], ['Kurnool'], ['Nandyal'], ['Anantapur', 'Anantapuramu', 'Ananthapur', 'Ananthapuramu', 'Anantapuram'],
  ['Sri Sathya Sai', 'Sri Satya Sai', 'Sathya Sai'], ['YSR Kadapa', 'Y.S.R. Kadapa', 'Kadapa', 'Cuddapah', 'YSR'],
  ['Annamayya', 'Annamaiah'], ['Chittoor'], ['Tirupati']
];
const STATES = [
  ['Andhra Pradesh', 'AP', 'Andhra'], ['Telangana', 'TS', 'TG', 'Telengana'], ['Tamil Nadu', 'TN', 'Tamilnadu'], ['Karnataka', 'Karnatak'],
  ['Kerala'], ['Odisha', 'Orissa'], ['Maharashtra'], ['Madhya Pradesh', 'MP'], ['Uttar Pradesh', 'UP'], ['West Bengal'], ['Delhi', 'New Delhi']
];
const CASTE_CODES = [['OC'], ['SC'], ['ST'], ['EWS'], ['BC'], ['BC-A'], ['BC-B'], ['BC-C'], ['BC-D'], ['BC-E'], ['Minority']];
const ADM_CATEGORIES = [['Convener', 'Category A', 'Cat A', 'Cat-A', 'A Category', 'Conveners'], ['Cat-B', 'Category B', 'Cat B', 'B Category'], ['Spot', 'Spot Admission', 'Spot Quota']];
const knownMap = list => { const m = new Map(); list.forEach(e => e.forEach(a => m.set(compact(a), e[0]))); return m; };
const NOISE = new Set(['district', 'dist', 'distt', 'dt', 'zilla', 'ap', 'andhra', 'pradesh']);
const districtKey = v => (String(v).toLowerCase().replace(/&/g, 'and').match(/[a-z0-9]+/g) || []).filter(t => !NOISE.has(t)).join('');
const KNOWN = {
  district: { map: knownMap(DISTRICTS), key: districtKey, fuzzy: true },
  state: { map: knownMap(STATES), key: compact },
  caste: { map: knownMap(CASTE_CODES), key: compact },
  admissionCategory: { map: knownMap(ADM_CATEGORIES), key: compact }
};
function bloodCanon(raw) {
  const t = str(raw).toLowerCase().replace(/\s+/g, '');
  const m = /^(ab|a|b|o)(\+|-|positive|negative|pos|neg|\+ve|-ve|ve)?$/.exec(t);
  if (!m) return null;
  const s = m[2] || '';
  return m[1].toUpperCase() + (/^(\+|pos)/.test(s) ? '+' : /^(-|neg)/.test(s) ? '-' : '');
}
function known(field, raw) {
  if (field === 'bloodGroup') return bloodCanon(raw);
  const k = KNOWN[field]; if (!k) return null;
  const key = k.key(raw); if (!key) return null;
  if (k.map.has(key)) return k.map.get(key);
  if (k.fuzzy && key.length >= 8) {
    const lim = key.length >= 14 ? 2 : 1;
    let best = lim + 1, name = null, tie = false;
    for (const [kk, nm] of k.map) {
      if (Math.abs(kk.length - key.length) > lim) continue;
      const d = lev(key, kk);
      if (d < best) { best = d; name = nm; tie = false; } else if (d === best && nm !== name) tie = true;
    }
    if (best <= lim && !tie) return name;
  }
  return null;
}
function tidy(v) {
  let t = str(v).replace(/\s+/g, ' ').replace(/^[\s.,;:\-]+|[\s.,;]+$/g, '');
  if (/^(n\/?a|nil|none|null|not applicable)$/i.test(t)) return '';
  if (t.length > 3 && (t === t.toUpperCase() || t === t.toLowerCase())) t = t.toLowerCase().replace(/(^|[\s(\/-])([a-z])/g, (m, p, c) => p + c.toUpperCase());
  return t;
}
const GROUPED = ['district', 'mandal', 'village', 'state', 'caste', 'subCaste', 'admissionCategory', 'bloodGroup'];

// Rewrites stored values into one standard spelling. Returns how many values changed.
const canonBest = {};   // field -> Map(compact key -> chosen spelling), remembered from the latest full tidy-up
function canonOf(f, raw, best, kn) {
  const k0 = raw ? kn(f, raw) : null;
  if (k0) return k0;
  const t = tidy(raw), k = compact(t);
  return k ? best.get(k) || t : '';
}
function basics(s, set) {
  if ('name' in s) set(s, 'name', str(s.name).replace(/\s+/g, ' '));
  if (s.gender) set(s, 'gender', normGender(s.gender));
  if (s.scholarship) set(s, 'scholarship', normYesNo(s.scholarship));
  if (s.programme) set(s, 'programme', normProgramme(s.programme, s.regNo));
  ['phone', 'altPhone'].forEach(f => { if (s[f]) set(s, f, cleanPhone(s[f])); });
  if (s.dob) { const d = parseDob(s.dob); if (d) set(s, 'dob', fmtDob(d)); }
  if (s.aadhaar) { const dg = String(s.aadhaar).replace(/\D/g, ''); if (dg) set(s, 'aadhaar', dg); }
  if (s.email) set(s, 'email', str(s.email).toLowerCase());
}
function setter(counter) {
  return (s, f, v) => {
    if (v === '' || v === undefined || v === null) { if (f in s) { delete s[f]; counter.n++; } }
    else if (s[f] !== v) { s[f] = v; counter.n++; }
  };
}
function cleanAll() {
  const counter = { n: 0 }, set = setter(counter);
  const students = Object.values(db.students), memo = new Map();
  const kn = (f, raw) => { const key = f + '\u0001' + raw; if (!memo.has(key)) memo.set(key, known(f, raw)); return memo.get(key); };
  GROUPED.forEach(f => {
    const counts = new Map();                         // compact key -> Map(tidy spelling -> students)
    students.forEach(s => {
      const raw = str(s[f]); if (!raw || kn(f, raw)) return;
      const t = tidy(raw), k = compact(t); if (!k) return;
      const g = counts.get(k) || new Map(); g.set(t, (g.get(t) || 0) + 1); counts.set(k, g);
    });
    const best = new Map();                           // the most common spelling wins
    counts.forEach((g, k) => best.set(k, [...g.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0]));
    canonBest[f] = best;
    students.forEach(s => { if (f in s) set(s, f, canonOf(f, str(s[f]), best, kn)); });
  });
  students.forEach(s => basics(s, set));
  return counter.n;
}
// Tidy one record after a small edit, using the spellings already in use.
function cleanOne(s) {
  const counter = { n: 0 }, set = setter(counter);
  GROUPED.forEach(f => {
    if (!(f in s)) return;
    const best = canonBest[f] || (canonBest[f] = new Map()), raw = str(s[f]);
    const v = canonOf(f, raw, best, known);
    if (v && !(raw && known(f, raw))) { const k = compact(v); if (!best.has(k)) best.set(k, v); }
    set(s, f, v);
  });
  basics(s, set);
  return counter.n;
}
// Fields whose change can alter results, duplicates or course: these need a full rebuild of the cached lists.
const HEAVY_FIELDS = ['name', 'dob', 'aadhaar', 'programme', 'batch', 'regNo'];
function saveStudent(regNo, fields) {
  cleanOne(db.students[regNo]);
  schedule();
  if (cache && !fields.some(f => HEAVY_FIELDS.includes(f))) patchRow(regNo); else cache = null;
}
function patchRow(regNo) {
  const c = cache, i = c.rowIndex.get(regNo), s = db.students[regNo];
  if (i === undefined || !s) { cache = null; return; }
  const old = c.rows[i], iss = issuesOf(s, c.aad, c.per);
  old.issues.forEach(k => { c.issues.counts[k]--; });
  iss.forEach(k => { c.issues.counts[k] = (c.issues.counts[k] || 0) + 1; });
  c.issues.students += (iss.length ? 1 : 0) - (old.issues.length ? 1 : 0);
  c.issuesBy[regNo] = iss;
  c.rows[i] = rowOf(s, c.metrics[regNo] || {}, iss);
}

// ---- Data problems worth fixing ----
const ISSUE_LABELS = {
  dob_missing: 'No date of birth', dob_invalid: 'Date of birth unreadable', gender_missing: 'No gender', caste_missing: 'No caste',
  district_missing: 'No district', phone_missing: 'No mobile number', phone_invalid: 'Mobile not 10 digits', father_missing: "No father's name",
  email_invalid: 'Email looks wrong', aadhaar_invalid: 'Aadhaar not 12 digits', aadhaar_duplicate: 'Aadhaar used twice', duplicate_person: 'Possible duplicate'
};
function issuesOf(s, aad, per) {
  const out = [];
  if (!str(s.dob)) out.push('dob_missing'); else if (!parseDob(s.dob)) out.push('dob_invalid');
  if (!str(s.gender)) out.push('gender_missing');
  if (!str(s.caste)) out.push('caste_missing');
  if (!str(s.district)) out.push('district_missing');
  if (!str(s.phone)) out.push('phone_missing'); else if (!/^\d{10}$/.test(str(s.phone))) out.push('phone_invalid');
  if (!str(s.fatherName)) out.push('father_missing');
  if (str(s.email) && !/^\S+@\S+\.\S+$/.test(str(s.email))) out.push('email_invalid');
  const a = str(s.aadhaar);
  if (a && !/^\d{12}$/.test(a)) out.push('aadhaar_invalid');
  if (a && aad.get(a) > 1) out.push('aadhaar_duplicate');
  if (compact(s.name) && s.dob && per.get(compact(s.name) + '|' + str(s.dob)) > 1) out.push('duplicate_person');
  return out;
}

// ---- Derived data: results, metrics, list rows. Built once, reused until something changes ----
function build() {
  if (cache) return cache;
  const by = groupResults();
  const metrics = {}, enriched = [], enByReg = {};
  for (const regNo of Object.keys(by)) {
    const course = courseOf(regNo);
    const en = sortResults(by[regNo].map(r => ({ ...enrich(r, course), course })));
    en.forEach(e => enriched.push(e));
    enByReg[regNo] = en;
    metrics[regNo] = { ...summarize(course, en).overall, resultCount: en.length };
  }
  const students = Object.values(db.students);
  const aad = new Map(), per = new Map();
  students.forEach(s => {
    const a = str(s.aadhaar); if (a) aad.set(a, (aad.get(a) || 0) + 1);
    if (compact(s.name) && s.dob) { const k = compact(s.name) + '|' + str(s.dob); per.set(k, (per.get(k) || 0) + 1); }
  });
  const issueCounts = {}, issuesBy = {};
  let issueStudents = 0;
  const rows = students.map(s => {
    const iss = issuesOf(s, aad, per);
    issuesBy[s.regNo] = iss;
    if (iss.length) issueStudents++;
    iss.forEach(c => { issueCounts[c] = (issueCounts[c] || 0) + 1; });
    return rowOf(s, metrics[s.regNo] || {}, iss);
  });
  const resultRows = enriched.map(r => {
    const s = db.students[r.regNo] || {};
    return {
      regNo: r.regNo, name: str(s.name) || '(no student record)',
      programme: str(s.programme) || (CATALOG[r.course] ? CATALOG[r.course].programme : ''),
      batch: str(s.batch) || decodeReg(r.regNo).batch || '',
      semester: r.semester, paperNo: r.paperNo, subject: r.paperTitle, subjectCode: r.subjectCode,
      internal: r.internal ?? null, external: r.external ?? null, marks: r.marks ?? null, maxMarks: r.maxMarks,
      credits: r.credits, grade: r.grade, gradePoint: r.gradePoint, status: r.status, session: r.session || '',
      mode: r.mode, clearedMode: r.clearedMode, clearedExam: r.clearedExam, clearedIn: clearedText(r), history: r.history
    };
  });
  const rowIndex = new Map(); rows.forEach((r, i) => rowIndex.set(r.regNo, i));
  cache = { metrics, enriched, enByReg, rows, rowIndex, aad, per, resultRows, issuesBy, issues: { counts: issueCounts, students: issueStudents } };
  return cache;
}

function rowOf(s, m, iss) {
  const dob = parseDob(s.dob);
  return {
    regNo: s.regNo, name: str(s.name), programme: str(s.programme), batch: str(s.batch),
    gender: fv(s, 'gender'), caste: str(s.caste), subCaste: str(s.subCaste), admissionCategory: str(s.admissionCategory),
    scholarship: fv(s, 'scholarship'), dob: str(s.dob), age: dob ? ageOf(dob) : null, district: str(s.district),
    phone: str(s.phone), bloodGroup: str(s.bloodGroup), lawcetRank: num(String(s.lawcetRank || '').replace(/[,\s]/g, '')),
    fatherName: str(s.fatherName), resultCount: m.resultCount || 0, failed: m.failed || 0,
    cgpa: m.cgpa ?? null, percentage: m.percentage ?? null, state: m.state || '', classification: m.classification || null,
    issues: iss,
    _dob: dob, _s: s,
    _hay: [s.regNo, s.name, s.admissionNo, s.lawcetHallTicket, s.phone, s.fatherName, s.motherName].map(v => str(v).toLowerCase()).join('\u0001')
  };
}
const pub = r => { const o = {}; for (const k of Object.keys(r)) if (k[0] !== '_') o[k] = r[k]; return o; };

function filterStudents(q) {
  const text = str(q.q).toLowerCase();
  const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
  const n = k => num(q[k]);
  const arrears = str(q.arrears), state = str(q.state);
  const from = q.dobFrom ? parseDob(q.dobFrom) : null, to = q.dobTo ? parseDob(q.dobTo) : null;
  const month = n('bornMonth');
  const missing = STUDENT_FIELDS.includes(q.missing) ? q.missing : '';
  const eqs = [['programme', 'programme'], ['batch', 'batch'], ['gender', 'gender'], ['caste', 'caste'], ['category', 'admissionCategory'],
    ['scholarship', 'scholarship'], ['district', 'district'], ['blood', 'bloodGroup']].filter(([k]) => str(q[k]) !== '');
  return build().rows.filter(r => {
    const s = r._s;
    if (text && !r._hay.includes(text)) return false;
    for (const [k, f] of eqs) if (!same(r[f], q[k])) return false;
    if (state === 'ranked') { if (r.state !== 'Final' && r.state !== 'Provisional') return false; }
    else if (state === 'None') { if (r.resultCount > 0) return false; }
    else if (state && r.state !== state) return false;
    if (n('cgpaMin') !== null && (r.cgpa === null || r.cgpa < n('cgpaMin'))) return false;
    if (n('cgpaMax') !== null && (r.cgpa === null || r.cgpa > n('cgpaMax'))) return false;
    if (arrears === 'none' && !(r.resultCount > 0 && r.failed === 0)) return false;
    if (arrears === 'has' && r.failed === 0) return false;
    if (/^\d+$/.test(arrears) && r.failed < +arrears) return false;
    if (n('ageMin') !== null && (r.age === null || r.age < n('ageMin'))) return false;
    if (n('ageMax') !== null && (r.age === null || r.age > n('ageMax'))) return false;
    if ((from || to) && !r._dob) return false;
    if (from && r._dob < from) return false;
    if (to && r._dob > to) return false;
    if (month !== null && (!r._dob || r._dob.getUTCMonth() + 1 !== month)) return false;
    if (n('rankMin') !== null && (r.lawcetRank === null || r.lawcetRank < n('rankMin'))) return false;
    if (n('rankMax') !== null && (r.lawcetRank === null || r.lawcetRank > n('rankMax'))) return false;
    if (missing && str(s[missing]) !== '') return false;
    if (q.issue === 'any' && !r.issues.length) return false;
    if (q.issue && q.issue !== 'any' && !r.issues.includes(q.issue)) return false;
    return true;
  });
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const blank = x => x === null || x === undefined || x === '';
function sortRows(rows, key, dir, keys, valueOf, tie) {
  if (!keys.includes(key)) key = keys[0];
  const sign = dir === 'desc' ? -1 : 1;
  return rows.sort((a, b) => {
    const x = valueOf(a, key), y = valueOf(b, key);
    if (blank(x)) return blank(y) ? tie(a, b) : 1;   // empty values always last
    if (blank(y)) return -1;
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
    return c * sign || tie(a, b);
  });
}
const STUDENT_SORT = ['regNo', 'name', 'programme', 'batch', 'gender', 'caste', 'dob', 'age', 'district', 'phone', 'admissionCategory', 'scholarship', 'lawcetRank', 'fatherName', 'resultCount', 'failed', 'cgpa', 'percentage', 'state'];
const sortStudents = (rows, q) => sortRows(rows, q.sort, q.dir, STUDENT_SORT, (r, k) => k === 'dob' ? (r._dob ? r._dob.getTime() : null) : r[k], (a, b) => collator.compare(a.regNo, b.regNo));

function paginate(rows, q) {
  const size = Math.min(Math.max(parseInt(q.size, 10) || 25, 1), 200);
  const pages = Math.max(Math.ceil(rows.length / size), 1);
  const page = Math.min(Math.max(parseInt(q.page, 10) || 1, 1), pages);
  return { total: rows.length, page, pages, size, slice: rows.slice((page - 1) * size, page * size) };
}

// ---- Result list helpers ----
function filterResults(q) {
  const text = str(q.q).toLowerCase(), subj = str(q.subject).toLowerCase();
  const sem = parseInt(q.semester, 10) || 0, status = up(q.status), grade = up(q.grade);
  const min = num(q.minMarks), max = num(q.maxMarks);
  const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
  return build().resultRows.filter(r => {
    if (text && !(r.regNo + ' ' + r.name).toLowerCase().includes(text)) return false;
    if (q.programme && !same(r.programme, q.programme)) return false;
    if (q.batch && !same(r.batch, q.batch)) return false;
    if (sem && r.semester !== sem) return false;
    if (subj && !(r.subject + ' ' + r.subjectCode).toLowerCase().includes(subj)) return false;
    if (status === 'NP') { if (r.status === 'P') return false; } else if (status && r.status !== status) return false;
    if (grade && r.grade !== grade) return false;
    if (q.clearedMode && r.clearedMode !== q.clearedMode) return false;   // Regular / Supplementary / Revaluation
    if (q.exam && r.clearedExam !== q.exam && r.session !== q.exam) return false;   // e.g. Jun 2025
    if (min !== null && (r.marks === null || r.marks < min)) return false;
    if (max !== null && (r.marks === null || r.marks > max)) return false;
    return true;
  });
}
const RESULT_SORT = ['regNo', 'name', 'programme', 'batch', 'semester', 'subject', 'marks', 'gradePoint', 'status'];
const sortResultRows = (rows, q) => sortRows(rows, q.sort, q.dir, RESULT_SORT, (r, k) => r[k], (a, b) => collator.compare(a.regNo, b.regNo) || a.semester - b.semester || (a.paperNo || 99) - (b.paperNo || 99));

function facet(students, getter) {
  const m = new Map();
  students.forEach(s => {
    const v = str(getter(s)); if (!v) return;
    const k = v.toLowerCase(), e = m.get(k) || { label: v, count: 0 };
    e.count++; m.set(k, e);
  });
  return [...m.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
}

// Cleans student fields coming from the add/edit form. Returns { rec, errors }.
function cleanStudent(body, regNo) {
  const rec = {}, errors = [];
  for (const f of STUDENT_FIELDS) {
    if (f === 'regNo' || !(f in body)) continue;
    let v = str(body[f]);
    if (f === 'aadhaar') { if (/x/i.test(v)) continue; v = v.replace(/\D/g, ''); if (v && v.length !== 12) errors.push('Aadhaar number must be 12 digits'); }
    if (f === 'name') v = v.replace(/\s+/g, ' ');
    if (f === 'gender') v = normGender(v);
    if (f === 'scholarship') v = normYesNo(v);
    if (f === 'programme' && v) v = normProgramme(v, regNo);
    if (f === 'dob' && v && !parseDob(v)) errors.push('Date of birth must be DD/MM/YYYY');
    rec[f] = v;
  }
  return { rec, errors };
}

// Tidy what is already stored (the daily backup above was taken first).
{ const n = cleanAll(); if (n) { console.log(`Tidied ${n} stored value(s): spelling variants merged, dates and mobile numbers standardised.`); save(); } }

// ---- Excel/CSV parsing with flexible column names ----
const ALIASES = {
  students: {
    regNo: ['regno', 'registrationno', 'registrationnumber', 'regnumber', 'reg'],
    admissionNo: ['admissionno', 'admissionnumber', 'adno'],
    name: ['name', 'studentname'],
    programme: ['programme', 'program', 'course'],
    batch: ['batch', 'year', 'academicyear', 'admissionyear'],
    gender: ['gender', 'sex'],
    phone: ['phone', 'mobile', 'phoneno', 'mobileno'],
    email: ['email', 'emailid']
  },
  results: {
    regNo: ['regno', 'registrationno', 'registrationnumber', 'regnumber', 'reg'],
    semester: ['semester', 'sem'],
    paperNo: ['paperno', 'papernumber', 'paperslno'],
    subjectCode: ['subjectcode', 'papercode', 'code'],
    subjectName: ['subjectname', 'subject', 'papername', 'paper'],
    internal: ['internal', 'internalmarks', 'int', 'sessional', 'internalsessional'],
    external: ['external', 'externalmarks', 'ext', 'semesterend', 'semesterendexam', 'theory'],
    marks: ['marks', 'marksobtained', 'obtained', 'total', 'totalobtained'],
    maxMarks: ['maxmarks', 'maximummarks', 'max', 'outof'],
    credits: ['credits', 'credit'],
    status: ['status', 'result', 'passfail'],
    session: ['session', 'examsession', 'exam', 'monthyear']
  }
};

function readSheet(buffer, type) {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const raw = XLSX.utils.sheet_to_json(ws, { defval: '' });
  const map = ALIASES[type];
  return raw.map(r => {
    const o = {};
    for (const [k, v] of Object.entries(r)) {
      const n = norm(k);
      for (const [field, list] of Object.entries(map)) {
        if (list.includes(n)) { o[field] = typeof v === 'string' ? v.trim() : v; break; }
      }
    }
    return o;
  });
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// ---- Student form columns (AP LAWCET admission form) ----
// Each rule matches a normalised header (lower case, letters and digits only) to a field.
const STUDENT_RULES = [
  ['lawcetHallTicket', /^aplawcethallticket/], ['lawcetRank', /lawcetrank/],
  ['regNo', /^(registernumber|registrationno|registrationnumber|regno|regnumber|reg)$/],
  ['name', /^(fullnameasperssc|studentname$|name$)/],
  ['admissionNo', /^admission(no|number)$/],
  ['gender', /^(gender|sex)$/], ['dob', /^dateofbirth|^dob$/],
  ['aadhaar', /^aadhaarnumber|^aadharnumber/], ['aadhaarName', /^nameasperaadha?a?r/],
  ['idMarks', /^identificationmar/], ['apaar', /^apaar/], ['bloodGroup', /^bloodgroup/],
  ['subCaste', /^subcaste/], ['caste', /^caste$/], ['photo', /photograph/],
  ['scholarship', /^eligibleforscholarship/], ['admissionCategory', /^admissioncategory/],
  ['fatherName', /^fathersname/], ['motherName', /^mothersname/],
  ['programme', /^(course|programme|program)$/], ['batch', /^(batch|academicyear|admissionyear)$/],
  ['degreeCourse', /^nameofthedegreecourse/], ['degreeBranch', /^degreebranch/], ['degreeHallTicket', /^degreehallticket/],
  ['degreeScore', /^degreecgpa/], ['degreePassed', /^degreepassedout/], ['degreeCollege', /^degreecollege/], ['degreeUniversity', /^nameoftheuniversity/],
  ['interBoard', /^boardname$/], ['interBoardOther', /^ifother/], ['interHallTicket', /^intermediatediplomahallticket/],
  ['interScore', /^intermediatediplomacgpa/], ['interPassed', /^intermediatediplomapassedout/], ['interCollege', /^intermediatediplomacollege/],
  ['sscBoard', /^nameoftheboard$/], ['sscBoardOther', /^otherthanap/], ['sscHallTicket', /^10thsschallticket/],
  ['sscScore', /^10thssccgpa/], ['sscPassed', /^10thsscpassedout/], ['sscSchool', /^10thsscschool/],
  ['phone', /^(mobilenumber|mobileno|phone|mobile)$/], ['altPhone', /^alternatemobile/], ['email', /^email/],
  ['doorNo', /^doorno/], ['street', /^street/], ['area', /^area/], ['village', /^villagetown/], ['mandal', /^mandal/],
  ['district', /^district/], ['state', /^state$/], ['pin', /^pincode|^pin$/]
];
const STUDENT_FIELDS = STUDENT_RULES.map(r => r[0]);
const fieldOfHeader = h => { const n = norm(h); const r = STUDENT_RULES.find(x => x[1].test(n)); return r ? r[0] : null; };

// Excel dates arrive as Date objects; the form uses DD/MM/YYYY.
function cellText(v) {
  if (v instanceof Date) {
    const d = new Date(v.getTime() + 12 * 3600 * 1000);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
  }
  return typeof v === 'number' ? String(v) : str(v);
}

function readStudents(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  const raw = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  const headers = raw.length ? Object.keys(raw[0]) : [];
  const map = {}, ignored = [];
  headers.forEach(h => { const f = fieldOfHeader(h); if (f && !Object.values(map).includes(f)) map[h] = f; else ignored.push(h.replace(/\s+/g, ' ').trim()); });
  const rows = raw.map(r => { const o = {}; for (const [h, f] of Object.entries(map)) o[f] = cellText(r[h]); return o; });
  return { rows, mapped: Object.values(map), ignored };
}

// "LLB", "3 year LL.B" -> LL.B.;  "BA LLB", "5 year LLB" -> B.A. LL.B.
function normProgramme(v, regNo) {
  const p = str(v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (p.includes('LLB')) return (p.includes('BALLB') || /5|FIVE/.test(p)) ? CATALOG.BALLB.programme : CATALOG.LLB.programme;
  if (p) return str(v);
  const d = decodeReg(regNo);
  return d.course ? CATALOG[d.course].programme : '';
}

// ---- Bulk upload: students (add new, update existing by regNo) ----
app.post('/api/upload/students', upload.single('file'), (req, res) => {
  if (!req.file) return fail(res, 'No file uploaded');
  const { rows, mapped, ignored } = readStudents(req.file.buffer);
  if (rows.length && !mapped.includes('regNo'))
    return fail(res, 'No "Register number" column found. Add a column headed Registernumber (on its own, not inside the name heading). Columns read: ' + mapped.join(', '));
  if (rows.length && !mapped.includes('name')) return fail(res, 'No student name column found (FULL NAME AS PER SSC).');
  let added = 0, updated = 0;
  const errors = [];
  rows.forEach((r, i) => {
    const regNo = up(r.regNo).replace(/\s+/g, '');
    if (!regNo || !str(r.name)) { errors.push(`Row ${i + 2}: register number and name are required`); return; }
    const rec = { regNo };
    for (const f of STUDENT_FIELDS) if (f !== 'regNo' && str(r[f]) !== '') rec[f] = str(r[f]);
    if (rec.name) rec.name = rec.name.replace(/\s+/g, ' ');
    if (rec.gender) rec.gender = normGender(rec.gender);
    if (rec.scholarship) rec.scholarship = normYesNo(rec.scholarship);
    rec.programme = normProgramme(r.programme, regNo) || (db.students[regNo] && db.students[regNo].programme) || '';
    const d = decodeReg(regNo);   // fill batch from the registration number when blank
    if (!rec.batch && d.batch) rec.batch = d.batch;
    if (db.students[regNo]) updated++; else added++;
    db.students[regNo] = { ...(db.students[regNo] || {}), ...rec };
  });
  save();
  ok(res, { rows: rows.length, added, updated, errors: errors.slice(0, 30), errorCount: errors.length, ignored });
});

// ---- Bulk upload: results (upsert by regNo + semester + subject) ----
app.post('/api/upload/results', upload.single('file'), (req, res) => {
  if (!req.file) return fail(res, 'No file uploaded');
  const rows = readSheet(req.file.buffer, 'results');
  let added = 0, updated = 0, noCatalog = 0;
  const errors = [];
  const unmatched = new Set();
  rows.forEach((r, i) => {
    const line = i + 2;
    const regNo = up(r.regNo);
    const sem = parseInt(r.semester, 10);
    if (!regNo) { errors.push(`Row ${line}: regNo is required`); return; }
    if (!(sem >= 1 && sem <= 10)) { errors.push(`Row ${line}: semester must be 1-10`); return; }

    const course = courseOf(regNo);
    const paper = findPaper(course, sem, str(r.subjectName), r.paperNo);
    if (!paper) noCatalog++;
    const name = str(r.subjectName) || (paper ? paper.name : '');
    const code = up(r.subjectCode) || (paper ? 'P' + paper.no : up(name));
    if (!code) { errors.push(`Row ${line}: need a paper no., subject name or subject code`); return; }

    const internal = num(r.internal), external = num(r.external);
    const ABS = ['AB', 'ABS', 'ABSENT'];
    const s = up(r.status);
    let given = '';
    if (['P', 'PASS', 'PASSED'].includes(s)) given = 'P';
    else if (['F', 'FAIL', 'FAILED'].includes(s)) given = 'F';
    else if (ABS.includes(s) || ABS.includes(up(r.marks)) || ABS.includes(up(r.external))) given = 'AB';

    let marks = num(r.marks);
    if (marks === null && (internal !== null || external !== null)) marks = (internal || 0) + (external || 0);
    if (given !== 'AB' && marks === null) { errors.push(`Row ${line}: marks missing (give marks, or internal and external)`); return; }
    if (marks !== null && marks < 0) { errors.push(`Row ${line}: marks cannot be negative`); return; }

    const key = `${regNo}|${sem}|${code}`;
    if (db.results[key]) updated++; else added++;
    db.results[key] = {
      regNo, semester: sem, subjectCode: code, subjectName: name,
      paperNo: paper ? paper.no : (parseInt(r.paperNo, 10) || null),
      internal, external, marks, maxMarks: num(r.maxMarks), credits: num(r.credits),
      statusGiven: given, session: str(r.session)
    };
    if (!db.students[regNo]) unmatched.add(regNo);
  });
  save();
  ok(res, {
    rows: rows.length, added, updated, noCatalog,
    errors: errors.slice(0, 30), errorCount: errors.length,
    unmatched: [...unmatched].slice(0, 30), unmatchedCount: unmatched.size
  });
});

// ---- Read endpoints ----
app.get('/api/catalog', (req, res) => ok(res, { courses: CATALOG, grades: GRADES, rules: RULES }));

app.get('/api/stats', (req, res) => {
  const students = Object.values(db.students);
  const { metrics, enriched, issues } = build();
  let pass = 0;
  const arrears = new Set(), sem = {}, papers = {}, clearedBy = { Regular: 0, Supplementary: 0, Revaluation: 0 }, states = { Final: 0, Provisional: 0, Fail: 0, Awaiting: 0, None: 0 };
  enriched.forEach(e => {
    const p = e.status === 'P';
    if (p) { pass++; if (clearedBy[e.clearedMode] !== undefined) clearedBy[e.clearedMode]++; } else arrears.add(e.regNo);
    const sm = sem[e.semester] = sem[e.semester] || { semester: e.semester, total: 0, pass: 0 };
    sm.total++; if (p) sm.pass++;
    const pp = papers[e.paperTitle] = papers[e.paperTitle] || { paper: e.paperTitle, total: 0, failed: 0 };
    pp.total++; if (!p) pp.failed++;
  });
  const cg = [];
  students.forEach(s => { const m = metrics[s.regNo]; states[m && m.state ? m.state : 'None']++; if (m && m.cgpa !== null && m.cgpa !== undefined) cg.push(m.cgpa); });
  const bandDefs = [['Below 5', 0, 5], ['5 to 6', 5, 6], ['6 to 7', 6, 7], ['7 to 8', 7, 8], ['8 to 9', 8, 9], ['9 to 10', 9, 10.01]];
  const bands = bandDefs.map(([label, min, max]) => ({ label, min, max: Math.min(max, 10), count: cg.filter(x => x >= min && x < max).length }));
  const progs = {};
  students.forEach(s => { const p = s.programme || 'Unspecified'; progs[p] = (progs[p] || 0) + 1; });
  ok(res, {
    students: students.length, results: enriched.length, pass, fail: enriched.length - pass, arrears: arrears.size,
    unmatched: new Set(enriched.filter(e => !db.students[e.regNo]).map(e => e.regNo)).size,
    progs, batches: [...new Set(students.map(s => s.batch).filter(Boolean))].sort(),
    facets: {
      programme: facet(students, s => s.programme), batch: facet(students, s => s.batch), gender: facet(students, s => fv(s, 'gender')),
      caste: facet(students, s => s.caste), subCaste: facet(students, s => s.subCaste), admissionCategory: facet(students, s => s.admissionCategory),
      scholarship: facet(students, s => fv(s, 'scholarship')), district: facet(students, s => s.district), mandal: facet(students, s => s.mandal),
      bloodGroup: facet(students, s => s.bloodGroup)
    },
    clearedBy, states, bands, issues: { students: issues.students, counts: issues.counts, labels: ISSUE_LABELS },
    avgCgpa: cg.length ? cg.reduce((t, x) => t + x, 0) / cg.length : null,
    semesterPass: Object.values(sem).sort((a, b) => a.semester - b.semester),
    hardest: Object.values(papers).filter(p => p.total >= 5 && p.failed > 0).sort((a, b) => b.failed / b.total - a.failed / a.total || b.total - a.total).slice(0, 5)
  });
});

app.get('/api/students', (req, res) => {
  const rows = sortStudents(filterStudents(req.query), req.query);
  const pg = paginate(rows, req.query);
  const withCgpa = rows.filter(r => r.cgpa !== null);
  ok(res, {
    total: pg.total, page: pg.page, pages: pg.pages, size: pg.size, rows: pg.slice.map(pub),
    summary: {
      avgCgpa: withCgpa.length ? sum(withCgpa, r => r.cgpa) / withCgpa.length : null,
      withCgpa: withCgpa.length, withArrears: rows.filter(r => r.failed > 0).length, withResults: rows.filter(r => r.resultCount > 0).length
    }
  });
});

app.get('/api/results', (req, res) => {
  const rows = sortResultRows(filterResults(req.query), req.query);
  const pg = paginate(rows, req.query);
  const marked = rows.filter(r => r.marks !== null);
  const grades = {};
  rows.forEach(r => { grades[r.grade] = (grades[r.grade] || 0) + 1; });
  const pass = rows.filter(r => r.status === 'P').length;
  ok(res, {
    total: pg.total, page: pg.page, pages: pg.pages, size: pg.size, rows: pg.slice,
    summary: {
      pass, fail: rows.filter(r => r.status === 'F').length, absent: rows.filter(r => r.status === 'AB').length,
      passPct: rows.length ? (pass / rows.length) * 100 : null,
      avg: marked.length ? sum(marked, r => r.marks) / marked.length : null,
      high: marked.length ? Math.max(...marked.map(r => r.marks)) : null,
      low: marked.length ? Math.min(...marked.map(r => r.marks)) : null,
      grades
    }
  });
});

// ---- Corrections: editable grid, with the problems found in each record ----
const FIX_FIELDS = ['name', 'dob', 'gender', 'caste', 'subCaste', 'district', 'mandal', 'phone', 'fatherName', 'motherName', 'admissionCategory', 'bloodGroup', 'batch', 'email'];
app.get('/api/corrections', (req, res) => {
  const text = str(req.query.q).toLowerCase(), issue = str(req.query.issue);
  const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
  const rows = build().rows.filter(r => {
    if (text && !r._hay.includes(text)) return false;
    if (req.query.programme && !same(r.programme, req.query.programme)) return false;
    if (req.query.batch && !same(r.batch, req.query.batch)) return false;
    if (issue === 'any') return r.issues.length > 0;
    if (issue) return r.issues.includes(issue);
    return true;
  });
  sortRows(rows, req.query.sort === 'name' ? 'name' : 'regNo', req.query.dir, ['regNo', 'name'], (r, k) => r[k], (a, b) => collator.compare(a.regNo, b.regNo));
  const pg = paginate(rows, req.query);
  ok(res, {
    total: pg.total, page: pg.page, pages: pg.pages, size: pg.size,
    rows: pg.slice.map(r => { const o = { regNo: r.regNo, programme: r.programme, issues: r.issues }; FIX_FIELDS.forEach(f => { o[f] = str(r._s[f]); }); return o; })
  });
});

// Every spelling currently stored for one field, with counts, so variants can be merged by hand.
const MERGE_FIELDS = ['district', 'mandal', 'village', 'state', 'caste', 'subCaste', 'admissionCategory', 'bloodGroup'];
app.get('/api/values', (req, res) => {
  const field = str(req.query.field);
  if (!MERGE_FIELDS.includes(field)) return fail(res, 'That field cannot be merged');
  const m = new Map();
  Object.values(db.students).forEach(s => { const v = str(s[field]); if (v) m.set(v, (m.get(v) || 0) + 1); });
  ok(res, { field, values: [...m.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => b.count - a.count || a.value.localeCompare(b.value)) });
});

app.post('/api/values/merge', (req, res) => {
  const field = str(req.body.field), from = Array.isArray(req.body.from) ? req.body.from.map(str) : [];
  if (!MERGE_FIELDS.includes(field)) return fail(res, 'That field cannot be merged');
  let to = str(req.body.to).replace(/\s+/g, ' ');
  if (!to) return fail(res, 'Type the value to merge into');
  if (!from.length) return fail(res, 'Select at least one value to merge');
  to = known(field, to) || tidy(to);
  let changed = 0;
  Object.values(db.students).forEach(s => { if (from.includes(str(s[field])) && s[field] !== to) { s[field] = to; changed++; } });
  if (changed) save();
  ok(res, { changed, to });
});

// regNo goes in the query string because registration numbers may contain "/"
app.get('/api/student', (req, res) => {
  const regNo = up(req.query.regNo);
  const student = db.students[regNo];
  if (!student) return fail(res, 'Student not found', 404);
  const course = courseOf(regNo);
  const results = build().enByReg[regNo] || [];
  const { semesters, overall } = summarize(course, results);
  const dob = parseDob(student.dob);
  ok(res, { student: { ...student, aadhaar: maskAadhaar(student.aadhaar) }, age: dob ? ageOf(dob) : null, course, courseLabel: course ? CATALOG[course].label : '', results, semesters, overall, issues: build().issuesBy[regNo] || [], aknu: db.aknu[regNo] || null });
});

// ---- Add / edit a student ----
app.post('/api/student', (req, res) => {
  const regNo = up(req.body.regNo).replace(/\s+/g, '');
  if (!regNo) return fail(res, 'Register number is required');
  if (db.students[regNo]) return fail(res, `${regNo} already exists. Open that student and use Edit.`, 409);
  const { rec, errors } = cleanStudent(req.body, regNo);
  if (!str(rec.name)) errors.push('Full name is required');
  if (errors.length) return fail(res, errors.join('. '));
  const d = decodeReg(regNo);
  const out = { regNo };
  for (const [k, v] of Object.entries(rec)) if (v !== '') out[k] = v;
  if (!out.programme && d.course) out.programme = CATALOG[d.course].programme;
  if (!out.batch && d.batch) out.batch = d.batch;
  db.students[regNo] = out;
  save();
  ok(res, { regNo });
});

// Accepts any subset of fields. Replies with the stored (tidied) value of each field it was given.
app.put('/api/student', (req, res) => {
  const regNo = up(req.query.regNo);
  const cur = db.students[regNo];
  if (!cur) return fail(res, 'Student not found', 404);
  const { rec, errors } = cleanStudent(req.body, regNo);
  if ('name' in rec && !str(rec.name)) errors.push('Full name is required');
  if (errors.length) return fail(res, errors.join('. '));
  const next = { ...cur };
  for (const [k, v] of Object.entries(rec)) { if (v === '') delete next[k]; else next[k] = v; }
  db.students[regNo] = next;
  saveStudent(regNo, Object.keys(rec));
  const stored = db.students[regNo], values = {};
  Object.keys(rec).forEach(k => { values[k] = k === 'aadhaar' ? maskAadhaar(stored[k]) : str(stored[k]); });
  ok(res, { regNo, values, issues: cache ? cache.issuesBy[regNo] || [] : issuesOf(stored, new Map(), new Map()) });
});

app.delete('/api/student', (req, res) => {
  const regNo = up(req.query.regNo);
  if (!db.students[regNo]) return fail(res, 'Student not found', 404);
  delete db.students[regNo];
  for (const k of Object.keys(db.results)) if (db.results[k].regNo === regNo) delete db.results[k];
  delete db.aknu[regNo];
  save();
  ok(res, { deleted: regNo });
});

// ---- Templates and export ----
function sendWorkbook(res, filename, sheets) {
  const wb = XLSX.utils.book_new();
  sheets.forEach(s => {
    const ws = s.rows.length
      ? XLSX.utils.json_to_sheet(s.rows, { header: s.headers })
      : XLSX.utils.aoa_to_sheet([s.headers]);
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  });
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(buf);
}

const FORM_HEADERS = {
  lawcetHallTicket: 'AP LAWCET HALL TICKET NUMBER', lawcetRank: 'AP LAWCET RANK', name: 'FULL NAME AS PER SSC (IN CAPITAL LETTERS)',
  regNo: 'Registernumber', gender: 'GENDER', dob: 'DATE OF BIRTH (DD/MM/YYYY)', aadhaar: 'AADHAAR NUMBER', aadhaarName: 'NAME AS PER AADHAAR CARD',
  idMarks: 'IDENTIFICATION MARKS (Moles as per SSC)', apaar: 'APAAR ID', bloodGroup: 'BLOOD GROUP', caste: 'CASTE', subCaste: 'SUB-CASTE', photo: 'PASSPORT-SIZE PHOTOGRAPH',
  scholarship: 'ELIGIBLE FOR SCHOLARSHIP?', admissionCategory: 'ADMISSION CATEGORY TYPE (Convener/Cat-B/Spot)',
  fatherName: "FATHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD", motherName: "MOTHER'S NAME AS PER APPLICANT'S SSC/10TH BOARD", programme: 'COURSE',
  degreeCourse: 'NAME OF THE DEGREE COURSE', degreeBranch: 'DEGREE BRANCH/ SPECIALIZATION', degreeHallTicket: 'DEGREE HALL TICKET NUMBER', degreeScore: 'DEGREE CGPA / PERCENTAGE',
  degreePassed: 'DEGREE PASSED OUT YEAR & MONTH', degreeCollege: 'DEGREE COLLEGE NAME', degreeUniversity: 'NAME OF THE UNIVERSITY',
  interBoard: 'BOARD NAME', interBoardOther: "IF 'OTHER', PLEASE SPECIFY YOUR BOARD NAME", interHallTicket: 'INTERMEDIATE/DIPLOMA HALL TICKET NUMBER',
  interScore: 'INTERMEDIATE/DIPLOMA CGPA / MARKS', interPassed: 'INTERMEDIATE/DIPLOMA PASSED OUT YEAR & MONTH', interCollege: 'INTERMEDIATE/DIPLOMA COLLEGE NAME',
  sscBoard: 'NAME OF THE BOARD', sscBoardOther: 'OTHER THAN AP STATE MENTION BOARD NAME', sscHallTicket: '10TH/SSC HALL TICKET NUMBER', sscScore: '10TH/SSC CGPA / MARKS',
  sscPassed: '10TH/SSC PASSED OUT YEAR & MONTH', sscSchool: '10TH/SSC SCHOOL NAME', phone: 'MOBILE NUMBER', altPhone: 'ALTERNATE MOBILE NUMBER / WHATSAPP NUMBER', email: 'EMAIL ID',
  doorNo: 'Door No', street: 'Street', area: 'Area/Locaton', village: 'Village/Town', mandal: 'Mandal', district: 'District', state: 'State', pin: 'PIN Code'
};
const FORM_ORDER = ['lawcetHallTicket', 'lawcetRank', 'name', 'regNo', 'gender', 'dob', 'aadhaar', 'aadhaarName', 'idMarks', 'apaar', 'bloodGroup', 'caste', 'subCaste', 'photo',
  'scholarship', 'admissionCategory', 'fatherName', 'motherName', 'programme', 'degreeCourse', 'degreeBranch', 'degreeHallTicket', 'degreeScore', 'degreePassed', 'degreeCollege', 'degreeUniversity',
  'interBoard', 'interBoardOther', 'interHallTicket', 'interScore', 'interPassed', 'interCollege', 'sscBoard', 'sscBoardOther', 'sscHallTicket', 'sscScore', 'sscPassed', 'sscSchool',
  'phone', 'altPhone', 'email', 'doorNo', 'street', 'area', 'village', 'mandal', 'district', 'state', 'pin'];

app.get('/api/template/students', (req, res) => {
  const h = FORM_ORDER.map(f => FORM_HEADERS[f]);
  const sample = { regNo: '249029700001', name: 'SAMPLE STUDENT', programme: 'LL.B.', gender: 'F', dob: '01/01/2000', phone: '9999999999' };
  const row = {}; FORM_ORDER.forEach(f => { row[FORM_HEADERS[f]] = sample[f] || ''; });
  sendWorkbook(res, 'students-template.xlsx', [{ name: 'Students', headers: h, rows: [row] }]);
});

app.get('/api/template/results', (req, res) => {
  const h = ['regNo', 'semester', 'paperNo', 'subjectName', 'internal', 'external', 'status', 'session'];
  sendWorkbook(res, 'results-template.xlsx', [{ name: 'Results', headers: h,
    rows: [{ regNo: '249029700001', semester: 1, paperNo: 1, subjectName: 'Law of Contracts-I', internal: 20, external: 55, status: '', session: 'Apr 2025' }] }]);
});

app.get('/api/export/results', (req, res) => {
  const by = groupResults();
  const resultRows = [], summaryRows = [];
  Object.values(db.students).sort((a, b) => a.regNo.localeCompare(b.regNo)).forEach(s => {
    const course = courseOf(s.regNo);
    const en = sortResults((by[s.regNo] || []).map(r => enrich(r, course)));
    en.forEach(r => resultRows.push({
      regNo: r.regNo, name: s.name, programme: s.programme || '', batch: s.batch || '',
      semester: r.semester, subjectCode: r.subjectCode, subjectName: r.subjectName,
      internal: r.internal, external: r.external, marks: r.marks, maxMarks: r.maxMarks,
      credits: r.credits, grade: r.grade, gradePoint: r.gradePoint, status: r.status, session: r.session,
      clearedIn: r.status === 'P' ? clearedText(r) : '', history: r.history
    }));
    const { overall } = summarize(course, en);
    summaryRows.push({
      regNo: s.regNo, name: s.name, programme: s.programme || '', batch: s.batch || '',
      semesters: overall.semesters, papers: en.length, arrears: overall.failed,
      cgpa: overall.cgpa === null ? '' : Math.round(overall.cgpa * 100) / 100,
      percentage: overall.percentage === null ? '' : Math.round(overall.percentage * 10) / 10,
      classification: overall.classification || '', state: overall.state
    });
  });
  Object.values(db.results).filter(r => !db.students[r.regNo]).forEach(r => {
    const e = enrich(r, courseOf(r.regNo));
    resultRows.push({ regNo: e.regNo, name: '(no student record)', programme: '', batch: '', semester: e.semester,
      subjectCode: e.subjectCode, subjectName: e.subjectName, internal: e.internal, external: e.external, marks: e.marks,
      maxMarks: e.maxMarks, credits: e.credits, grade: e.grade, gradePoint: e.gradePoint, status: e.status, session: e.session,
      clearedIn: e.status === 'P' ? clearedText(e) : '', history: e.history });
  });
  const studentRows = Object.values(db.students).sort((a, b) => a.regNo.localeCompare(b.regNo)).map(s => {
    const row = {}; FORM_ORDER.forEach(f => { row[FORM_HEADERS[f]] = f === 'aadhaar' ? maskAadhaar(s.aadhaar) : (s[f] || ''); }); return row;
  });
  sendWorkbook(res, 'results-export.xlsx', [
    { name: 'Students', rows: studentRows, headers: FORM_ORDER.map(f => FORM_HEADERS[f]) },
    { name: 'Results', rows: resultRows,
      headers: ['regNo', 'name', 'programme', 'batch', 'semester', 'subjectCode', 'subjectName', 'internal', 'external', 'marks', 'maxMarks', 'credits', 'grade', 'gradePoint', 'status', 'session', 'clearedIn', 'history'] },
    { name: 'Summary', rows: summaryRows,
      headers: ['regNo', 'name', 'programme', 'batch', 'semesters', 'papers', 'arrears', 'cgpa', 'percentage', 'classification', 'state'] }
  ]);
});

// ---- Export the filtered lists exactly as you see them ----
const COL_LABELS = {
  regNo: 'Register number', name: 'Name', programme: 'Course', batch: 'Batch', gender: 'Gender', caste: 'Caste', subCaste: 'Sub-caste',
  admissionCategory: 'Admission category', scholarship: 'Scholarship', dob: 'Date of birth', age: 'Age', district: 'District', phone: 'Mobile',
  bloodGroup: 'Blood group', lawcetRank: 'LAWCET rank', fatherName: "Father's name", resultCount: 'Papers', failed: 'Arrears',
  cgpa: 'CGPA', percentage: 'Percentage', state: 'Status', classification: 'Class'
};
app.get('/api/export/students', (req, res) => {
  const rows = sortStudents(filterStudents(req.query), req.query);
  let cols = str(req.query.cols).split(',').filter(c => COL_LABELS[c]);
  if (!cols.length) cols = ['regNo', 'name', 'programme', 'batch', 'gender', 'caste', 'dob', 'cgpa', 'failed', 'state'];
  const out = rows.map(r => {
    const o = {};
    cols.forEach(c => {
      const v = r[c];
      o[COL_LABELS[c]] = v === null || v === undefined ? '' : c === 'cgpa' ? Math.round(v * 100) / 100 : c === 'percentage' ? Math.round(v * 10) / 10 : v;
    });
    return o;
  });
  sendWorkbook(res, 'students-list.xlsx', [{ name: 'Students', headers: cols.map(c => COL_LABELS[c]), rows: out }]);
});

app.get('/api/export/results-view', (req, res) => {
  const rows = sortResultRows(filterResults(req.query), req.query);
  const headers = ['regNo', 'name', 'programme', 'batch', 'semester', 'subject', 'internal', 'external', 'marks', 'maxMarks', 'credits', 'grade', 'gradePoint', 'status', 'session', 'clearedIn', 'history'];
  sendWorkbook(res, 'results-list.xlsx', [{ name: 'Results', headers, rows: rows.map(r => { const o = {}; headers.forEach(h => { o[h] = r[h] === null ? '' : r[h]; }); return o; }) }]);
});

// ---- AKNU sync: fetch results from the AKNU website and store them here ----
// AKNU publishes letter grades (O, A, B, C, D, E, F, ABS), not marks. They are stored as "gradeGiven" and
// SGPA / CGPA are worked out from the grade points exactly as for uploaded marks.
const NUMERIC_REG = /^\d{8,14}$/;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function aknuGrade(g, scale) {
  if (!g) return { skip: 'no grade' };
  if (g === 'NC') return { skip: 'revaluation: no change' };
  if (g === 'I') return { skip: 'incomplete' };
  if (gradeTable(scale).some(x => x[0] === g)) return { grade: g };
  if (g === 'F' || g === 'FAIL') return { grade: 'F' };
  if (g === 'ABS' || g === 'AB' || g === 'ABSENT') return { grade: 'AB' };
  return { skip: 'unknown grade', unknown: true };
}

// Stores what was fetched for one student. Newest release wins for each paper; a paper already stored
// with the same grade is left alone, so marks typed in or uploaded earlier are never thrown away.
// Which letter scale applies: '+' grades or P mean the older CBCS scale, D or E the 2024-25 scale; otherwise by batch (before 2024 = old).
function aknuScale(regNo, rows) {
  const letters = new Set(rows.map(r => r.grade));
  if (['A+', 'B+', 'P'].some(g => letters.has(g))) return 'old';
  if (['D', 'E'].some(g => letters.has(g))) return 'new';
  const s = db.students[regNo] || {}, year = parseInt(str(s.batch) || decodeReg(regNo).batch, 10);
  return year && year < 2024 ? 'old' : 'new';
}

function importAknu(regNo, data) {
  const course = courseOf(regNo), now = new Date().toISOString(), scale = aknuScale(regNo, data.rows);
  const rep = { found: data.rows.length, papers: 0, added: 0, updated: 0, unchanged: 0, kept: 0, noCatalog: 0, ignored: {}, unknown: [], aknuName: data.name || '', partial: data.partial, note: data.note, nameMismatch: false };
  const bump = k => { rep.ignored[k] = (rep.ignored[k] || 0) + 1; };

  const folded = new Map();   // one entry per paper, oldest release first so later releases overwrite
  const tries = new Map();    // paper -> Regular/Supplementary attempts seen so far (a Revaluation is not a new attempt)
  const isReval = r => /reval|^rv|recount/i.test(r.group || '') || /reval|re-val|recount|\brv\b/i.test(r.title || '');
  for (const r of data.rows) {
    if (!(r.semester >= 1 && r.semester <= 10)) { bump('semester not found'); continue; }
    const st = aknuGrade(r.grade, scale), noChange = r.grade === 'NC';
    if (st.skip && !noChange) { if (st.unknown && !rep.unknown.includes(r.grade)) rep.unknown.push(r.grade); bump(st.skip); continue; }
    if (!r.subjectName && !r.order) { bump('no subject'); continue; }
    const paper = findPaper(course, r.semester, r.subjectName, null) || (r.order ? findPaper(course, r.semester, '', r.order) : null);
    const name = r.subjectName || (paper && paper.name) || '';
    const mk = r.semester + '|' + (paper ? 'p' + paper.no : 'n' + norm(name));
    const prev = folded.get(mk), gradeText = noChange ? 'NC' : st.grade;
    if (prev && prev.attempts.some(a => a.date === (r.date || '') && a.grade === gradeText)) continue;   // same release seen twice

    // Regular = first attempt at the paper, Supplementary = a later attempt, Revaluation = an RV result
    const reval = noChange || isReval(r), n = tries.get(mk) || 0;
    const mode = reval ? 'Revaluation' : (n || /suppl|backlog|arrear/i.test(r.title || '')) ? 'Supplementary' : 'Regular';
    if (!reval) tries.set(mk, n + 1);
    const attempt = { mode, exam: r.session || '', grade: gradeText, date: r.date || '' };
    if (noChange) { if (prev) prev.attempts.push(attempt); bump(st.skip); continue; }   // "no change" keeps the grade, but is part of the history

    if (!paper) rep.noCatalog++;
    const attempts = prev ? prev.attempts : [];
    attempts.push(attempt);
    const credits = num(r.credits);
    folded.set(mk, {
      regNo, semester: r.semester, subjectCode: paper ? 'P' + paper.no : up(name), subjectName: name, paperNo: paper ? paper.no : (r.order || null),
      internal: null, external: null, marks: null, maxMarks: null, credits: credits > 0 ? credits : null,
      gradeGiven: st.grade, gradeScale: scale, session: r.session, mode, attempts, source: 'aknu', resultType: r.group, resultDate: r.date, fetchedAt: now
    });
  }

  const have = new Map();     // this student's stored papers, so the same paper is never stored twice
  for (const [k, r] of Object.entries(db.results)) {
    if (r.regNo !== regNo) continue;
    if (r.paperNo) have.set(r.semester + '|p' + r.paperNo, k);
    have.set(r.semester + '|n' + norm(r.subjectName || ''), k);
  }
  for (const [mk, rec] of folded) {
    rep.papers++;
    const key = have.get(mk) || `${regNo}|${rec.semester}|${rec.subjectCode}`, cur = db.results[key];
    if (!cur) { db.results[key] = rec; rep.added++; continue; }
    const curGrade = cur.gradeGiven || enrich(cur, course).grade;
    if (curGrade === rec.gradeGiven && (cur.source !== 'aknu' || cur.gradeScale === scale)) {
      if (cur.source === 'aknu') { rep.unchanged++; Object.assign(cur, { mode: rec.mode, attempts: rec.attempts, session: rec.session, resultType: rec.resultType, resultDate: rec.resultDate }); }   // same grade: just refresh how/when
      else rep.kept++;
      continue;
    }
    db.results[key] = rec; rep.updated++;
  }

  const words = s => String(s || '').toLowerCase().match(/[a-z]{3,}/g) || [];
  const a = words(data.name), b = words(db.students[regNo] && db.students[regNo].name);
  rep.nameMismatch = !!(a.length && b.length && !a.some(w => b.includes(w)));   // AKNU's name shares no word with ours
  db.aknu[regNo] = { at: now, ok: true, papers: rep.papers, partial: !!data.partial, name: data.name || '' };
  return rep;
}

async function aknuFetchOne(regNo, quiet) {
  if (!NUMERIC_REG.test(regNo)) throw new Error('Not a numeric register number');
  const rep = importAknu(regNo, await aknu.fetchStudent(regNo));
  cache = null;
  if (!quiet) schedule();
  return rep;
}
const aknuFailed = (regNo, e) => { db.aknu[regNo] = { at: new Date().toISOString(), ok: false, error: e.message }; schedule(); };

// One student (the "Fetch from AKNU" button in a student's profile)
app.post('/api/aknu/fetch', async (req, res) => {
  const regNo = up(req.query.regNo);
  if (!db.students[regNo]) return fail(res, 'Student not found', 404);
  if (!NUMERIC_REG.test(regNo)) return fail(res, 'AKNU needs a numeric register number; this one is ' + regNo);
  try { ok(res, await aknuFetchOne(regNo)); }
  catch (e) { aknuFailed(regNo, e); fail(res, 'Could not fetch from AKNU: ' + e.message, 502); }
});

// Many students: runs in the background, the page polls /api/aknu/status
let job = null;
const jobView = () => job && { ...job, errors: job.errors.slice(0, 50), mismatches: job.mismatches.slice(0, 50) };

async function runJob(regs) {
  let next = 0;
  const worker = async () => {
    while (!job.cancel) {
      const i = next++; if (i >= regs.length) return;
      const regNo = regs[i]; job.current = regNo;
      try {
        const r = await aknuFetchOne(regNo, true);
        job.ok++; job.added += r.added; job.updated += r.updated; job.unchanged += r.unchanged; job.kept += r.kept;
        if (!r.found) job.empty++;
        if (r.partial) job.partial++;
        if (r.nameMismatch && job.mismatches.length < 200) job.mismatches.push(regNo);
      } catch (e) {
        job.failed++; if (job.errors.length < 200) job.errors.push({ regNo, error: e.message });
        db.aknu[regNo] = { at: new Date().toISOString(), ok: false, error: e.message };
      }
      job.done++;
      if (job.done % 25 === 0) schedule();   // save progress now and then
      await sleep(250);                      // be gentle with the AKNU server
    }
  };
  try { await Promise.all([worker(), worker(), worker()]); }
  finally { job.running = false; job.finishedAt = new Date().toISOString(); save(); }
}

app.post('/api/aknu/sync', (req, res) => {
  if (job && job.running) return fail(res, 'A fetch is already running', 409);
  const same = (a, b) => str(a).toLowerCase() === str(b).toLowerCase();
  let list = Object.values(db.students).filter(s => (!req.body.programme || same(s.programme, req.body.programme)) && (!req.body.batch || same(s.batch, req.body.batch)));
  if (req.body.only === 'new') list = list.filter(s => !(db.aknu[s.regNo] && db.aknu[s.regNo].ok));
  const regs = list.filter(s => NUMERIC_REG.test(s.regNo)).map(s => s.regNo).sort();
  if (!regs.length) return fail(res, list.length ? 'None of these students has a numeric register number' : 'No students match these choices');
  job = { running: true, cancel: false, total: regs.length, done: 0, ok: 0, failed: 0, empty: 0, partial: 0, added: 0, updated: 0, unchanged: 0, kept: 0,
    skippedNonNumeric: list.length - regs.length, errors: [], mismatches: [], current: '', startedAt: new Date().toISOString(), finishedAt: null };
  runJob(regs);
  ok(res, jobView());
});

app.post('/api/aknu/cancel', (req, res) => { if (job && job.running) job.cancel = true; ok(res, jobView()); });

app.get('/api/aknu/status', (req, res) => {
  const students = Object.values(db.students);
  let fetched = 0, lastAt = '';
  for (const [regNo, v] of Object.entries(db.aknu)) if (db.students[regNo] && v.ok) { fetched++; if (v.at > lastAt) lastAt = v.at; }
  ok(res, { job: jobView(), students: students.length, numeric: students.filter(s => NUMERIC_REG.test(s.regNo)).length, fetched, lastAt, apiBase: aknu.API_BASE });
});

app.use((err, req, res, next) => fail(res, err.message || 'Server error', 400));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`RGIL Results Tracker running on port ${PORT}`);
  console.log(`  This PC:  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list) if (i.family === 'IPv4' && !i.internal) console.log(`  Network:  http://${i.address}:${PORT}`);
  if (PASSWORD === 'rgil@123') console.log('  WARNING: default password in use. Change PASSWORD in server.js');
});
