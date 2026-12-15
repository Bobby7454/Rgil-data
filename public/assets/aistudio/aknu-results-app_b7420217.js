#!/usr/bin/env node
/**
 * aknu-results-app.js  -  local web app: enter a register number, see the
 * latest result (what aknu.edu.in shows first), then click "Show All Results"
 * to see EVERYTHING the API returns for that student.
 *
 * Needs only Node.js 18+ (no npm packages).
 *
 *   node aknu-results-app.js
 *   then open http://localhost:3000
 *
 * Options:
 *   --port <n>        Port (default 3000)
 *   --all-url <url>   Optional override for the older-results URL ({reg}, {sem}, {batch}
 *                     placeholders). Default: {api}/results/previous-results
 *                     ?RegisterNumber={reg}&currentSemester={sem}&currentBatchId={batch}
 *   --api-base <url>  Override https://api.aknu.edu.in/api (for testing)
 *   --timeout <sec>   Per-request timeout (default 30)
 *
 * "Show All Results" shows every result group in the latest-result response and
 * also calls previous-results (semester and batch id are read from the latest result).
 */

const http = require('http');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const PORT = parseInt(arg('port', '3000'), 10);
const TIMEOUT = parseInt(arg('timeout', '30'), 10);
const API_BASE = arg('api-base', 'https://api.aknu.edu.in/api').replace(/\/+$/, '');
const ALL_URL = arg('all-url', process.env.AKNU_ALL_URL || API_BASE + '/results/previous-results?RegisterNumber={reg}&currentSemester={sem}&currentBatchId={batch}');
const LATEST_URL = API_BASE + '/results/latest-result?RegisterNumber={reg}';
const USER_AGENT = 'RGIL-ResultsLookup/1.0 (contact: RGIL exam cell)';

const fill = (tpl, reg, sem = '', batch = '') => tpl
  .replace('{reg}', encodeURIComponent(reg)).replace('{sem}', encodeURIComponent(sem)).replace('{batch}', encodeURIComponent(batch));

// Finds the current semester and batch id (24-hex id under a key containing "batch")
// anywhere inside the latest-result response.
function findParams(resp) {
  let batch = '', sem = '';
  (function scan(n, path, key, depth) {
    if (n == null || depth > 7) return;
    if (Array.isArray(n)) return n.forEach((x) => scan(x, path, key, depth + 1));
    if (typeof n === 'object') return Object.keys(n).forEach((k) => scan(n[k], path + '.' + k, k, depth + 1));
    if (!batch && typeof n === 'string' && /^[0-9a-f]{24}$/i.test(n) && /batch/i.test(path)) batch = n;
    if (!sem && /^(current)?semester$/i.test(key) && String(n).trim()) sem = String(n).trim();
  })(resp && resp.data !== undefined ? resp.data : resp, '', '', 0);
  return { sem, batch };
}

async function fetchJson(url) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT * 1000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: ctl.signal });
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + res.statusText);
    return await res.json();
  } catch (e) {
    throw e.name === 'AbortError' ? new Error('Timed out after ' + TIMEOUT + 's') : e;
  } finally {
    clearTimeout(timer);
  }
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AKNU Results - All Semesters</title>
<script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-gray-50 text-gray-900">
<div class="max-w-6xl mx-auto p-3 sm:p-4">
  <h1 class="text-2xl font-bold">AKNU Results Lookup</h1>
  <p class="text-sm text-gray-500 mb-4">Enter a registration number. The latest result shows first; use <b>Show All Results</b> for everything.</p>

  <div class="flex flex-wrap gap-2 mb-4">
    <input id="reg" inputmode="numeric" maxlength="14" placeholder="Registration number, e.g. 249029700001"
      class="flex-1 min-w-[16rem] px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500">
    <button id="searchBtn" class="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors disabled:opacity-50">Search</button>
  </div>

  <div id="msg" class="text-sm mb-3"></div>
  <div id="student"></div>

  <div id="actions" class="hidden flex flex-wrap gap-2 my-4">
    <button id="allBtn" class="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors flex items-center disabled:opacity-50">
      <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5 mr-2" viewBox="0 0 20 20" fill="currentColor">
        <path fill-rule="evenodd" d="M3 5a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zM3 10a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zM3 15a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1z" clip-rule="evenodd"/>
      </svg>
      Show All Results
    </button>
    <button id="csvBtn" class="hidden px-4 py-2 bg-white border border-gray-300 rounded-md hover:bg-gray-100 transition-colors">Download CSV</button>
    <button id="printBtn" class="hidden px-4 py-2 bg-white border border-gray-300 rounded-md hover:bg-gray-100 transition-colors" onclick="window.print()">Print</button>
  </div>

  <div id="subjects"></div>
  <div id="summary"></div>
  <div id="cards" class="grid gap-3 md:grid-cols-2 items-start"></div>
  <details id="rawBox" class="hidden mt-6 text-sm"><summary class="cursor-pointer text-gray-600">Raw API data</summary>
    <pre id="raw" class="mt-2 p-3 bg-white border rounded overflow-auto text-xs max-h-96"></pre></details>
