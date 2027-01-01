# Fixtures

Samples of the contract in [openapi.yaml](../openapi.yaml). The service and every client replay them in tests.

| File | Holds | A client checks | The service checks |
| --- | --- | --- | --- |
| `runs.json` | Runs: the `base` record a run continues, all its `events`, what a `follow` after a cursor receives, and the final `record` | Each `follow`, applied to a reply at that cursor, gives the parts, responses and status of `record` | The events give the same `follow` answers and `record` |
| `computer-runs.json` | The same for runs with a computer | The same | The same |
| `page-runs.json` | The same for runs that read what the user linked | The same | The same |
| `research-runs.json` | The same for a deep research | The same | The same |
| `computer-tools.json` | The computer's tools as a model is told of them, for trying models | | It offers the same |
| `records.json` | One content of each `StoredRecord` kind, with a part no version knows | It reads each one, and writes it back without losing anything | |
| `summaries.json` | A summary, the stored messages `after` what it covers, and the `messages` of a request for an answer | It builds the same `messages` | |
| `sealed.json` | A key, and a sealed record and blob with their associated data | It opens and refuses them as the service does | It opens the record, and only at its place |
| `sizes.json` | Lengths, and what each is `padded` to | It adds as many zeros to its requests | It fills its answers up to the same sizes |
| `inventory.json` | Records by id and revision, in no order, and the `sum` of them | It gives the same sum | The same |
| `access.json` | An account key, and the access secret and its verifier for one account and key version | It derives the same secret and verifier | The secret opens its verifier, and no other |

`sealed.json` was made with libsodium. Its key and fixed nonce are for tests only.

## Frozen

`frozen/` holds what a released form left in people's vaults and files. Unlike the samples above, **a file there never changes**: every later client and service must still open and read it. Whoever raises a version, of the records, the seals or the wraps, keeps these and adds a file for the new form.

| File | Holds | A client checks | The service checks |
| --- | --- | --- | --- |
| `v1.json` | A whole vault: the recovery code and a passkey's output, the account key and its wraps, and chats, a project, a computer and settings with their keys, sealed records and blobs | The code and the passkey open the key, the key every chat, and all of it reads as it did | It stands in a database that was filled under each earlier migration, and is served and written on |
| `migrations.json` | The SHA-384 of each migration, as sqlx notes it where it was applied. New ones are added | | None was changed |
| `export-v1.json` | The file that "Export all chats" saves | It imports whole, but for the bytes of a file that a model gave, which it never has | |

`v1.json` was made with libsodium and OpenSSL, not with our code. All keys and contents are made up.
