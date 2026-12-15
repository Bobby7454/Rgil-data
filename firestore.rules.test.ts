// Firestore Rules Test Specification covering the Dirty Dozen payloads.
// Intended for verification against the Firebase Rules Emulator when running security tests.

export const DIRTY_DOZEN_CASES = [
  { name: '1. Unauthenticated read on /students/21082014', expected: 'PERMISSION_DENIED' },
  { name: '2. Unverified email write on /students/21082014', expected: 'PERMISSION_DENIED' },
  { name: '3. Spoofed admin email with email_verified=false', expected: 'PERMISSION_DENIED' },
  { name: '4. Cross-owner PII read on /students/21082014', expected: 'PERMISSION_DENIED' },
  { name: '5. Blanket list query without ownerId filter by non-admin', expected: 'PERMISSION_DENIED' },
  { name: '6. Identity spoofing ownerId on create', expected: 'PERMISSION_DENIED' },
  { name: '7. Shadow field injection (isVerified: true)', expected: 'PERMISSION_DENIED' },
  { name: '8. ID poisoning (>128 chars or invalid chars)', expected: 'PERMISSION_DENIED' },
  { name: '9. Value poisoning (string cgpa or 10KB fullName)', expected: 'PERMISSION_DENIED' },
  { name: '10. Timestamp forgery (createdAt != request.time)', expected: 'PERMISSION_DENIED' },
  { name: '11. Immutable field tampering (updating ownerId)', expected: 'PERMISSION_DENIED' },
  { name: '12. Privilege escalation on /admins/{uid}', expected: 'PERMISSION_DENIED' },
] as const;