</div>

<script>
var KNOWN_ORDER = ['regularResults','regularAndBacklogResults','rabResults','rvResults','results'];
var KNOWN_LABEL = {regularResults:'Regular',regularAndBacklogResults:'Regular and Backlog',rabResults:'Regular and Backlog',rvResults:'Revaluation',results:'Results'};
var HIDE = {RegisterNumber:1,StudentName:1,Course:1,CourseName:1,Semester:1,_id:1,__v:1,batchId:1,meta:1,createdAt:1,updatedAt:1};
var COLLEGES = {'902':'RGIL'}, COURSES = {'97':'LL.B','96':'BA.LL.B'};
var LATEST_BATCH = '', SHOW_ALL = false;
var MONTHS = {jan:'Jan',feb:'Feb',mar:'Mar',apr:'Apr',may:'May',jun:'Jun',jul:'Jul',aug:'Aug',sep:'Sep',oct:'Oct',nov:'Nov',dec:'Dec'};
var SHORT = {Regular:'Reg',Supplementary:'Supp',Revaluation:'RV'};
var state = {reg:'', latest:null, all:null, view:'latest'};

function $(id){return document.getElementById(id);}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
function pretty(k){return k.replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]+/g,' ').replace(/^./,function(c){return c.toUpperCase();});}
function isObjArr(a){return Array.isArray(a)&&a.length&&a.every(function(x){return x&&typeof x==='object'&&!Array.isArray(x);});}

function walk(node, path, out, depth){
  if (Array.isArray(node)) {
    if (!isObjArr(node)) return;
    // entries that hold result arrays (previous-results: one entry per semester) -> look inside each
    var nested = node.some(function(it){ return Object.keys(it).some(function(k){ return Array.isArray(it[k]); }); });
    if (nested && depth<5) node.forEach(function(it){ var n0=out.length; walk(it, path, out, depth+1); for (var q=n0;q<out.length;q++) if (!out[q].batch) out[q].batch = it.batch || it.batchId || null; });
    else out.push({path:path, items:node});
    return;
  }
  if (node && typeof node==='object' && depth<4) Object.keys(node).forEach(function(k){ walk(node[k], path.concat(k), out, depth+1); });
}
function collect(resp){
  var root = resp && resp.data!==undefined ? resp.data : resp, out = [];
  walk(root, [], out, 0);
  var meta = {};
  var rb = root && !Array.isArray(root) && root.batch && typeof root.batch==='object' ? root.batch : null;
  if (root && typeof root==='object' && !Array.isArray(root)) Object.keys(root).forEach(function(k){ if (root[k]===null || typeof root[k]!=='object') meta[k]=root[k]; });
  var groups = out.map(function(g){ var key=g.path[g.path.length-1]||'data'; return {key:key,label:KNOWN_LABEL[key]||pretty(key),items:g.items,batch:g.batch||rb}; });
  return {groups:groups, meta:meta};
}
function firstGroup(c){
  for (var i=0;i<KNOWN_ORDER.length;i++) for (var j=0;j<c.groups.length;j++) if (c.groups[j].key===KNOWN_ORDER[i]) return [c.groups[j]];
  return c.groups.slice(0,1);
}
function decode(reg){
  if (!/^(\\d{10}|\\d{12})$/.test(reg)) return '';
  var p=[ '20'+reg.slice(0,2)+' batch', COURSES[reg.slice(5,7)]||('course '+reg.slice(5,7)), COLLEGES[reg.slice(2,5)]||('college '+reg.slice(2,5)), 'order no. '+parseInt(reg.slice(7),10) ];
  return p.join(' \\u00b7 ');
}
function gradeOf(it){ return String(it.Grade==null?'':it.Grade).trim().toUpperCase().replace(/\\.+$/,''); }
function gradeText(i){ var g=gradeOf(i); return g==='NC' ? 'NC (No Change)' : g; }
function gradeClass(g){
  if (!g) return '';
  if (g==='NC') return 'bg-gray-100 text-gray-700 font-semibold';
  if (g==='F'||g==='ABS'||g==='AB'||g==='FAIL') return 'bg-red-50 text-red-700 font-semibold';
  if (g==='I') return 'bg-amber-50 text-amber-700 font-semibold';
  return 'text-green-700 font-semibold';
}
function cell(v){ return v!==null && typeof v==='object' ? JSON.stringify(v) : v; }

