import type { StateStorage } from "zustand/middleware";
import { storage } from "./runtime";
import { reportStorageError } from "./status";
import { isHostedCanvas } from "@workbench/lib/hosted-session";

export const preferenceStorage: StateStorage = isHostedCanvas ? {
    getItem: (key) => storage.preferences.getItem<string>(key).catch(() => null),
    setItem: (key, value) => storage.preferences.setItem(key, value).catch(reportStorageError),
    removeItem: (key) => storage.preferences.removeItem(key).catch(reportStorageError),
} : {
    getItem: (key) => localStorage.getItem(key),
    setItem: (key, value) => localStorage.setItem(key, value),
    removeItem: (key) => localStorage.removeItem(key),
};

export const appStateStorage: StateStorage = {
    getItem: (key) => storage.state.getItem<string>(key),
    setItem: (key, value) => storage.state.setItem(key, value).catch(reportStorageError),
    removeItem: (key) => storage.state.removeItem(key).catch(reportStorageError),
};
