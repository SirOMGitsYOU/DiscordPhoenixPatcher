import { view } from "../shared/binary.ts";
import type { CodeRange, MappedSection } from "./image.ts";

interface LiteralLoad {
    register: number;
    displacement: number;
    size: number;
}

function literalLoads(code: DataView, offset: number): LiteralLoad[] | undefined {
    const instruction = code.getUint16(offset, true);
    if ((instruction & 0xf800) === 0x4800) {
        return [{ register: (instruction >>> 8) & 7, displacement: (instruction & 0xff) * 4, size: 2 }];
    }
    if ((instruction & 0xff7f) === 0xf85f && offset + 4 <= code.byteLength) {
        const next = code.getUint16(offset + 2, true);
        const immediate = next & 0xfff;
        return [{ register: next >>> 12, displacement: instruction & 0x80 ? immediate : -immediate, size: 4 }];
    }
    if (instruction === 0xe9df && offset + 4 <= code.byteLength) {
        const next = code.getUint16(offset + 2, true);
        const register = next >>> 12;
        const displacement = (next & 0xff) * 4;
        return [
            { register, displacement, size: 4 },
            { register: register + 1, displacement: displacement + 4, size: 4 }
        ];
    }
    return undefined;
}

// Only interrupt the literal load/ADD pairing when `register` is redefined or control leaves.
function clobbersRegister(code: DataView, offset: number, register: number) {
    const instruction = code.getUint16(offset, true);
    const low = instruction & 7;

    if (instruction >= 0xe800) {
        if (offset + 4 > code.byteLength) {
            return true;
        }
        const second = code.getUint16(offset + 2, true);
        if ((instruction & 0xfff0) === 0xe9b0 && (second & 0xfff0) === 0xf000) {
            return true;
        }
        if ((instruction & 0xf800) === 0xf000 && (second & 0x8000) !== 0) {
            const kind = second & 0xd000;
            return kind === 0xd000 || kind === 0xc000 ? register === 14 : true;
        }
        if ((instruction & 0xfed0) === 0xe8d0) {
            const rt = second >>> 12;
            return register === rt || register === rt + 1;
        }
        if ((instruction & 0xfe00) === 0xe800) {
            return (instruction & 0x10) !== 0 && (second & (1 << register)) !== 0;
        }
        if ((instruction & 0xfe00) === 0xf800 && (instruction & 0x10) !== 0) {
            return second >>> 12 === register;
        }
        if ((instruction & 0xf800) === 0xf000 && (second & 0x8000) === 0) {
            return (second & 7) === register;
        }
        return false;
    }

    if (instruction < 0x2000) {
        return low === register;
    }
    if (instruction < 0x4000) {
        const op = (instruction >>> 11) & 3;
        return op !== 1 && ((instruction >>> 8) & 7) === register;
    }
    if (instruction < 0x4400) {
        const op = (instruction >>> 6) & 0xf;
        return op !== 8 && op !== 10 && op !== 11 && low === register;
    }
    if (instruction < 0x4800) {
        const op = (instruction >>> 8) & 3;
        if (op === 1) {
            return false;
        }
        if (op === 3) {
            return true;
        }
        return (low | ((instruction >>> 7) & 8)) === register;
    }
    if (instruction < 0x5000) {
        return ((instruction >>> 8) & 7) === register;
    }
    if (instruction < 0x8000) {
        return (instruction & 0x800) !== 0 && low === register;
    }
    if (instruction < 0x9800) {
        return false;
    }
    if (instruction < 0xb000) {
        return ((instruction >>> 8) & 7) === register;
    }
    if (instruction < 0xb100) {
        return false;
    }
    if ((instruction & 0xf500) === 0xb100) {
        return false;
    }
    if ((instruction & 0xff00) === 0xb200) {
        return low === register;
    }
    if ((instruction & 0xfe00) === 0xb400) {
        return false;
    }
    if ((instruction & 0xff00) === 0xba00) {
        return low === register;
    }
    if ((instruction & 0xfe00) === 0xbc00) {
        return (instruction & (1 << register)) !== 0;
    }
    if (instruction < 0xc800) {
        return false;
    }
    if (instruction < 0xd000) {
        return (instruction & (1 << register)) !== 0;
    }
    if (instruction < 0xde00) {
        return false;
    }
    return true;
}

export function* thumbReferences({ address, bytes }: MappedSection, slots: Set<number>) {
    const code = view(bytes);
    for (let offset = 0; offset <= code.byteLength - 2; offset += 2) {
        const loads = literalLoads(code, offset);
        if (!loads) {
            continue;
        }
        for (const load of loads) {
            if (load.register >= 13) {
                continue;
            }
            const pc = address + offset + 4;
            const literal = pc - (pc % 4) + load.displacement - address;
            if (literal < 0 || literal > code.byteLength - 4) {
                continue;
            }
            const displacement = code.getInt32(literal, true);
            const addPC = 0x4478 | ((load.register & 8) << 4) | (load.register & 7);
            for (let next = offset + load.size; next <= code.byteLength - 2; next += 2) {
                const instruction = code.getUint16(next, true);
                if (instruction === addPC && slots.has(address + next + 4 + displacement)) {
                    yield { start: address + offset, end: address + next + 2 };
                    break;
                }
                if (clobbersRegister(code, next, load.register)) {
                    break;
                }
                if (instruction >= 0xe800 && next + 3 < code.byteLength) {
                    next += 2;
                }
            }
        }
    }
}