function buildCards(groups){
  var cards=[], idx={}, seen={};
  groups.forEach(function(g){ g.items.forEach(function(it){
    var sig=g.label+'|'+(it._id||JSON.stringify(it)); if (seen[sig]) return; seen[sig]=1;
    var sem = it.Semester!=null ? String(it.Semester) : '', b = (it.batchId && typeof it.batchId==='object') ? it.batchId : g.batch, bid = b ? (b._id||b.title||'') : '', k=g.label+'|'+sem+'|'+bid;
    if (!(k in idx)) { idx[k]=cards.length; cards.push({label:g.label,sem:sem,title:(b&&b.title)||'',date:(b&&b.resultDate)||'',latest:!!(bid&&bid===LATEST_BATCH),items:[]}); }
    cards[idx[k]].items.push(it);
  }); });
  cards.sort(function(a,b){ var da=a.date||'9999', db=b.date||'9999';
    if (da!==db) return da<db?-1:1;
    var x=parseInt(a.sem,10), y=parseInt(b.sem,10); if (!isNaN(x)&&!isNaN(y)&&x!==y) return x-y;
    return a.label<b.label?-1:a.label>b.label?1:0; });
  cards.forEach(function(c){ c.items.sort(function(a,b){ return (Number(a.SubjectOrder)||0)-(Number(b.SubjectOrder)||0); }); });
  return cards;
}

function fmtDate(d){ if(!d) return ''; var t=new Date(d); return isNaN(t) ? '' : t.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}); }
function cat(i){ var g=gradeOf(i); if(!g) return ''; if(g==='NC') return 'nc'; if(g==='I') return 'inc';
  if(g==='F'||g==='ABS'||g==='AB'||g==='FAIL') return 'fail'; return 'pass'; }
