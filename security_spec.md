# RGIL Student Records Security Specification

## 1. Data Invariants
1. Default-deny catch-all at `/databases/{database}/documents/{document=**}`.
2. All reads and writes require verified authentication (`request.auth != null` and `request.auth.token.email_verified == true` for writes).
3. All `students`, `results`, and `syncLogs` documents must be scoped to `ownerId == request.auth.uid` (or accessed by a verified admin via `isAdmin()`).
4. Path variables (`studentId`, `resultId`, `logId`, `adminId`) must match `^[a-zA-Z0-9_\-]+$` and be `<= 128` characters.
5. Every string property has explicit `.size()` upper bounds matching `firebase-blueprint.json`.
6. Creation requires exact key allowlisting (`hasAll` + `hasOnly`) and server-verified timestamps (`createdAt == request.time`, `updatedAt == request.time`).
7. Updates use action-based `affectedKeys().hasOnly(...)` branches wrapped by `isValid[Entity](incoming())`, preserving immutable `id`, `ownerId`, and `createdAt`, and requiring `updatedAt == request.time`.
8. PII (`mobile`, `parentMobile`, `email`, `aadhaarMasked`, `doorStreet`, etc.) in `students` is readable only by the document owner or a verified admin (`isOwner() || isAdmin()`).
9. List queries explicitly enforce `resource.data.ownerId == request.auth.uid || isAdmin()` on `students`, `results`, and `syncLogs`.

## 2. The "Dirty Dozen" Adversarial Payloads
1. **Unauthenticated read on `/students/21082014`**: Must return `PERMISSION_DENIED`.
2. **Unverified email write on `/students/21082014`** (`email_verified: false`): Must return `PERMISSION_DENIED`.
3. **Admin email spoof with `email_verified: false`**: Must return `PERMISSION_DENIED`.
4. **Cross-owner PII read on `/students/21082014`** (`ownerId != request.auth.uid`, non-admin): Must return `PERMISSION_DENIED`.
5. **Blanket list query without owner constraint**: Non-admin listing another user's records returns `PERMISSION_DENIED`.
6. **Identity spoofing on create** (`ownerId` set to another UID): Must return `PERMISSION_DENIED`.
7. **Shadow/ghost field injection on create or update** (e.g. `isVerified: true`): Blocked by `hasOnly(...)`.
8. **ID poisoning with oversized or invalid characters** (`studentId` > 128 chars or containing spaces/slashes): Blocked by `isValidId()`.
9. **Value poisoning** (setting `cgpa: "9.4"` string instead of number, or 10KB `fullName`): Blocked by `isValidStudent()`.
10. **Timestamp forgery** (`createdAt` or `updatedAt` != `request.time`): Must return `PERMISSION_DENIED`.
11. **Immutable field tampering on update** (changing `ownerId` or `createdAt`): Must return `PERMISSION_DENIED`.
12. **Privilege escalation on `/admins/{uid}`** (non-admin creating/updating an admin document): Must return `PERMISSION_DENIED`.
