# Whole-chat import

Start at 82807816. Import each account, source ID and content digest once. Keep the feature off by default. Verify with synthetic packages, the service model, focused checks and three browsers.

## Review coverage before implementation

Numbers refer to the two reviews in order. Test names below are search terms. R denotes a rule from the brief.

| Finding | First review | Second review |
| --- | --- | --- |
| 1 | Test Lisbon and merged parents | Test identical follow-ups and missing question. Cross-file grafting gone by R2 |
| 2 | Test Pay 10, picture versions, history plus line and marked stream. Positional duplicates gone by R2 | Test embedded Paris and Porto |
| 3 | Test complementary pictures as separate chats by R1 | Test interrupted picture A then B |
| 4 | Test erased reply after Phala restore and changed chat by R2 | Test older erasure without message origin by R7 |
| 5 | Test expired deletion and bin | Closed, same test |
| 6 | Existing-summary updates gone by R2, test refused summary | Closed, same test |
| 7 | Test same-name projects, raw ID collision and opt-in | Test concurrent projects and missing file bytes |
| 8 | Test interrupted project, file reuse and completed count | Closed, same test |
| 9 | Test manifest, UTF-8 and malformed rows | Test extra chat, unused checksum, empty message and null attachment |
| 10 | Test oversized title and service slots | Test oversized filename and secret slot |
| 11 | Test unpack limits and depth, picker release | Test repeated references and folder depth |
| 12 | Test equal times, sibling order and opened selection after reopen | Cross-file reordering gone by R2, test Later and First separately |
| 13 | Test indentation, ratings, embeds and ordered attachments | Test adjacent text on copy |
| 14 | Test stop and intervening settings edits | Closed, same test |
| 15 | Test loss list and processed counts in both languages | Test reopening result, check scope and hidden storage |
| 16 | Version matching gone by R2. Inspect indexing and batching | Inspect single-pass parsing |
| 17 | Test unfinished tools and sheet actions | Closed, same test |
| New A | | Test read-back faults including parent, order, model, selection, text and picture |
| New B | | Test reused memory ID and read-back after reopen |
| New C | | Test disabled restore cleanup. Special restore writes gone by R7 |

## Decisions and regression coverage

The implementation takes whole new snapshots. It reuses the package reader, test data and import screens from 9c10f135. No per-message origin, cross-file merge or pending project record is needed. The service returns the staged summary and body before publication. A sealed receipt precedes the visible summary.

| Amendment | Synthetic checks |
| --- | --- |
| Stable source digest | `engine/old-chats-review.test.ts` fixes a versioned digest and varies title, pin, use date and original picture bytes. |
| Whole backup and restore only | `engine/move.test.ts` covers a partial export, damaged restored image, absent service image and a missing reply beside a local message. |
| Respect earlier deletions | The move and review tests exercise bin expiry, erased replies after restore and a changed chat both declined and explicitly accepted. |
| Missing fields | The reader and review tests cover a text-only latest reply, a recovered question and a marked prefix under different parents. |
| Single damaged entries | The review tests check bad sums on used and unused files, missing entries, invalid UTF-8, a malformed folder list, unlisted chats and mixed accounts. |
| Pending versus deleted | The move and review tests break each chat and project write, retry after a clock change, count completed projects and test deletion after the receipt. |

The settings tests cover append once, fresh memory IDs, intervening changes, failed read-back, stop, and a skipped project prompt. Declining a prompt leaves it available for copying. A project of that identity is never updated. The result lasts in the account session until another file is chosen. A fresh vault that restores and removes a chat while the trial is off lacks a deletion receipt for it.

## Verification

Focused reader, engine, service, UI, localization and ordinary backup tests use synthetic data. The service model compares each step and a reopened device against explicit expected paths. The browser flow uses the trial demo at 390, 768 and 1440 pixels in light and dark themes. The rollout switch stays off.

## Repair pass on 701d986b

Reproduce whole-file limits, stuck unpublished chats, lost offline deletion, deleted folders returning, and mismatched paths with the reviewer’s synthetic examples. Cover both attempts failing, long conversations, offline closure and default refusal in 1,000 fresh model sequences. Integrate the deletion fixes and upstream changes locally, keeping the import switch off.

The new regression tests reproduced 17 failures on the reviewed implementation. Oversized chats and folders now have individual results. Missing fields are filled before ordering flat messages. Ambiguous branches remain visible with a warning. A retry reuses matching records and chooses fresh IDs when the old upload cannot match. Unusable uploads remain hidden and can consume quota. The device queues offline deletions before contacting the service and checks the receipt before delivery. A changed deleted project has a separate opt-in from its instructions and from a chat with the same source ID.

The merged base is ca64ac69 with 52811361. The message view keeps the updated bubble style, motion and original attachment order. The model detected the planted missing-consent fault at seed 1. Seeds 8001 through 9000 passed, including two failed attempts, offline deletion and reopening, refusal and acceptance, and branches with 96 additional turns. The 514-message limit case is in the reader tests. The project switch is also checked through the import sheet. The trial remains off.

Ordinary backups carry identity only for complete chats. After restoring, importing can duplicate a project or reintroduce a deleted message in a separate copy of a partial chat. Mixed source owners invalidate the package. A different signed-in destination account gives a warning. Import rechecks the preview because another device can delete a chat between those steps.

## Final re-check on ea53b3ee

The two-device timing example duplicated a chat in 38 of 120 runs. Check publication during a second device's quota check, including projects. Add the backup warning, iterative tree traversal, bounded picture conversion, full-vault deletion and missing-field repairs. Verify with the supplied race and interruption examples, 1,000 fresh model sequences and focused client checks. Keep the switch off and commits local.

A published summary keeps its original ID during the space check. The second importer verifies the saved data and reports an existing copy. The reviewer's random schedule went from 38 duplicates to zero in 120 runs. Seed 2 failed before the fix. Seeds 11001 through 12000 passed, including 200 starts during an upload. The reviewer’s 196 pairs of interruptions and 1,500 fragmented chats also passed.

Message and folder paths now use loops. Missing fields include whitespace, empty arrays, empty objects and false errors. A lone answer can fill a gap in the flat list. An ambiguous follow-up stays visible with a warning. Binary entries are verified once. Only converted pictures are retained, with a separate limit for repeated uses. The preview names chats that hit the memory limit.

The backup warning is conditional in both languages. A local project and a restored one can look identical, as can complete and partial Phala imports. A full vault permits removing or binning even when it cannot record the deletion, so a later import might bring a deleted chat back. Other receipt failures still wait for delivery.
