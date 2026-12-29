// Run only via --import in the isolated CLI test process.
import { MongoClient } from "mongodb";
import { S3Client } from "@aws-sdk/client-s3";
import { fixture } from "./cleanup-fixture";
const { db, send } = await fixture();
Object.assign(S3Client.prototype, { send });
const nativeDb = MongoClient.prototype.db;
Object.assign(MongoClient.prototype, {
  db(this: MongoClient) {
    return { ...db, databaseName: nativeDb.call(this).databaseName };
  },
});