function norm(t){ return String(t==null?'':t).toLowerCase().replace(/[^a-z0-9]/g,''); }
function subj(i){ return i.SubjectName||i.Subject||''; }
// counts grades; for each failed paper looks for a LATER result (same semester) where it was passed
function summarize(c, idx, all){
  var r={pass:0,fail:0,inc:0,nc:0,cleared:0,fails:[]}; c.clr={};
  c.items.forEach(function(i,k){ var t=cat(i); if(!t) return; r[t]++;
    if (t==='fail') {
      var f={name:subj(i),grade:gradeOf(i),by:null};
      for (var j=idx+1; j<all.length && !f.by && f.name; j++) { if (all[j].sem!==c.sem) continue;
        all[j].items.forEach(function(x){ if (!f.by && norm(subj(x))===norm(f.name) && cat(x)==='pass') f.by={grade:gradeOf(x),date:fmtDate(all[j].date)}; }); }
      if (f.by) { r.cleared++; c.clr[k]=f.by; }
      r.fails.push(f);
    } });
  r.verdict = r.fail ? (r.cleared===r.fail ? ['CLEARED LATER','bg-blue-100 text-blue-800'] : ['FAIL','bg-red-100 text-red-800'])
    : r.inc ? ['INCOMPLETE','bg-amber-100 text-amber-800'] : r.pass ? ['PASS','bg-green-100 text-green-800']
    : r.nc ? ['NO CHANGE','bg-gray-100 text-gray-700'] : null;
  return r;
}
// exam month/year comes from the result title ("... Results - Jun 2025"); falls back to the release date
function examOf(c){
  var m = /\\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\\s.,-]*(\\d{4}|\\d{2})\\b/i.exec(c.title||'');
  if (m) return MONTHS[m[1].toLowerCase()] + ' ' + (m[2].length===2 ? '20'+m[2] : m[2]);
  var d = fmtDate(c.date); return d ? 'released ' + d : '';
}
function attText(a){ return a ? a.mode + (a.exam ? ', ' + a.exam : '') : ''; }
function titleCase(n){
  if (n!==n.toLowerCase()) return n;
  return n.replace(/\\b[a-z]/g,function(c){return c.toUpperCase();}).replace(/\\b(Ii|Iii|Iv|Vi|Vii|Viii)\\b/g,function(c){return c.toUpperCase();});
}
// Walks the cards in release order. Per subject: first attempt = Regular, later ones = Supplementary,
// results from a Revaluation card = Revaluation. Also fills c.att[row] for the cards' Attempt column.
function buildAttempts(cards){
  var subs={}, order=[];
  cards.forEach(function(c){
    c.att={}; var rv=/revaluation/i.test(c.label), exam=examOf(c);
    c.items.forEach(function(i,k){
      var g=cat(i), name=subj(i); if (!g || !name) return;
      var key=c.sem+'|'+norm(name), sj=subs[key];
      if (!sj) { sj=subs[key]={sem:c.sem,name:name,order:999,att:[],tries:0,cleared:null}; order.push(key); }
      if (name!==name.toLowerCase() && sj.name===sj.name.toLowerCase()) sj.name=name;
      if (i.SubjectOrder && sj.order===999) sj.order=Number(i.SubjectOrder)||999;
      var a={mode: rv ? 'Revaluation' : (sj.tries++ ? 'Supplementary' : 'Regular'), exam:exam, grade:gradeOf(i), cat:g};
      sj.att.push(a); c.att[k]=a;
      if (!sj.cleared && g==='pass') sj.cleared=a;
    });
  });
  return order.map(function(k){ return subs[k]; });
}
function subjectsHtml(subs){
  if (!subs.length) return '';
  subs.sort(function(a,b){ var x=parseInt(a.sem,10), y=parseInt(b.sem,10); if (x!==y && !isNaN(x) && !isNaN(y)) return x-y; return a.order-b.order; });
  var done=0; subs.forEach(function(s){ if (s.cleared) done++; });
  return '<details open class="mb-3 bg-white border rounded-lg"><summary class="px-3 py-2 text-sm font-semibold cursor-pointer">Subject-wise status &ndash; '
    + done + ' of ' + subs.length + ' cleared' + (done<subs.length ? ', ' + (subs.length-done) + ' pending' : '') + '</summary>'
    + '<div class="px-3 pb-1 text-xs text-gray-500">Regular = first attempt, Supplementary = a later attempt, Revaluation = RV result (worked out from the order of release). Attempts are listed oldest first.</div>'
    + '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-left text-gray-500"><th class="px-3 py-1">Sem</th><th class="px-3 py-1">Subject</th><th class="px-3 py-1">Cleared in</th><th class="px-3 py-1">Attempts</th></tr></thead><tbody>'
    + subs.map(function(s){
        return '<tr class="border-t ' + (s.cleared ? '' : 'bg-red-50') + '"><td class="px-3 py-1">' + esc(s.sem) + '</td><td class="px-3 py-1">' + esc(titleCase(s.name)) + '</td>'
          + '<td class="px-3 py-1 whitespace-nowrap ' + (s.cleared ? 'text-green-700' : 'text-red-700 font-semibold') + '">' + (s.cleared ? esc(attText(s.cleared)) + ' (' + esc(s.cleared.grade) + ')' : 'Not cleared yet') + '</td>'
          + '<td class="px-3 py-1">' + s.att.map(function(a){ return esc(a.grade) + ' <span class="text-gray-400">(' + esc(SHORT[a.mode] + (a.exam ? ' ' + a.exam : '')) + ')</span>'; }).join(' &rarr; ') + '</td></tr>'; }).join('')
    + '</tbody></table></div></details>';
}
var HEAD = {SubjectOrder:'#', SubjectName:'Subject', __attempt:'Attempt, exam'};
function renderCards(cards){
  var subs = SHOW_ALL ? buildAttempts(cards) : (cards.forEach(function(c){ c.att={}; }), []);
  $('subjects').innerHTML = subjectsHtml(subs);
  var sums = cards.map(summarize);
  $('summary').innerHTML = cards.length>1 ? '<div class="flex flex-wrap gap-1.5 mb-3"><span class="text-xs text-gray-500 py-1">In order of release:</span>'
    + cards.map(function(c,n){ var s=sums[n];
      return '<a href="#card-'+n+'" title="'+esc(s.fails.map(function(f){return f.name+' ('+f.grade+')'+(f.by?' - cleared '+f.by.date+' with '+f.by.grade:'');}).join('; '))+'" class="text-xs px-2 py-1 rounded hover:opacity-80 '+(s.verdict?s.verdict[1]:'bg-gray-100 text-gray-700')+'">'
        + esc(c.label.replace('Regular and Backlog','R&B').replace('Revaluation','RV')) + ' S' + esc(c.sem) + ' &middot; ' + esc(fmtDate(c.date))
        + (s.verdict ? ' &middot; ' + s.verdict[0] : '') + '</a>'; }).join('') + '</div>' : '';
  $('cards').innerHTML = cards.map(function(c,n){
    var s=sums[n], cols=[], first=['SubjectOrder','SubjectName','Subject','Grade'];
    first.forEach(function(k){ if (c.items.some(function(i){return k in i;})) cols.push(k); });
    c.items.forEach(function(i){ Object.keys(i).forEach(function(k){ if (!HIDE[k] && cols.indexOf(k)<0) cols.push(k); }); });
    if (SHOW_ALL && cols.indexOf('Grade')>-1) cols.splice(cols.indexOf('Grade')+1, 0, '__attempt');
    var counts = [c.items.length+' paper(s)'];
    if (s.pass) counts.push(s.pass+' pass'); if (s.fail) counts.push(s.fail+' fail/abs'+(s.cleared?' ('+s.cleared+' cleared later)':'')); if (s.inc) counts.push(s.inc+' incomplete'); if (s.nc) counts.push(s.nc+' no change');
    return '<section id="card-'+n+'" class="bg-white border rounded-lg overflow-hidden scroll-mt-4">'
      + '<div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-2 border-b bg-gray-50">'
      + '<span class="font-semibold text-sm">' + esc(c.label) + (c.sem ? ' &ndash; Sem ' + esc(c.sem) : '') + '</span>'
      + (c.latest ? '<span class="text-xs px-1.5 py-0.5 rounded bg-blue-100 text-blue-800">Latest</span>' : '')
      + (s.verdict ? '<span class="ml-auto text-xs px-2 py-0.5 rounded ' + s.verdict[1] + '">' + s.verdict[0] + '</span>' : '')
      + '<div class="w-full text-xs text-gray-500">' + esc([fmtDate(c.date), c.title].filter(Boolean).join(' - ')) + '</div>'
      + '<div class="w-full text-xs text-gray-400">' + esc(counts.join(' | ')) + '</div>'
      + s.fails.map(function(f){ return '<div class="w-full text-xs ' + (f.by?'text-blue-700':'text-red-700') + '">' + (f.by?'Cleared later: ':'Failed: ')
          + esc(f.name) + ' (' + esc(f.grade) + ')' + (f.by ? ' &rarr; ' + esc(f.by.grade) + ' on ' + esc(f.by.date) : '') + '</div>'; }).join('')
      + '</div>'
      + '<div class="overflow-x-auto"><table class="w-full text-xs"><thead><tr class="text-left text-gray-500">'
      + cols.map(function(k){return '<th class="px-3 py-1 font-medium">' + esc(HEAD[k]||pretty(k)) + '</th>';}).join('')
      + '</tr></thead><tbody>'
      + c.items.map(function(i,ri){ return '<tr class="border-t' + (cat(i)==='fail' ? (c.clr[ri] ? ' bg-blue-50' : ' bg-red-50') : '') + '">' + cols.map(function(k){
          return '<td class="px-3 py-1 ' + (k==='Grade'?'whitespace-nowrap '+gradeClass(gradeOf(i)):'') + '">' + (k==='__attempt' ? esc(attText(c.att[ri])) : esc(k==='Grade' ? gradeText(i) : cell(i[k]))) + '</td>'; }).join('') + '</tr>'; }).join('')
      + '</tbody></table></div></section>';
  }).join('');
  window.__cards = cards;
}

