import { network } from "@workbench/services/network/runtime";
import { storedAssetFromUrl } from "@workbench/lib/media-source";
import { storage } from "@workbench/services/storage/runtime";
import { fetchHosted, isHostedCanvas } from "@workbench/lib/hosted-session";
import { PluginError } from "@infinite-canvas/shared/plugins";
import { nanoid } from "nanoid";
import { createImageThumbnail } from "@workbench/lib/image-thumbnail";
import { useConfigStore } from "@workbench/stores/use-config-store";

export type UploadedImage = {
    url: string;
    galleryPath?: string;
    sourceUrl?: string;
    storageKey?: string;
    width: number;
    height: number;
    bytes: number;
    mimeType: string;
};

const previewUrls = new Map<string, string>();
const remotePreviewUrls = new Map<string, string>();
const previewReads = new Map<string, Promise<string | undefined>>();
const remotePreviewReads = new Map<string, Promise<string | undefined>>();
const imageReads = new Map<string, Promise<Blob | null>>();
let lastGenerated: { key: string; blob: Blob } | undefined;
let unsubscribeImages: (() => void) | undefined;
const previewListeners = new Set<() => void>();
let previewRevision = 0;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_REMOTE_LOAD_TIMEOUT_MS = 10 * 60_000;
const IMAGE_DECODE_TIMEOUT_MS = 10_000;
const IMAGE_RESPONSE_ERROR = "ImageResponseError";
const IMAGE_TIMEOUT_ERROR = "ImageTimeoutError";

type ImageReadOptions = { signal?: AbortSignal };

export function hostedGalleryPath(url: string) {
    if (!isHostedCanvas) return undefined;
    let parsed: URL;
    try { parsed = new URL(url, window.location.origin); } catch { return undefined; }
    if (parsed.origin !== window.location.origin || parsed.search || parsed.hash) return undefined;
    const match = /^\/api\/(?:gallery\/images|canvas\/boards\/[\w-]{1,128}\/gallery\/images)\/(.+)$/.exec(parsed.pathname);
    if (!match?.[1]) return undefined;
    try {
        const galleryPath = decodeURIComponent(match[1]);
        if (!galleryPath || galleryPath.startsWith("/") || galleryPath.includes("\\") ||
            galleryPath.split("/").some((part) => !part || part === "." || part === ".." || /[\x00-\x1f\x7f]/.test(part))) return undefined;
        return galleryPath;
    } catch { return undefined; }
}

export async function readImageBlob(storageKey: string | undefined, url: string | undefined, options?: ImageReadOptions): Promise<Blob> {
    throwIfAborted(options?.signal);
    if (!storageKey && !url) throw new PluginError("PLUGIN_NOT_FOUND");
    let blob: Blob | null;
    try { blob = storageKey ? await getImageBlob(storageKey) : await fetchImageBlob(url!, options); }
    finally { throwIfAborted(options?.signal); }
    if (!blob) throw new PluginError("PLUGIN_NOT_FOUND");
    return blob;
}

