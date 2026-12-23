# Examinations Payment Accounting Fix, Candidate Drawer & Soft-Delete Workflow

## Goal

Fix the persistent fee accounting bug in **RGIL Academic Records** where out-of-window historical fee receipts (`OTH-2860`, `OTH-4007`, `OTH-5003`) continue to inflate candidate `Fee Paid` (₹4,000 instead of ₹1,000), force false `Paid` statuses, and leak into **Ready to Issue**. Deliver this cleanly across two gated stages (pausing after Stage 1 for confirmation):

- **Stage 1 (Steps 1–3):** Establish active fee allocations as the single source of truth for all fee totals/statuses/references/acknowledgements/eligibility; run a one-time idempotent startup cleanup migration backed by an automatic database backup and a permanent cleanup report; enforce cache-busting headers for frontend entry HTML; and build the right-side Candidate Drawer with the **Why this status?** breakdown and history/keyboard navigation.
- **Stage 2 (Step 4, after Stage 1 approval):** Add soft-delete with tombstones and recovery on the Fee Counter Receipts Ledger, atomic acknowledgement voiding and `/verify` status updates when linked receipts are deleted, and soft void/hide management for draft/partial acknowledgements.

---

## Decisions & Trade-offs

- **Single Source of Truth:** All displayed `Fee Paid`, `Paid` / `Partially Paid` / `Eligible` status badges, listed receipt numbers/payment references, **Ready to Issue** filtering, acknowledgement snapshots, and external eligibility API responses will be computed exclusively by summing `active` rows in the fee allocation table. Stored status/paid summary columns on registration rows remain synchronized only as derived mirrors and are never read to compute UI or eligibility outcomes. Legacy dual-write to the retired payment mapping table will be stopped cleanly.
- **Strict Paid Rule:** A candidate component (and combined candidate) is `Paid` if and only if active allocated payments for every applicable active component satisfy `allocated >= feeDue` (and when `Apply From` is configured). Empty `Apply From` disables all automatic payment matching and raises an explicit configuration warning on both Notifications and Candidates views.
- **Startup Cleanup Report & Unattended Safety:** Never surface startup migrations as transient toasts. The first cleanup pass creates an atomic pre-migration database backup, prunes out-of-window auto allocations (preserving receipts as `Historical` and leaving `Issued` acknowledgements untouched), logs an audit entry, stores one persisted cleanup report record (`runId`, timestamp, summary counts, and per-student before/after deltas), displays one dismissible banner at the top of the Examinations hub (`Payment cleanup ran on <date>: N receipts became Historical, M students changed status. View report`), and adds one permanent **Payment cleanup report** entry (plus individual **Issued acknowledgement affected by payment cleanup** items) in Needs Attention with CSV export. Once any staff member dismisses the top banner on the server, it clears for all staff while the Needs Attention report stays permanently accessible.
- **Right-Side Slide-Over Candidate Drawer:** Clicking a candidate row opens an inline right-side slide-over drawer while preserving row buttons (`Change`, `Issue Ack`, `Issue Partial Ack`, `Profile`). Clicking the status badge (`Paid` / `Not Paid`) lands directly on the **Why this status?** tab; any other row click opens the **Details** tab. Navigation uses `pushState` (URL carries student id), `Up`/`Down` arrow keys step across the current filtered list via `replaceState`, and `Esc` or browser Back closes the drawer without losing list filters or scroll position.
- **Voiding Acknowledgements on Receipt Deletion (Stage 2):** Deleting a receipt linked to an issued acknowledgement previews affected acknowledgement numbers, student, status shift, and a printed-receipt warning, requiring a mandatory reason and typed confirmation matching the receipt number. Confirming executes one atomic transaction: soft-delete + tombstone the receipt, detach its allocation, mark every linked acknowledgement `Voided` (`Receipt <no> deleted`) while keeping its immutable number/snapshot, show **Voided** on the public `/verify` page, and recompute registrations from remaining active allocations. Reissuing after remaining payments still cover the fee due is explicit via a **Reissue acknowledgement** action and never automatic. Restoring a soft-deleted receipt never revives a voided acknowledgement.
- **Security & Data Integrity Safeguards:** All database mutations run parameterized queries inside transactions guarded by role/permission checks; audit logs capture every manual/migration/delete/void action; public `/verify` output uses strict HTML escaping with zero raw user-string injection; and API keys stay strictly on the server.

---

## Proposed Architecture & Flow

### Stage 1 — Single Source of Truth, Startup Cleanup Migration, Cache Busting & Candidate Drawer

