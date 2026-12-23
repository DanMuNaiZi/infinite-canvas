import { PluginError, DEFAULT_PLUGIN_REGISTRY } from "@infinite-canvas/shared/plugins";
import { initializePlugins } from "../services/plugins/runtime";
import { createHttpStorage } from "../services/storage/http";
import { initializeStorage } from "../services/storage/runtime";
import { initializeChannels } from "../services/channels/runtime";
import { createHostedChannels } from "../services/channels/hosted";
import { initializeModels } from "../services/api/models/runtime";
import { initializeNetwork } from "../services/network/runtime";
import { initializeWorkspaceConfig } from "../services/workspace-config/runtime";
import { createHttpWorkspaceConfig } from "../services/workspace-config/http";
import { loadWorkspaceConfig } from "../stores/use-workspace-config-store";
import { initializeStorageInspection } from "../services/storage-inspection/runtime";
import { createHttpStorageInspection } from "../services/storage-inspection/http";
import { openHostedEvents } from "../lib/hosted-events";
import { hostedSessionSignal } from "../lib/hosted-session";

async function disabledPluginOperation(): Promise<never> {
    throw new PluginError("PLUGIN_OPERATION_FAILED");
}

export async function startHosted() {
    initializeStorage(createHttpStorage(openHostedEvents));
    initializeStorageInspection(createHttpStorageInspection());
    initializeWorkspaceConfig(createHttpWorkspaceConfig());
    await loadWorkspaceConfig();
    initializeNetwork({ kind: "server", url: (url) => url });
    initializeChannels(createHostedChannels());
    const { configureHostedModels, loadChannelConfig, useConfigStore } = await import("../stores/use-config-store");
    await loadChannelConfig();
    const group = useConfigStore.getState().config.channels[0]?.groups[0];
    if (!group?.models.length) {
        try {
            await configureHostedModels(hostedSessionSignal() ?? new AbortController().signal);
        } catch (error) {
            console.warn("[web] hosted model setup deferred", error);
        }
    }
    const { createBrowserModels } = await import("../services/api/models/browser");
    initializeModels(createBrowserModels());
    initializePlugins({
        async list() { return []; },
        async config() { return { registry: DEFAULT_PLUGIN_REGISTRY, skipThirdPartyPlugins: true }; },
        index: disabledPluginOperation,
        configure: disabledPluginOperation,
        install: disabledPluginOperation,
        inspectPackage: disabledPluginOperation,
        installPackage: disabledPluginOperation,
        remove: disabledPluginOperation,
        enable: disabledPluginOperation,
        source: disabledPluginOperation,
        asset: disabledPluginOperation,
    });
}