export async function resolveImageInput(input: string | Blob, options?: ImageReadOptions): Promise<{ blob: Blob } | { storageKey: string; url: string } | { external: UploadedImage }> {
    throwIfAborted(options?.signal);
    if (typeof input !== "string") return { blob: input };
    const asset = storedAssetFromUrl(input);
    if (asset?.collection === "images") return { storageKey: asset.key, url: input };
    const galleryPath = hostedGalleryPath(input);
    if (galleryPath) {
        const blob = await fetchImageBlob(input, options);
        const size = await imageBlobDimensions(blob, options?.signal);
        const sourceUrl = new URL(input, window.location.origin).href;
        return { external: { url: input, galleryPath, sourceUrl, width: size.width, height: size.height, bytes: 0, mimeType: blob.type.startsWith("image/") ? blob.type : "" } };
    }
    try {
        return { blob: await fetchImageBlob(input, options) };
    } catch (error) {
        if (options?.signal?.aborted || isNamedError(error, IMAGE_RESPONSE_ERROR) || isNamedError(error, IMAGE_TIMEOUT_ERROR) || !/^https?:\/\//i.test(input)) throw error;
        const meta = await loadImageMeta(input, options, IMAGE_REMOTE_LOAD_TIMEOUT_MS);
        if (!meta) throw error;
        return { external: { url: input, width: meta.width, height: meta.height, bytes: 0, mimeType: "" } };
    }
}

/** 已保存的图片直接复用原键，其余内容写入新键；仅在开启缩略图设置时生成缩略图。 */
export async function uploadImage(input: string | Blob, options?: ImageReadOptions): Promise<UploadedImage> {
    const result = await resolveImageInput(input, options);
    throwIfAborted(options?.signal);
    if ("external" in result) return result.external;
    const blob = "blob" in result ? result.blob : await readImageBlob(result.storageKey, undefined, options);
    const size = await imageBlobDimensions(blob, options?.signal);
    const storageKey = "storageKey" in result ? result.storageKey : await saveImageBlob(blob);
    if ("storageKey" in result) await saveImageThumbnailIfEnabled(storageKey, blob);
    return { url: URL.createObjectURL(blob), storageKey, width: size.width, height: size.height, bytes: blob.size, mimeType: blob.type.startsWith("image/") ? blob.type : "" };
}

/** 图片原件写入新键后不再覆盖；仅在开启缩略图设置时按同键写入缩略图。 */
export async function saveImageBlob(blob: Blob) {
    const storageKey = `image:${nanoid()}`;
    await storage.images.setItem(storageKey, blob);
    if (useConfigStore.getState().config.generateImageThumbnails) await writeImageThumbnail(storageKey, blob);
    return storageKey;
}

export async function saveImageThumbnailIfEnabled(storageKey: string, blob: Blob) {
    if (!useConfigStore.getState().config.generateImageThumbnails) return;
    if (await storage.previews.getItem<Blob>(storageKey)) return;
    await writeImageThumbnail(storageKey, blob);
}

async function writeImageThumbnail(storageKey: string, blob: Blob) {
    await createImageThumbnail(blob).then((thumbnail) => thumbnail && storage.previews.setItem(storageKey, thumbnail)).catch((error) => console.error("[images] thumbnail", error));
}

export async function imageBlobDimensions(blob: Blob, signal?: AbortSignal) {
    const url = URL.createObjectURL(blob);
    try {
        const meta = await loadImageMeta(url, { signal });
        if (!meta) throw new Error("读取图片失败");
        return meta;
    } finally { URL.revokeObjectURL(url); }
}

export async function fetchImageBlob(url: string, options?: ImageReadOptions) {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
    const timer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, IMAGE_DOWNLOAD_TIMEOUT_MS);
    try {
        const target = network.url(url);
        const parsed = new URL(target, window.location.origin);
        const hostedGallery = isHostedCanvas && parsed.origin === window.location.origin &&
            /^\/api\/(?:gallery\/images\/|canvas\/boards\/[\w-]{1,128}\/gallery\/images\/)/.test(parsed.pathname);
        const response = hostedGallery
            ? await fetchHosted(parsed, { signal: controller.signal })
            : await fetch(target, { signal: controller.signal });
        if (!response.ok) throw namedError(IMAGE_RESPONSE_ERROR);
        return await response.blob();
    } catch (error) {
        if (timedOut) throw namedError(IMAGE_TIMEOUT_ERROR);
        if (options?.signal?.aborted) throw abortReason(options.signal);
        throw error;
    } finally {
        window.clearTimeout(timer);
        options?.signal?.removeEventListener("abort", abort);
    }
}

function loadImageMeta(url: string, options?: ImageReadOptions, timeoutMs = IMAGE_DECODE_TIMEOUT_MS) {
    return new Promise<{ width: number; height: number } | null>((resolve, reject) => {
        if (options?.signal?.aborted) return reject(abortReason(options.signal));
        const image = new Image();
        let settled = false;
        const finish = (value: { width: number; height: number } | null) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            options?.signal?.removeEventListener("abort", abort);
            image.onload = null;
            image.onerror = null;
            resolve(value);
        };
        const abort = () => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            image.onload = null;
            image.onerror = null;
            image.removeAttribute("src");
            reject(abortReason(options!.signal!));
        };
        const timer = window.setTimeout(() => {
            image.removeAttribute("src");
            finish(null);
        }, timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        image.onload = () => finish(image.naturalWidth && image.naturalHeight ? { width: image.naturalWidth, height: image.naturalHeight } : null);
        image.onerror = () => finish(null);
        image.src = url;
    });
}

