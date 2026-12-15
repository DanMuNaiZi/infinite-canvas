import { network } from "@workbench/services/network/runtime";
import { assertCallScript, executeModel } from "@infinite-canvas/model-runtime/execute";
import type { ModelCall } from "@infinite-canvas/shared/model-execution";
import { useCallScriptStore } from "@workbench/stores/use-call-script-store";
import { createBrowserScriptHost } from "../model-plugin";
import type { ModelAdapter, ModelRequestOptions } from "./types";
import { observeModels } from "./observe";
import { ModelExecutionError, modelErrorMessages, type ModelMediaInput } from "@infinite-canvas/shared/model-http";
import { blobToDataUrl, imageToDataUrl, readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { fetchHostedModel, isHostedCanvas } from "@workbench/lib/hosted-session";

type ModelReference = { kind: "image"; media: ModelMediaInput; grokVideo?: boolean } | { kind: "media"; media: ModelMediaInput; temporaryUrls: Map<string, Blob> };

// Grok 视频将参考图内联到 JSON。只替换发送给模型的副本，保留原尺寸和透明像素。
async function grokVideoImage(blob: Blob, signal?: AbortSignal) {
    if (blob.type !== "image/png") return blob;
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement("canvas");
    try {
        signal?.throwIfAborted();
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const context = canvas.getContext("2d");
        if (!context) return blob;
        context.drawImage(bitmap, 0, 0);
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        for (let alpha = 3; alpha < pixels.length; alpha += 4) {
            if (pixels[alpha] !== 255) return blob;
        }
        const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
        return jpeg && jpeg.size > 0 && jpeg.size < blob.size ? jpeg : blob;
    } finally {
        bitmap.close();
        canvas.width = 0;
    }
}

async function readReferences(references: ModelReference[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    const results = await Promise.allSettled(references.map(async (reference) => {
        signal?.throwIfAborted();
        const { media } = reference;
        let url = media.url;
        const localImage = media.storageKey || url?.startsWith("data:image/png") || url?.startsWith("blob:");
        if (reference.kind === "image" && reference.grokVideo && localImage) {
            const original = await readImageBlob(media.storageKey, url, { signal });
            const image = await grokVideoImage(original, signal).catch(() => original);
            signal?.throwIfAborted();
            url = await blobToDataUrl(image);
        } else if (media.storageKey) {
            if (reference.kind === "image") url = await imageToDataUrl(media, { signal });
            else {
                const blob = await readMediaBlob(media.storageKey, media.url, { signal });
                signal?.throwIfAborted();
                url = URL.createObjectURL(blob);
                reference.temporaryUrls.set(url, blob);
            }
        }
        signal?.throwIfAborted();
        if (!url) throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
        return url;
    }));
    signal?.throwIfAborted();
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") {
        console.error("[models] read reference", failed.reason);
        throw new ModelExecutionError("MODEL_REFERENCE_MISSING");
    }
    return results.map((result) => (result as PromiseFulfilledResult<string>).value);
}

function browserRun(call: ModelCall, options?: ModelRequestOptions) {
    return { call, config: call, scripts: useCallScriptStore.getState(), signal: options?.signal, onUpstream: options?.onUpstream };
}

function isHostedGrokVideo(scriptId: string) {
    return isHostedCanvas && (scriptId === "grok-video-generations" || scriptId === "grok2api-video");
}

export function createBrowserModels(): ModelAdapter {
    return observeModels({
        async fetchText(config, protocol, url, init) {
            const target = network.url(url);
            try { return await (isHostedCanvas ? fetchHostedModel : fetch)(target, init); }
            catch (error) {
                if (init?.signal?.aborted) throw error;
                throw new Error(target === url ? "TEXT_NETWORK_FAILED" : "TEXT_PROXY_FAILED", { cause: error });
            }
        },
        async generateImages({ call, images, ...request }, options) {
            return executeModel({ ...browserRun(call, options), ...request, action: "image", inputs: async (signal) => ({
                images: await readReferences(images.map((media) => ({ media, kind: "image" as const })), signal),
            }) }, createBrowserScriptHost(options?.signal, options?.target, "image"));
        },
        async generateText({ call, messages }, { signal, onEvent }) {
            return executeModel({ ...browserRun(call, { signal }), action: "text", onDelta: (text) => onEvent({ type: "text", text }), inputs: async (signal) => {
                const images = await readReferences(messages.flatMap((message) => typeof message.content === "string" ? [] : message.content.flatMap((part) => part.type === "image_url" ? [{ media: part.image_url, kind: "image" as const }] : [])), signal);
                let index = 0;
                return { messages: messages.map((message) => typeof message.content === "string" ? message : { ...message, content: message.content.map((part) => part.type === "image_url" ? { ...part, image_url: { url: images[index++] } } : part) }) };
            } }, createBrowserScriptHost(signal));
        },
        async generateAudio({ call, ...request }, options) {
            return executeModel({ ...browserRun(call, options), ...request, action: "audio" }, createBrowserScriptHost(options?.signal));
        },
        async createVideoTask({ call, images, videos, audios, ...request }, options) {
            const temporaryUrls = new Map<string, Blob>();
            try {
                const submission = await executeModel({ ...browserRun(call, options), ...request, action: "video", inputs: async (signal) => {
                    const grokVideo = isHostedCanvas && call.scriptId === "grok-video-generations";
                    const sources = await readReferences([
                        ...images.map((media) => ({ media, kind: "image" as const, grokVideo })),
                        ...(videos?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                        ...(audios?.map((media) => ({ media, kind: "media" as const, temporaryUrls })) ?? []),
                    ], signal);
                    const audioIndex = images.length + (videos?.length ?? 0);
                    return { images: sources.slice(0, images.length), videos: videos && sources.slice(images.length, audioIndex), audios: audios && sources.slice(audioIndex) };
                } }, createBrowserScriptHost(options?.signal));
                if ("id" in submission) return submission;
                const inputBlob = submission.result.url && temporaryUrls.get(submission.result.url);
                return inputBlob ? { result: { blob: inputBlob } } : submission;
            } catch (error) {
                if (isHostedGrokVideo(call.scriptId) && error instanceof ModelExecutionError &&
                    (error.code === "MODEL_NOT_FOUND" || error.code === "MODEL_BUSY") &&
                    (!error.detail || error.detail === "Task request failed")) {
                    throw new ModelExecutionError(error.code, `Grok 视频提交失败，请联系管理员检查 ${call.model} 的分组、xAI 任务渠道及上游状态。`);
                }
                throw error;
            } finally {
                for (const url of temporaryUrls.keys()) URL.revokeObjectURL(url);
            }
        },
        async queryVideoTask({ call, taskId }, options) {
            if (isHostedCanvas) assertCallScript(useCallScriptStore.getState(), call, "video");
            const state = await executeModel({ ...browserRun(call, options), action: "video-query", taskId }, createBrowserScriptHost(options?.signal));
            if (state.status === "failed") return { status: "failed", error: state.message ?? modelErrorMessages.MODEL_TASK_FAILED };
            if (state.status !== "completed" || !state.result.url || !isHostedGrokVideo(call.scriptId)) return state;

            // 脚本确认成片通过审核后，按当前账号和公开任务号下载，避免保存临时跨域链接。
            try {
                const response = await fetchHostedModel(`/v1/videos/${encodeURIComponent(taskId)}/content`, { signal: options?.signal });
                if (!response.ok) {
                    await response.body?.cancel();
                    throw new ModelExecutionError("MODEL_RESULT_MISSING", `视频下载失败（HTTP ${response.status}），请稍后查询原任务。`);
                }
                const blob = await response.blob();
                if (!blob.size || !(blob.type.startsWith("video/") || blob.type === "application/octet-stream")) {
                    throw new ModelExecutionError("MODEL_RESULT_MISSING");
                }
                return { status: "completed", result: { blob } };
            } catch (error) {
                options?.signal?.throwIfAborted();
                if (error instanceof ModelExecutionError) throw error;
                throw new ModelExecutionError("MODEL_NETWORK", "视频下载中断，请稍后查询原任务。");
            }
        },
    });
}

