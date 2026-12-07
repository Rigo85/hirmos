# MusicBrainz SQL identity reader

This optional backend adapter resolves artist identities from a dedicated local
MusicBrainz database. The music source remains authoritative for library and audio.
It does not import the dump, run replication, download image files, or replace the
separate Wikipedia/Wikimedia and ListenBrainz adapters. No frontend database access.

## Prepare the database explicitly

1. Import and verify one complete MusicBrainz schema-31 dataset, including core,
   artist aliases, credits, recordings, releases, tracks, artist URL relations,
   tags, artist votes and the genre whitelist (`artist_tag`, `tag`, `genre`).
   Verify upstream checksums, table counts and valid upstream indexes. A sequence
   number alone does **not** prove a complete import.
2. Use a dedicated database named `hirmos_musicbrainz`, owned by an import role.
   Confirm free disk and maintenance resources before installing additional indexes.
3. Run `profile.sql` with the owner, once, after successful import verification.
   It creates the versioned normalization/profile schema and four search indexes.
   It intentionally fails on existing objects instead of silently accepting drift.
   No global PostgreSQL settings are changed. A failed transaction rolls back the
   profile and indexes. Analyze runs after commit and can be retried separately.
4. Grant a dedicated **read-only** login CONNECT to this database, USAGE on
   `musicbrainz` and `hirmos_mb_search`, SELECT on their tables, and EXECUTE on the
   normalization functions. It must not own objects or have superuser/CREATEDB/
   CREATEROLE privileges. Set `default_transaction_read_only=on` on this role.
   Allow an evaluation connection and a separate cancellation connection per
   backend process. The SQL advisory lock permits only one evaluation at a time.
5. Store the reader connection string outside the repository in
   `MUSICBRAINZ_DATABASE_URL`. Never use the import owner in Hirmos. PostgreSQL
   transport/authentication and host allowlists remain an operator responsibility.

The application validates schema, replication sequence, ready marker, profile
revision, function/index definitions, index validity and actual collation version.
Before any future importer/replicator changes the dataset, it must mark the profile
not ready. Publish a new generation and matching sequence only after completing
and verifying the update and required index rebuilds. Never copy the old ready
marker into a partial import. The updater is a separate, unimplemented component.

## Enable separately from installation

Apply all migrations shipped with the Hirmos version to the intended database, configure
the independent metadata providers, and set `HIRMOS_METADATA_MODE=independent`.
Installing this SQL profile alone does not enable metadata jobs. `legacy` remains
the default runtime mode. Explicit operator pauses remain paused after migration,
input changes, readiness recovery and administrative retry requests.

Identity policy `artist-catalog-v4` uses principal names, aliases and explicit
matching name/song credits. It compares the entire local union and compatible
candidate pool before deciding. A same-base-title rival removes that song as a
discriminator regardless of duration/version. Conflicting discriminators require
review; one unambiguous discriminator may suffice. It never merges tracks/albums.
The unique principal-name/typed-artistic-alias rule remains available when there
are no decisive rivals and the complete candidate pool supports it.

Each artist uses one `REPEATABLE READ READ ONLY` transaction, with no total
elapsed-time cutoff. The coordinator renews its 60-second job lease and
55-second observation lease every 10 seconds while work progresses. A failed
renewal cancels the provider; expired or replaced owners cannot publish or renew.
SQL statements have a 30-second timeout, connection acquisition 5 seconds,
lock waits 2 seconds and evaluation inactivity 60 seconds. These protect against
stalls; none is a quota on the number of complete queries or an HTTP request gate.
Readiness probes retain a separate short deadline. The collector uses
keyset pages of 1,000, credit batches of 256, a 500,000-row
budget and a 7 MiB normalized candidate budget. URL relations are limited to
1,000; an excess is an explicit technical limit, never a truncated success.
Server and client timeouts bound queries; cancellation/connection cleanup has its
own short grace period. The reader does not use the HTTP spacing/candidate limits.
No SQL availability or validation failure falls back to MusicBrainz HTTP.

The application expands all indexed Greek sigma spellings, including mixed case;
it does not modify the imported normalization functions or search indexes.
Implementation revisions invalidate parked decisions independently of the dataset
generation. Readiness also checks access to the tables/columns used by the collector.
Recovering a configuration block can therefore wake failed artists even when the
snapshot and prior ready flag remain unchanged. Authorization/operator pauses remain.

Local name unions are separate from external identity. Spaces, case and diacritics
may join local variants before scheduling; punctuation/articles/typos and shared
external IDs are manual proposals. Audit/undo/separation records are durable.
An invalidated manual review or automatic reference-change hold on any member
cannot be bypassed by selecting a different navigation member.

URL relations are captured in the identity transaction. Later content retrieval
uses that stored bundle only while its MBID and local identity revision match.
Wikidata reciprocal validation cannot choose a different MusicBrainz artist.

Semantic pending cases wait for changed artist/union inputs, policy, snapshot/
profile or explicit operator review. The 60-second health sweep does not rescan
unchanged artists. Recoverable failures use exponential backoff/jitter and at most
five failed attempts; restored readiness may reopen technical failures. HTTP
limits remain in effect for other adapters that still need HTTP.
Genres waiting for identity to reach the same snapshot are a dependency wait,
not a recoverable provider failure. Identity completion wakes those observations.

