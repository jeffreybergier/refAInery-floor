import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import type { RequestRecord } from "./workflow.ts";

const ajv = new Ajv2020({ strict: true });
const addFormats = addFormatsModule as unknown as (instance: Ajv2020) => void;
addFormats(ajv);
const request = ajv.compile<RequestRecord>(JSON.parse(readFileSync(
  new URL("../../schemas/storage/v1/request.schema.json", import.meta.url), "utf8")));

export function validateRequest(value: unknown): asserts value is RequestRecord {
  if (!request(value)) throw new Error("Invalid production request");
}
