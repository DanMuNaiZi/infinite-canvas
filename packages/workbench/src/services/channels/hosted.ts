import type { ModelCapability } from "@infinite-canvas/shared/models";
import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fetchHostedModel, hostedModelKey } from "@workbench/lib/hosted-session";
import { detectChannelModel, guessCapability } from "@workbench/lib/model-utils";
import { createHttpChannels } from "./http";
import type { ChannelAdapter } from "./runtime";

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
    return {
        id,
        ownedBy: typeof item.owned_by === "string" ? item.owned_by : typeof item.ownedBy === "string" ? item.ownedBy : undefined,
        capability: normalizeCapability(item.capability, id, endpointTypes),
        endpointTypes,
        pluginKey: typeof taskPlugin?.key === "string" ? taskPlugin.key : typeof item.plugin_key === "string" ? item.plugin_key : typeof item.pluginKey === "string" ? item.pluginKey : undefined,
        pluginName: typeof taskPlugin?.name === "string" ? taskPlugin.name : typeof item.plugin_name === "string" ? item.plugin_name : undefined,
        usageSchema: (taskPlugin?.usage_schema ?? taskPlugin?.usageSchema) && typeof (taskPlugin?.usage_schema ?? taskPlugin?.usageSchema) === "object"
            ? (taskPlugin?.usage_schema ?? taskPlugin?.usageSchema) as Record<string, unknown>
            : undefined,
        available: item.available !== false,
        priceConfigured: item.price_configured !== false && item.priceConfigured !== false,
        unavailableReason: typeof item.availability_reason === "string" ? item.availability_reason : typeof item.unavailableReason === "string" ? item.unavailableReason : undefined,
    };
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
    const entries = payload.data as unknown[];
    return entries.map(normalizeCatalogItem).filter((item): item is HostedModelCatalogItem => Boolean(item)).map((item: HostedModelCatalogItem) => ({ ...item, legacy: true }));
}

export async function listHostedModelCatalog(signal?: AbortSignal): Promise<HostedModelCatalogItem[]> {
    try {
        return (await requestHostedCatalog(signal)).sort((a, b) => a.id.localeCompare(b.id));
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelExecutionError && error.code === "MODEL_LIST_AUTH") throw error;
        return (await requestHostedLegacyModels(signal)).sort((a, b) => a.id.localeCompare(b.id));
    }
}

export function hostedCatalogModel(item: HostedModelCatalogItem) {
    const model = detectChannelModel(item.id);
    const scriptId = item.capability === "video" && item.endpointTypes.some((endpoint) => endpoint.toLowerCase().includes("video"))
        ? (item.id.toLowerCase().includes("grok") ? "grok-video-generations" : "openai-video")
        : model.scriptId;
    return { ...model, capability: item.capability, scriptId };
}

export function canonicalHostedChannels(channels: ModelChannel[] = []): ModelChannel[] {
    const models = channels.find((channel) => channel.id === "newapi")?.groups.find((group) => group.id === "newapi")?.models ?? [];
    return [{ id: "newapi", name: "New API", baseUrl: location.origin, groups: [
        { id: "newapi", name: "New API", apiKey: hostedModelKey, hasApiKey: true, models },
    ] }];
}

export function createHostedChannels(): ChannelAdapter {
    const http = createHttpChannels();
    return {
        async load() { return canonicalHostedChannels(await http.load() ?? []); },
        async save(channels) { return canonicalHostedChannels(await http.save(canonicalHostedChannels(channels))); },
        async listModels(_channel, _group, format, signal) {
            try {
                if (format === "openai") return (await listHostedModelCatalog(signal)).map((item) => item.id);
                const response = await fetchHostedModel("/v1beta/models", { signal });
                if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
                if (response.status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
                if (!response.ok) throw new ModelExecutionError("MODEL_LIST_FAILED");
                const data = await response.json();
                if (!Array.isArray(data.models)) throw new ModelExecutionError("MODEL_LIST_FAILED");
                return data.models.map((item: { name?: string }) => item?.name?.replace(/^models\//, "")).filter((name: unknown): name is string => typeof name === "string" && Boolean(name.trim())).sort((a: string, b: string) => a.localeCompare(b));
            } catch (error) {
                signal?.throwIfAborted();
                throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_LIST_FAILED");
            }
        },
    };
}
