# Durable collections: the first-caller trial

This is the trial that the shortlist sets as the gate for durable collections ([storage-offerings-research.md](storage-offerings-research.md),
entry 1, plan card 65). It writes down one real app's needs and the revision-checked write Media would have to add.
It is research, not a product: nothing here is built, switched on or priced, and no route or setting changes.

## The first caller

- **App:** the event subscriber in OpenVibe.Examples, `examples/event-subscriber/subscriber.js`. It follows
  OpenVibe.Events topics, by pull or realtime, and must not lose or double-handle an event.
- **Why this app:** it is the OpenVibe app that keeps its state in a local file and not in a database:
  `createCursorStore` keeps `{ pull: <cursor>, realtime: <cursor> }` in `data/cursor.json`, replaced by a rename.
  The first-party services all have their own PostgreSQL, so they are not the caller durable collections are for.
- **What breaks today:** the file lives on one disk. A new host or container starts with no cursor and either replays
  history or skips it. Two copies of the app, as in a redeploy that overlaps, both write the file and the last rename
  wins, so a cursor can move back. A collection would keep the cursor off the disk, and the revision check would make
  the second copy lose instead of overwrite.

## Its needs

- **Records:** one record per subscriber, under its own key (`cursors/<subscriber name>`), a JSON object with the two
  cursors and a `rev` counter. Well under 1 KB.
- **Owner:** the project. The record holds only Events' opaque cursors: no person's data, so no consent, export or
  Forget is needed for this caller.
- **Reads:** one read by key at start, to resume.
- **Writes:** a write after each handled page (pull) or each handled event (realtime), and never when the cursor did not
  change. Each write is one Media write request, so a busy subscriber makes many small requests: saving per page, as
  pull mode already can, keeps the count down.
- **Create:** the first write must create the record only if it is not there yet, so two new copies cannot both start.
- **Update:** every later write must name the revision it read, and must fail if another copy wrote since.
- **On a conflict:** the cursors are opaque (ADR-042), so the app must never merge or compare them. The copy that loses
  stops, reads the record again and resumes from the cursor it finds. The handler is already idempotent on `event_id`,
  so this replays at most what the winner had not yet saved.
- **Not needed:** listing by prefix, deleting by prefix, expiry, holds, more than one record, or replay. Events keeps the
  stream and its replay; the collection keeps only where this app is in it.
- **Deletion:** the record is deleted through Media's one path, like any object, and stays restorable for Media's
  deleted-object retention period. Deleting it never touches the zone or any other object.

## What the trial found

Media's S3 surface cannot run this today. `GetObject` and `HeadObject` honor `If-Match` and `If-None-Match`, and a copy
honors the `x-amz-copy-source-if-*` conditions, but `PutObject` ignores `If-Match` and `If-None-Match`: a write always
replaces the object. A subscriber that sent them would get an unchecked overwrite and never know it. So the gate is
not passed yet: it waits for the write below.

The ETag Media returns is the MD5 of the bytes, not a counter. Two writes of the same bytes have the same ETag. That is
safe for this caller only because each record carries its own `rev`, so no two writes have the same bytes. A general
collection must say the same: keep a `rev` in the record, or Media must give a real revision.

## The revision-checked write Media would have to add

The S3 conditional write, as the AWS SDK for JavaScript v3 already sends it (`IfMatch` and `IfNoneMatch` on
`PutObjectCommand`), so a caller needs no OpenVibe client of its own:

1. **Create only:** `If-None-Match: *` writes only if no live object has the key. If one has, the answer is
   `412 PreconditionFailed` and nothing changes.
2. **Replace only the revision read:** `If-Match: "<etag>"` writes only if the live object's ETag is that one. Another
   ETag answers `412 PreconditionFailed`; no live object answers `404 NoSuchKey`. Nothing changes in either case.
3. **Any other `If-None-Match` value** on a write answers `501 NotImplemented`, as S3 does, and is never ignored.
4. **Checked at the commit, under the lock:** the check reads the key's live object after the tenant's quota lock is
   held, in the same transaction that replaces it. Today `commitObject` reads the previous object before
   `checkQuota` takes that lock, so two writers that read the same ETag would both pass, and the second would fail on
   the live-key unique index as an `InternalError`. The read must move after the lock. A check before the body
   arrives may refuse early, but only the one at the commit decides.
5. **The same rules for every write path:** `PutObject`, `CompleteMultipartUpload` and the destination of
   `CopyObject` all end in `commitObject`, so all three honor the condition there.
6. **Holds still win:** a held object is never replaced, whatever the condition says (`AccessDenied`, as today).
7. **On success** the answer carries the new ETag, which the caller sends with its next write.
8. **On refusal** the received bytes are dropped, and the request counts as a write with an error,
   `media.s3.precondition_failed`, in the zone's usage, like any refused request.
9. **Zone changes nothing.** Zone keeps no copy of any record or revision, and no new route or capability. The check is
   Media's, in Media's one commit path.

## Next

- Media adds the write above, with an AWS SDK test of each rule, including two writers racing on one ETag.
- Then the subscriber can keep its cursor in a zone in a sandbox project, and the trial is run again against the real
  write. Only if it passes there does the shortlist's gate for durable collections count as met.
