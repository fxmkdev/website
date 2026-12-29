// Run only via --import in the isolated CLI test process.
import { MongoClient } from "mongodb";
import { S3Client } from "@aws-sdk/client-s3";
import { fixture } from "./cleanup-fixture";
const { db, send } = await fixture();
Object.assign(S3Client.prototype, { send });
Object.assign(MongoClient.prototype, { db: () => db, close: async () => {} });