1. **Root Cause & Allocation-Only Read Path (Steps 1 & 2):**
   - Inspect and replace every remaining read of registration table `fee_paid` / `status` / `acknowledgement_no` fields across candidate payload assembly, acknowledgement issuance, eligibility API queries, and registration recalculation with live sums strictly over `active` allocation records joined to non-deleted receipts.
   - Remove legacy dual-writes into the obsolete registration-payments table and stop relying on it during runtime sync or preview checks.
   - Ensure automatic receipt matching strictly enforces the notification's `Apply From .. lastAllowedPaymentDate` window (`isDateInPaymentWindow`), leaving out-of-window receipts classified as `Historical`. When `Apply From` is unset, skip auto-matching completely and return explicit warnings for both Notification management and Candidates views.
   - Recompute registration `feePaid` and `status` directly from active allocations so partial coverage stays `Partially Paid` / `Not Paid` until `allocated >= feeDue`.

2. **Idempotent Startup Migration & Cleanup Reporting (Step 2):**
   - Add an idempotent startup migration system table tracking one-time migration reports and global dismissal state.
   - Before modifying allocation data on startup, run an atomic SQLite `VACUUM INTO` backup copy into the backups directory.
   - Scan active auto-matched allocations across notifications:
     - For students with **no active Issued acknowledgement**, remove out-of-window auto allocations (or allocations under notifications missing `Apply From`), recompute affected registrations strictly from remaining active allocations, and record per-student `beforeStatus -> afterStatus` deltas. Receipts freed up revert cleanly to `Historical`.
     - For students **with an active Issued acknowledgement**, preserve the acknowledgement and its allocations untouched and emit a per-student conflict item (`Issued acknowledgement affected by payment cleanup`) listing the affected receipt numbers.
   - Record one audit log entry and persist the single cleanup report + banner record if not yet recorded; subsequent server restarts detect the completed marker and make zero edits.
   - Expose server endpoints to retrieve the active cleanup banner/report, export its student rows to CSV, and mark the Examinations banner dismissed globally for all staff.
   - Render the dismissible navy/gold cleanup banner at the top of the Examinations hub (`View report` jumps to or opens the report modal/section) and list the permanent **Payment cleanup report** plus any **Issued acknowledgement affected by payment cleanup** entries inside Candidates **Needs Attention**.

3. **Frontend Cache Busting (Step 2):**
   - Update static serving headers in the production Express handler so the HTML entry point (`index.html`) always sends `Cache-Control: no-store, no-cache, must-revalidate` while hashed Vite asset bundles keep long-lived cache headers, preventing stale cached frontend code from lingering after deploys.

4. **Right-Side Slide-Over Candidate Drawer & "Why this status?" Panel (Step 3):**
   - Build a lightweight right-side slide-over Candidate Drawer component styled in flat navy and gold matching the existing table and acknowledgement UI (`tabular-nums`, crisp hairline borders, unboxed metadata separators).
   - Server payload enrichment (or dedicated candidate-breakdown endpoint/data in the drawer): return every non-deleted (and deleted, flagged explicitly as deleted) receipt belonging to the student matching or relevant to the notification's fee types, along with window bounds (`applyFrom`, `windowEndDate`, fee schedule breakdown), allocated amounts per receipt, and structured per-receipt decision status + reason:
     - `Counted` — allocated to this notification (showing amount + allocation kind/semester).
     - `Not counted` — `Before Apply From (<date>)`, `After last allowed payment date (<date>)`, `Apply From not configured on notification`, `Already allocated to another notification (<title>)`, `Wrong fee type (<feeHead / feeType>)`, or `Deleted (<reason>)`.
   - Wire row click interactions in the Candidates list:
     - Clicking anywhere on a row outside action buttons opens the drawer on the **Details** tab.
     - Clicking the candidate status badge opens the drawer directly on the **Why this status?** tab.
     - Action buttons (`Change`, `Issue Ack`, `Issue Partial Ack`, `Profile`) stop propagation and keep their exact existing behavior.
   - Wire URL & history integration:
     - Opening the drawer uses `pushState` with the candidate student id (`candId` / `candTab`) in the route query so `Esc` and browser `Back` close the drawer and preserve filters, open collapsible groups, and row scroll/highlight state.
     - `Up` / `Down` arrow key listeners step through the currently visible sorted/filtered candidate list using `replaceState`, maintaining the active tab (`Details` or `Why this status?`).

---

### Stage 2 — Fee Receipt Soft Delete, Tombstones & Acknowledgement Voiding *(Starts Only After Stage 1 Confirmation)*

1. **Database Schema & Receipt Soft-Delete Model:**
   - Extend the exam fee ledger schema with soft-delete metadata (`deleted_at`, `deleted_by`, `delete_reason`) and an indexed tombstone ledger table keyed by normalized counter receipt identifiers (`receipt_id`, `receipt_no`, `payment_ref`) plus restore metadata.
   - Extend acknowledgements with `hidden_at`, `hidden_by`, `hide_reason`, and `replaces_ack_id` / `replaces_ack_no` tracking.

