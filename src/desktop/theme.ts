import { type Bytes, byteSequenceOffsets, text, utf8 } from "../shared/binary.ts";

const named: Record<string, string> = { white: "ffffffff", black: "000000ff", transparent: "00000000" };
const themeRoot = /^(?::root|html|body|\.visual-refresh)?\s*\.theme-(dark|light|midnight|darker)$|^:root$/;

function hex(value: number) {
    return Math.round(Math.min(Math.max(value, 0), 255))
        .toString(16)
        .padStart(2, "0");
}

// Returns #rrggbbaa without the hash, or undefined for anything that is not a plain colour.
function parseColor(value: string, variables: Map<string, string>, depth = 0): string | undefined {
    value = value
        .replace(/!important$/i, "")
        .trim()
        .toLowerCase();
    const reference = /^var\(\s*(--[a-z0-9-]+)\s*(?:,(.*))?\)$/.exec(value);
    if (reference) {
        if (depth > 16) {
            return undefined;
        }
        const target = variables.get(reference[1]) ?? reference[2];
        return target === undefined ? undefined : parseColor(target, variables, depth + 1);
    }
    if (named[value]) {
        return named[value];
    }
    const hash = /^#([0-9a-f]{3,8})$/.exec(value)?.[1];
    if (hash?.length === 3 || hash?.length === 4) {
        return [...hash.padEnd(4, "f")].map(digit => digit + digit).join("");
    }
    if (hash?.length === 6 || hash?.length === 8) {
        return hash.padEnd(8, "f");
    }
    const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(value);
    if (rgb) {
        const alpha = rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1);
        return hex(Number(rgb[1])) + hex(Number(rgb[2])) + hex(Number(rgb[3])) + hex(alpha * 255);
    }
    return undefined;
}

/**
 * Collects the colour variables a Discord theme sets on its root selectors (`:root`, `.theme-dark`,
 * `.visual-refresh.theme-dark`, …). Rules scoped to specific elements are ignored because Phoenix has no DOM.
 */
export function themeColors(css: string, theme = "dark") {
    const variables = new Map<string, string>();
    css = css.replace(/\/\*[\s\S]*?\*\//g, "");
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const roots = selector.split(",").map(part => themeRoot.exec(part.trim()));
        if (!roots.every(root => root && (!root[1] || root[1] === theme))) {
            continue;
        }
        for (const [, name, value] of body.matchAll(/(--[a-z0-9-]+)\s*:([^;]+)/gi)) {
            variables.set(name.toLowerCase(), value.trim());
        }
    }
    const colors = new Map<string, string>();
    for (const [name, value] of variables) {
        const color = parseColor(value, variables);
        if (color) {
            colors.set(name.slice(2), color);
        }
    }
    return colors;
}

const tokensMarker = utf8.encode('"generated": "mana-gpui/tools/gen_tokens.py; do not edit"');

/**
 * Overwrites colours in Phoenix's embedded Mana token JSON in place. Every value there is `#rrggbbaa`, so the
 * replacement keeps the same length and no other offsets in the binary move.
 */
export function patchThemeColors(bytes: Bytes, colors: Map<string, string>, theme = "dark") {
    const markers = [...byteSequenceOffsets(bytes, tokensMarker)];
    if (markers.length !== 1) {
        throw new Error(`Found ${markers.length} Phoenix colour token tables instead of 1.`);
    }
    const themeStart = byteSequenceOffsets(bytes.subarray(markers[0]), utf8.encode(`"id": "${theme}",`)).next().value;
    if (themeStart === undefined) {
        throw new Error(`Phoenix has no ${theme} theme.`);
    }
    const colorsKey = utf8.encode('"colors": {');
    const start = markers[0] + themeStart;
    const colorsStart = byteSequenceOffsets(bytes.subarray(start), colorsKey).next().value;
    if (colorsStart === undefined) {
        throw new Error(`Phoenix's ${theme} theme has no colours.`);
    }
    const tableStart = start + colorsStart + colorsKey.length;
    const tableEnd = bytes.indexOf(0x7d, tableStart);
    if (tableEnd < 0) {
        throw new Error(`Phoenix's ${theme} colour table is unterminated.`);
    }
    // The table is ASCII, so string indices equal byte offsets.
    const table = text.decode(bytes.subarray(tableStart, tableEnd));
    const tokens = [...table.matchAll(/"([a-z0-9-]+)": "#([0-9a-f]{6})([0-9a-f]{2})"/g)];

    // Themes only name some tokens. Reuse their old→new RGB pairs (most common wins) on the rest, keeping each
    // token's own alpha, so overlays and unnamed surfaces follow the theme instead of staying Discord grey.
    const votes = new Map<string, Map<string, number>>();
    for (const [, name, rgb] of tokens) {
        const color = colors.get(name)?.slice(0, 6);
        if (color && color !== rgb) {
            const counts = votes.get(rgb) ?? new Map<string, number>();
            votes.set(rgb, counts.set(color, (counts.get(color) ?? 0) + 1));
        }
    }
    const brand = colors.get("brand-500")?.slice(0, 6);
    if (brand && !votes.has("5865f2")) {
        votes.set("5865f2", new Map([[brand, 1]]));
    }
    const remap = new Map([...votes].map(([rgb, counts]) => [rgb, [...counts].sort((a, b) => b[1] - a[1])[0][0]]));

    let patched = 0;
    for (const match of tokens) {
        const [whole, name, rgb, alpha] = match;
        const color = colors.get(name) ?? (remap.has(rgb) ? remap.get(rgb) + alpha : undefined);
        if (!color) {
            continue;
        }
        bytes.set(utf8.encode(color), tableStart + match.index + whole.length - 9);
        patched++;
    }
    return patched;
}
