import { AsyncLocalStorage } from "node:async_hooks";
import type { Payload, PayloadRequest } from "payload";
import type { S3StorageOptions } from "@payloadcms/storage-s3";
import { coordination } from "./coordination";
import { MediaError } from "./errors";

type Release = () => Promise<void>;
type Owner = {
  release: Promise<Release>;
  // Payload can roll back a transaction and still process later bulk documents.
  // Operations and transactions therefore hold the claim independently.
  holders: Set<object | string | number>;
  pending: Set<Promise<unknown>>;
  uncertain: boolean;
};
type Owners = Map<string | number, Owner>;
const adapters = new WeakMap<Payload["db"], Owners>();
// Payload proxies requests for bulk writes. Symbol properties follow those proxies.
const registration = Symbol("media writer");
type RequestWithOwner = Partial<PayloadRequest> & {
  [registration]?: Owner;
};

// Each concurrent Local API invocation has its own lifetime, even on one req.
// The top-level HTTP operation uses the request itself as its token.
const localCall = new AsyncLocalStorage<object>();

function claim(db: Payload["db"]): Owner {
  return {
    release: coordination(db.connection.db!).claim("writer"),
    holders: new Set(),
    pending: new Set(),
    uncertain: false,
  };
}

async function finish(owner: Owner, token: object | string | number) {
  if (!owner.holders.delete(token) || owner.holders.size) return;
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
    const end = db[method].bind(db);
    db[method] = async (id) => {
      const key = await id;
      const owner = owners.get(key);
      owners.delete(key);
      // Keep the persistent claim on an ambiguous commit or rollback.
      await end(id);
      if (owner) await finish(owner, key);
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
  const owners = id == null ? undefined : transactionOwners(db);
  const current = request[registration];
  const existing = id == null ? undefined : owners?.get(id);
  if (current?.holders.size && existing && existing !== current)
    throw new MediaError("Conflicting media transactions on one request");
  const owner = existing ?? (current?.holders.size ? current : claim(db));
  const token = localCall.getStore() ?? req;

  // Publish the pending claim before yielding. Every joiner awaits admission.
  request[registration] = owner;
  owner.holders.add(token);
  if (id != null) {
    owners?.set(id, owner);
    owner.holders.add(id);
  }
  try {
    await owner.release;
  } catch (error) {
    if (request[registration] === owner) delete request[registration];
    if (id != null && owners?.get(id) === owner) owners.delete(id);
    owner.holders.clear();
    throw error;
  }
}

export async function finishWriter(req: RequestWithOwner) {
  if (localCall.getStore()) return;
  await releaseOperation(req, req);
}

async function releaseOperation(req: RequestWithOwner, token: object) {
  const owner = req[registration];
  if (!owner) return;
  await finish(owner, token);
  if (!owner.holders.size && req[registration] === owner)
    delete req[registration];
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
      const nested =
        req[registration]?.holders.size && req.context?.skipCloudStorage;
      const args = {
        ...options,
        req,
        ...(nested ? { disableTransaction: true } : {}),
      };
      const token = {};
      return localCall.run(token, async () => {
        try {
          return await Reflect.apply(target, thisArg, [args]);
        } finally {
          await releaseOperation(req, token);
        }
      });
    },
  });
}

export function guardLocalWrites(payload: Payload) {
  payload.create = guardLocalMethod(payload.create);
  payload.duplicate = guardLocalMethod(payload.duplicate);
  payload.update = guardLocalMethod(payload.update);
  payload.delete = guardLocalMethod(payload.delete);
  payload.restoreVersion = guardLocalMethod(payload.restoreVersion);
}

export function trackMutation<T>(
  req: RequestWithOwner,
  work: () => T | Promise<T>,
): Promise<T> {
  const owner = req[registration];
  if (!owner?.holders.size) throw new MediaError("Missing media writer");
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
