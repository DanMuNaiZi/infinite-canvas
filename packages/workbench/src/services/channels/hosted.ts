import type { ModelChannel } from "@infinite-canvas/shared/channels";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { fetchHosted, fetchHostedModel, hostedModelKey } from "@workbench/lib/hosted-session";
import { boardEndpoint } from "@workbench/lib/shared-boards";
import { createHttpChannels } from "./http";
import type { ChannelAdapter } from "./runtime";

export function canonicalHostedChannels(channels: ModelChannel[] = []): ModelChannel[] {
    const models = channels.find((channel) => channel.id === "newapi")?.groups.find((group) => group.id === "newapi")?.models ?? [];
    return [{ id: "newapi", name: "New API", baseUrl: location.origin, groups: [
        { id: "newapi", name: "New API", apiKey: hostedModelKey, hasApiKey: true, models },
    ] }];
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
                const response = boardId ? await fetchHosted(boardEndpoint(boardId) + "/v1/models", { signal })
                    : await fetchHostedModel(gemini ? "/v1beta/models" : "/v1/models", { signal });
                if (response.status === 401 || response.status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH");
                if (response.status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED");
                if (!response.ok) throw new ModelExecutionError("MODEL_LIST_FAILED");
                const data = await response.json();
                const entries = gemini ? data.models : data.data;
                if (!Array.isArray(entries)) throw new ModelExecutionError("MODEL_LIST_FAILED");
                const names: string[] = entries.map((item) => {
                    const name = gemini ? item?.name?.replace(/^models\//, "") : item?.id;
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
