import { type Bytes, byteSequenceOffsets, utf8, view } from "../shared/binary.ts";
import { relativeRelocations } from "./elf-relocations.ts";
import { type readElf, unwindFunctionLookup } from "./elf.ts";
import { type CodeRange, type MappedSection, readNativeImage } from "./image.ts";
import { arm64References, x64References } from "./references.ts";
import { thumbFunctionLookup, thumbReferences } from "./thumb.ts";

type Elf = Pick<ReturnType<typeof readElf>, "is64Bit" | "dataSegments" | "relocations"> & {
    decodePointer?: (value: bigint) => number;
};

// The gate moved from a shared experiment to a platform-specific one in 2.0.101024,
// so every experiment present in the host is patched.
const experiments = [
    "2026-11-phoenix-app-access",
    "2026-12-phoenix-app-access",
    "2026-12-phoenix-app-access-desktop",
    "2027-01-phoenix-app-access",
    "2027-01-phoenix-app-access-desktop",
    "2027-02-phoenix-app-access",
    "2027-02-phoenix-app-access-desktop",
    "2027-03-phoenix-app-access",
    "2027-03-phoenix-app-access-desktop"
];

export class MissingPhoenixHostExperimentError extends Error {
    constructor(message = `Missing Phoenix host experiment ${experiments.join(" or ")}.`) {
        super(message);
    }
}

export class MissingPhoenixHostTableError extends MissingPhoenixHostExperimentError {
    constructor(experiment: string) {
        super(`Missing Phoenix host table for experiment ${experiment}.`);
    }
}

function experimentSlots(
    elf: Elf,
    rodata: MappedSection,
    relativeType: number | undefined,
    relocationLimit: number,
    experiment: string
) {
    const name = utf8.encode(experiment);
    const strings = new Set<number>();
    for (const offset of byteSequenceOffsets(rodata.bytes, name)) {
        strings.add(rodata.address + offset);
    }
    if (!strings.size) {
        throw new MissingPhoenixHostExperimentError();
    }

    const width = elf.is64Bit ? 8 : 4;
    const slots = new Set<number>();
    const segments = elf.dataSegments.map(segment => ({ address: segment.address, data: view(segment.bytes) }));

    function hasLength(data: DataView, offset: number, length: number) {
        return (
            data.getUint32(offset + width, true) === length &&
            (!elf.is64Bit || data.getUint32(offset + width + 4, true) === 0)
        );
    }

    function hasSmallLength(data: DataView, offset: number) {
        const length = data.getUint32(offset + width, true);
        return length > 0 && length <= 256 && (!elf.is64Bit || data.getUint32(offset + width + 4, true) === 0);
    }

    function readPointer(data: DataView, offset: number) {
        const value = elf.is64Bit ? data.getBigUint64(offset, true) : BigInt(data.getUint32(offset, true));
        return elf.decodePointer ? elf.decodePointer(value) : Number(value);
    }

    for (const { address, data } of segments) {
        const alignment = (width - (address % width)) % width;
        for (let offset = alignment; offset <= data.byteLength - 2 * width; offset += width) {
            if (!hasLength(data, offset, name.length)) {
                continue;
            }
            if (strings.has(readPointer(data, offset))) {
                slots.add(address + offset);
            }
        }
    }

    // ELF64 RELA stores some pointers only as relocation addends.
    if (relativeType !== undefined) {
        for (const { address, addend } of relativeRelocations(elf.relocations, relativeType, relocationLimit)) {
            if (!strings.has(addend) || address % width !== 0) {
                continue;
            }
            const mapped = segments.some(segment => {
                const offset = address - segment.address;
                return (
                    offset >= 0 &&
                    offset <= segment.data.byteLength - 2 * width &&
                    hasLength(segment.data, offset, name.length)
                );
            });
            if (mapped) {
                slots.add(address);
            }
        }
    }

    if (!slots.size) {
        throw new MissingPhoenixHostTableError(experiment);
    }

    // Experiment definitions may place slice fields (such as treatment values) before the name slice.
    const imageEnd = Math.max(
        rodata.address + rodata.bytes.length,
        ...segments.map(segment => segment.address + segment.data.byteLength)
    );
    const isDataPointer = (pointer: number) => pointer >= rodata.address && pointer < imageEnd;
    const precedingCandidates = new Set<number>();
    const precedingChains: { address: number; inline: boolean }[][] = [];
    for (const slot of slots) {
        const segment = segments.find(
            segment => slot >= segment.address && slot < segment.address + segment.data.byteLength
        );
        if (!segment) {
            continue;
        }
        const offset = slot - segment.address;
        const chain: { address: number; inline: boolean }[] = [];
        for (let step = 1; step <= 2; step++) {
            const prev = offset - step * 2 * width;
            if (prev < 0 || !hasSmallLength(segment.data, prev)) {
                break;
            }
            const address = segment.address + prev;
            const inline = isDataPointer(readPointer(segment.data, prev));
            if (!inline && relativeType === undefined) {
                break;
            }
            chain.push({ address, inline });
            if (!inline) {
                precedingCandidates.add(address);
            }
        }
        if (chain.length) {
            precedingChains.push(chain);
        }
    }
    const relocatedPreceding = new Set<number>();
    if (relativeType !== undefined && precedingCandidates.size) {
        for (const { address, addend } of relativeRelocations(elf.relocations, relativeType, relocationLimit)) {
            if (precedingCandidates.has(address) && isDataPointer(addend)) {
                relocatedPreceding.add(address);
            }
        }
    }
    for (const chain of precedingChains) {
        for (const { address, inline } of chain) {
            if (!inline && !relocatedPreceding.has(address)) {
                break;
            }
            slots.add(address);
        }
    }

    // Some builds reach the experiment definition through a pointer table such as the GOT,
    // so follow one level of indirection and let the reference scan see those loads too.
    const definitions = new Set(slots);
    if (relativeType === undefined || !elf.is64Bit) {
        for (const { address, data } of segments) {
            const alignment = (width - (address % width)) % width;
            for (let offset = alignment; offset <= data.byteLength - width; offset += width) {
                if (definitions.has(readPointer(data, offset))) {
                    slots.add(address + offset);
                }
            }
        }
    } else {
        for (const { address, addend } of relativeRelocations(elf.relocations, relativeType, relocationLimit)) {
            if (definitions.has(addend) && address % width === 0) {
                slots.add(address);
            }
        }
    }

    return slots;
}