function thumbFallthroughSize(code: DataView, offset: number, end: number) {
    const first = code.getUint16(offset, true);
    if (first >= 0xe800) {
        if (offset + 4 > end) {
            return 0;
        }
        const second = code.getUint16(offset + 2, true);
        if ((first & 0xf800) === 0xf000) {
            if ((second & 0x8000) === 0) {
                return 4;
            }
            const kind = second & 0xd000;
            return kind === 0xd000 || kind === 0xc000 ? 4 : 0;
        }
        if ((first & 0xfff0) === 0xe9b0 && (second & 0xfff0) === 0xf000) {
            return 0;
        }
        if ((first & 0xfe00) === 0xe800 && (first & 0x10) !== 0 && (second & 0x8000) !== 0) {
            return 0;
        }
        return 4;
    }

    const registerData = (first & 0xfc00) === 0x4400 && first < 0x4700 && (first & 0x0087) !== 0x0087;
    const memory = first >= 0x4800 && first < 0xb000;
    const adjustStack = (first & 0xff00) === 0xb000;
    const push = (first & 0xfe00) === 0xb400;
    const blxRegister = (first & 0xff80) === 0x4780;
    return first < 0x4400 || registerData || memory || adjustStack || push || blxRegister ? 2 : 0;
}

function reachesReference(code: DataView, entry: number, referenceStart: number) {
    const pending = [entry];
    const visited = new Set<number>();
    while (pending.length) {
        const offset = pending.pop()!;
        if (offset === referenceStart) {
            return true;
        }
        if (offset < entry || offset > referenceStart || visited.has(offset)) {
            continue;
        }
        visited.add(offset);

        // Only follow local conditional branches or instructions known to fall through.
        const first = code.getUint16(offset, true);
        if (first >= 0xd000 && first < 0xde00) {
            const displacement = ((first << 24) >> 24) * 2;
            pending.push(offset + 2, offset + 4 + displacement);
            continue;
        }
        if ((first & 0xf500) === 0xb100) {
            const immediate = (((first >>> 9) & 1) << 6) | (((first >>> 3) & 0x1f) << 1);
            pending.push(offset + 2, offset + 4 + immediate);
            continue;
        }
        if (first >= 0xe000 && first < 0xe800) {
            pending.push(offset + 4 + ((first << 21) >> 21) * 2);
            continue;
        }
        if ((first & 0xff00) === 0xbf00 && (first & 15) !== 0) {
            // Step over the entire IT block so the literal load cannot be conditional.
            let next = offset + 2;
            let mask = first & 15;
            while (mask && next < referenceStart) {
                const size = thumbFallthroughSize(code, next, referenceStart);
                if (!size) {
                    break;
                }
                next += size;
                mask = (mask << 1) & 15;
            }
            if (!mask) {
                pending.push(next);
            }
            continue;
        }
        if (first >= 0xe800 && first <= 0xf7ff && offset + 3 < code.byteLength) {
            const second = code.getUint16(offset + 2, true);
            if ((first & 0xf800) === 0xf000 && (second & 0x8000) !== 0) {
                const kind = second & 0xd000;
                if (kind === 0x8000) {
                    const s = (first >>> 10) & 1;
                    const j1 = (second >>> 13) & 1;
                    const j2 = (second >>> 11) & 1;
                    const value =
                        (s << 20) | (j2 << 19) | (j1 << 18) | ((first & 0x3f) << 12) | ((second & 0x7ff) << 1);
                    pending.push(offset + 4, offset + 4 + ((value << 11) >> 11));
                    continue;
                }
                if (kind === 0x9000) {
                    const s = (first >>> 10) & 1;
                    const i1 = ((first >>> 10) & 1) ^ ((second >>> 13) & 1) ^ 1;
                    const i2 = s ^ ((second >>> 11) & 1) ^ 1;
                    const value =
                        (s << 24) | (i1 << 23) | (i2 << 22) | ((first & 0x3ff) << 12) | ((second & 0x7ff) << 1);
                    pending.push(offset + 4 + ((value << 7) >> 7));
                    continue;
                }
            }
        }
        const size = thumbFallthroughSize(code, offset, referenceStart);
        if (size) {
            pending.push(offset + size);
        }
    }
    return false;
}

export function thumbFunctionLookup(table: MappedSection, text: MappedSection) {
    const entries = view(table.bytes);
    const code = view(text.bytes);
    const entrySize = 8;
    if (entries.byteLength % entrySize !== 0) {
        throw new Error("Truncated Phoenix host .ARM.exidx.");
    }
    const count = entries.byteLength / entrySize;

    function startAt(index: number) {
        const offset = index * entrySize;
        const displacement = (entries.getUint32(offset, true) << 1) >> 1;
        return table.address + offset + displacement - text.address;
    }

    return (addresses: CodeRange, patchSize: number) => {
        const reference = {
            start: addresses.start - text.address,
            end: addresses.end - text.address
        };
        let low = 0;
        let high = count;
        while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (startAt(middle) <= reference.start) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }

        const start = low > 0 ? startAt(low - 1) : -1;
        const end = low < count ? startAt(low) : code.byteLength;
        if (start < 0 || start > reference.start || reference.end > end || end > code.byteLength) {
            throw new Error("Phoenix host experiment reference is outside an ARM32 unwind range.");
        }

        if (start + patchSize <= end && reachesReference(code, start, reference.start)) {
            return start;
        }

        // A merged unwind entry can cover several functions. Fall back to the
        // closest prologue before the reference that still reaches it.
        for (let probe = (reference.start & ~1) - 2; probe >= start; probe -= 2) {
            const first = code.getUint16(probe, true);
            const pushLR =
                (first & 0xff00) === 0xb500 ||
                (first === 0xe92d && probe + 3 < code.byteLength && (code.getUint16(probe + 2, true) & 0x4000) !== 0);
            if (pushLR && probe + patchSize <= end && reachesReference(code, probe, reference.start)) {
                return probe;
            }
        }

        throw new Error("Could not verify the ARM32 Phoenix host evaluator at its unwind entry.");
    };
}
