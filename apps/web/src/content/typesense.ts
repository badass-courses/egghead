import Typesense from "typesense";

import { EGGHEAD_TYPESENSE_COLLECTION_NAME, LEGACY_SEARCH_DOCUMENT_TYPES } from "./search-document";

type TypesenseNode = {
  host: string;
  port: number;
  protocol: string;
};

type TypesenseRuntimeConfig = {
  collectionName: string;
  searchSchema: "canonical" | "legacy";
  host: string | null;
  hostHash: string | null;
  port: number;
  protocol: string;
  searchApiKey: string | null;
  writeApiKey: string | null;
};

function env(name: string) {
  const value = process.env[name]?.trim();
  return value ? value : null;
}

function envNumber(name: string, fallback: number) {
  const value = env(name);
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function resolveTypesenseHostHash(host: string | null | undefined) {
  if (!host) return null;
  const match = host.match(/^(.*)-\d+\.a1\.typesense\.net$/);
  return match?.[1] ?? null;
}

export function getEggheadTypesenseConfig(): TypesenseRuntimeConfig {
  const host = env("NEXT_PUBLIC_TYPESENSE_HOST");
  const collectionName =
    env("TYPESENSE_COLLECTION_NAME") ??
    env("NEXT_PUBLIC_TYPESENSE_COLLECTION_NAME") ??
    EGGHEAD_TYPESENSE_COLLECTION_NAME;

  return {
    collectionName,
    // Only this supplied collection uses the Rails-era read contract.
    searchSchema: collectionName === "content_production" ? "legacy" : "canonical",
    host,
    hostHash: env("NEXT_PUBLIC_TYPESENSE_HOST_HASH") ?? resolveTypesenseHostHash(host),
    port: envNumber("NEXT_PUBLIC_TYPESENSE_PORT", 443),
    protocol: env("NEXT_PUBLIC_TYPESENSE_PROTOCOL") ?? "https",
    searchApiKey: env("NEXT_PUBLIC_TYPESENSE_API_KEY"),
    writeApiKey: env("TYPESENSE_WRITE_API_KEY"),
  };
}

export function legacyTypesenseContentFilter(typeFilter?: string | null) {
  const type = typeFilter?.trim();
  const legacyType = type === "course" ? "playlist" : type;
  // content_production is publisher-scoped: it has no state/visibility fields.
  // Publication timestamps are absent on some published courses, so they
  // cannot be used as a lifecycle filter. Facets and hits share this scope.
  return legacyType
    ? LEGACY_SEARCH_DOCUMENT_TYPES.some((value) => value === legacyType)
      ? `type:=${legacyType}`
      : "type:=__invalid__"
    : `type:=[${LEGACY_SEARCH_DOCUMENT_TYPES.join(", ")}]`;
}

export function getEggheadTypesenseNodes(
  config: Pick<TypesenseRuntimeConfig, "host" | "hostHash" | "port" | "protocol">,
) {
  const nodes: TypesenseNode[] = [];

  if (config.host) {
    nodes.push({
      host: config.host,
      port: config.port,
      protocol: config.protocol,
    });
  }

  if (config.hostHash) {
    for (const index of [1, 2, 3]) {
      const host = `${config.hostHash}-${index}.a1.typesense.net`;
      if (nodes.some((node) => node.host === host)) continue;
      nodes.push({
        host,
        port: config.port,
        protocol: config.protocol,
      });
    }
  }

  return nodes;
}

function createClient(apiKey: string) {
  const config = getEggheadTypesenseConfig();
  const nodes = getEggheadTypesenseNodes(config);

  if (!config.host || nodes.length === 0) {
    throw new Error("Typesense host is not configured.");
  }

  return new Typesense.Client({
    nearestNode: {
      host: config.host,
      port: config.port,
      protocol: config.protocol,
    },
    nodes,
    apiKey,
    connectionTimeoutSeconds: 3,
  });
}

export function isEggheadTypesenseSearchConfigured() {
  const config = getEggheadTypesenseConfig();
  return Boolean(config.host && config.searchApiKey);
}

export function isEggheadTypesenseWriteConfigured() {
  const config = getEggheadTypesenseConfig();
  return Boolean(config.host && config.writeApiKey);
}

export function createEggheadTypesenseSearchClient() {
  const config = getEggheadTypesenseConfig();
  if (!config.searchApiKey) {
    throw new Error("Typesense search API key is not configured.");
  }

  return createClient(config.searchApiKey);
}

export function createEggheadTypesenseWriteClient() {
  const config = getEggheadTypesenseConfig();
  if (!config.writeApiKey) {
    throw new Error("Typesense write API key is not configured.");
  }

  return createClient(config.writeApiKey);
}
