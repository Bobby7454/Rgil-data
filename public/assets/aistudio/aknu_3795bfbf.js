'use strict';
/**
 * aknu.js - reads a student's published results from the AKNU website API.
 * Used by server.js:  const aknu = require('./aknu');  aknu.fetchStudent(regNo)  /  aknu.API_BASE
 *
 * fetchStudent(regNo) resolves to:
 *   { rows: [{ semester, subjectName, order, grade, session, title, group, date }], name, partial, note }
 * rows are sorted oldest release first (server.js lets later releases overwrite earlier ones).
 *
 * It reads the latest result, then the student's previous results (the semester and batch id
 * needed for that call come from the latest result). If only the previous-results call fails,
 * the latest rows are still returned with partial = true.
 *
 * Needs Node 18+ (built-in fetch). No npm packages. Quick test without the server:
 *   node aknu.js 239029700063
 */

const API_BASE = (process.env.AKNU_API_BASE || 'https://api.aknu.edu.in/api').replace(/\/+$/, '');
const TIMEOUT_MS = 30000;
const RETRIES = 2;
const USER_AGENT = 'RGIL-ResultsTracker/1.0';
const MONTHS = { jan: 'Jan', feb: 'Feb', mar: 'Mar', apr: 'Apr', may: 'May', jun: 'Jun', jul: 'Jul', aug: 'Aug', sep: 'Sep', oct: 'Oct', nov: 'Nov', dec: 'Dec' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

// GET json; retries timeouts, network errors, 429 and 5xx. Other errors fail straight away.
async function getJson(url) {
  let last;
  for (let n = 0; n <= RETRIES; n++) {
    if (n) await sleep(700 * n);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: ctl.signal });
      if (!res.ok) {
        const e = new Error('AKNU returned HTTP ' + res.status);
        e.retry = res.status === 429 || res.status >= 500;
        throw e;
      }
      return await res.json();
    } catch (e) {
      last = e.name === 'AbortError' ? new Error('AKNU did not answer within ' + TIMEOUT_MS / 1000 + 's') : e;
      if (e.retry === false || (e.retry === undefined && e.message.startsWith('AKNU returned'))) break;
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

const isObjArr = a => Array.isArray(a) && a.length > 0 && a.every(x => x && typeof x === 'object' && !Array.isArray(x));

// Finds every list of result rows in a response. Handles the latest-result shape
// (data.regularResults / rvResults / regularAndBacklogResults / results) and the previous-results shape
// (a list of entries, each holding those lists). Each group remembers the batch it belongs to.
function groupsOf(resp) {
  const out = [];
  const root = resp && resp.data !== undefined ? resp.data : resp;
  const rootBatch = root && !Array.isArray(root) && root.batch && typeof root.batch === 'object' ? root.batch : null;
  (function walk(node, key, depth, batch) {
    if (node == null || depth > 6) return;
    if (Array.isArray(node)) {
      if (!isObjArr(node)) return;
      const nested = node.some(it => Object.keys(it).some(k => Array.isArray(it[k])));
      if (nested) node.forEach(it => walk(it, key, depth + 1, it.batch || it.batchId || batch));
      else out.push({ key, items: node, batch });
      return;
    }
    if (typeof node === 'object') for (const k of Object.keys(node)) walk(node[k], k, depth + 1, batch);
  })(root, '', 0, rootBatch);
  return out;
}

// "... Results - Jun 2025" -> "Jun 2025"; falls back to the release month.
function sessionOf(batch) {
  const title = (batch && batch.title) || '';
  const m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s.,-]*(\d{4}|\d{2})\b/i.exec(title);
  if (m) return MONTHS[m[1].toLowerCase()] + ' ' + (m[2].length === 2 ? '20' + m[2] : m[2]);
  const d = batch && batch.resultDate ? new Date(batch.resultDate) : null;
  return d && !isNaN(d) ? MONTHS[['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'][d.getUTCMonth()]] + ' ' + d.getUTCFullYear() : '';
}

const cleanGrade = g => String(g == null ? '' : g).trim().toUpperCase().replace(/\.+$/, '');

