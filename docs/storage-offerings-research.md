# Zone storage and memory offerings: a research shortlist

This is research, not a product. Nothing here is built, switched on or priced. Each entry says what a person would
get, who owns it, how it is deleted, what limits it, and the gate it must pass before anyone builds it.

The ask: the owner's ask of October 3 for storage or memory offerings beyond plain project buckets (plan card 65).

## What Zone is today

- A zone is a private, named bucket of one project environment (README, ADR-031).
- Zone keeps only the zone record. **Media owns the objects, the bytes, the keys and the one deletion path.**
- There is no object versioning in v1. A write to an existing key replaces the object (ADR-031, section 6).
- Deletion is a soft delete for the retention period, then a purge of every copy. A retention hold refuses it
  (ADR-031, section 10).

So every entry below must keep that split: Zone holds records about a thing; Media holds the bytes and deletes them.

## Rules for every entry

- **Owner first.** Each entry names who owns the data: the project, or one person.
- **One way to delete.** Deletion goes through Media's one deletion path. Data owned by one person is in that
  person's account export and is erased with the account (ADR-033).
- **Off by default.** No entry is switched on, sold or priced by this document.

## Shortlist

### 1. Durable collections

- **What:** small JSON records in a zone, read and written by key, listed by prefix, each with a revision number. An
  app keeps its state without running its own database.
- **Owner:** the project. Records are Media objects in the zone; Zone holds only the collection's name and settings.
- **Deletion:** a record is deleted through Media's one path; deleting the collection is deleting its zone.
- **Limits:** v1 has no versioning, so a safe write needs a revision check (write only if the revision still
  matches). Media must add that check; Zone must not keep a second copy. Small records cost more requests than bytes.
- **Gate:** a first real app (the first caller) uses it in a trial and its needs are written down.
- **Status:** research only. Not built, not offered, not priced.

### 2. A consented memory connector, for tests only

- **What:** one person's memory items, kept in a collection, with their source (the same `source` and `source_ref`
  as `ai.memory-item@1`), a revision per item, export in the `ai.memory-export@1` file, an expiry date, and Forget.
- **Owner:** the person who said yes, never the project. Without that yes, nothing is written.
- **Deletion:** Forget removes an item through Media's one path; an account deletion removes all of them; an expired
  item is removed the same way.
- **Limits:** test records only (inert, made up, never a real person's memory). OpenVibe.AI keeps ordinary memory
  until this one matches it item for item (export, import, Forget, scopes).
- **Gate:** durable collections (1) pass their trial first.
- **Status:** research only. Not built, not offered, not priced.

### 3. Expiring scratch zones

- **What:** a zone whose objects are removed a set number of days after they are written: build output, uploads
  that wait for review, short-lived exports.
- **Owner:** the project.
- **Deletion:** Media's one path on a schedule; the soft delete and the retention period still apply.
- **Limits:** Media has no per-zone expiry today, so this needs a Media change. A hold must still win over expiry.
- **Gate:** a project asks for it, and Media accepts the expiry rule.
- **Status:** research only. Not built, not offered, not priced.

### 4. Locked (end-to-end encrypted) zones

- **What:** a zone whose objects are sealed on the device with OpenVibe.Locker envelopes, so the server keeps bytes it
  cannot open.
- **Owner:** the person or project that holds the keys. Locker owns the envelope format; Zone must not copy it.
- **Deletion:** Media's one path. Losing the keys loses the data, and the page must say so plainly.
- **Limits:** no previews, thumbnails or search inside, as the server cannot read the bytes.
- **Gate:** Locker's envelopes are stable for large files, and a real app asks for it.
- **Status:** research only. Not built, not offered, not priced.

## Left out, and why

- **Cursor and checkpoint streams:** OpenVibe.Events already has cursors, checkpoints and replay (ADR-042). Look again
  only if a real app needs replay that Events or the existing work queue cannot give.
- **Search over memory:** OpenVibe.AI's memory already has search. A second one would drift.
- **Public or CDN zones:** only the default zone may hold public objects (ADR-031, section 4); a named zone stays private.
- **Object versioning:** ADR-031 leaves it out of v1; it belongs to Media, not to a Zone offering.

## Next

The first step is the first-caller trial of durable collections (1). Each later entry waits for its own gate.
