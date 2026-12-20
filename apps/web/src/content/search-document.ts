import {
  booleanField,
  descriptionField,
  fieldsFromJson,
  markdownField,
  stringField,
} from "./fields";
import {
  instructorMatchKey,
  normalizeInstructorDisplayName,
} from "@egghead/core/instructor-encoding";
import { lessonFreeForeverFromFields } from "./lesson-access";
import { lessonCanonicalPathForRouteContext } from "./lesson-route-context";
import {
  canonicalPodcastPath,
  canonicalPublicContentPath,
  collectionPath,
  legacyCoursePath,
  legacyLessonEmbedPath,
  legacyLessonPath,
  legacyPublicContentPath,
  type PublicContentFamily,
} from "./routes";

export type SearchDocumentType =
  | "article"
  | "campaign"
  | "case-study"
  | "course"
  | "lesson"
  | "podcast"
  | "post"
  | "success-story"
  | "talk";

export type SearchDocumentParentResource = {
  path: string;
  slug: string;
  title: string;
  type: "course";
};

export type SearchIndexDocument = {
  body: string;
  canonicalPath: string;
  courseLinked: boolean;
  created_at_timestamp: number;
  description: string;
  freeForever: boolean;
  id: string;
  instructorKeys: string[];
  instructorNames: string[];
  isProContent: boolean;
  legacyPaths: string[];
  parentResources: SearchDocumentParentResource[];
  path: string;
  slug: string;
  state: string;
  summary: string;
  title: string;
  type: SearchDocumentType;
  updated_at_timestamp: number;
  visibility: string;
};

// Read-only shape of content_production; it is not the migration write schema.
// Display-only fields are typed `unknown` because Rails-era rows are not uniform;
// readers narrow them before use.
export type LegacySearchIndexDocument = {
  _tags?: unknown;
  access_state?: unknown;
  belongs_to_resource_slug?: unknown;
  belongs_to_resource_title?: unknown;
  description?: string;
  duration?: unknown;
  id: string;
  instructor?: unknown;
  instructor_avatar_url?: unknown;
  instructor_name?: string;
  path: string;
  slug: string;
  summary?: string;
  title: string;
  type: string;
};

export const LEGACY_SEARCH_DOCUMENT_TYPES = [
  "article",
  "campaign",
  "case-study",
  "lesson",
  "playlist",
  "podcast",
  "post",
  "success-story",
  "talk",
] as const;

export function legacySearchDocumentType(type: string): SearchDocumentType | null {
  if (type === "playlist") return "course";
  return type !== "course" && isSearchDocumentType(type) ? type : null;
}

export function pathForLegacySearchDocument(document: LegacySearchIndexDocument) {
  const type = legacySearchDocumentType(document.type);
  if (!type) return null;
  const legacyPaths = legacyPathsForSearchDocument(type, document.slug);
  if (type === "course") legacyPaths.push(`/playlists/${document.slug}`);
  return legacyPaths.includes(document.path)
    ? canonicalPathForSearchDocument(type, document.slug)
    : document.path;
}

export type ContentResourceForSearch = {
  createdAt?: Date | string | null;
  fields: unknown;
  id: string;
  type: string;
  updatedAt?: Date | string | null;
};

type SearchDocumentInput = {
  instructorNames?: readonly string[] | undefined;
  parentCourseSlug?: string | null | undefined;
  parentCourseTitle?: string | null | undefined;
  resource: ContentResourceForSearch;
};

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
    { name: "parentResources", type: "object[]", optional: true },
    { name: "created_at_timestamp", type: "int64", sort: true },
    { name: "updated_at_timestamp", type: "int64", sort: true },
  ],
  default_sorting_field: "updated_at_timestamp",
};

const SEARCH_DOCUMENT_TYPES = new Set<string>([
  "article",
  "campaign",
  "case-study",
  "course",
  "lesson",
  "podcast",
  "post",
  "success-story",
  "talk",
]);

export function isSearchDocumentType(value: string): value is SearchDocumentType {
  return SEARCH_DOCUMENT_TYPES.has(value);
}