function show(which){
  var src = which==='all' ? state.all : state.latest;
  var lb = state.latest.latest && state.latest.latest.data && state.latest.latest.data.batch; LATEST_BATCH = lb ? (lb._id||lb.title||'') : '';
  var parts = [collect(src.latest)];
  if (which==='all' && src.extra) parts.push(collect(src.extra));
  var groups = [], meta = {};
  parts.forEach(function(p){ groups = groups.concat(p.groups); Object.keys(p.meta).forEach(function(k){ if(!(k in meta)) meta[k]=p.meta[k]; }); });
  var chosen = which==='all' ? groups : firstGroup(parts[0]);
  var firstItem = (groups[0]&&groups[0].items[0]) || {};
  var name = firstItem.StudentName || meta.StudentName || '', course = firstItem.Course || firstItem.CourseName || meta.Course || '';
  var d = decode(state.reg);
  $('student').innerHTML = (name||course||d) ? '<div class="bg-white border rounded-lg p-4"><div class="text-lg font-semibold">' + esc(name||'Student') + '</div>'
    + '<div class="text-sm text-gray-600">' + esc(state.reg) + (course?' \\u00b7 '+esc(course):'') + '</div>'
    + (d?'<div class="text-xs text-gray-500 mt-1">' + esc(d) + '</div>':'') + '</div>' : '';
  if (!chosen.length) { $('cards').innerHTML=''; $('msg').innerHTML='<span class="text-red-600">No result data returned for this number.</span>'; return; }
  SHOW_ALL = which==='all';
  renderCards(buildCards(chosen));
  var note = '';
  if (which==='all') {
    note = src.extraConfigured ? (src.extraError ? '<span class="text-amber-700">Previous-results failed: ' + esc(src.extraError) + '. Showing everything from latest-result.</span>' : 'Showing every result found, including previous semesters.')
      : 'Showing every result group in the latest-result response. To also pull older semesters, start the app with <code>--all-url</code> (see top of aknu-results-app.js).';
  } else if (groups.length>1) note = groups.length + ' result groups available - click Show All Results.';
  $('msg').innerHTML = '<span class="text-gray-600">' + note + '</span>';
  $('csvBtn').classList.toggle('hidden', which!=='all'); $('printBtn').classList.toggle('hidden', which!=='all');
  $('raw').textContent = JSON.stringify(which==='all' ? {latest:src.latest, extra:src.extra} : src.latest, null, 2);
  $('rawBox').classList.remove('hidden');
  state.view = which;
}