## Administrative reports and correction

Use `DATABASE_URL` for the Hirmos database, separately from the MusicBrainz reader:

```sh
node scripts/metadata-review-report.mjs --source SOURCE_UUID
node scripts/metadata-review-report.mjs --source SOURCE_UUID --json
node scripts/metadata-review-report.mjs --source SOURCE_UUID --pass PASS_UUID --json
node scripts/review-artist-identity.mjs --source SOURCE_UUID --artist ARTIST_ID --policy POLICY_REVISION --json
node scripts/review-artist-identity.mjs --source SOURCE_UUID --artist ARTIST_ID --policy POLICY_REVISION --retry --apply
```

The inspection command reads existing context/evidence. Correction still uses the
review JSON with expected revisions, explicit reviewer, evidence hashes and
idempotent request UUID (`--review /private/review.json --apply`). No public route
lets clients approve identities or view another source's administrative reports.
SQL evidence is not saved as a false HTTP response in the historical query cache.

Cases and pass summaries distinguish data review from technical problems, and
new/changed/resolved/reopened/unchanged cases. Notifications are disabled by default.
Optional `HIRMOS_METADATA_REPORT_FILE` points to a private JSON file:

```json
{"enabled":true,"sourceId":"00000000-0000-4000-8000-000000000000","channel":"email","destination":"operator@example.invalid"}
```

Email reuses configured SMTP. Telegram instead requires `channel: "telegram"`, an
explicit numeric chat ID and `tokenFile` referencing a private file. The worker
sends one summary per changed closed pass, separately from enrichment. Delivery
intention, attempts and lease survive restart. Confirmed rejections may retry up
to five attempts; unknown outcomes after sending remain `uncertain` for operator
review, since neither transport guarantees idempotent send. No credentials or
library inventory are included in the notification; use the local report for detail.

## Verification

```sh
npm run build:api
npm test -w @hirmos/api
HIRMOS_MB_TEST_URL=postgresql://postgres@127.0.0.1:55447/hirmos_mb_test_identity node scripts/test-musicbrainz-sql.mjs
HIRMOS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55447/hirmos_metadata_test node scripts/test-sql-identity-coordination.mjs
HIRMOS_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:55447/hirmos_metadata_test node scripts/test-identity-discovery.mjs
```

The first SQL test **recreates only its dedicated test schemas** and uses minimal
controlled records for transport/failure cases. The latter two require a real,
sanitized catalog copy migrated through `0042`; they create and remove random
isolated schemas. They do not copy credentials, send notifications, or access dev.
Real catalog/snapshot coverage trials must be run separately in read-only mode;
passing fault tests does not certify artist identity accuracy or overall coverage.

Rollback of application code must retain additive migrations and durable evidence.
Old workers must stay stopped during a switch. Do not drop profile/indexes used by
an active reader, revive operator-paused work, or reset manual reviews to roll back.

## Revalidation and review corrections (0045)

A complete semantic comparison retires unsupported automatic links from any old
policy. Suspension increments the authority fence but retains review history,
relation bundles and cached values. A technical failure or incomplete comparison
does not retire a valid identity. A fresh complete comparison may reconfirm the
same ID; it writes a new review rather than reactivating historical proof. A change
to an automatic external ID stays suspended across retries until an explicit
operator correction, including when the next run proposes the old ID again.
Manual reviews/revocations remain authoritative. Use the operator correction CLI,
which revokes dependent identities and clears their holds atomically.

Blocked configuration/authorization closes an existing pass as partial, including
the reason for work never executed. Jobs remain recoverable; sweeps do not create
identical new passes while the permanent block remains. Finite backoff and valid
leases still wait. Source/provider disablement and missing artists use the existing
retirement sweep. Closed pass payloads are immutable snapshots of that pass.

Review suggestions use at least two exact common words (minimum word length 3),
from recordings of already discovered candidates. No fuzzy candidate search, tag
rewrite, or identity support is added. Caps: 3 per local song/candidate, 20 per
candidate, 100 per evaluation; stable order by common-word count then identifiers
and title. Diagnostic omission is not evidence of absence. Credit discovery also
records the credit's zero-based position/ID and the release/medium/track positions
when applicable. Suggestions are explicitly labeled as non-evidence in CLI text.

In independent mode, the `musicbrainz` genre adapter also uses SQL exclusively.
It joins `artist_tag` to `tag`, then `genre` by exact name, preserving positive
votes just as the previous HTTP adapter did. It checks the identity relation
bundle's MBID/generation against the current snapshot; missing identity or version
mismatch is not an empty genre result. It never switches to HTTP on error. The
legacy HTTP adapter remains for isolated compatibility tests/legacy mode only.

Additional isolated regression: `npm run test:metadata-review-corrections` uses
`hirmos_crossreview` on localhost:55447 with a random schema, all migrations, and
controlled state transitions. `test-musicbrainz-sql.mjs` uses the separate database
`hirmos_mb_test_identity`. Neither test writes to a development catalog. The
coordinator tests require an independently prepared real catalog copy in
`hirmos_metadata_test`; they create and remove random schemas there.
