import { priceKnown, validDisplayTitle, type CatalogModel, type CatalogReply } from "pi-tether-core/catalog";
import { lowestMuseThinkingLevel, museThinkingLevelMap, MUSE_THINKING_LEVELS } from "./thinking-config.js";
import { museApiReference, UNKNOWN_RATES } from "./usage.js";
import { isMuseModelId, museModelRoute } from "./model-route.js";
export { isQualifiedMuseModel, museResponseIdentity } from "./model-route.js";

export const MUSE_PROVIDER = "pi-muse-tether";
// Native-only: Pi may fall back to API dispatch for a retained selection after
// composition changes. Never register this API independently of the provider.
export const MUSE_API = "pi-muse-tether-native";
export const MUSE_BASE_URL = MUSE_PROVIDER;
export const museLive = () => process.env.PI_MUSE_TETHER_LIVE === "1";
export const museCatalogueOverride = () => Object.keys(process.env).some(name => /^MUSE_(?:PROFILE|CONFIG|HOME)(?:_|$)/.test(name));

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

type MuseCatalogueRow = {
  modelId: string;
  displayLabel: string;
  contextLimit: number;
  outputLimit: number;
  variants: string[];
  isActive?: unknown;
};
function isMuseCatalogueRow(row: unknown): row is MuseCatalogueRow {
  return record(row) && row.providerId === "meta" && isMuseModelId(row.modelId) && !row.modelId.endsWith("-contributor") &&
    validDisplayTitle(row.displayLabel) &&
    positive(row.contextLimit) && positive(row.outputLimit) && row.outputLimit <= row.contextLimit &&
    Array.isArray(row.variants) && row.variants.length > 0 &&
    row.variants.every(tier => typeof tier === "string" && /^[a-z][a-z0-9_-]*$/.test(tier)) &&
    new Set(row.variants).size === row.variants.length && row.variants.includes(row.defaultReasoningEffort) &&
    lowestMuseThinkingLevel(row.variants) !== undefined;
}

/** Validate the entire reply. A dropped row would be mistaken for an omission. */
export function museCatalogAssessment(catalog: unknown): { valid: MuseCatalogueRow[]; reason?: "bundled" | "cold" | "invalidReply" } {
  if (!record(catalog) || !Array.isArray(catalog.models)) return { valid: [], reason: "invalidReply" };
  if (catalog.source === "bundledCatalog") return { valid: [], reason: "bundled" };
  if (catalog.source === "unresolvedCatalog") return { valid: [], reason: "cold" };
  if (catalog.source !== "providerCatalog" || catalog.providerId !== "meta" || !catalog.models.length ||
    !catalog.models.every(isMuseCatalogueRow) || new Set(catalog.models.map(row => row.modelId)).size !== catalog.models.length)
    return { valid: [], reason: "invalidReply" };
  return { valid: catalog.models };
}

function projectMuseRows(rows: readonly MuseCatalogueRow[]): CatalogModel<typeof MUSE_API>[] {
  return rows.flatMap(row => [row.modelId, `${row.modelId}-contributor`].flatMap(id => {
    const route = museModelRoute(id);
    if (!route) return [];
    const table = museApiReference(id);
    const priced = table !== undefined && priceKnown(table);
    const recipe = id === "muse-spark-1.3" ? "Contributor (legacy alias)" : route.contributorMode === "on" ? "Contributor" : "Normal";
    const thinkingLevelMap = museThinkingLevelMap(row.variants);
    return [{
      id, provider: MUSE_PROVIDER, api: MUSE_API, baseUrl: MUSE_BASE_URL,
      name: `${row.displayLabel} - ${recipe}${priced ? "" : " (pricing unknown)"}`,
      reasoning: Object.entries(thinkingLevelMap).some(([level, tier]) => level !== "off" && tier !== null),
      input: ["text", "image"], thinkingLevelMap, contextWindow: row.contextLimit, maxTokens: row.outputLimit,
      cost: priced ? table.cost : UNKNOWN_RATES,
      ...(table?.inputLimits ? { inputLimits: table.inputLimits } : {}),
    }];
  }));
}

export function museCatalogModels(catalog: unknown): CatalogModel<typeof MUSE_API>[] {
  return projectMuseRows(museCatalogAssessment(catalog).valid);
}

export function museCatalogReply(catalog: unknown): { reply: CatalogReply<typeof MUSE_API>; authority?: Record<string, { reasoning: true; efforts: typeof MUSE_THINKING_LEVELS }> } {
  const { reason, valid } = museCatalogAssessment(catalog);
  if (reason) return { reply: { kind: "failed", reason } };
  const rows = projectMuseRows(valid);
  return { reply: { kind: "ok", binding: "unbound", complete: false, rows },
    // Muse documents variants as the complete effort set for the row. Its model
    // list does not attest input modalities, so do not mark those authoritative.
    authority: Object.fromEntries(rows.map(row => [row.id, { reasoning: true, efforts: MUSE_THINKING_LEVELS }])) };
}
