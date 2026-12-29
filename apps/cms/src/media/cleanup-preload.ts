// Run only via --import in the isolated CLI test process.
import { MongoClient } from "mongodb";
import { S3Client } from "@aws-sdk/client-s3";
import { fixture } from "./cleanup-fixture";
const { db, send, state, doc } = await fixture();
const failure = process.env.FIXTURE_FAILURE;
if (failure === "gate") state.held = true;
if (failure === "references") doc.imageVariants.variants.pop();
Object.assign(S3Client.prototype, {
  send: async (c: Parameters<typeof send>[0]) => {
    if (
      failure === "claim-retained" &&
      c.constructor.name === "PutObjectAclCommand"
    )
      throw new Error("private fixture");
    return send(c);
  },
});
const nativeDb = MongoClient.prototype.db;
Object.assign(MongoClient.prototype, {
  db(this: MongoClient) {
    return { ...db, databaseName: nativeDb.call(this).databaseName };
  },
});