2. **Delete Preview, Atomic Single & Bulk Soft-Delete, Tombstones & Sync Ignore:**
   - Add a delete-preview endpoint calculating all impacted active allocations, affected student registrations (`beforeStatus -> afterStatus`), and any linked active **Issued** acknowledgements (with a printed-receipt warning and typed receipt-number confirmation requirement when an issued acknowledgement is impacted).
   - Add atomic single and bulk soft-delete endpoints requiring a mandatory `deleteReason`:
     - Soft-delete receipt(s), write tombstones, detach allocations, write per-action audit logs, and recompute registrations strictly from remaining active allocations.
     - When any linked acknowledgement was `Issued`, mark the entire acknowledgement `Voided` (`Receipt <no> deleted`), preserve its immutable number/snapshot, record `Voided` status for public `/verify`, and flag students whose remaining allocations no longer cover dues under **Acknowledgement voided - payment missing** in Needs Attention. If remaining allocations still cover dues, keep registration `Paid` and surface **Reissue acknowledgement** inside the Candidate Drawer (creating a new acknowledgement linked to the replaced number).
   - Update counter sync ingestion (`POST /api/exam-fees`) and `Resync`: skip tombstoned receipts silently instead of re-inserting, tally them in the `ignored` count, and only resume accepting a receipt after an admin explicitly restores it (clearing its active tombstone without reviving any previously voided acknowledgement).
   - Update totals, matching, candidate lists, notifications summaries, and Excel/CSV exports to exclude deleted receipts by default unless an explicit **Include deleted** export toggle is enabled. Add a **Show deleted** filter and **Restore** action in the Fee Counter Receipts Ledger.

3. **Public `/verify` Page & Void/Hide Draft or Partial Acknowledgements:**
   - Add a public server-rendered `/verify` route accepting an acknowledgement number or verification token, displaying valid issued details or a clear **VOIDED — NOT VALID** state (with void reason/date) using escaped HTML bindings.
   - Add a **Delete draft / partial acknowledgement** action on draft/partial acknowledgements that marks them `Voided` and `hidden_at` (preserving audit trail and excluding hidden records from the default Acknowledgements list unless a `Show hidden / voided` toggle is active).

---

## Verification Plan

### Stage 1 Automated & Real-Data Verification
- Build a comprehensive real-data test suite matching the exact reported regression scenario (`Apply From = 2026-10-13`, last allowed date in Nov/Dec 2026) with student `249029700006` (LL.B. 2024–27, Sem 5) having pre-existing legacy/out-of-window allocations for `OTH-2860` (`2025-09-15`), `OTH-4007` (`2026-01-24`), `OTH-5003` (`2026-06-18`), and in-window `OTH-5982` (`2026-10-30`), plus students `259029700032` (`OTH-6028` only vs earlier receipts) and `259029700005` (`OTH-6022` only vs earlier receipts):
  - Verify startup cleanup migration runs cleanly after backup, converts pre-`2026-10-13` receipts to `Historical`, keeps `249029700006` at **Fee Paid ₹1,000** (`OTH-5982` only), preserves any protected `Issued` acknowledgement with a Needs Attention conflict entry, and creates exactly one cleanup report (re-running startup migration produces zero extra writes or duplicate reports).
  - Verify `apply_from = ""` triggers zero automatic payment matching and surfaces warning flags.
  - Verify partial allocations (`allocated < feeDue`) never render `Paid` and never appear in **Ready to Issue**, whereas `allocated >= feeDue` passes strictly.
  - Verify candidate **Why this status?** endpoint/payload returns exact reasons for every receipt (`Counted`, `Before Apply From`, `After last date`, `Already allocated elsewhere`, `Wrong fee type`).
  - Verify production HTML response sets `Cache-Control: no-store, no-cache, must-revalidate`.
  - Verify `npx tsx --test tests/*.test.ts`, Vite production build, and `tsc --noEmit` all pass.

### Stage 2 Verification *(after Stage 1 confirmation)*
- Test single and bulk receipt soft-deletion with mandatory reason, tombstone ignore on subsequent `POST /api/exam-fees` live sync and `Resync`, and manual restore behavior (resuming future sync without reviving voided acknowledgements).
- Test deleting an allocated receipt linked to an `Issued` acknowledgement: verify preview payload, typed confirmation enforcement, atomic voiding (`Receipt <no> deleted`), `/verify` HTML output showing `Voided`, Needs Attention flag (`Acknowledgement voided - payment missing`) when underpaid, and explicit `Reissue acknowledgement` linkage when remaining receipts cover dues.
- Test **Delete draft / partial acknowledgement** soft void + hide lifecycle and exports with/without **Include deleted**.
- Re-run full test suite, build, and `tsc --noEmit`.
