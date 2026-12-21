import { useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@infinite-canvas/plugin-sdk/ui/tooltip";
import { BookOpen, Dice5 } from "lucide-react";

import { PromptSelectDialog } from "@workbench/components/prompts/prompt-select-dialog";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { usePromptDrawAccess } from "@workbench/lib/prompt-draw";
import { CanvasPromptDrawDialog } from "./canvas-prompt-draw";

export function CanvasPromptLibrary({ onSelect, onAppend }: { onSelect: (prompt: string) => void; onAppend?: (prompt: string) => void }) {
    const [open, setOpen] = useState(false);
    const [drawOpen, setDrawOpen] = useState(false);
    const drawAccess = usePromptDrawAccess();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <>
            <TooltipProvider delayDuration={200} skipDelayDuration={0}><Tooltip><TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full bg-transparent p-0"
                    style={{ color: theme.node.text }}
                    onClick={() => setOpen(true)}
                    aria-label="提示词库"
                ><BookOpen className="size-3.5" /></Button>
            </TooltipTrigger><TooltipContent>提示词库</TooltipContent></Tooltip></TooltipProvider>
            <PromptSelectDialog open={open} onOpenChange={setOpen} onSelect={onSelect} />
            {drawAccess ? <TooltipProvider delayDuration={200} skipDelayDuration={0}><Tooltip><TooltipTrigger asChild>
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    className="rounded-full bg-transparent p-0"
                    style={{ color: theme.node.text }}
                    onClick={() => setDrawOpen(true)}
                    aria-label="提示词抽卡"
                ><Dice5 className="size-3.5" /></Button>
            </TooltipTrigger><TooltipContent>提示词抽卡</TooltipContent></Tooltip></TooltipProvider> : null}
            <CanvasPromptDrawDialog open={drawOpen} onClose={() => setDrawOpen(false)}
                onReplace={(prompt) => { onSelect(prompt); setDrawOpen(false); }}
                onAppend={onAppend ? (prompt) => { onAppend(prompt); setDrawOpen(false); } : undefined}
            />
        </>
    );
}
