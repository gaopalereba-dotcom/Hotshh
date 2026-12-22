# Security Specification & Payload-First TDD (`security_spec.md`)

## 1. Data Invariants
1. **No PII Exposure**: `catalogueTracks` holds strictly public release metadata (no emails, phone numbers, or addresses).
2. **Verified Admin Writes Only**: Only a verified Firebase Auth admin (`email_verified == true && email == 'gaomolefe016@gmail.com'` or an existing `/admins/{uid}` doc) may `create`, `update`, or `delete` documents in `catalogueTracks`.
3. **Strict Public Read Gate**: Visitors may `get`/`list` documents in `catalogueTracks` only when `resource.data.isPublic == true`. Non-public drafts are readable only by verified admins.
4. **Strict Schema & Bounds**: Every document in `catalogueTracks` must match exact allowed keys (`hasAll` + `hasOnly`), string length limits, safe URL prefixes (`http://` or `https://`), allowed `origin` enum, and valid `releaseYear` regex.
5. **Immutable Provenance & Server Timestamps**: `createdByUid` must equal `request.auth.uid` on create and never change on update. `createdAt` must equal `request.time` on create and remain immutable on update. `updatedAt` must equal `request.time` on create and update.
6. **ID Poisoning Guard**: Every single-document operation (`get`, `create`, `update`, `delete`) validates `isValidId()` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).
7. **Admin Allowlist Protection**: `/admins/{adminId}` is readable only by the owner UID or an existing admin; client writes are completely forbidden.

## 2. The "Dirty Dozen" Payloads (Expected: `PERMISSION_DENIED`)
1. **Unauthenticated Create**: Anonymous visitor posts a track to `/catalogueTracks/trk_unauth`.
2. **Non-Admin Verified User Create**: Regular signed-in user creates a track in `/catalogueTracks/trk_user`.
3. **Email Spoofing Attack**: User with `email == 'gaomolefe016@gmail.com'` and `email_verified == false` attempts create/update/delete.
4. **Shadow Field Injection**: Admin creates a track with an extra ghost field `{ isVerified: true }`.
5. **Identity Spoofing**: Admin creates a track with `createdByUid: 'someone_else_uid'`.
6. **Invalid Document ID**: Admin creates `/catalogueTracks/bad id with spaces!@#` or a 200-char ID.
7. **XSS Audio/Link URL**: Admin attempts to store `audioUrl: 'javascript:alert(1)'` or `linkUrl: 'data:text/html,foo'`.
8. **Oversized Payload / DoW**: Admin sends `title` with 500 characters (> 140) or `audioUrl` with 3000 characters (> 2048).
9. **Client Timestamp Forgery**: Admin supplies a client timestamp instead of `request.time` for `createdAt` or `updatedAt`.
10. **Immutable Field Tampering**: Admin updates an existing track attempting to change `createdByUid` or `createdAt`.
11. **Unrestricted List Draft Leak**: Non-admin executes `list` query on `catalogueTracks` without `where('isPublic', '==', true)`.
12. **Self-Assigned Admin Escalation**: Regular user attempts `create` on `/admins/{theirUid}`.

## 3. Verification Matrix
| Collection | `get` | `list` | `create` | `update` | `delete` |
| --- | --- | --- | --- | --- | --- |
| `/catalogueTracks/{trackId}` | `isValidId` + (`isPublic == true` or `isAdmin`) | `resource.data.isPublic == true` or `isAdmin` | `isAdmin` + `isValidId` + `isValidCatalogueTrack` + `createdByUid == uid` + `request.time` | `isAdmin` + `isValidId` + `isValidCatalogueTrack` + `hasOnly` action + immutable `createdAt`/`createdByUid` + `request.time` | `isAdmin` + `isValidId` |
| `/admins/{adminId}` | `isValidId` + (`isOwner` or `isAdmin`) | `false` | `false` | `false` | `false` |
| `/{document=**}` | `false` | `false` | `false` | `false` | `false` |
