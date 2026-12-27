# Firestore Security Specification

## 1. Data Invariants
1. Every document in `/chat_users/{userId}` MUST belong to `request.auth.uid == userId`, with `request.auth.token.email_verified == true` and `incoming().email == request.auth.token.email`.
2. `uid`, `email`, and `firstLoginAt` on `/chat_users/{userId}` are immutable after creation; `firstLoginAt` and `lastLoginAt` MUST equal `request.time` on create, and `lastLoginAt` MUST equal `request.time` on update.
3. Only the verified Admin (`request.auth.token.email == 'mostofarenew@gmail.com' && request.auth.token.email_verified == true`) may `list` `/chat_users` or read/write `/settings/{settingId}`. Regular signed-in users may ONLY `get` their own `/chat_users/{request.auth.uid}` document.
4. No unauthenticated reads or writes are permitted anywhere; `/test/connection` is a strictly bounded read-only probe disallowed for writes.

## 2. Dirty Dozen Attack Payloads (Must Return PERMISSION_DENIED)
1. Unauthenticated `get` on `/chat_users/uid1` -> DENIED (`!isSignedIn()`).
2. Unauthenticated `list` on `/chat_users` -> DENIED.
3. Authenticated non-admin `list` on `/chat_users` (PII scraping) -> DENIED (`!isAdmin()`).
4. Authenticated non-admin `get` on `/chat_users/otherUid` -> DENIED (`!isOwner(userId)`).
5. Create `/chat_users/uid1` with `email_verified == false` -> DENIED.
6. Create `/chat_users/uid1` with spoofed `uid: "otherUid"` -> DENIED.
7. Create `/chat_users/uid1` with spoofed `email: "other@example.com"` -> DENIED.
8. Create `/chat_users/uid1` with shadow field `isAdmin: true` -> DENIED (`hasOnly` check).
9. Create `/chat_users/uid1` with oversized `displayName` (>160 chars) or junk doc ID (>128 chars / invalid chars) -> DENIED.
10. Update `/chat_users/uid1` attempting to change immutable `firstLoginAt` or `email` -> DENIED (`affectedKeys().hasOnly(...)` + equality check).
11. Update `/chat_users/uid1` with client-forged `lastLoginAt` != `request.time` -> DENIED.
12. Non-admin read or write on `/settings/sheetSync` -> DENIED.