async function api(path){
  var r = await fetch(path), j = await r.json().catch(function(){return {};});
  if (!r.ok || !j.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}
async function search(){
  var reg = $('reg').value.replace(/\\s+/g,'');
  if (!/^\\d{8,14}$/.test(reg)) { $('msg').innerHTML='<span class="text-red-600">Enter a valid registration number (digits only).</span>'; return; }
  $('searchBtn').disabled = true; $('msg').textContent = 'Fetching...'; $('cards').innerHTML=''; $('student').innerHTML='';
  $('actions').classList.add('hidden'); $('rawBox').classList.add('hidden');
  state = {reg:reg, latest:null, all:null, view:'latest'};
  try { state.latest = await api('/api/latest?reg=' + reg); $('msg').textContent=''; show('latest'); $('actions').classList.remove('hidden'); }
  catch (e) { $('msg').innerHTML = '<span class="text-red-600">' + esc(e.message) + '</span>'; }
  $('searchBtn').disabled = false;
}
async function showAll(){
  $('allBtn').disabled = true; $('msg').textContent = 'Fetching all results...';
  try { if (!state.all) state.all = await api('/api/all?reg=' + state.reg); show('all'); }
  catch (e) { $('msg').innerHTML = '<span class="text-red-600">' + esc(e.message) + '</span>'; }
  $('allBtn').disabled = false;
}
function csv(){
  var cards = window.__cards || [], cols = ['Group','Semester','Attempt','Exam'], rows = [];
  cards.forEach(function(c){ c.items.forEach(function(i){ Object.keys(i).forEach(function(k){ if (!HIDE[k] && cols.indexOf(k)<0) cols.push(k); }); }); });
  cards.forEach(function(c){ c.items.forEach(function(i,ri){ rows.push(cols.map(function(k){
    var v = k==='Group'?c.label : k==='Semester'?c.sem : k==='Attempt'?(c.att&&c.att[ri]?c.att[ri].mode:'') : k==='Exam'?(c.att&&c.att[ri]?c.att[ri].exam:'') : k==='Grade' ? gradeText(i) : cell(i[k]); v = v==null?'':String(v);
    return /[",\\n]/.test(v) ? '"'+v.replace(/"/g,'""')+'"' : v; }).join(',')); }); });
  var blob = new Blob(['\\ufeff'+cols.join(',')+'\\n'+rows.join('\\n')], {type:'text/csv'}), a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = state.reg + '-results.csv'; a.click();
}
$('searchBtn').onclick = search;
$('reg').addEventListener('keydown', function(e){ if (e.key==='Enter') search(); });
$('allBtn').onclick = showAll;
$('csvBtn').onclick = csv;
</script>
</body></html>`;

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type + '; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  };
  if (u.pathname === '/') return send(200, PAGE, 'text/html');
  if (u.pathname === '/api/latest' || u.pathname === '/api/all') {
    const reg = (u.searchParams.get('reg') || '').trim();
    if (!/^\d{8,14}$/.test(reg)) return send(400, { ok: false, error: 'Enter a valid registration number (digits only).' });
    try {
      const latest = await fetchJson(fill(LATEST_URL, reg));
      if (u.pathname === '/api/latest') return send(200, { ok: true, latest });
      let extra = null, extraError = null;
      const { sem, batch } = findParams(latest);
      if (!sem || !batch) {
        const d = latest && latest.data;
        extraError = 'Could not find ' + (!sem ? 'semester' : 'batch id') + ' in the latest-result response (keys: '
          + (d && typeof d === 'object' ? Object.keys(d).join(', ') : 'none') + ')';
      } else {
        try { extra = await fetchJson(fill(ALL_URL, reg, sem, batch)); } catch (e) { extraError = e.message; }
      }
      return send(200, { ok: true, latest, extra, extraConfigured: true, extraError });
    } catch (e) {
      return send(502, { ok: false, error: 'Could not reach the AKNU API: ' + e.message });
    }
  }
  send(404, { ok: false, error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('AKNU results app running at http://localhost:' + PORT);
  console.log('Older results: ' + ALL_URL);
});