const patches = new Map([
    [
        "arm64-v8a",
        {
            machine: 0xb7,
            peMachine: 0xaa64,
            machOMachine: 0x0100000c,
            is64Bit: true,
            relativeType: 1027,
            references: arm64References,
            returnTrue: [0x20, 0x00, 0x80, 0x52, 0xc0, 0x03, 0x5f, 0xd6]
        }
    ],
    [
        "armeabi-v7a",
        {
            machine: 0x28,
            peMachine: undefined,
            machOMachine: undefined,
            is64Bit: false,
            relativeType: undefined,
            references: thumbReferences,
            returnTrue: [0x01, 0x20, 0x70, 0x47]
        }
    ],
    [
        "x86_64",
        {
            machine: 0x3e,
            peMachine: 0x8664,
            machOMachine: 0x01000007,
            is64Bit: true,
            relativeType: 8,
            references: x64References,
            returnTrue: [0xb0, 0x01, 0xc3]
        }
    ]
]);

export function patchPhoenixHost(bytes: Bytes, abi: string) {
    const patch = patches.get(abi);
    if (!patch) {
        throw new Error("Unsupported Phoenix host architecture: " + abi);
    }

    const { format, image, text, constants } = readNativeImage(bytes);
    const machine = format === "PE" ? patch.peMachine : format === "Mach-O" ? patch.machOMachine : patch.machine;
    if (image.machine !== machine || image.is64Bit !== patch.is64Bit) {
        throw new Error(`Phoenix host ${format} architecture does not match ${abi}.`);
    }

    const code = image.section(text, true);
    const rodata = image.section(constants);
    let slotsFor: (experiment: string) => Set<number>;
    let findFunction: (reference: CodeRange, patchSize: number) => number;
    if (format !== "ELF") {
        const host = { ...image, relocations: [] };
        slotsFor = experiment => experimentSlots(host, rodata, undefined, 0, experiment);
        const findRange = image.functionLookup(code);
        findFunction = (reference, patchSize) => {
            try {
                return findRange(reference, patchSize).start - code.address;
            } catch (error) {
                if (format !== "PE" || !(error instanceof Error) || !error.message.includes("no function boundary")) {
                    throw error;
                }
                // Tiny PE leaf stubs (lea + jmp) have no unwind record. Bound them by int3 padding.
                const bytes = code.bytes;
                const ref = reference.start - code.address;
                const refEnd = reference.end - code.address;
                let begin = ref;
                while (begin > 0 && ref - begin < 64 && bytes[begin - 1] !== 0xcc) {
                    begin--;
                }
                let end = refEnd;
                while (end < bytes.length && end - refEnd < 64 && bytes[end] !== 0xcc) {
                    end++;
                }
                if ((begin > 0 && bytes[begin - 1] !== 0xcc) || bytes[end] !== 0xcc || end - begin < patchSize) {
                    throw error;
                }
                return begin;
            }
        };
    } else {
        // Bound packed relocations to one entry per four bytes of the host file.
        const relocationLimit = Math.floor(bytes.byteLength / 4);
        slotsFor = experiment => experimentSlots(image, rodata, patch.relativeType, relocationLimit, experiment);
        if (image.is64Bit) {
            const findRange = unwindFunctionLookup(image, code);
            findFunction = (reference, patchSize) => findRange(reference, patchSize).start - code.address;
        } else {
            findFunction = thumbFunctionLookup(image.section(".ARM.exidx"), code);
        }
    }

    const evaluators = new Set<number>();
    let present = false;
    for (const experiment of experiments) {
        let slots: Set<number>;
        try {
            slots = slotsFor(experiment);
        } catch (error) {
            // Builds older than the experiment simply do not carry it.
            if (error instanceof MissingPhoenixHostExperimentError) {
                continue;
            }
            throw error;
        }
        present = true;
        for (const reference of patch.references(code, slots)) {
            evaluators.add(findFunction(reference, patch.returnTrue.length));
        }
    }
    if (!present) {
        throw new MissingPhoenixHostExperimentError();
    }
    if (!evaluators.size) {
        throw new Error(`No Phoenix host function references ${experiments.join(" or ")} for ${abi}.`);
    }

    // Rust returns Some(true) as 1 in the low byte of the return register.
    for (const evaluator of evaluators) {
        code.bytes.set(patch.returnTrue, evaluator);
    }
    return {
        offsets: [...evaluators].map(evaluator => code.bytes.byteOffset - bytes.byteOffset + evaluator),
        length: patch.returnTrue.length
    };
}