function rowsFrom(resp, seen, rows, names) {
  for (const g of groupsOf(resp)) {
    for (const it of g.items) {
      const id = it._id || JSON.stringify(it);
      if (seen.has(id)) continue;
      seen.add(id);
      const meta = it.meta || {};
      const batch = it.batchId && typeof it.batchId === 'object' ? it.batchId : g.batch;
      const grade = cleanGrade(it.Grade != null ? it.Grade : meta.grade);
      const semester = parseInt(it.Semester != null ? it.Semester : (meta.semester != null ? meta.semester : batch && batch.semester), 10);
      const name = String(it.SubjectName || meta.subjectname || '').trim();
      if (it.StudentName) names.push(String(it.StudentName).trim());
      if (!grade && !name) continue;
      rows.push({
        semester: isNaN(semester) ? null : semester,
        subjectName: name,
        order: Number(it.SubjectOrder != null ? it.SubjectOrder : (meta.SubjectOrder != null ? meta.SubjectOrder : meta.subjectorder)) || null,
        grade,
        session: sessionOf(batch),
        title: (batch && batch.title) || '',
        group: g.key || '',
        date: (batch && batch.resultDate) || ''
      });
    }
  }
}

// The previous-results call needs the current semester and the 24-character batch id of the latest result.
function paramsOf(latest) {
  const d = latest && latest.data;
  let batch = d && d.batch && d.batch._id ? String(d.batch._id) : '';
  let sem = d && d.batch && d.batch.semester != null ? String(d.batch.semester) : '';
  if (!batch || !sem) {
    (function scan(n, path, key, depth) {
      if (n == null || depth > 7) return;
      if (Array.isArray(n)) return n.forEach(x => scan(x, path, key, depth + 1));
      if (typeof n === 'object') return Object.keys(n).forEach(k => scan(n[k], path + '.' + k, k, depth + 1));
      if (!batch && typeof n === 'string' && /^[0-9a-f]{24}$/i.test(n) && /batch/i.test(path)) batch = n;
      if (!sem && /^semester$/i.test(key) && String(n).trim()) sem = String(n).trim();
    })(d, '', '', 0);
  }
  return { sem, batch };
}

async function fetchStudent(regNo) {
  const reg = encodeURIComponent(String(regNo).trim());
  const latest = await getJson(`${API_BASE}/results/latest-result?RegisterNumber=${reg}`);
  if (!latest || latest.success === false || !latest.data) {
    return { rows: [], name: '', partial: false, note: 'AKNU has no published results for this register number' };
  }
  const rows = [], names = [], seen = new Set();
  rowsFrom(latest, seen, rows, names);

  let partial = false, note = '';
  const { sem, batch } = paramsOf(latest);
  if (sem && batch) {
    try {
      const prev = await getJson(`${API_BASE}/results/previous-results?RegisterNumber=${reg}&currentSemester=${encodeURIComponent(sem)}&currentBatchId=${encodeURIComponent(batch)}`);
      if (prev) rowsFrom(prev, seen, rows, names);
    } catch (e) {
      partial = true;
      note = 'Earlier results could not be read (' + e.message + '); only the latest result was saved';
    }
  } else {
    partial = true;
    note = 'Could not find the semester / batch of the latest result, so earlier results were not read';
  }

  rows.sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')));   // oldest release first
  const name = names.find(n => n !== n.toLowerCase()) || names[0] || '';
  return { rows, name, partial, note };
}

module.exports = { fetchStudent, API_BASE };

if (require.main === module) {
  const reg = process.argv[2];
  if (!reg) { console.error('Usage: node aknu.js <register number>'); process.exit(1); }
  fetchStudent(reg).then(r => {
    console.log(`${r.name || '(no name)'} - ${r.rows.length} row(s)${r.partial ? ' [PARTIAL: ' + r.note + ']' : ''}`);
    for (const x of r.rows) console.log(`  ${x.date.slice(0, 10) || '          '}  sem ${x.semester}  ${String(x.grade).padEnd(4)} ${x.session.padEnd(9)} ${x.group.padEnd(26)} ${x.subjectName}`);
  }).catch(e => { console.error('Failed: ' + e.message); process.exit(1); });
}
