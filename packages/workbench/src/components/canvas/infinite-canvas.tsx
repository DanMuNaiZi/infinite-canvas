import React, { useEffect, useRef, useState } from "react";

import { canvasThemes, type CanvasBackgroundMode } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { ViewportTransform } from "@workbench/types/canvas";

type InfiniteCanvasProps = {
    containerRef: React.RefObject<HTMLDivElement | null>;
    viewport: ViewportTransform;
    tool: "select" | "pan";
    backgroundMode?: CanvasBackgroundMode;
    onViewportChange: (viewport: ViewportTransform) => void;
    onCanvasMouseDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
    onCanvasDeselect?: () => void;
    onCanvasDoubleClick?: (event: React.MouseEvent<HTMLDivElement>) => void;
    onContextMenu?: (event: React.MouseEvent) => void;
    onDrop?: (event: React.DragEvent<HTMLDivElement>) => void;
    children: React.ReactNode;
};

const navigationBoundary = "[data-canvas-no-zoom],[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']";

type Point = { x: number; y: number };

function gesture(points: Map<number, Point>) {
    const [a, b = a] = points.values();
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.hypot(a.x - b.x, a.y - b.y) };
}

export function InfiniteCanvas({ containerRef, viewport, tool, backgroundMode = "lines", onViewportChange, onCanvasMouseDown, onCanvasDeselect, onCanvasDoubleClick, onContextMenu, onDrop, children }: InfiniteCanvasProps) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const pointers = useRef(new Map<number, Point>());
    const panState = useRef<{
        start: ReturnType<typeof gesture>;
        initial: ViewportTransform;
        latest: ViewportTransform;
        rect: DOMRect;
        touch: boolean;
        deselectOnTap: boolean;
    } | null>(null);
    const frameRef = useRef<number | null>(null);
    const nextViewportRef = useRef<ViewportTransform | null>(null);
    const [isSpacePressed, setIsSpacePressed] = useState(false);
    const [isControlPressed, setIsControlPressed] = useState(false);
    const [isPanning, setIsPanning] = useState(false);

    useEffect(
        () => () => {
            if (frameRef.current) cancelAnimationFrame(frameRef.current);
        },
        [],
    );

    useEffect(() => {
        let canvasSpaceHeld = false;
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Control") setIsControlPressed(true);
            if (event.code !== "Space") return;
            if (!canvasSpaceHeld) {
                const target = event.target instanceof Element ? event.target : null;
                if (event.repeat || target?.closest("button,input,textarea,select,[contenteditable='true'],[data-canvas-shortcuts-ignore],[role='dialog'],[role='alertdialog'],[role='menu'],[role='listbox']")) return;
                canvasSpaceHeld = true;
                setIsSpacePressed(true);
            }
            event.preventDefault();
        };

        const handleKeyUp = (event: KeyboardEvent) => {
            if (event.code === "Space" && canvasSpaceHeld) {
                event.preventDefault();
                canvasSpaceHeld = false;
                setIsSpacePressed(false);
            }
            if (event.key === "Control") setIsControlPressed(false);
        };

        const handleBlur = () => {
            canvasSpaceHeld = false;
            setIsSpacePressed(false);
            setIsControlPressed(false);
            pointers.current.clear();
            panState.current = null;
            setIsPanning(false);
            document.body.style.cursor = "";
        };

        window.addEventListener("keydown", handleKeyDown);
        window.addEventListener("keyup", handleKeyUp);
        window.addEventListener("blur", handleBlur);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            window.removeEventListener("keyup", handleKeyUp);
            window.removeEventListener("blur", handleBlur);
        };
    }, []);

    const handleWheel = (event: React.WheelEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        // Portal 的 React 事件会沿组件树回到画布；只有画布 DOM 内的事件才调整视口。
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary)) return;

        const delta = -event.deltaY;
        const factor = Math.pow(1.1, delta / 100);
        const newScale = Math.min(Math.max(viewport.k * factor, 0.05), 5);
        const rect = containerRef.current?.getBoundingClientRect();
        if (!rect) return;

        const mouseX = event.clientX - rect.left;
        const mouseY = event.clientY - rect.top;
        const worldX = (mouseX - viewport.x) / viewport.k;
        const worldY = (mouseY - viewport.y) / viewport.k;

        onViewportChange({
            x: mouseX - worldX * newScale,
            y: mouseY - worldY * newScale,
            k: newScale,
        });
    };

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary)) return;
        if (target?.closest("[data-connection-create-menu]")) return;
        const isBackgroundClick = !target?.closest("[data-node-id],[data-connection-id]");
        const temporaryTool = event.ctrlKey || isSpacePressed;
        const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
        const shouldPan = event.button === 1 || (event.button === 0 && activeTool === "pan" && isBackgroundClick);

        const points = pointers.current;
        const touch = event.pointerType === "touch";
        if (points.size && (!touch || !panState.current?.touch || points.size >= 2 || !shouldPan)) return;
        if (!points.size && touch && !event.isPrimary) return;

        if (shouldPan) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            points.set(event.pointerId, { x: event.clientX, y: event.clientY });
            // Re-anchor on finger count changes, including moves queued for the next frame.
            const initial = panState.current?.latest ?? nextViewportRef.current ?? viewport;
            panState.current = {
                start: gesture(points),
                initial,
                latest: initial,
                rect: event.currentTarget.getBoundingClientRect(),
                touch,
                deselectOnTap: points.size === 1 && isBackgroundClick,
            };
            setIsPanning(true);
            document.body.style.cursor = "grabbing";
            return;
        }

        if (event.button === 0 && isBackgroundClick) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            onCanvasMouseDown?.(event);
        }
    };

    const handleDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
        const target = event.target instanceof Element ? event.target : null;
        if (!target || !event.currentTarget.contains(target) || target.closest(navigationBoundary) || target.closest("[data-node-id],[data-connection-id]")) return;
        onCanvasDoubleClick?.(event);
    };

    useEffect(() => {
        const handlePointerMove = (event: PointerEvent) => {
            const pan = panState.current;
            const points = pointers.current;
            if (!pan || !points.has(event.pointerId)) return;
            points.set(event.pointerId, { x: event.clientX, y: event.clientY });
            const { start, initial, rect } = pan;
            const current = gesture(points);
            const dx = current.x - start.x;
            const dy = current.y - start.y;
            if (Math.abs(dx) > 3 || Math.abs(dy) > 3) pan.deselectOnTap = false;

            // Keep the world point under the initial midpoint beneath the moving midpoint.
            const k = start.distance ? Math.min(5, Math.max(0.05, initial.k * current.distance / start.distance)) : initial.k;
            const ratio = k / initial.k;
            nextViewportRef.current = {
                x: initial.x + dx + (start.x - rect.left - initial.x) * (1 - ratio),
                y: initial.y + dy + (start.y - rect.top - initial.y) * (1 - ratio),
                k,
            };
            pan.latest = nextViewportRef.current;
            if (frameRef.current) return;
            frameRef.current = requestAnimationFrame(() => {
                frameRef.current = null;
                const next = nextViewportRef.current;
                nextViewportRef.current = null;
                if (next) onViewportChange(next);
            });
        };

        const handlePointerUp = (event: PointerEvent) => {
            const pan = panState.current;
            const points = pointers.current;
            if (!pan || !points.delete(event.pointerId)) return;
            if (points.size) {
                pan.start = gesture(points);
                pan.initial = pan.latest;
                return;
            }
            if (event.type === "pointerup" && pan.deselectOnTap) onCanvasDeselect?.();
            panState.current = null;
            setIsPanning(false);
            document.body.style.cursor = "";
        };

        window.addEventListener("pointermove", handlePointerMove);
        window.addEventListener("pointerup", handlePointerUp);
        window.addEventListener("pointercancel", handlePointerUp);
        window.addEventListener("lostpointercapture", handlePointerUp);
        return () => {
            window.removeEventListener("pointermove", handlePointerMove);
            window.removeEventListener("pointerup", handlePointerUp);
            window.removeEventListener("pointercancel", handlePointerUp);
            window.removeEventListener("lostpointercapture", handlePointerUp);
            document.body.style.cursor = "";
        };
    }, [onCanvasDeselect, onViewportChange]);

    useEffect(() => {
        const container = containerRef.current;
        if (!container) return;

        // Prevent canvas scrolling from moving the page while preserving native scrolling inside overlays and dialogs.
        const preventWheelScroll = (event: WheelEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest(navigationBoundary)) return;
            event.preventDefault();
        };
        container.addEventListener("wheel", preventWheelScroll, { passive: false });
        return () => container.removeEventListener("wheel", preventWheelScroll);
    }, [containerRef]);

    const temporaryTool = isControlPressed || isSpacePressed;
    const activeTool = temporaryTool ? (tool === "select" ? "pan" : "select") : tool;
    const cursor = isPanning ? "grabbing" : activeTool === "pan" ? "grab" : undefined;

    return (
        <div
            ref={containerRef}
            className="relative h-full w-full select-none overflow-hidden"
            style={{ background: theme.canvas.background, cursor }}
            onPointerDown={handlePointerDown}
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            onContextMenu={onContextMenu}
            onDragOver={(event) => event.preventDefault()}
            onDrop={onDrop}
        >
            {/* Only the background owns touch gestures. Node editors retain native scrolling. */}
            <div className="absolute inset-0 touch-none" aria-hidden="true" />
            <CanvasGrid viewport={viewport} mode={backgroundMode} />
            <div
                className="absolute origin-top-left"
                style={{
                    transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.k})`,
                }}
            >
                {children}
            </div>
        </div>
    );
}

function CanvasGrid({ viewport, mode }: { viewport: ViewportTransform; mode: CanvasBackgroundMode }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    if (mode === "blank") return null;

    const gridSize = 48 * viewport.k;
    const x = viewport.x % gridSize;
    const y = viewport.y % gridSize;
    const dotSize = viewport.k < 0.12 ? 0.8 : 1.15;
    const backgroundImage =
        mode === "dots" ? `radial-gradient(circle, ${theme.canvas.dot} ${dotSize}px, transparent ${dotSize + 0.2}px)` : `linear-gradient(${theme.canvas.line} 1px, transparent 1px), linear-gradient(90deg, ${theme.canvas.line} 1px, transparent 1px)`;

    return (
        <div
            className="pointer-events-none absolute inset-0 opacity-40"
            style={{
                backgroundImage,
                backgroundSize: `${gridSize}px ${gridSize}px`,
                backgroundPosition: `${x}px ${y}px`,
            }}
        />
    );
}
