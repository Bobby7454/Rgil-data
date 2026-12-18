// ==UserScript==
// @name         RGIL Fee Counter -> Records Sync (Exam Fees)
// @namespace    rgil
// @version      1.0
// @description  Sends Exam Fee, UG Exam Fee and UG Supply Fee receipts to the local RGIL records app
// @match        https://www.rgil.in/Office/*
// @match        https://rgil.in/Office/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      192.168.1.7
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  // ---- CONFIG: change these two lines ----
  // Records server PC (local network). Keep the @connect line above in sync with this IP.
  var TRACKER_URL = 'http://192.168.1.7:3000/api/exam-fees';
  var API_KEY = 'change-me';
  // ----------------------------------------

  var TRACKED = {
    'Exam Fee': 'Regular',
    'UG Exam Fee': 'Regular',
    'UG Supply Fee': 'Supplementary'
  };
  var PENDING_KEY = 'rgil_pending_roll';

  function txt(el) { return el ? el.textContent.replace(/\s+/g, ' ').trim() : ''; }
  function money(s) { var n = parseFloat(String(s).replace(/[^0-9.]/g, '')); return isNaN(n) ? 0 : n; }
  function isoDate(d) { var m = /(\d{2})-(\d{2})-(\d{4})/.exec(d); return m ? m[3] + '-' + m[2] + '-' + m[1] : d; }

  function toast(msg, ok) {
    var d = document.createElement('div');
    d.textContent = msg;
    d.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:99999;padding:10px 14px;border-radius:9px;' +
      'font:600 13px system-ui,sans-serif;color:#fff;box-shadow:0 6px 16px rgba(0,0,0,.25);background:' +
      (ok ? '#047857' : '#b91c1c');
    document.body.appendChild(d);
    setTimeout(function () { d.remove(); }, ok ? 3000 : 7000);
  }

  function field(doc, label) {
    var smalls = doc.querySelectorAll('.panel-body small');
    for (var i = 0; i < smalls.length; i++) {
      if (txt(smalls[i]).toLowerCase() === label.toLowerCase()) {
        return txt(smalls[i].parentElement.querySelector('strong'));
      }
    }
    return '';
  }

  function studentHead(doc) {
    var h2s = doc.querySelectorAll('.panel-head h2');
    for (var i = 0; i < h2s.length; i++) {
      var m = /^(.*?)\s+\u2014\s+(\S+)$/.exec(txt(h2s[i]));
      if (m && h2s[i].closest('.panel').querySelector('.panel-body.grid-3')) {
        return { name: m[1], roll: m[2] };
      }
    }
    return null;
  }

  function parse(doc) {
    var sh = studentHead(doc);
    var recent = null;
    doc.querySelectorAll('.panel').forEach(function (p) {
      var h = p.querySelector('.panel-head h2');
      if (h && /^Recent Receipts for/i.test(txt(h))) recent = p;
    });
    if (!sh || !recent) return [];

    var base = {
      student_name: sh.name,
      roll_no: sh.roll,
      father_name: field(doc, 'Father Name'),
      course: field(doc, 'Course & Program'),
      batch: field(doc, 'Batch'),
      fee_student_id: (doc.querySelector('input[name="student_id"]') || {}).value || ''
    };

    var out = [];
    var ay = '';
    recent.querySelectorAll('tbody tr').forEach(function (tr) {
      if (tr.classList.contains('ay-group-row')) {
        var a = /(\d{4}-\d{2})/.exec(txt(tr));
        ay = a ? a[1] : '';
        return;
      }
      var td = tr.children;
      if (td.length < 7) return;

      var link = td[6].querySelector('a');
      var idm = link ? /id=(\d+)/.exec(link.getAttribute('href') || '') : null;
      var common = {
        receipt_id: idm ? idm[1] : '',
        receipt_no: txt(td[0]),
        receipt_date: isoDate(txt(td[1])),
        counter: txt(td[2]),
        payment_mode: txt(td[4].querySelector('.badge')),
        payment_ref: txt(td[4].querySelector('small')).replace(/^Ref:\s*/i, ''),
        academic_year: ay
      };

      function add(head, amount) {
        if (!TRACKED[head]) return;
        out.push(Object.assign({}, base, common, {
          fee_head: head,
          fee_type: TRACKED[head],
          amount: amount
        }));
      }

      var multi = td[3].querySelectorAll('div');
      if (multi.length) {
        multi.forEach(function (d) {
          add(txt(d.querySelector('.badge')), money(txt(d.querySelector('small'))));
        });
      } else {
        add(txt(td[3].querySelector('.badge')), money(txt(td[5])));
      }
    });
    return out;
  }

  function send(items, done) {
    if (!items.length) { if (done) done(true); return; }
    GM_xmlhttpRequest({
      method: 'POST',
      url: TRACKER_URL,
      headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
      data: JSON.stringify({ source: 'fee-counter', items: items }),
      timeout: 8000,
      onload: function (r) {
        var ok = r.status >= 200 && r.status < 300;
        toast(ok ? 'Exam fees synced to records (' + items.length + ')' : 'Records app rejected sync (HTTP ' + r.status + ')', ok);
        if (done) done(ok);
      },
      onerror: function () { toast('Records app not reachable - exam fees not synced', false); if (done) done(false); },
      ontimeout: function () { toast('Records app timed out - exam fees not synced', false); if (done) done(false); }
    });
  }

  // 1) Sync whatever is on the current page (student looked up on the Collect Fee screen).
  send(parse(document));

  // 2) If a tracked fee was just submitted, re-read that student's page and sync it.
  var pending = GM_getValue(PENDING_KEY, '');
  if (pending) {
    fetch('/Office/index.php?q=' + encodeURIComponent(pending), { credentials: 'same-origin' })
      .then(function (r) { return r.text(); })
      .then(function (html) {
        var doc = new DOMParser().parseFromString(html, 'text/html');
        send(parse(doc), function (ok) { if (ok) GM_setValue(PENDING_KEY, ''); });
      })
      .catch(function () { toast('Could not re-read student page for sync', false); });
  }

  // 3) Remember the student when a tracked fee is submitted.
  var form = document.getElementById('officeFeeForm');
  if (form) {
    form.addEventListener('submit', function (e) {
      if (e.defaultPrevented) return;
      var heads = Array.prototype.map.call(form.querySelectorAll('.item-head'), function (s) { return s.value; });
      var sh = studentHead(document);
      if (sh && heads.some(function (h) { return TRACKED[h]; })) {
        GM_setValue(PENDING_KEY, sh.roll);
      }
    });
  }
})();
