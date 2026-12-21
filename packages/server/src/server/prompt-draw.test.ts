import assert from "node:assert/strict";
import { test } from "node:test";
import {
    drawPrompt,
    filterPromptPack,
    parsePromptPack,
    promptSlotCandidates,
    promptSlots,
    type PromptDrawOptions,
    type PromptPack,
    type PromptSelection,
} from "@infinite-canvas/shared/prompt-draw";
import builtinSource from "./character_gacha.json" with { type: "json" };

const builtin = parsePromptPack(builtinSource);

function cardForSlot(pack: PromptPack, slotId: string, predicate: (card: PromptPack["hotlist"][number]) => boolean) {
    const card = pack.hotlist.find(item => item.tags.includes(`x:${slotId}`) && predicate(item));
    assert.ok(card, `expected a card for ${slotId}`);
    return card;
}

test("character gacha pack keeps its expected size, unique IDs, and four view definitions", () => {
    assert.equal(builtin.hotlist.length, 2104);
    assert.equal(filterPromptPack(builtin, 5).hotlist.length, 2101);
    assert.equal(filterPromptPack(builtin).hotlist.length, builtin.hotlist.filter(card => card.risk <= 4
        && !/under\s*18|未成年|儿童|schoolgirl/i.test(`${card.zh} ${card.en}`)).length);
    assert.equal(promptSlots(builtin).length, 71);
    assert.equal(builtin.taxonomy.groups.length, 11);
    assert.deepEqual(
        Object.fromEntries(Object.entries(builtin.taxonomy.views).map(([view, slots]) => [view, slots.length])),
        { minimal: 5, fast: 13, common: 41, full: 71 },
    );
    assert.equal(new Set(builtin.hotlist.map(card => card.id)).size, builtin.hotlist.length);
    assert.equal(new Set(promptSlots(builtin).map(slot => slot.id)).size, 71);

    const duplicate = structuredClone(builtin);
    duplicate.hotlist[1].id = duplicate.hotlist[0].id;
    assert.throws(() => parsePromptPack(duplicate), /ID 重复/);

    const missingSlot = structuredClone(builtin);
    missingSlot.taxonomy.views.fast.push("missing-slot");
    assert.throws(() => parsePromptPack(missingSlot), /不存在的槽位/);

    const underage = structuredClone(builtin);
    const ageCard = underage.hotlist.find(card => card.tags.includes("x:identity-age"));
    assert.ok(ageCard);
    ageCard.en = "under 18 years old";
    assert.equal(filterPromptPack(underage, 5).hotlist.some(card => card.id === ageCard.id), false);
});

test("all prompt views produce deterministic selections restricted to their taxonomy slots", () => {
    for (const view of ["minimal", "fast", "common", "full"] as const) {
        const options: PromptDrawOptions = { view, seed: "fixed-view-seed", maxRisk: 2 };
        const first = drawPrompt(builtin, options);
        const second = drawPrompt(builtin, options);
        const resolvedSlots = [...Object.keys(first.selected), ...first.skipped].sort();

        assert.deepEqual(first, second);
        assert.deepEqual(resolvedSlots, [...builtin.taxonomy.views[view]].sort());
        assert.ok(first.prompt.includes("All depicted people are adults (18 years or older)."));
        assert.ok(first.promptZh.includes("所有人物均为年满 18 周岁的成年人"));
        for (const ids of Object.values(first.selected)) {
            for (const id of ids) assert.ok(builtin.hotlist.some(card => card.id === id));
        }
    }
});

