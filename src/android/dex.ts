import { type Bytes, text, view } from "../shared/binary.ts";

export async function patchPhoenix(bytes: Bytes): Promise<boolean> {
    const data = view(bytes);
    const word = (p: number) => data.getUint16(p, true);
    const integer = (p: number) => data.getUint32(p, true);
    const strings = integer(60);
    function string(id: number) {
        let pos = integer(strings + id * 4);
        while (bytes[pos++] & 128) {
            // Skip the DEX string's encoded UTF-16 length.
        }
        return text.decode(bytes.subarray(pos, bytes.indexOf(0, pos)));
    }
    function type(id: number) {
        return string(integer(integer(68) + id * 4));
    }
    function method(id: number) {
        const pos = integer(92) + id * 8;
        return type(word(pos)) + "->" + string(integer(pos + 4));
    }

    let classData = 0;
    for (let i = 0; i < integer(96); i++) {
        const definition = integer(100) + i * 32;
        if (type(integer(definition)) === "Lcom/discord/phoenix_launch/PhoenixLaunch;") {
            classData = integer(definition + 24);
            break;
        }
    }
    if (!classData) {
        return false;
    }
    const wanted = new Map<string, number>();
    for (let i = 0; i < integer(56); i++) {
        const value = string(i);
        if (value === "launch_client" || value === "phoenix") {
            wanted.set(value, i);
        }
    }
    const phoenix = wanted.get("phoenix");
    const launchClient = wanted.get("launch_client");
    if (phoenix === undefined || phoenix > 0xffff) {
        throw new Error("Unsupported Phoenix launch strings.");
    }

    function uleb() {
        let result = 0;
        for (let shift = 0; shift <= 28; shift += 7) {
            const next = bytes[classData++];
            result += (next & 127) * 2 ** shift;
            if (!(next & 128)) {
                return result;
            }
        }
        throw new Error("Invalid DEX class data.");
    }
    const staticFields = uleb();
    const instanceFields = uleb();
    const direct = uleb();
    const virtual = uleb();
    for (let i = 0; i < staticFields + instanceFields; i++) {
        uleb();
        uleb();
    }
    const preferred: number[] = [];
    const fallback: number[] = [];
    for (let i = 0; i < direct + virtual; i++) {
        uleb();
        uleb();
        const code = uleb();
        if (!code) {
            continue;
        }
        const start = code + 16;
        const end = start + integer(code + 12) * 2;
        const candidates: number[] = [];
        let hasPhoenix = false;
        for (let pos = start; pos + 4 <= end; pos += 2) {
            if (bytes[pos] !== 0x1a) {
                continue;
            }
            const id = word(pos + 2);
            if (id === phoenix) {
                hasPhoenix = true;
            }
            if (id !== launchClient || pos + 20 >= end) {
                continue;
            }
            const defaultReg = bytes[pos + 5];
            const args = word(pos + 10);
            if (
                bytes[pos + 4] === 0x12 &&
                defaultReg < 16 &&
                word(pos + 6) === 0x3072 &&
                ((args >> 4) & 15) === bytes[pos + 1] &&
                ((args >> 8) & 15) === defaultReg &&
                method(word(pos + 8)) === "Landroid/content/SharedPreferences;->getString" &&
                bytes[pos + 12] === 0x0c &&
                word(pos + 14) === 0x106e &&
                method(word(pos + 16)) === "Ljava/lang/Object;->getClass" &&
                bytes[pos + 20] !== 0x0c
            ) {
                candidates.push(pos + 4);
            }
        }
        if (candidates.length) {
            // Older alphas reference the "phoenix" string from the same method as the
            // launch preference read; newer ones moved it elsewhere in the class.
            (hasPhoenix ? preferred : fallback).push(...candidates);
        }
    }
    const matches = preferred.length ? preferred : fallback;
    if (matches.length !== 1) {
        throw new Error("This alpha's Phoenix launch preference is unsupported.");
    }

    // Use the discarded getClass() result's instruction space for the longer default string.
    // Keeping the instruction count fixed preserves branch targets and exception ranges.
    const pos = matches[0];
    const register = bytes[pos + 1];
    bytes.copyWithin(pos + 4, pos + 2, pos + 10);
    data.setUint16(pos, 0x1a | (register << 8), true);
    data.setUint16(pos + 2, phoenix, true);
    data.setUint16(pos + 12, 0x12 | (register << 8), true);
    data.setUint16(pos + 14, 0, true);
    bytes.set(new Uint8Array(await crypto.subtle.digest("SHA-1", bytes.subarray(32))), 12);
    let a = 1;
    let b = 0;
    for (const byte of bytes.subarray(12)) {
        a = (a + byte) % 65521;
        b = (b + a) % 65521;
    }
    data.setUint32(8, (b << 16) | a, true);
    return true;
}
