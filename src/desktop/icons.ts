import { readNativeImage } from "../native/image.ts";
import { type Bytes, byteSequenceOffsets, text, utf8, view } from "../shared/binary.ts";

// BlobMask has an SVG squircle per size (40, 44, 48 and 52 px). Server icons, including those inside folders, use the
// 40 px one (scaled for other sizes); the larger ones shape folders, which keep their squircle.
const squircleStarts = ["M0 17.4545C0 11.3449"];

function circlePath(size: number) {
    const r = size / 2;
    const k = +(r * 0.5522847).toFixed(4); // cubic Bézier circle constant
    const [a, b] = [+(r - k).toFixed(4), +(r + k).toFixed(4)];
    return (
        `M0 ${r}C0 ${a} ${a} 0 ${r} 0C${b} 0 ${size} ${a} ${size} ${r}` +
        `C${size} ${b} ${b} ${size} ${r} ${size}C${a} ${size} 0 ${b} 0 ${r}`
    );
}

/**
 * Replaces Phoenix's squircle server icon masks with circles, like the old guild bar. Each path is overwritten in
 * place with a circle of the same size, padded with spaces before the closing `Z`, so nothing in the binary moves.
 * Returns how many paths were replaced.
 */
export function patchCircleIcons(bytes: Bytes) {
    let patched = 0;
    for (const start of squircleStarts) {
        for (const offset of byteSequenceOffsets(bytes, utf8.encode(start))) {
            const end = bytes.indexOf(0x5a, offset); // Z
            if (end < 0 || end - offset > 1024) {
                continue;
            }
            const path = text.decode(bytes.subarray(offset, end));
            const size = Math.max(...(path.match(/[\d.]+/g) ?? []).map(Number));
            const circle = circlePath(size);
            if (!/^[\d. MCHV]+$/.test(path) || circle.length > path.length) {
                continue;
            }
            bytes.set(utf8.encode(circle.padEnd(path.length, " ")), offset);
            patched++;
        }
    }
    return patched + patchFolderPreviewCorners(bytes);
}

// mov r14, 0x0004_000d_0004_0004 (the fourth slot's corners); cmp rax, 3; jae; lea rax, [rip + table]
const folderCorners = [0x49, 0xbe, 4, 0, 4, 0, 0x0d, 0, 4, 0, 0x48, 0x83, 0xf8, 3, 0x73];
const roundCorner = 10; // half of the 19 px preview icon, rounded up

/**
 * A closed folder shows up to four small server icons. Each gets corner radii (u16 per corner) from a table for the
 * first three slots and an immediate for the fourth: 4 px, except 13 px on the corner facing the folder's edge.
 * Setting every radius to half the icon size makes them circles. Returns how many places were patched.
 */
function patchFolderPreviewCorners(bytes: Bytes) {
    const image = readNativeImage(bytes);
    if (![0x3e, 0x8664].includes(image.image.machine)) {
        return 0;
    }
    const code = image.image.section(image.text, true);
    const constants = image.image.section(image.constants);
    const round = new Uint8Array(new Uint16Array(4).fill(roundCorner).buffer);
    let patched = 0;
    for (const offset of byteSequenceOffsets(code.bytes, new Uint8Array(folderCorners))) {
        const lea = offset + folderCorners.length + 1;
        if (code.bytes[lea] !== 0x48 || code.bytes[lea + 1] !== 0x8d || code.bytes[lea + 2] !== 0x05) {
            continue;
        }
        code.bytes.set(round, offset + 2);
        const table = code.address + lea + 7 + view(code.bytes).getInt32(lea + 3, true) - constants.address;
        if (table >= 0 && table + 24 <= constants.bytes.length) {
            for (let slot = 0; slot < 3; slot++) {
                constants.bytes.set(round, table + slot * 8);
            }
        }
        patched++;
    }
    return patched;
}
