import assert from "node:assert/strict";
import { S3Client, type Tag } from "@aws-sdk/client-s3";
import type { Db } from "mongodb";
import sharp from "sharp";
import { checksum, encodeImage, planImage } from "./optimize";

export const owner = {
  Grantee: { Type: "CanonicalUser", ID: "owner" },
  Permission: "FULL_CONTROL",
};
export const admin = {
  Grantee: { Type: "Group", URI: "https://groups.tigris.dev/org/admins" },
  Permission: "FULL_CONTROL",
};
export const reader = {
  Grantee: {
    Type: "Group",
    URI: "http://acs.amazonaws.com/groups/global/AllUsers",
  },
  Permission: "READ",
};
export const etag = '"abc"';
const body = Buffer.from("unused");
export const unused =
  "optimized/v1/" +
  "0".repeat(64) +
  "/50-50/square-36x36-" +
  checksum(body) +
  ".webp";
export const keep = { Key: "other", Value: "a b" };
export const clocks = (value: string) => [
  keep,
  { Key: "retired-at", Value: value },
  { Key: "media-private-since", Value: value },
];

type Command = {
  constructor: { name: string };
  input: {
    Key: string;
    Bucket: string;
    ACL?: string;
    Tagging?: { TagSet: Tag[] };
    IfMatch?: string;
    Body?: Buffer;
  };
};

export async function fixture() {
  const photo = await sharp({
    create: { width: 32, height: 30, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  const objects = new Map<string, Buffer>([
    ["file.png", photo],
    ["small.png", photo],
    [unused, body],
    ["optimized/unknown", body],
  ]);
  const plan = await planImage(photo, { x: 50, y: 50 });
  const imageVariants = await encodeImage(photo, plan!, async (key, data) => {
    objects.set(key, data);
  });
  const doc = {
    filename: "file.png",
    mimeType: "image/png",
    imageVariants,
    sizes: { small: { filename: "small.png" } },
  };
  const state = {
    docs: [doc],
    objects,
    visible: true,
    modified: new Date(0),
    tags: [keep] as Tag[],
    calls: [] as Command[],
    mutations: [] as string[],
    revision: "baseline",
    held: false,
    claims: 0,
    scans: 0,
  };
  const db = {
    databaseName: "payload",
    collection: (name: string) =>
      name === "media"
        ? {
            countDocuments: async () => state.docs.length,
            find: () => {
              state.scans++;
              return state.docs;
            },
          }
        : {
            findOne: async () =>
              state.held ? null : { revision: state.revision },
            updateOne: async (
              query: { revision?: string; job?: string },
              update: { $set?: { revision: string } },
            ) => {
              if (update.$set) {
                assert.equal(query.revision, state.revision);
                state.claims++;
                state.revision = update.$set.revision;
                state.held = true;
              } else {
                assert.equal(query.job, state.revision);
                state.held = false;
              }
              return { matchedCount: 1 };
            },
          },
  } as unknown as Db;
  async function send(command: Command) {
    state.calls.push(command);
    const { Key, ACL, Tagging, IfMatch } = command.input;
    const name = command.constructor.name;
    if (name === "ListObjectsV2Command")
      return {
        KeyCount: objects.size,
        Contents: [...objects.keys()].map((Key) => ({ Key, ETag: etag })),
        IsTruncated: false,
      };
    const bytes = objects.get(Key);
    assert.ok(bytes);
    if (name === "GetObjectCommand")
      return {
        Body: { transformToByteArray: async () => bytes },
        ETag: etag,
        LastModified: state.modified,
        Metadata: { sha256: checksum(bytes) },
      };
    if (name === "GetObjectAclCommand")
      return {
        Owner: { ID: "owner" },
        Grants: [
          owner,
          admin,
          ...(Key !== unused || state.visible ? [reader] : []),
        ],
      };
    if (name === "GetObjectTaggingCommand")
      return { TagSet: Key === unused ? state.tags : [] };
    assert.equal(Key, unused);
    assert.ok(state.held);
    state.mutations.push(name);
    if (name === "PutObjectAclCommand") state.visible = ACL === "public-read";
    else if (name === "PutObjectTaggingCommand") state.tags = Tagging!.TagSet;
    else if (name === "DeleteObjectCommand") {
      assert.equal(IfMatch, etag);
      objects.delete(Key);
    } else assert.fail(name);
    return {};
  }
  const store = {
    client: { send } as unknown as S3Client,
    bucket: "fxmk-media-staging",
  };
  return { state, db, store, send, doc };
}
