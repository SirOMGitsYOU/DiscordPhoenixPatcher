import { unwindFunctionLookup } from "../native/elf.ts";
import { type MappedSection, readNativeImage } from "../native/image.ts";
import { x64References } from "../native/references.ts";
import { type Bytes, byteSequenceOffsets, utf8, view } from "../shared/binary.ts";

type Image = ReturnType<typeof readNativeImage>;
type FindRange = ReturnType<typeof unwindFunctionLookup>;

function stringReferences({ format, image, text, constants }: Image, string: string) {
    const code = image.section(text, true);
    const sections =
        format === "Mach-O"
            ? [image.section("__TEXT,__cstring"), image.section(constants)]
            : [image.section(constants)];
    const needle = utf8.encode(string);
    const addresses = new Set(
        sections.flatMap(({ address, bytes }) =>
            Array.from(byteSequenceOffsets(bytes, needle), offset => address + offset)
        )
    );
    return { code, references: [...x64References(code, addresses)] };
}

/**
 * The chat bar checks a flag and, when it is set, skips building the gift button. The check is the nearest
 * `cmp byte [reg+disp32], 0; jne` before the "gift-button-mount" element id whose target also lies before that id.
 * Making the jump unconditional always takes Phoenix's own "no gift button" path.
 */
function hideGiftButton(image: Image) {
    const { code, references } = stringReferences(image, "gift-button-mount");
    const starts = references.map(({ start }) => start - code.address);
    const reference = Math.min(...starts);
    // Phoenix builds the id in one place; its references sit together in the chat bar.
    if (!references.length || Math.max(...starts) - reference > 0x400) {
        throw new Error("Could not find the chat bar gift button.");
    }
    const bytes = code.bytes;
    for (let offset = reference - 13; offset >= Math.max(0, reference - 0x1000); offset--) {
        // cmp byte [reg+disp32], 0 (80 /7, mod 10, no SIB) then jne rel32 (0f 85).
        const modrm = bytes[offset + 1];
        if (bytes[offset] !== 0x80 || (modrm & 0xf8) !== 0xb8 || modrm === 0xbc || bytes[offset + 6] !== 0) {
            continue;
        }
        const jump = offset + 7;
        if (bytes[jump] !== 0x0f || bytes[jump + 1] !== 0x85) {
            continue;
        }
        const target = jump + 6 + view(bytes).getInt32(jump + 2, true);
        if (target <= jump || target >= reference) {
            continue;
        }
        jumpTo(bytes, jump, target, 6);
        return;
    }
    throw new Error("Could not find the chat bar's gift button check.");
}

function jumpTo(bytes: Bytes, at: number, target: number, length: number) {
    bytes[at] = 0xe9;
    view(bytes).setInt32(at + 1, target - (at + 5), true);
    bytes.fill(0x90, at + 5, at + length);
}

/**
 * QuestBar::render starts by saving `self` in r13 and the output in r12. Its first
 * `cmp dword [rbp+disp32], -1; je` checks for "no quest" and jumps to a block that resets the bar and returns an
 * empty element using only r12 and r13. Jumping there straight after the prologue renders that empty state always.
 */
function hideQuestBar(image: Image, code: MappedSection, findRange: FindRange) {
    const { references } = stringReferences(image, "quest-bar-visibility");
    if (!references.length) {
        throw new Error("Could not find the quest bar.");
    }
    const { start, end } = findRange(references[0]);
    const bytes = code.bytes;
    const first = start - code.address;
    const last = end - code.address;
    const saved = [0x49, 0x89, 0xd5, 0x49, 0x89, 0xcc]; // mov r13, rdx; mov r12, rcx
    let entry = -1;
    for (let offset = first; offset < first + 0x80 && entry < 0; offset++) {
        if (saved.every((byte, index) => bytes[offset + index] === byte)) {
            entry = offset + saved.length;
        }
    }
    for (let offset = first; entry >= 0 && offset < last - 13; offset++) {
        // cmp dword [rbp+disp32], -1 (83 bd .. ff) then je rel32 (0f 84).
        if (bytes[offset] !== 0x83 || bytes[offset + 1] !== 0xbd || bytes[offset + 6] !== 0xff) {
            continue;
        }
        if (bytes[offset + 7] !== 0x0f || bytes[offset + 8] !== 0x84) {
            continue;
        }
        const target = offset + 13 + view(bytes).getInt32(offset + 9, true);
        // The empty block starts with lea rcx, [r13+disp32].
        if (target <= offset || target >= last || bytes[target] !== 0x49 || bytes[target + 1] !== 0x8d) {
            continue;
        }
        jumpTo(bytes, entry, target, 5);
        return true;
    }
    return false;
}

