import type { ModelChannel } from "@infinite-canvas/shared/channels";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fetchHosted, hostedModelKey } from "@workbench/lib/hosted-session";
import { boardEndpoint } from "@workbench/lib/shared-boards";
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

export async function listHostedModelCatalog(boardId: string, signal?: AbortSignal): Promise<HostedModelCatalog> {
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
                    : await readHostedModelEntries(gemini ? "/v1beta/models" : "/v1/models", gemini, signal);
                const names = entries.map((entry) => hostedModelName(entry, gemini));
                return names.sort((a, b) => a.localeCompare(b));
            } catch (error) {
                signal?.throwIfAborted();
                throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_LIST_FAILED");
            }
        },
    };
}