test("risk, age, family, and medium filters constrain the candidate pool and draws", () => {
    const pack = filterPromptPack(builtin, 1);
    assert.ok(pack.hotlist.length < filterPromptPack(builtin, 2).hotlist.length);
    assert.ok(pack.hotlist.every(card => card.risk <= 1 && (card.minAge === undefined || card.minAge >= 18)));

    const ageCards = promptSlotCandidates(pack, "identity-age", { view: "full", seed: "age", maxRisk: 1 });
    assert.ok(ageCards.length > 0);
    assert.ok(ageCards.every(card => !/under\s*18|未成年|儿童|schoolgirl/i.test(`${card.zh} ${card.en}`)));

    const selected: PromptSelection = {
        era: [cardForSlot(pack, "era", card => card.tags.includes("fam:east")).id],
        "style-medium": [cardForSlot(pack, "style-medium", card => card.tags.includes("med:anime")).id],
    };
    const options: PromptDrawOptions = {
        view: "full", seed: "filtered-seed", family: "east", medium: "anime", maxRisk: 1, selected,
    };
    const roleCandidates = promptSlotCandidates(pack, "identity-role", options, selected);
    assert.ok(roleCandidates.some(card => card.tags.includes("fam:east")));
    assert.ok(roleCandidates.every(card => {
        const families = card.tags.filter(tag => tag.startsWith("fam:"));
        return !families.length || families.includes("fam:any") || families.includes("fam:east");
    }));
    const styleCandidates = promptSlotCandidates(pack, "style-sub", options, selected);
    assert.ok(styleCandidates.length > 0);
    assert.ok(styleCandidates.every(card => {
        const media = card.tags.filter(tag => tag.startsWith("med:"));
        return !media.length || media.includes("med:anime");
    }));

    const result = drawPrompt(pack, options);
    for (const ids of Object.values(result.selected)) {
        for (const id of ids) {
            const card = pack.hotlist.find(item => item.id === id);
            assert.ok(card);
            assert.ok(card.risk <= 1);
            const families = card.tags.filter(tag => tag.startsWith("fam:"));
            assert.ok(!families.length || families.includes("fam:any") || families.includes("fam:east"));
            const media = card.tags.filter(tag => tag.startsWith("med:"));
            assert.ok(!media.length || media.includes("med:anime"));
            if (card.tags.includes("x:identity-age")) assert.ok(!/under\s*18|未成年|儿童|schoolgirl/i.test(`${card.zh} ${card.en}`));
        }
    }

    const inferredOptions: PromptDrawOptions = { view: "full", seed: "inferred-filters", maxRisk: 1, selected };
    assert.deepEqual(
        promptSlotCandidates(pack, "identity-role", inferredOptions).map(card => card.id),
        roleCandidates.map(card => card.id),
    );
    assert.deepEqual(
        promptSlotCandidates(pack, "style-sub", inferredOptions).map(card => card.id),
        styleCandidates.map(card => card.id),
    );
});

test("crop and one-piece rules skip incompatible slots", () => {
    const shot = cardForSlot(builtin, "cam-shot", card => card.tags.includes("crop:half"));
    const onepiece = cardForSlot(builtin, "attire-main", card => card.tags.includes("kind:onepiece"));
    const selected: PromptSelection = { "cam-shot": [shot.id], "attire-main": [onepiece.id] };
    const result = drawPrompt(builtin, {
        view: "full", seed: "linked-slots", maxRisk: 2, selected,
        locked: ["cam-shot", "attire-main"],
    });

    assert.ok(result.skipped.includes("body-legs"));
    assert.ok(result.skipped.includes("attire-bottom"));
    assert.deepEqual(result.selected["cam-shot"], [shot.id]);
    assert.deepEqual(result.selected["attire-main"], [onepiece.id]);
});

test("manual selections and locked slots persist while another slot rerolls", () => {
    const options: PromptDrawOptions = { view: "full", seed: "before-reroll", maxRisk: 2 };
    const first = drawPrompt(builtin, options);
    const lockSlot = "identity-region";
    const manuallyChosen = promptSlotCandidates(builtin, lockSlot, options, first.selected)[0];
    assert.ok(manuallyChosen);
    const manualSelection: PromptSelection = { ...first.selected, [lockSlot]: [manuallyChosen.id] };
    const manuallySelected = drawPrompt(builtin, {
        ...options, seed: "manual-selection", selected: manualSelection, locked: [lockSlot], rerollSlot: lockSlot,
    });
    assert.deepEqual(manuallySelected.selected[lockSlot], [manuallyChosen.id]);

    const rerolled = drawPrompt(builtin, {
        ...options, seed: "after-reroll", selected: manuallySelected.selected,
        locked: [lockSlot], rerollSlot: "identity-role",
    });
    assert.deepEqual(rerolled.selected[lockSlot], [manuallyChosen.id]);
    assert.notDeepEqual(rerolled.selected["identity-role"], manuallySelected.selected["identity-role"]);
    for (const slot of builtin.taxonomy.views.full) {
        if (slot === "identity-role") continue;
        assert.deepEqual(rerolled.selected[slot], manuallySelected.selected[slot], `${slot} should stay unchanged`);
    }
});