export function searchDocumentType(type: string, postType: string | null): SearchDocumentType {
  if (type === "course" || postType === "course") return "course";
  if (type === "lesson" || postType === "lesson") return "lesson";
  if (postType && isSearchDocumentType(postType)) return postType;
  if (type === "post") return "post";
  return isSearchDocumentType(type) ? type : "post";
}

export function searchDocumentTypeFromResource(resource: ContentResourceForSearch) {
  const fields = fieldsFromJson(resource.fields);
  return searchDocumentType(resource.type, stringField(fields, "postType"));
}

export function canonicalPathForSearchDocument(
  type: SearchDocumentType,
  slug: string,
  parentCourseSlug?: string | null,
) {
  if (type === "course") return collectionPath(slug);
  if (type === "lesson") return lessonCanonicalPathForRouteContext(slug, parentCourseSlug);
  if (type !== "post") return canonicalPublicContentPath(type as PublicContentFamily, slug);
  return `/${slug}`;
}

export function legacyPathsForSearchDocument(type: SearchDocumentType, slug: string) {
  if (type === "course") return [legacyCoursePath(slug)];
  if (type === "lesson") return [legacyLessonPath(slug), legacyLessonEmbedPath(slug)];
  if (type !== "post") return [legacyPublicContentPath(type as PublicContentFamily, slug)];
  return [];
}

function timestampMs(value: Date | string | null | undefined) {
  if (value instanceof Date) return value.getTime();
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function uniqueLegacyPaths(paths: string[], canonicalPath: string) {
  return [...new Set(paths.filter((path) => path && path !== canonicalPath))];
}

export function searchDocumentFromResource(input: SearchDocumentInput): SearchIndexDocument {
  const fields = fieldsFromJson(input.resource.fields);
  const type = searchDocumentType(input.resource.type, stringField(fields, "postType"));
  const slug = stringField(fields, "slug") ?? input.resource.id;
  const path =
    type === "podcast"
      ? canonicalPodcastPath(
          slug,
          stringField(fields, "podcastShowSlug"),
          stringField(fields, "contentResourceKind"),
        )
      : canonicalPathForSearchDocument(type, slug, input.parentCourseSlug);
  const description = descriptionField(fields);
  const summary = stringField(fields, "summary") ?? stringField(fields, "description") ?? "";
  const body = markdownField(fields) ?? "";
  const parentResources =
    type === "lesson" && input.parentCourseSlug
      ? [
          {
            path: collectionPath(input.parentCourseSlug),
            slug: input.parentCourseSlug,
            title: input.parentCourseTitle ?? input.parentCourseSlug,
            type: "course" as const,
          },
        ]
      : [];
  const instructorNames = input.instructorNames
    ? [
        ...new Map(
          input.instructorNames
            .map(normalizeInstructorDisplayName)
            .filter(Boolean)
            .map((name) => [instructorMatchKey(name), name]),
        ).values(),
      ]
    : [];

  return {
    body,
    canonicalPath: path,
    courseLinked: type === "lesson" && Boolean(input.parentCourseSlug),
    created_at_timestamp: timestampMs(input.resource.createdAt),
    description,
    freeForever:
      type === "lesson" ? lessonFreeForeverFromFields(fields) : booleanField(fields, "freeForever"),
    id: input.resource.id,
    instructorKeys: instructorNames.map(instructorMatchKey).filter(Boolean),
    instructorNames,
    isProContent: booleanField(fields, "isProContent"),
    legacyPaths: uniqueLegacyPaths(legacyPathsForSearchDocument(type, slug), path),
    parentResources,
    path,
    slug,
    state: stringField(fields, "state") ?? "published",
    summary,
    title: stringField(fields, "title") ?? stringField(fields, "name") ?? "Untitled",
    type,
    updated_at_timestamp: timestampMs(input.resource.updatedAt),
    visibility:
      stringField(fields, "visibility") ?? stringField(fields, "visibilityState") ?? "public",
  };
}
