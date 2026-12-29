import {
  DeleteObjectTaggingCommand,
  GetObjectAclCommand,
  GetObjectTaggingCommand,
  PutObjectAclCommand,
  PutObjectTaggingCommand,
  type S3Client,
  type Tag,
} from "@aws-sdk/client-s3";
import { MediaError } from "./errors";

const retired = "retired-at";
const since = "media-private-since";
export type Tags = Map<string, string>;

export function preserved(tags: Tags) {
  const keep = new Map(tags);
  keep.delete(retired);
  keep.delete(since);
  return keep;
}

export function retirementTime(tags: Tags) {
  const value = tags.get(retired);
  if (!value || tags.get(since) !== value) return;
  const time = Date.parse(value);
  if (Number.isFinite(time) && new Date(time).toISOString() === value)
    return time;
}

export function objectAccess(client: S3Client, Bucket: string) {
  async function isPublic(Key: string) {
    const { Owner, Grants } = await client.send(
      new GetObjectAclCommand({ Bucket, Key }),
    );
    let owner = false,
      admin = false,
      reader = false;
    for (const { Grantee: g, Permission } of Grants ?? []) {
      if (
        !owner &&
        g?.Type === "CanonicalUser" &&
        g.ID?.trim() &&
        g.ID === Owner?.ID &&
        Permission === "FULL_CONTROL"
      )
        owner = true;
      else if (
        !admin &&
        g?.Type === "Group" &&
        g.URI === "https://groups.tigris.dev/org/admins" &&
        Permission === "FULL_CONTROL"
      )
        admin = true;
      else if (
        !reader &&
        g?.Type === "Group" &&
        g.URI === "http://acs.amazonaws.com/groups/global/AllUsers" &&
        Permission === "READ"
      )
        reader = true;
      else throw new MediaError("Unexpected grants");
    }
    if (!owner) throw new MediaError("Missing owner grant");
    return reader;
  }

  async function tags(Key: string) {
    const { TagSet } = await client.send(
      new GetObjectTaggingCommand({ Bucket, Key }),
    );
    if (!TagSet) throw new MediaError("Missing tag response");
    const result: Tags = new Map();
    for (const { Key, Value } of TagSet) {
      if (!Key || typeof Value !== "string" || result.has(Key))
        throw new MediaError("Invalid tags");
      result.set(Key, Value);
    }
    return result;
  }

  async function verifyTags(key: string, expected: Tags) {
    const current = await tags(key);
    if (
      current.size !== expected.size ||
      [...expected].some(([k, v]) => current.get(k) !== v)
    )
      throw new MediaError("Tag verification failed");
  }

  async function replace(Key: string, next: Tags) {
    const TagSet: Tag[] = [...next].map(([Key, Value]) => ({ Key, Value }));
    if (TagSet.length)
      await client.send(
        new PutObjectTaggingCommand({ Bucket, Key, Tagging: { TagSet } }),
      );
    else await client.send(new DeleteObjectTaggingCommand({ Bucket, Key }));
    await verifyTags(Key, next);
  }

  async function clearRetirement(Key: string, current: Tags) {
    const keep = preserved(current);
    if (keep.size !== current.size) await replace(Key, keep);
    return keep;
  }
  async function retire(Key: string, current: Tags) {
    const next = preserved(current);
    if (next.size > 8) throw new MediaError("Insufficient tag capacity");
    // Invalidate stale clocks before changing visibility, including on retries.
    await clearRetirement(Key, current);
    await client.send(new PutObjectAclCommand({ Bucket, Key, ACL: "private" }));
    if (await isPublic(Key)) throw new MediaError("Still public");
    const time = new Date().toISOString();
    await replace(Key, next.set(retired, time).set(since, time));
  }

  return { isPublic, tags, verifyTags, retire, clearRetirement };
}
