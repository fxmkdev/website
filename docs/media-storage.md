# CMS media storage and migration

This change prepares the CMS for a coordinated cutover. Keep the frontend on
ImageKit and the CMS on AWS until both applications can switch together.
The migration commands never switch the runtime provider or delete objects.

## Configure each environment

- Existing deployments keep `MEDIA_S3_BUCKET`, `MEDIA_S3_REGION`,
  `MEDIA_S3_ACCESS_KEY_ID`, `MEDIA_S3_SECRET_ACCESS_KEY` and `IMAGEKIT_BASE_URL`.
  No new variables are needed. If adding target variables to a running AWS CMS,
  set **`MEDIA_STORAGE_PROVIDER=aws` first**. Otherwise target variables select
  Tigris and incomplete configuration fails startup.
- Configure a dedicated target for each database. Use
  `MEDIA_STORAGE_ENDPOINT=https://fly.storage.tigris.dev`,
  `MEDIA_STORAGE_REGION=auto`, `MEDIA_STORAGE_BUCKET`,
  `MEDIA_STORAGE_ACCESS_KEY_ID`, `MEDIA_STORAGE_SECRET_ACCESS_KEY` and
  `MEDIA_PUBLIC_BASE_URL` (the public HTTPS origin). The CMS uses the signed
  endpoint for storage and the public origin for alt-text generation. Use
  `MEDIA_STORAGE_PROVIDER=tigris` at cutover. Confirm ordinary PUTs are
  publicly readable on the intended origin before relying on delivery.
- Run maintenance in the CMS image with the same `DATABASE_URI` as the
  environment being migrated, including its database name. The CLI reads
  MongoDB directly and always targets the new storage settings, independent
  of the CMS runtime provider. It needs neither Payload startup nor frontend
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

## Rollout

1. Start in staging. Take a consistent backup and verify the intended database,
   bucket, public origin and source. Upgrade every writer sharing this database
   to the compatible CMS in AWS mode, including suspended previews. Stop any
   uncoordinated imports, restores and direct storage writes. No other database
   may write to the target bucket. Keep the old objects for rollback.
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
7. Keep writes paused through the separate frontend and configuration rollout.
   Verify public URLs for originals, thumbnails, crops, icons, video and
   social previews. Check admin previews and all active CMS versions.
   Remove migration-only credentials. Unset any environment pause on all
   writers, then run the following in the maintenance shell.

```sh
media resume apply
```

Before resuming, rollback can keep both apps on AWS/ImageKit. Recheck AWS
originals and sizes, then resume with the same target settings. After new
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
operator clears a confirmed stale claim. Never clear one based on age. Future ACL retirement must coordinate
with these writers, recheck all references, reactivate reused keys and verify
at least 14 days of private access before deletion. This version performs no
retirement or cleanup.

## Image contract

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
