import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fetchHostedModel, hostedModelKey } from "@workbench/lib/hosted-session";
import { createHttpChannels } from "./http";
import type { ChannelAdapter } from "./runtime";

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
        async listModels(channel, group, format, signal) {
            try {
                const endpoint = format === "gemini" ? "/v1beta/models" : "/v1/models";
                const response = await fetchHostedModel(endpoint, { signal });
                if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
                if (response.status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
                if (!response.ok) throw new ModelExecutionError("MODEL_LIST_FAILED");
                const data = await response.json();
                const entries = format === "gemini" ? data.models : data.data;
                if (!Array.isArray(entries)) throw new ModelExecutionError("MODEL_LIST_FAILED");
                const names: string[] = entries.map((item) => {
                    const name = format === "gemini" ? item?.name?.replace(/^models\//, "") : item?.id;
                    if (typeof name !== "string" || !name.trim()) throw new ModelExecutionError("MODEL_LIST_FAILED");
                    return name;
                });
                return names.sort((a, b) => a.localeCompare(b));
            } catch (error) {
                signal?.throwIfAborted();
                throw error instanceof ModelExecutionError ? error : new ModelExecutionError("MODEL_LIST_FAILED");
            }
        },
    };
}
