import { createHash, randomUUID } from "node:crypto";
import {
  assertStagedTypesenseSchema,
  EGGHEAD_TYPESENSE_COLLECTION_SCHEMA,
} from "@egghead/core/typesense-schema";
import { instructorMatchKey } from "@egghead/core/instructor-encoding";
import { loadSearchIndexDocuments, typesenseSearchParameters } from "./search";
import type { SearchIndexDocument } from "./search-document";
import { createEggheadTypesenseSearchClient, createEggheadTypesenseWriteClient } from "./typesense";

export class StagingError extends Error {}

export function searchManifest(documents: SearchIndexDocument[]) {
  const hash = createHash("sha256");
  const byType: Record<string, number> = {};
  const keys = new Set<string>();
  let credited = 0;
  for (const doc of documents) {
    hash.update(JSON.stringify(doc)).update("\n");
    byType[doc.type] = (byType[doc.type] ?? 0) + 1;
    if (doc.instructorKeys.length) credited++;
    for (const key of doc.instructorKeys) keys.add(key);
  }
  return {
    documents: documents.length,
    byType,
    credited,
    instructorKeys: keys.size,
    digest: hash.digest("hex"),
  };
}

export async function runTypesenseIndex(args: string[], load = loadSearchIndexDocuments) {
  if (args.length === 1 && args[0] === "--dry-run") return searchManifest(await load());
  const digest = args[0]?.match(/^--stage=([a-f0-9]{64})$/)?.[1];
  if (
    !digest ||
    args.length !== 2 ||
    args[1] !== "--publishing-paused" ||
    process.env["EGGHEAD_TYPESENSE_INDEX_APPROVED"] !== "true"
  ) {
    throw new StagingError(
      "Use --dry-run or approve a full --stage=<digest> --publishing-paused. In-place indexing is disabled.",
    );
  }

  const writer = createEggheadTypesenseWriteClient();
  const reader = createEggheadTypesenseSearchClient();
  const documents = await load();
  const manifest = searchManifest(documents);
  const name = documents.find((doc) => doc.instructorKeys.length)?.instructorNames[0];
  const key = instructorMatchKey(name ?? "");
  if (
    manifest.digest !== digest ||
    !name ||
    !key ||
    documents.some((doc) => !doc.id.trim()) ||
    new Set(documents.map((doc) => doc.id)).size !== documents.length
  ) {
    throw new StagingError("Expected the reviewed source with unique IDs and instructor credits.");
  }

  // Never take a destination from reader config or resume a previous attempt.
  const target = `egghead_content_${randomUUID()}`;
  await writer.collections().create({ ...EGGHEAD_TYPESENSE_COLLECTION_SCHEMA, name: target });
  const collection = writer.collections<SearchIndexDocument>(target);
  const schema = await collection.retrieve();
  assertStagedTypesenseSchema(target, schema);
  if (schema.num_documents !== 0) throw new StagingError("Expected an empty stage.");
  const results = await collection
    .documents()
    .import(documents, { action: "create", dirty_values: "reject", throwOnFail: false });
  if (results.length !== documents.length || results.some((row) => !row.success)) {
    throw new StagingError("Incomplete Typesense import.");
  }
  const indexed = await collection.retrieve();
  assertStagedTypesenseSchema(target, indexed);
  if (indexed.num_documents !== documents.length)
    throw new StagingError("Unexpected document count.");
  const search = reader.collections<SearchIndexDocument>(target).documents();
  const all = await search.search({ ...typesenseSearchParameters(""), per_page: 0 });
  const filtered = await search.search({
    ...typesenseSearchParameters("", null, name),
    facet_by: "instructorKeys",
    per_page: 1,
  });
  const expected = documents.filter((doc) => doc.instructorKeys.includes(key)).length;
  if (
    all.found !== documents.length ||
    !expected ||
    filtered.found !== expected ||
    !filtered.hits?.[0]?.document.instructorKeys.includes(key) ||
    !filtered.facet_counts?.some(
      (facet) =>
        facet.field_name === "instructorKeys" &&
        facet.counts.some((entry) => entry.value === key && entry.count === expected),
    )
  ) {
    throw new StagingError("Reader count or instructor probe failed.");
  }
  if (searchManifest(await load()).digest !== digest)
    throw new StagingError("Source changed during staging.");
  return { target, ...manifest };
}