/**
 * QuestBarBounty::render checks `cmp eax, 2; je` (2 means no quest) shortly after its "quest-bar-bounty-visibility"
 * id. The empty path still drops the quest it fetched, so making the jump unconditional leaks nothing.
 */
function hideBountyQuestBar(image: Image, code: MappedSection) {
    const { references } = stringReferences(image, "quest-bar-bounty-visibility");
    const bytes = code.bytes;
    for (const reference of references) {
        const from = reference.end - code.address;
        for (let offset = from; offset < Math.min(from + 0x200, bytes.length - 9); offset++) {
            if (bytes[offset] === 0x83 && bytes[offset + 1] === 0xf8 && bytes[offset + 2] === 2) {
                const jump = offset + 3;
                if (bytes[jump] === 0x0f && bytes[jump + 1] === 0x84) {
                    jumpTo(bytes, jump, jump + 6 + view(bytes).getInt32(jump + 2, true), 6);
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * The DM list's Shop row is a feature slot view. At startup Phoenix registers a descriptor whose second field points
 * at the row's render function (the function using the "dm-shop-row" ids): `lea rdx, [descriptor]; mov rcx, rsi;
 * call register`. Skipping that call leaves the slot empty, which the DM list already handles.
 */
function hideShopRow(image: Image) {
    const { format, image: native } = image;
    const { code, references } = stringReferences(image, "dm-shop-row");
    if (!references.length) {
        throw new Error("Could not find the DM list's Shop row.");
    }
    const findRange = format === "ELF" ? unwindFunctionLookup(native, code) : native.functionLookup(code);
    const render = findRange(references[0]).start;
    const constants = native.section(image.constants);
    const data = view(constants.bytes);
    const descriptors = new Set<number>();
    for (let offset = 8; offset <= data.byteLength - 8; offset += 8) {
        if (Number(data.getBigUint64(offset, true)) === render) {
            descriptors.add(constants.address + offset - 8);
        }
    }
    const bytes = code.bytes;
    const calls: number[] = [];
    for (const { start } of x64References(code, descriptors)) {
        // lea rdx, [rip+descriptor] (48 8d 15); mov rcx, rsi (48 89 f1); call rel32
        const at = start - code.address;
        if (bytes[at + 1] === 0x8d && bytes[at + 2] === 0x15 && bytes[at + 7] === 0x48 && bytes[at + 10] === 0xe8) {
            calls.push(at + 10);
        }
    }
    if (calls.length !== 1) {
        throw new Error(`Found ${calls.length} Shop row registrations instead of 1.`);
    }
    bytes.set([0x0f, 0x1f, 0x44, 0x00, 0x00], calls[0]);
}

/** Phoenix has two quest bars, picked by an experiment. Hide whichever this build has. */
function hideQuests(image: Image) {
    const { format, image: native } = image;
    const code = native.section(image.text, true);
    const findRange = format === "ELF" ? unwindFunctionLookup(native, code) : native.functionLookup(code);
    const regular = hideQuestBar(image, code, findRange);
    const bounty = hideBountyQuestBar(image, code);
    if (!regular && !bounty) {
        throw new Error("Could not find the quest bar's empty state.");
    }
}

export const hideTargets = {
    gift: { description: "Nitro gift button in the chat bar", patch: hideGiftButton },
    quests: { description: "Quests panel above the user area", patch: hideQuests },
    shop: { description: "Shop row in the DM list", patch: hideShopRow }
};

export function isHideTarget(value: string): value is keyof typeof hideTargets {
    return Object.hasOwn(hideTargets, value);
}

/** Hides each target in place. Returns a message for every target that could not be hidden. */
export function patchHidden(bytes: Bytes, targets: (keyof typeof hideTargets)[]) {
    const image = readNativeImage(bytes);
    if (![0x3e, 0x8664, 0x01000007].includes(image.image.machine)) {
        return targets.map(
            target => `Could not hide the ${hideTargets[target].description}. Only x64 builds are supported.`
        );
    }
    const failures: string[] = [];
    for (const target of targets) {
        try {
            hideTargets[target].patch(image);
        } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failures.push(`Could not hide the ${hideTargets[target].description}. ${reason}`);
        }
    }
    return failures;
}