function namedError(name: string) {
    const error = new Error("读取图片失败");
    error.name = name;
    return error;
}

function isNamedError(error: unknown, name: string) {
    return error instanceof Error && error.name === name;
}

function abortReason(signal: AbortSignal) {
    return signal.reason instanceof Error ? signal.reason : new DOMException("Aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal) {
    if (signal?.aborted) throw abortReason(signal);
}

export function getImageBlob(storageKey: string) {
    const archive = isHostedCanvas && storageKey.startsWith("generated-");
    if (archive && !unsubscribeImages) {
        unsubscribeImages = storage.images.subscribe?.((key) => {
            if (!key || key === lastGenerated?.key) lastGenerated = undefined;
            if (key) imageReads.delete(key);
            else imageReads.clear();
        });
    }
    if (archive && lastGenerated?.key === storageKey) return Promise.resolve(lastGenerated.blob);
    const pending = imageReads.get(storageKey);
    if (pending) return pending;
    const read = storage.images.getItem<Blob>(storageKey).then((blob) => {
        if (archive && blob && imageReads.get(storageKey) === read) lastGenerated = { key: storageKey, blob };
        return blob;
    }).finally(() => { if (imageReads.get(storageKey) === read) imageReads.delete(storageKey); });
    imageReads.set(storageKey, read);
    return read;
}

export function previewUrlFor(storageKey?: string, url?: string) {
    return storageKey ? previewUrls.get(storageKey) : url ? remotePreviewUrls.get(url) : undefined;
}

// 缩略图加载完成时通知展示界面。
export function subscribeImagePreviews(listener: () => void) {
    previewListeners.add(listener);
    return () => { previewListeners.delete(listener); };
}

export function getImagePreviewRevision() {
    return previewRevision;
}

export function readImagePreview(storageKey: string) {
    return storage.previews.getItem<Blob>(storageKey);
}

/** 优先读取已生成的缩略图；缺失时直接展示原图，不再补建缩略图。 */
export async function loadImagePreview(storageKey?: string, url?: string) {
    if (!storageKey && !url) return undefined;
    const cache = storageKey ? previewUrls : remotePreviewUrls;
    const key = storageKey || url!;
    const cached = cache.get(key);
    if (cached) return cached;
    const pendingMap = storageKey ? previewReads : remotePreviewReads;
    const pending = pendingMap.get(key);
    if (pending) return pending;
    const read = readOrCreatePreview(storageKey, url).finally(() => pendingMap.delete(key));
    pendingMap.set(key, read);
    return read;
}

async function readOrCreatePreview(storageKey?: string, url?: string) {
    const preview = storageKey
        ? await storage.previews.getItem<Blob>(storageKey) ?? await getImageBlob(storageKey)
        : await fetchImageBlob(url!);
    if (!preview) return undefined;
    const key = storageKey || url!;
    const urls = storageKey ? previewUrls : remotePreviewUrls;
    const previewUrl = urls.get(key) ?? URL.createObjectURL(preview);
    urls.set(key, previewUrl);
    previewRevision += 1;
    previewListeners.forEach((listener) => listener());
    return previewUrl;
}

export async function imageToDataUrl(image: { url?: string; dataUrl?: string; storageKey?: string }, options?: ImageReadOptions) {
    throwIfAborted(options?.signal);
    const url = image.dataUrl || image.url;
    if (!image.storageKey && url?.startsWith("data:")) return url;
    const blob = await readImageBlob(image.storageKey, url, options);
    const dataUrl = await blobToDataUrl(blob);
    throwIfAborted(options?.signal);
    return dataUrl;
}

export function blobToDataUrl(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("读取图片失败"));
        reader.readAsDataURL(blob);
    });
}
