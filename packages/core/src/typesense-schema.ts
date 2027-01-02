type TypesenseFieldType = "bool" | "int64" | "object[]" | "string" | "string[]";

type TypesenseField = {
  facet?: boolean;
  name: string;
  optional?: boolean;
  sort?: boolean;
  type: TypesenseFieldType;
};

type TypesenseCollectionSchema = {
  default_sorting_field: string;
  enable_nested_fields?: boolean;
  fields: TypesenseField[];
  name: string;
};

export const EGGHEAD_TYPESENSE_COLLECTION_NAME = "egghead_content_migration_v1";

export const EGGHEAD_TYPESENSE_COLLECTION_SCHEMA: TypesenseCollectionSchema = {
  name: EGGHEAD_TYPESENSE_COLLECTION_NAME,
  enable_nested_fields: true,
  fields: [
    { name: "id", type: "string" },
    { name: "title", type: "string" },
    { name: "slug", type: "string", facet: true },
    { name: "type", type: "string", facet: true },
    { name: "path", type: "string", facet: true },
    { name: "canonicalPath", type: "string", facet: true },
    { name: "legacyPaths", type: "string[]", optional: true },
    { name: "description", type: "string", optional: true },
    { name: "summary", type: "string", optional: true },
    { name: "body", type: "string", optional: true },
    { name: "instructorNames", type: "string[]", facet: true },
    { name: "instructorKeys", type: "string[]", facet: true },
    { name: "visibility", type: "string", facet: true },
    { name: "state", type: "string", facet: true },
    { name: "courseLinked", type: "bool", facet: true },
    { name: "isProContent", type: "bool", facet: true },
    { name: "freeForever", type: "bool", facet: true },
    { name: "_tags", type: "string[]", optional: true, facet: true },
    { name: "primaryTagId", type: "string", optional: true, facet: true },
    { name: "eggheadLessonId", type: "int64", optional: true },
    { name: "eggheadPlaylistId", type: "int64", optional: true },
    { name: "published_at_timestamp", type: "int64", optional: true, sort: true },
    { name: "parentResources", type: "object[]", optional: true },
    { name: "created_at_timestamp", type: "int64", sort: true },
    { name: "updated_at_timestamp", type: "int64", sort: true },
  ],
  default_sorting_field: "updated_at_timestamp",
};

export function assertStagedTypesenseSchema(
  name: string,
  schema: {
    name: string;
    enable_nested_fields?: boolean;
    default_sorting_field?: string;
    fields?: {
      name: string;
      type: string;
      index?: boolean;
      optional?: boolean;
      facet?: boolean;
      sort?: boolean;
    }[];
  },
) {
  const expected = EGGHEAD_TYPESENSE_COLLECTION_SCHEMA;
  const fields = new Map(schema.fields?.map((field) => [field.name, field]));
  // Refuse aliases and schemas that cannot support the learner queries.
  if (
    schema.name !== name ||
    !schema.enable_nested_fields ||
    schema.default_sorting_field !== expected.default_sorting_field ||
    !expected.fields.every((required) => {
      const field = fields.get(required.name);
      // Typesense reserves id and can omit it from retrieved schemas.
      if (!field) return required.name === "id";
      return (
        field.type === required.type &&
        field.index !== false &&
        (field.optional ?? false) === (required.optional ?? false) &&
        (field.facet ?? false) === (required.facet ?? false) &&
        (required.sort === undefined || field.sort === required.sort)
      );
    })
  ) {
    throw new Error("Incompatible staged Typesense collection");
  }
}
