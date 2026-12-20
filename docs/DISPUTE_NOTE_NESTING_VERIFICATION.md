# Verification: Dispute note nesting depth

## Reported finding

> Dispute comments/notes can be nested arbitrarily deep. An attacker could
> create a comment thread 10,000 levels deep, consuming memory and making the
> UI unresponsive. Enforce a maximum nesting depth (e.g. 5 levels).

## Result: not applicable

Dispute notes are a **flat list**. A note cannot reply to another note, so
there is no nesting depth to bound. Every note sits at depth 1 under its
dispute.

## Evidence

| Layer    | Location                                                         | Finding                                                                                                                                   |
| -------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Database | `migrations/002_add_disputes.sql` (`dispute_notes`)              | Columns are `id`, `dispute_id`, `author`, `note`, `created_at`. No `parent_note_id` or other self-reference; no later migration adds one. |
| Model    | `src/models/dispute.ts` (`DisputeNote`, `addNote`)               | Interface has no parent/replies field. `addNote(disputeId, author, note)` inserts only those columns.                                     |
| Service  | `src/services/dispute.ts` (`addNote`)                            | Accepts `(disputeId, author, note)` only.                                                                                                 |
| REST     | `src/routes/disputes.ts` (`POST /api/disputes/:disputeId/notes`) | Reads only `author` and `note` from the body; any extra field (e.g. `parentId`) is ignored.                                               |
| GraphQL  | `src/graphql/schema.ts` (`DisputeNote`, `AddDisputeNoteInput`)   | No parent/replies fields, so no recursive type exists.                                                                                    |

## Related protection already in place

The closest real risk, a dispute with a very large number of notes, is already
handled: `GET /api/disputes/:disputeId/notes` is cursor-paginated and bounded
in SQL (`DisputeModel.findNotesPage`, issue #622), so a long thread is never
loaded into memory in full.

## Future work

If threaded replies are ever introduced, they must ship with a depth limit:
store a `depth` column alongside `parent_note_id`, require the parent to
belong to the same dispute, and reject inserts where `parent.depth + 1`
exceeds the maximum (suggested: 5) with `INVALID_INPUT`.
