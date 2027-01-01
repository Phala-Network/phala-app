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
| `access.json` | An account key, and the access secret and its verifier for one account and key version | It derives the same secret and verifier | The secret opens its verifier, and no other |

`sealed.json` was made with libsodium. Its key and fixed nonce are for tests only.
