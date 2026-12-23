import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fetchHosted, fetchHostedModel, hostedModelKey } from "@workbench/lib/hosted-session";
import { boardEndpoint } from "@workbench/lib/shared-boards";
import { detectChannelModel, guessCapability } from "@workbench/lib/model-utils";
import { createHttpChannels } from "./http";
import type { ChannelAdapter } from "./runtime";

type HostedModelEntry = {
    id?: unknown;
    name?: unknown;
    supported_endpoint_types?: unknown;
};

export type HostedModelCatalog = {
    names: string[];
    imageNames: Set<string>;
    capabilities: Map<string, ModelCapability>;
};

export type HostedModelCatalogItem = {
    id: string;
    ownedBy?: string;
    capability: ModelCapability;
    endpointTypes: string[];
    pluginKey?: string;
    pluginName?: string;
    usageSchema?: Record<string, unknown>;
    available: boolean;
    priceConfigured: boolean;
    unavailableReason?: string;
    legacy?: boolean;
};

function normalizeCapability(value: unknown, name: string, endpointTypes: string[]): ModelCapability {
    if (value === "image" || value === "video" || value === "audio" || value === "text") return value;
    const endpoint = endpointTypes.join(" ").toLowerCase();
    if (endpoint.includes("video")) return "video";
    if (endpoint.includes("image")) return "image";
    if (endpoint.includes("audio") || endpoint.includes("speech")) return "audio";
    return guessCapability(name);
}

function normalizeCatalogItem(value: unknown): HostedModelCatalogItem | null {
    if (!value || typeof value !== "object") return null;
    const item = value as Record<string, unknown>;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) return null;
    const endpointValue = item.supported_endpoint_types ?? item.endpointTypes;
    const endpointTypes = Array.isArray(endpointValue)
        ? endpointValue.filter((entry): entry is string => typeof entry === "string")
        : [];
    const taskPluginValue = item.task_plugin ?? item.taskPlugin;
    const taskPlugin = taskPluginValue && typeof taskPluginValue === "object" ? taskPluginValue as Record<string, unknown> : undefined;
    const usageValue = taskPlugin?.usage_schema ?? taskPlugin?.usageSchema;
    return {
        id,
        ownedBy: typeof item.owned_by === "string" ? item.owned_by : typeof item.ownedBy === "string" ? item.ownedBy : undefined,
        capability: normalizeCapability(item.capability, id, endpointTypes),
        endpointTypes,
        pluginKey: typeof taskPlugin?.key === "string" ? taskPlugin.key : typeof item.plugin_key === "string" ? item.plugin_key : typeof item.pluginKey === "string" ? item.pluginKey : undefined,
        pluginName: typeof taskPlugin?.name === "string" ? taskPlugin.name : typeof item.plugin_name === "string" ? item.plugin_name : undefined,
        usageSchema: usageValue && typeof usageValue === "object" ? usageValue as Record<string, unknown> : undefined,
        available: item.available !== false,
        priceConfigured: item.price_configured !== false && item.priceConfigured !== false,
        unavailableReason: typeof item.availability_reason === "string" ? item.availability_reason : typeof item.unavailableReason === "string" ? item.unavailableReason : undefined,
    };
}

export function canonicalHostedChannels(channels: ModelChannel[] = []): ModelChannel[] {
    const models = channels.find((channel) => channel.id === "newapi")?.groups.find((group) => group.id === "newapi")?.models ?? [];
    return [{ id: "newapi", name: "New API", baseUrl: location.origin, groups: [
        { id: "newapi", name: "New API", apiKey: hostedModelKey, hasApiKey: true, models },
    ] }];
}

