import { MediaError } from "./errors";
import { fromIni } from "@aws-sdk/credential-provider-ini";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { objectAccess, type Tags } from "./access";
import { readObject } from "./copy";
import type { WriteVariant } from "./optimize";

type Env = Record<string, string | undefined>;

function required(env: Env, name: string) {
  const value = env[name];
  if (!value?.trim()) throw new MediaError(`Missing ${name}`);
  return value;
}

function origin(env: Env, name: string) {
  const value = required(env, name);
  const url = new URL(value);
  if (value !== url.origin && value !== url.origin + "/")
    throw new MediaError(`Invalid ${name} origin`);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(url.hostname)
      ))
  )
    throw new MediaError(`Invalid ${name} origin`);
  return url.origin;
}

function bucketName(env: Env, name: string) {
  const value = required(env, name);
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(value) || value.includes(".."))
    throw new MediaError(`Invalid ${name}`);
  return value;
}

export function targetStorage(env: Env = process.env) {
  return {
    bucket: bucketName(env, "MEDIA_STORAGE_BUCKET"),
    publicBaseUrl: origin(env, "MEDIA_PUBLIC_BASE_URL"),
    config: {
      endpoint: origin(env, "MEDIA_STORAGE_ENDPOINT"),
      region: env.MEDIA_STORAGE_REGION || "auto",
      credentials: {
        accessKeyId: required(env, "MEDIA_STORAGE_ACCESS_KEY_ID"),
        secretAccessKey: required(env, "MEDIA_STORAGE_SECRET_ACCESS_KEY"),
      },
    },
  };
}

export function runtimeStorage(env: Env = process.env) {
  const provider = env.MEDIA_STORAGE_PROVIDER;
  if (provider && provider !== "tigris")
    throw new MediaError("Invalid MEDIA_STORAGE_PROVIDER");
  const storage = targetStorage(env);
  if (
    !["https://fly.storage.tigris.dev", "https://t3.storage.dev"].includes(
      storage.config.endpoint,
    )
  )
    throw new MediaError("Expected a Tigris storage endpoint");
  return storage;
}

export function copySource(
  target: ReturnType<typeof targetStorage>,
  env: Env = process.env,
) {
  const explicit = Object.keys(env).some(
    (key) => key.startsWith("SOURCE_STORAGE_") && env[key],
  );
  const prefix = explicit ? "SOURCE_STORAGE_" : "MEDIA_S3_";
  const bucket = bucketName(env, prefix + "BUCKET");
  const region = required(env, prefix + "REGION");
  if (!/^[a-z]{2}(-[a-z]+)+-[0-9]+$/.test(region))
    throw new MediaError("Invalid AWS region");
  const awsEndpoint = `https://s3.${region}.amazonaws.com`;
  const endpoint = explicit
    ? origin(env, "SOURCE_STORAGE_ENDPOINT")
    : awsEndpoint;
  if (
    endpoint !== awsEndpoint ||
    !["https://fly.storage.tigris.dev", "https://t3.storage.dev"].includes(
      target.config.endpoint,
    )
  )
    throw new MediaError(
      "Unsafe copy endpoints: expected regional AWS S3 to Tigris",
    );
  const profile = env.AWS_PROFILE;
  const credentials =
    profile &&
    !env[prefix + "ACCESS_KEY_ID"] &&
    !env[prefix + "SECRET_ACCESS_KEY"]
      ? fromIni({
          profile,
          filepath: env.AWS_SHARED_CREDENTIALS_FILE,
          configFilepath: env.AWS_CONFIG_FILE,
        })
      : {
          accessKeyId: required(env, prefix + "ACCESS_KEY_ID"),
          secretAccessKey: required(env, prefix + "SECRET_ACCESS_KEY"),
          sessionToken: env[prefix + "SESSION_TOKEN"],
        };
  return { bucket, config: { region, endpoint, credentials } };
}

export function createStore(
  { bucket, config }: ReturnType<typeof targetStorage>,
  enabled = process.env.MEDIA_OBJECT_ACLS_ENABLED === "true",
) {
  const client = new S3Client(config);
  const access = objectAccess(client, bucket);
  const write: WriteVariant = async (key, data, mimeType, sha256) => {
    let keep: Tags = new Map();
    if (enabled) {
      const current = await access.tags(key).catch((error: unknown) => {
        if (error instanceof Error && error.name === "NoSuchKey") return;
        throw error;
      });
      if (current) {
        // Validate even a private object's grants before replacing its ACL.
        await access.isPublic(key);
        keep = await access.clearRetirement(key, current);
      }
    }
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: data,
        ContentType: mimeType,
        CacheControl: "public, max-age=86400, immutable",
        Metadata: { sha256 },
        ...(enabled && {
          ACL: "public-read" as const,
          Tagging: keep.size
            ? new URLSearchParams([...keep]).toString()
            : undefined,
        }),
      }),
    );
    if (enabled) {
      await access.verifyTags(key, keep);
      if (!(await access.isPublic(key)))
        throw new MediaError("Derivative is private");
    }
  };
  return {
    client,
    write,
    async read(key: string) {
      return (await readObject(client, bucket, key)).bytes;
    },
  };
}
export type MediaStore = {
  read: (key: string) => Promise<Buffer>;
  write: WriteVariant;
};
