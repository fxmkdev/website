import { AsyncLocalStorage } from "node:async_hooks";
import type { Payload, PayloadRequest } from "payload";
import type { S3StorageOptions } from "@payloadcms/storage-s3";
import { coordination } from "./coordination";
import { MediaError } from "./errors";

type Release = () => Promise<void>;
type Owner = {
  release: Promise<Release>;
  pending: Set<Promise<unknown>>;
  uncertain: boolean;
};
type Owners = Map<string | number, Owner>;
const adapters = new WeakMap<Payload["db"], Owners>();
// Payload proxies requests for bulk writes. Symbol properties follow those proxies.
const registration = Symbol("media writer");
type RequestWithOwner = Partial<PayloadRequest> & {
  [registration]?: {
    owner: Owner;
    depth: number;
    transaction?: string | number;
  };
};

const localCall = new AsyncLocalStorage<{
  req: RequestWithOwner;
  admitted: boolean;
}>();

function claim(db: Payload["db"]): Owner {
  return {
    release: coordination(db.connection.db!).claim("writer"),
    pending: new Set(),
    uncertain: false,
  };
}

async function drain(owner: Owner) {
  // The cloud hooks use fail-fast Promise.all and afterDelete even swallows errors.
  while (owner.pending.size) await Promise.allSettled([...owner.pending]);
  if (!owner.uncertain) await (await owner.release)();
  else
    throw new MediaError(
      "Uncertain media mutation. Writer retained for reconciliation",
    );
}

function transactionOwners(db: Payload["db"]) {
  const current = adapters.get(db);
  if (current) return current;
  const owners: Owners = new Map();
  adapters.set(db, owners);
  // Collection afterChange and afterOperation both precede the outer commit.
  for (const method of ["commitTransaction", "rollbackTransaction"] as const) {
    const finish = db[method].bind(db);
    db[method] = async (id) => {
      const key = await id;
      const owner = owners.get(key);
      owners.delete(key);
      // Keep the persistent claim on an ambiguous commit or rollback.
      await finish(id);
      if (owner) await drain(owner);
    };
  }
  return owners;
}

export const isMediaWrite = (operation: string) =>
  [
    "create",
    "update",
    "delete",
    "updateByID",
    "deleteByID",
    "restoreVersion",
  ].includes(operation);

export async function registerWriter(req: PayloadRequest) {
  const db = req.payload.db;
  const id = await req.transactionID;
  const request = req as RequestWithOwner;
  if (id != null) {
    const owners = transactionOwners(db);
    const owner = owners.get(id) ?? claim(db);
    owners.set(id, owner);
    try {
      await owner.release;
    } catch (error) {
      owners.delete(id);
      throw error;
    }
    request[registration] = { owner, depth: 0, transaction: id };
    return;
  }
  const existing = request[registration];
  if (existing && existing.transaction === undefined) {
    existing.depth++;
  } else {
    const owner = claim(db);
    await owner.release;
    request[registration] = { owner, depth: 1 };
  }
  const call = localCall.getStore();
  if (call?.req === req) call.admitted = true;
}

export async function finishStandalone(req: RequestWithOwner) {
  const call = localCall.getStore();
  if (call?.req === req) call.admitted = false;
  const current = req[registration];
  if (!current || current.transaction !== undefined || --current.depth > 0)
    return;
  delete req[registration];
  await drain(current.owner);
}

// Local API failures bypass both afterOperation and the REST route's afterError.
// createLocalReq mutates the supplied request. Balance only this call's admission.
function guardLocalMethod<T extends (...args: never[]) => unknown>(
  method: T,
): T {
  return new Proxy(method, {
    async apply(target, thisArg, [options]) {
      if (options.collection !== "media")
        return Reflect.apply(target, thisArg, [options]);
      const req: RequestWithOwner = options.req ?? {};
      const call = { req, admitted: false };
      const nested = req[registration]?.depth && req.context?.skipCloudStorage;
      const args = {
        ...options,
        req,
        ...(nested ? { disableTransaction: true } : {}),
      };
      try {
        return await localCall.run(call, () =>
          Reflect.apply(target, thisArg, [args]),
        );
      } finally {
        if (call.admitted)
          await localCall.run(call, () => finishStandalone(req));
      }
    },
  });
}

export function guardLocalWrites(payload: Payload) {
  payload.create = guardLocalMethod(payload.create);
  payload.update = guardLocalMethod(payload.update);
  payload.delete = guardLocalMethod(payload.delete);
  payload.restoreVersion = guardLocalMethod(payload.restoreVersion);
}

export function trackMutation<T>(
  req: RequestWithOwner,
  work: () => T | Promise<T>,
): Promise<T> {
  const owner = req[registration]?.owner;
  if (!owner) throw new MediaError("Missing media writer");
  const pending = Promise.resolve().then(work);
  owner.pending.add(pending);
  pending.then(
    () => owner.pending.delete(pending),
    (error) => {
      const status = error?.$metadata?.httpStatusCode;
      // A timeout, transport error, or server failure cannot prove the mutation stopped.
      if (
        !status ||
        status === 408 ||
        status >= 500 ||
        error?.$metadata?.attempts > 1
      )
        owner.uncertain = true;
      owner.pending.delete(pending);
    },
  );
  return pending;
}

export const guardStorage: NonNullable<S3StorageOptions["wrapAdapter"]> = (
  adapter,
) => ({
  ...adapter,
  handleUpload: (args) =>
    trackMutation(args.req, () => adapter.handleUpload(args)) as ReturnType<
      typeof adapter.handleUpload
    >,
  handleDelete: (args) =>
    trackMutation(args.req, () => adapter.handleDelete(args)),
});