async function readHostedModelEntries(input: RequestInfo | URL, gemini: boolean, signal?: AbortSignal): Promise<HostedModelEntry[]> {
    const response = await fetchHosted(input, { signal });
    if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
    if (response.status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
    if (!response.ok) throw new ModelExecutionError("MODEL_LIST_FAILED");
    const data = await response.json();
    const entries = gemini ? data.models : data.data;
    if (!Array.isArray(entries)) throw new ModelExecutionError("MODEL_LIST_FAILED");
    return entries;
}

function hostedModelName(entry: HostedModelEntry, gemini: boolean) {
    const value = gemini ? entry.name : entry.id;
    const name = typeof value === "string" ? value.replace(/^models\//, "") : "";
    if (!name.trim()) throw new ModelExecutionError("MODEL_LIST_FAILED");
    return name;
}

async function requestHostedCatalog(signal?: AbortSignal) {
    const response = await fetchHostedModel("/v1/models/catalog", { signal });
    if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
    if (!response.ok) throw new Error(`catalog:${response.status}`);
    const payload = await response.json();
    const entries: unknown[] = Array.isArray(payload?.data) ? payload.data : payload;
    if (!Array.isArray(entries)) throw new Error("catalog:invalid");
    const items = entries.map(normalizeCatalogItem).filter((item): item is HostedModelCatalogItem => Boolean(item));
    if (!items.length && entries.length) throw new Error("catalog:invalid");
    return items;
}

async function requestHostedLegacyModels(signal?: AbortSignal) {
    const response = await fetchHostedModel("/v1/models", { signal });
    if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
    if (response.status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
    if (!response.ok) throw new ModelExecutionError("MODEL_LIST_FAILED");
    const payload = await response.json();
    if (!Array.isArray(payload?.data)) throw new ModelExecutionError("MODEL_LIST_FAILED");
    return (payload.data as unknown[]).map(normalizeCatalogItem)
        .filter((item): item is HostedModelCatalogItem => Boolean(item))
        .map((item) => ({ ...item, legacy: true }));
}

export async function listHostedModelCatalog(signal?: AbortSignal): Promise<HostedModelCatalogItem[]>;
export async function listHostedModelCatalog(boardId: string, signal?: AbortSignal): Promise<HostedModelCatalog>;
export async function listHostedModelCatalog(boardOrSignal?: string | AbortSignal, maybeSignal?: AbortSignal): Promise<HostedModelCatalog | HostedModelCatalogItem[]> {
    if (typeof boardOrSignal !== "string") {
        const signal = boardOrSignal ?? maybeSignal;
        try {
            return (await requestHostedCatalog(signal)).sort((a, b) => a.id.localeCompare(b.id));
        } catch (error) {
            signal?.throwIfAborted();
            if (error instanceof ModelExecutionError && error.code === "MODEL_LIST_AUTH") throw error;
            return (await requestHostedLegacyModels(signal)).sort((a, b) => a.id.localeCompare(b.id));
        }
    }

    const boardId = boardOrSignal;
    const signal = maybeSignal;
    try {
        const [ordinaryResult, imageResult] = await Promise.allSettled([
            readHostedModelEntries("/v1/models", false, signal),
            readHostedModelEntries(boardEndpoint(boardId) + "/v1/models", false, signal),
        ]);
        signal?.throwIfAborted();
        if (ordinaryResult.status === "rejected" && imageResult.status === "rejected") {
            throw ordinaryResult.reason instanceof ModelExecutionError ? ordinaryResult.reason : imageResult.reason;
        }
        const ordinary = ordinaryResult.status === "fulfilled" ? ordinaryResult.value : [];
        const imageOnly = imageResult.status === "fulfilled" ? imageResult.value : [];
        const imageNames = new Set(imageOnly.map((entry) => hostedModelName(entry, false)));
        const names = new Set<string>();
        const capabilities = new Map<string, ModelCapability>();
        for (const entry of ordinary) {
            const name = hostedModelName(entry, false);
            const endpoints = Array.isArray(entry.supported_endpoint_types) ? entry.supported_endpoint_types : [];
            const imageEndpoint = endpoints.some((item) => item === "image-generation");
            const textEndpoint = endpoints.some((item) => ["openai", "openai-response", "anthropic", "gemini"].includes(item));
            // The board endpoint is the authoritative allowlist for image
            // generation because it only contains models with a fixed price.
            // Do not expose an image-only model that cannot be charged safely.
            if (!imageNames.has(name) && imageEndpoint && !textEndpoint) {
                continue;
            }
            if (!imageNames.has(name) && !endpoints.length && /(?:image|dall[-_]?e|flux|imagen|seedream|sdxl|stable-diffusion|midjourney|nano[-_ ]?banana)/i.test(name)) continue;
            names.add(name);
            if (imageNames.has(name)) capabilities.set(name, "image");
            else if (endpoints.includes("openai-video")) capabilities.set(name, "video");
            else if (textEndpoint) capabilities.set(name, "text");
        }
        imageNames.forEach((name) => {
            names.add(name);
            capabilities.set(name, "image");
        });
        return { names: [...names].sort((a, b) => a.localeCompare(b)), imageNames, capabilities };
    } catch (error) {
        signal?.throwIfAborted();
        throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_LIST_FAILED");
    }
}

export function hostedCatalogModel(item: HostedModelCatalogItem) {
    const model = detectChannelModel(item.id);
    const scriptId = item.capability === "video" && item.endpointTypes.some((endpoint) => endpoint.toLowerCase().includes("video"))
        ? (item.id.toLowerCase().includes("grok") ? "grok-video-generations" : "openai-video")
        : model.scriptId;
    return { ...model, capability: item.capability, scriptId };
}

export function createHostedChannels(boardId?: string): ChannelAdapter {
    const http = createHttpChannels();
    let sharedChannels: ModelChannel[] | undefined;
    return {
        async load() {
            if (sharedChannels) return sharedChannels;
            const current = canonicalHostedChannels(await http.load() ?? []);
            if (!boardId) return current;
            const [channel] = current;
            const [group] = channel.groups;
            sharedChannels = [{ ...channel, groups: [{ ...group, models: group.models.filter((model) => model.capability !== "image") }] }];
            return sharedChannels;
        },
        async save(channels) {
            const next = canonicalHostedChannels(channels);
            if (boardId) {
                sharedChannels = next;
                return next;
            }
            return canonicalHostedChannels(await http.save(next));
        },
        async listModels(channel, group, format, signal) {
            try {
                const gemini = !boardId && format === "gemini";
                const entries = boardId
                    ? await readHostedModelEntries(boardEndpoint(boardId) + "/v1/models", false, signal)
                    : format === "openai"
                        ? await requestHostedLegacyModels(signal)
                        : await readHostedModelEntries(gemini ? "/v1beta/models" : "/v1/models", gemini, signal);
                if (!boardId && format === "openai") {
                    return (entries as HostedModelCatalogItem[]).map((item) => item.id).sort((a, b) => a.localeCompare(b));
                }
                const names = entries.map((entry) => hostedModelName(entry, gemini));
                return names.sort((a, b) => a.localeCompare(b));
            } catch (error) {
                signal?.throwIfAborted();
                throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_LIST_FAILED");
            }
        },
    };
}
