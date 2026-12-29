# Public Tigris media and migration

The frontend serves images and videos directly from the public bucket origin.
Payload writes originals, named sizes and immutable derivatives to the signed
Tigris endpoint. Only the migration CLI reads the old AWS media bucket.
Builds and type generation use isolated placeholder media credentials via
`apps/cms/scripts/with-build-env.mjs`. The running apps require real settings.

## Configure each environment

Use separate buckets and databases for local development, E2E, previews,
staging and production. Confirm anonymous HTTPS GETs work for ordinary PUTs
before deploying. Only upload content suitable for public distribution.
Only [cleanup-enabled writers](#automated-derivative-cleanup) need object ACLs.

- Set `MEDIA_PUBLIC_BASE_URL` in both GitHub environments for the pair
  (`<environment>-frontend` and `<environment>-cms`). Use the same public
  HTTPS origin without a path or credentials. The frontend needs no keys.
  Its deployment validates this origin before running Fly commands and
  checks public reachability at `/version` after deployment.
- In the CMS environment also set `MEDIA_STORAGE_ENDPOINT`
  (`https://t3.storage.dev` or `https://fly.storage.tigris.dev`),
  `MEDIA_STORAGE_REGION=auto` and `MEDIA_STORAGE_BUCKET`. Scope
  `MEDIA_STORAGE_ACCESS_KEY_ID` and `MEDIA_STORAGE_SECRET_ACCESS_KEY`
  Fly secrets to this CMS and its bucket. Follow the staged switch below
  for existing AWS deployments. Keep the staging database connection unchanged.
- For new preview CMS apps set repository secrets
  `PREVIEW_MEDIA_STORAGE_ACCESS_KEY_ID`, `PREVIEW_MEDIA_STORAGE_SECRET_ACCESS_KEY`
  and `PREVIEW_TIGRIS_DATABASE_URI`. Use a migrated **separate database copy**.
  Suspended older previews can still wake and write to the old database.
  The workflow never falls back to `PREVIEW_DATABASE_URI`.
- For E2E use the same four variables and two secrets with the `E2E_TESTS_`
  prefix in GitHub and locally for both Compose and Playwright. Use a dedicated
  public test bucket, with credentials limited to that bucket. The Playwright
  upload test targets a local CMS, checks anonymous original, WebP and JPEG
  reads against decoded sizes and hashes, then checks the rendered page.
  It deletes the test documents through Payload and only deletes derivatives
  keyed to the random fixture's hash. The test runs in the Build workflow.
- For local development see `apps/cms/.env.example` and set the same
  `MEDIA_PUBLIC_BASE_URL` in `apps/frontend/.env`.

## Migration settings

- Run maintenance in the CMS image with the same `DATABASE_URI` as the
  environment being migrated, including its database name. The CLI reads
  MongoDB directly and always targets the new storage settings, regardless
  of legacy runtime provider flags. It needs neither Payload startup nor frontend
  credentials. Supply secrets through the private machine environment. Never
  pass credentials on the command line or print the environment.
- Only copy and verify-copy use AWS. They can use the existing `MEDIA_S3_*`
  settings or an independent read-only source. To use the latter, set
  `SOURCE_STORAGE_BUCKET`, `SOURCE_STORAGE_REGION`,
  `SOURCE_STORAGE_ENDPOINT` and either `SOURCE_STORAGE_ACCESS_KEY_ID` plus
  `SOURCE_STORAGE_SECRET_ACCESS_KEY` (optional `SOURCE_STORAGE_SESSION_TOKEN`)
  or a named `AWS_PROFILE` with no source key pair. The source must be the
  regional AWS S3 HTTPS origin. The target must be the Fly endpoint above
  or `https://t3.storage.dev`. This permits identical bucket names across
  those distinct services and rejects aliases.

For example, with the staging database and target settings already loaded
and the local website profile available, run this read-only verification
from the repository root.

```sh
SOURCE_STORAGE_BUCKET=fxmk-media-staging \
SOURCE_STORAGE_REGION=eu-west-3 \
SOURCE_STORAGE_ENDPOINT=https://s3.eu-west-3.amazonaws.com \
AWS_PROFILE=website pnpm --filter @fxmk/cms media verify-copy dry-run
```

## Stage the image and settings together

Keep the previous CMS machines on their existing AWS settings, including
`MEDIA_S3_*` and any `MEDIA_STORAGE_PROVIDER=aws` override, until the image
switch. Without that override, the previous CMS selects Tigris as soon as
**any** target setting becomes active. Activating even the two new keys alone
can break startup on the next restart. A complete target configuration can
redirect writes before migration finishes.

Run maintenance separately. Once the migration is verified and writes are
still paused, stage the new Fly secrets `MEDIA_STORAGE_ACCESS_KEY_ID` and
`MEDIA_STORAGE_SECRET_ACCESS_KEY` and the removal of any AWS provider
override for the **same deployment** as the new CMS image and target settings.
Use `--stage` for Fly secret changes. Remove a config-based override in the
new deployment configuration. The new image rejects an AWS override. Prevent
intervening deployments or secret activations that could apply these changes
to the previous image. Retain its AWS settings securely for rollback.

## Rollout

1. Start in staging. Pause application writes for a consistent
   [database and AWS media backup](../tools/backup/README.md). Preserve the
   snapshot, the original backup environment file and its AWS profile for
   rollback. Verify the intended database, bucket, public origin and source.
   Upgrade every writer sharing this database to the previous
   migration-compatible CMS in AWS mode, or stop those writers.
   Isolate suspended previews as described above. Stop uncoordinated imports,
   restores and direct storage writes. No other database may write to the
   target bucket. Keep the old objects, application images and configuration
   for rollback. Run migration from a separate maintenance process so staging
   target settings cannot switch a live writer early.
2. In a private Fly machine running this CMS image, use the following shell
   commands. The same commands work locally after replacing the function with
   `media() { pnpm --filter @fxmk/cms media "$@"; }`. Keep reports private.
   The optional absolute report path appends JSON lines and is ephemeral on Fly.

```sh
set -eu
cd /app/apps/cms
media() { ./node_modules/.bin/tsx src/media/cli.ts "$@"; }
export MEDIA_MIGRATION_REPORT=/tmp/media-migration.jsonl
export MEDIA_COPY_SCOPE=referenced
media inventory dry-run
media copy dry-run
```

3. Review keys before publishing anything. Inventory, copy and
   verify-copy use all media records, deduplicating originals and every named
   Payload size under the saved prefix and `_objectKey`. An empty inventory,
   missing source or conflicting target fails the run. Both copy commands
   reject any scope other than `referenced`. This avoids copying unreferenced
   objects and ensures a stale target cannot mask a missing AWS original or
   size. The `optimized/` namespace is reserved.
4. In the same shell, pause writes and migrate. A pause persists across
   process restarts and provider changes. If active writers are draining,
   rerun pause until successful. Reads continue. The separate environment
   switch `MEDIA_WRITES_PAUSED=true` also blocks CMS edits on either provider,
   but applying a copy or backfill still requires the database pause.

```sh
media pause apply
media inventory dry-run
media copy dry-run
```

5. Compare the paused inventory and dry run with the earlier review. Investigate
   any additions, removals or changed checksums. Confirm every final key is
   suitable for public delivery **before** running the following commands.
   Leave writes paused throughout.

```sh
media copy apply
media verify-copy dry-run
media backfill dry-run
media backfill apply
media verify dry-run
```

6. Stop on any failure. The pause remains in place. Rerun the failed step
   after resolving the cause, then repeat verification. Copy compares SHA-256
   of downloaded bytes, conditionally creates missing objects, reads them
   back and refuses conflicting bytes. Multipart ETags are ignored. No
   target-only files are removed. Size the worker for the largest original
   and its verification copy in memory. Backfill updates only
   `imageVariants` with a conditional MongoDB update, preserving timestamps,
   IDs, text, filenames, focal fields and existing sizes. It skips current
   recipes after checking the source hash. To repair missing derivative
   objects, run `MEDIA_REGENERATE_ALL=true media backfill apply` then verify.
   Verification checks recipe completeness, focal points, original and
   derivative hashes, and the presence of every referenced legacy size.
7. Leave writes paused through deployment of both apps. Follow
   [the staged switch](#stage-the-image-and-settings-together) before triggering
   deployment. For a future production rollout, first verify staging, the
   production backup, migration reports, public reads, matching GitHub
   environment settings, Fly secrets and rollback images. Only then may the production operator set the repository
   variable `PRODUCTION_TIGRIS_READY=true` to allow the manual Deploy workflow.
   Both production jobs are blocked by default. This switch does not perform
   the migration or release. Staging deploys automatically from main, so
   complete its migration before merging.
8. Verify public URLs for originals, thumbnails, crops, icons, video and
   social previews. Check admin previews and all active CMS versions.
9. Switch the [backup CLI](../tools/backup/README.md#prerequisites-and-configuration)
   before resuming writes. It reads its own `tools/backup/.env.<environment>`
   (or the selected `--config-dir`) and ignores ambient endpoint overrides.
   A successful backup against the retained AWS bucket can silently omit new
   media. Check the database URI and set all four storage values explicitly.

   | Backup setting | Verify against the migrated environment |
   | --- | --- |
   | `S3_ENDPOINT_URL` | Signed Tigris `MEDIA_STORAGE_ENDPOINT` |
   | `S3_BUCKET` | Exact `MEDIA_STORAGE_BUCKET` |
   | `AWS_PROFILE` | Separate named profile with Tigris credentials for this bucket |
   | `AWS_REGION` | `us-east-1` (tested with AWS CLI v2), separate from the CMS region `auto` |

10. With all application writes paused, create a fresh snapshot under an
    existing private parent directory with
    `pnpm data backup --env <environment> --output <new-snapshot-directory>`.
    Compare its `manifest.json` and `media/` files with
    known keys from the migrated database, including originals, saved sizes
    and new `optimized/` derivatives. Check their hashes. Stop on missing or
    mismatched objects even if the backup command succeeded. Repeat this
    comparison for the first post-cutover upload and its variants in the next
    consistent backup.
11. Remove migration-only credentials. Unset any environment pause on all
    writers, then run the following in the maintenance shell.

```sh
media resume apply
```

Before resuming, roll back by restoring both previous application images
and their previous configuration together. Restore the saved backup environment
file and AWS profile alongside them. Recheck AWS originals and sizes, then
resume with the same migration target settings. After new
Tigris writes, pause again and reconcile those changes before rolling back.
Do not switch to a stale AWS copy.

The database's `media-maintenance` document with ID `media` tracks writers
until both the operation and any transaction end. Bulk writes retain their
claim if a nested update rolls back and later documents still run. Concurrent
Local API calls on one request share admission and finish independently.
Only one migration job can run at a time.
Payload's cloud hooks may reject before sibling PUTs or deletes settle. The
version-specific pnpm patch for `@payloadcms/storage-s3` exposes the adapter
so the CMS can track those calls through completion. Recheck the patch and
writer tests on Payload upgrades. Failed requests with unknown storage
outcomes retain their claims. Claims do not expire. After a crash, stop and
reconcile the recorded machine, process and outstanding requests before an
operator clears a confirmed stale claim. Never clear one based on age.

## Automated derivative cleanup

**Media cleanup** runs daily at 06:37 UTC and accepts manual `dry-run` or
`apply` on `main`. Repository variables `MEDIA_CLEANUP_STAGING`, `MEDIA_CLEANUP_PREVIEW` and
`MEDIA_CLEANUP_PRODUCTION` independently cap scheduled and manual runs.
Unset or `off` skips the schedule and blocks manual runs. Manual dry runs
are always read-only. The schedule uses the selected policy. Each apply
requires a fresh dispatch or scheduled run. Rerunning a failed job can reuse
the original matrix, so attempts after the first cannot launch mutations.
Worker removal is still available.

| Policy | Actions allowed on apply |
| --- | --- |
| `dry-run` | None. Only inventory and projection can run. |
| `retire` | Make unused derivatives private and verify retirement tags. |
| `delete` | Delete eligible private derivatives only. |
| `both` | Allow both actions after separate validation. |

### Staging rollout

1. Keep cleanup off until migration and verification finish. Confirm one
   database owns the entire bucket. Stop unmanaged writers. Enable Tigris
   object ACLs and verify scoped list, read, upload, tag, ACL and conditional
   delete permissions on disposable content. Verify anonymous delivery and
   denial after privatization. Set `MEDIA_OBJECT_ACLS_ENABLED=true` in
   `staging-cms` and deploy all writers. Use this same flag on any backfill
   worker. Ordinary uploads on unconfigured apps make no tag or ACL calls.
2. Restrict the separate `staging-media-cleanup` GitHub environment to
   `main`. Set `MEDIA_CLEANUP_DATABASE=payload`, `FLY_ORG` to the actual
   `organization.slug` from the Fly app details (the alias `personal` may
   differ), and secret `MEDIA_CLEANUP_FLY_TOKEN` to a deploy token scoped
   to `fxmk-cms-staging`. Rotate before expiry. Set the separate environment
   secret `MEDIA_CLEANUP_DATABASE_HOST_SHA256` from the independently verified
   writer deployment. Lowercase its MongoDB SRV hostname, remove one trailing
   dot, append the literal `:27017`, then hash those UTF-8 bytes without a
   newline using SHA-256 and store the lowercase hexadecimal digest. Never
   print the URI, hostname or pin. The worker checks the parsed SRV host and
   database name before any database access and rejects non-SRV connections.
   MongoDB and Tigris credentials remain Fly app secrets.
   Disable cleanup and drain workers
   before staging secrets, changing configuration or starting a restore.
3. Set `MEDIA_CLEANUP_STAGING=dry-run`. Dispatch a dry run from main. Compare
   record, object and distinct variant counts with a fresh migration verify.
   Shared variants count once. Inspect projections and unexplained changes
   before continuing. Review run failures and missed schedules in Actions.
4. After successful dry runs and a verified backup, enable `retire` first.
   Validate a disposable retirement and reuse, including public access and
   tag removal. Allow at least 14 full days. Review `wouldDelete` in a
   manual dry run before enabling `delete` and inspecting the first
   deletions. Only then consider `both`. Existing cached responses can
   remain available until expiry.

### Isolation and safeguards

The [target allowlist](../apps/cms/src/media/cleanup-targets.json) pins
the staging app, region, MongoDB name, Tigris bucket, endpoint and public
origin. The workflow serializes with CMS deployments. It requires compatible
writers on one deployed digest from `registry.fly.io/fxmk-cms-staging`.
A service-free, no-restart Machine in the same app and region runs that
digest with the app's secrets. It must exit successfully, produce validated
aggregate counts and be removed. Dry runs make no storage or database writes.
The Build workflow also runs an offline dry run with fixtures in the CMS image.

E2E remains excluded. Production and shared preview only permit `dry-run` and
`retire` when enabled. The workflow and CMS reject deletion policies for both. A retirement
policy leaves even objects older than 14 days in place.

### Production rollout

1. Leave `MEDIA_CLEANUP_PRODUCTION` off and drain production workers before
   configuration changes. Verify the allowlist against the deployed app,
   database, storage and every writer. Confirm exclusive bucket ownership.
   Preserve `PRODUCTION_TIGRIS_READY` and the tag-only deployment rules.
2. Restrict `production-media-cleanup` to `main`. Set `FLY_ORG`,
   `MEDIA_CLEANUP_DATABASE` and the secret SRV pin as for staging, using
   the production writer. For `MEDIA_CLEANUP_FLY_TOKEN`, pair a production
   app deploy grant with a separate read-only staging CMS registry grant
   as described below for preview. Never reuse the staging deploy token.
   Test a service-free no-op on the exact digest, verify removal and rotate
   both grants together. Keep MongoDB and storage credentials on Fly.
3. Verify scoped storage access and Tigris object ACL support. Set
   `MEDIA_OBJECT_ACLS_ENABLED=true` in `production-cms` and on backfill
   workers. Deploy both apps from the reviewed release containing the same
   target as main. Verify public endpoints and all writers, including stopped
   and suspended Machines, on the approved CMS digest.
4. Pause writes for a fresh [consistent backup](../tools/backup/README.md).
   Verify hashes against current references as in the cutover above. If no
   new upload exists, check the first one in the next consistent backup
   after it occurs. Resume writes and confirm an idle, unpaused gate.
5. Set `MEDIA_CLEANUP_PRODUCTION=dry-run` and dispatch a production dry run
   on main. Compare a fresh media verification, all distinct manifest keys
   and the complete bucket inventory with the report. Investigate any
   discrepancy. Confirm zero mutations and worker removal.
6. Well before 06:37 UTC, check pending runs and set the policy to `retire`.
   This also enables the schedule. Dispatch a fresh manual production apply
   and monitor it. It rescans all eligible objects. Require zero deletions,
   verified public reads of every reference, worker removal and a reconciled
   follow-up dry run. If checks stall or fail, [stop](#stop-and-recover).
   An empty apply can leave the schedule enabled. Monitor the first actual
   retirement for private access, anonymous denial and matching timestamps.
   Check public delivery and removal of both tags on reuse.

### Shared preview rollout

1. Set `MEDIA_CLEANUP_PREVIEW=off` and drain outstanding runs before changes.
   During rollout, set the repository variable `PREVIEW_CLEANUP_PAUSED=true`
   to suspend automatic preview app removal. Return it to false after verification.
   Preview deployments, removal and cleanup share the `fly-cms-preview` queue.
   Drain older workflow revisions too. Never rerun a pre-cutover deployment.
2. Confirm the migrated `website-cms-tigris-preview` database owns
   `fxmk-media-preview`. Check scoped permissions and exercise private ACLs,
   anonymous denial, tag preservation and public reuse on disposable content.
   Set `MEDIA_OBJECT_ACLS_ENABLED=true` in `preview-cms` and upgrade every
   shared writer, including stopped and suspended Machines. Confirm the GitHub
   preview secrets match the deployed settings. The deployment checks the
   allowlisted storage settings before creating a CMS app.
3. Use an empty `fxmk-media-maintenance` Fly app in the same organization.
   Install only the verified preview `DATABASE_URI`, `MEDIA_STORAGE_ACCESS_KEY_ID`
   and `MEDIA_STORAGE_SECRET_ACCESS_KEY` as Fly secrets. Do not add services.
   Configure `preview-media-cleanup` with the same main-only rule, organization
   and independent SRV pin procedure as staging, using the **preview** writer
   and `MEDIA_CLEANUP_DATABASE=website-cms-tigris-preview`.
4. Store a separate read-only organization token as `MEDIA_CLEANUP_FLY_READER`.
   Discovery compares Fly secret digests in memory. Every shared app needs the
   same three secrets deployed, consistent images per app, coordination and ACLs.
   An idle maintenance app can report staged secrets. For pre-migration AWS
   previews, independently verify their separate database and store the Fly
   digest of their `DATABASE_URI` as `MEDIA_CLEANUP_LEGACY_DATABASE_DIGEST`.
   Only that legacy group with its AWS configuration and no Tigris credentials
   can be excluded. Empty, ambiguous or incompatible previews block the scan.
5. For `MEDIA_CLEANUP_FLY_TOKEN`, issue a new deploy grant for the maintenance
   app and a separate staging CMS grant restricted to reads. Feed
   `[{"type":"Action","body":"r"}]` to `flyctl tokens attenuate` with the
   latter in `FLY_API_TOKEN`. Verify the restriction with `flyctl tokens debug`.
   Join the worker and restricted registry payloads with a comma under one
   `FlyV1 ` prefix. Keep tokens in memory. Test short-lived grants with a
   service-free no-op on the deployed staging digest, verify exit and teardown,
   then revoke test grants. Repeat with one-year grants and rotate all three
   before expiry. Verify replacements before revoking superseded grants.
6. Check a consistent backup against the media collection and every referenced
   object. Dispatch a fresh dry run on main, compare counts and inspect the
   projection. Only then select `retire`, dispatch apply and verify counts,
   private access, clocks, zero deletions and removal of the worker.
7. Before recovery, turn cleanup off, drain deployments and workers, and pause
   writers. Restore to an isolated database and bucket, reconcile ACLs, tags
   and the media gate, then repeat these checks before switching over. The
   backup CLI blocks direct restores to either shared preview resource.

### Inventory and retirement

The worker verifies source image plans, manifests, originals and saved sizes
against a complete listing. It ignores unknown keys. Only recognized unused
`optimized/v1/` files with matching bytes, metadata and ETag qualify.
Ambiguous ACLs, incomplete scans, concurrent writes, or more than 100 proposed
changes or 20% of known derivatives stop the run. Inspect the discrepancy
before retrying. No override is provided.

Retirement requires space for two clocks alongside up to eight unrelated
tags. Both planning and rechecking enforce this limit. Each mutation holds
an exclusive MongoDB claim and rechecks references,
object identity, ACL and tags. Retirement verifies private access before
writing identical UTC `retired-at` and `media-private-since` timestamps.
Missing, mismatched or invalid clocks cannot authorize deletion. A clock
older than the current object also fails the check. A fresh
retirement restarts the clock. Deletion requires a private ACL and uses
`If-Match` with the verified ETag. Reusing a key clears both clocks, preserves
other tags and verifies public delivery before committing the manifest.

### Stop and recover

The Actions summary includes the last worker stage. Check app and connection
pins for `target` or `database`, writer and migration activity for `gate`,
and manifests and storage for `references` or `inventory`. A failed
`recheck` or `mutation` may follow earlier successful changes. A
`claim-retained` result indicates a write with an unknown outcome.

Set the policy to `off`, check queued and running jobs and verify worker
teardown. Keep ACL-aware writers deployed. Reconcile any remaining
`media-cleanup-<run>-<attempt>` Machine, `job` and `cleanupKeys` privately
before clearing a confirmed stale claim. Check actual ACLs, tags, references
and bytes after a partial failure. Never release a claim on a timer.
For damaged referenced derivatives, pause writes, use the ACL-aware forced
backfill and verify procedure above, then verify public reads before resuming.
Recover deleted files only from trusted originals or a verified snapshot.

The backup tool copies file contents without ACLs, tags or custom metadata.
A whole-bucket restore could publish retired files. Restore into isolation,
reconcile the database and gate, regenerate referenced derivatives and exclude
obsolete derivatives from public delivery. Verify the resulting inventory
before switching traffic, rolling back writers or re-enabling dry runs.

## Image contract

The frontend selects the requested WebP preset and advertises actual widths
in `srcset`. CSS uses focal coordinates relative to the selected crop. Open
Graph and RSS use the Open Graph JPEG. Twitter uses its own JPEG. If a
manifest or preset is missing, invalid or has a stale focal point, use the
versioned original with its own MIME type and known dimensions. Only advertise an exact-size PNG for the 96 and
180 pixel links and 192 and 512 pixel web manifest entries. Omit unavailable
sizes. SVG, ICO, video and the CMS alt-text endpoint use original object keys.

The Tigris CMS keeps Payload sizes, thumbnails and the focal editor. Sharp
generates derivatives for static JPEG, PNG, WebP, AVIF and HEIF/HEIC images
when the installed decoder supports them. Decode or write errors abort the
save. Videos, animated images, SVG, ICO and other formats use their originals
without an optimization manifest. Replacements clear stale variants.
Metadata-only edits skip encoding. At most two derivative jobs run per process.

Use `readImageManifest`, `mediaObjectKey` and `publicMediaUrl` from
`@fxmk/payload-types/media`. The optional `imageVariants` JSON field contains
the recipe version, source SHA-256, focal percentages and variants with preset,
key, actual dimensions, MIME type, cropped focal percentages and SHA-256.
Keys include recipe, input hash, focal coordinates, geometry and output hash
under `optimized/v1/`. They receive one-day immutable caching. Bump the recipe
and backfill when changing geometry or encoder settings.

| Preset | Format | Targets in pixels |
| --- | --- | --- |
| natural | WebP | 96, 192, 300, 600, 900, 1400, 1920, 2400, 3200 wide |
| square | WebP | 36, 64, 72, 128, 320, 640, 1024 wide |
| column (9∶10) | WebP | 176, 288, 352, 576 wide |
| opengraph | JPEG | 1200 × 630 |
| twitter | JPEG | 2400 × 1200 |
| icon | PNG | 96, 180, 192, 512 square |

Photo and social sizes are capped at source resolution after EXIF orientation
and focal cropping. Natural WebP outputs also fit within 16,383 pixels on each
axis. Use actual dimensions. Only PNG icons upscale to the exact advertised
size. Choose a sufficiently large static raster for the favicon and keep
separate SVG and ICO originals.
