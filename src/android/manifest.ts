import { type Bytes, view } from "../shared/binary.ts";
import { chunk, chunks } from "./chunks.ts";
import { StringPool } from "./string-pool.ts";

const rpcCacheProvider = "com.discord.phoenixpatcher.RpcCacheProvider";

export const defaultPackage = "com.discord.phoenix";

export function validatePackage(name: string) {
    if (name.length > 127 || !/^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/.test(name)) {
        throw new Error(
            "Use a package name with at least two dot-separated identifiers, starting each with a letter (127 characters maximum)."
        );
    }
}

const splitMetadata = new Set([
    "com.android.vending.splits",
    "com.android.vending.splits.required",
    "com.android.vending.derived.apk.id"
]);
const splitAttributes = new Set(["requiredSplitTypes", "splitTypes", "isSplitRequired"]);

export function editManifest(input: Bytes, packageName: string): Bytes {
    const [strings, ...nodes] = chunks(input);
    const pool = StringPool.read(strings);
    const output: Bytes[] = [];
    let skippedDepth = 0;
    let renamed = false;
    let rpcProvider = false;
    for (const node of nodes) {
        const data = view(node);
        const kind = data.getUint16(0, true);
        if (skippedDepth) {
            if (kind === 0x0102) {
                skippedDepth++;
            } else if (kind === 0x0103) {
                skippedDepth--;
            }
            continue;
        }
        if (kind !== 0x0102) {
            output.push(node);
            continue;
        }
        const tag = pool.strings[data.getUint32(20, true)];
        const start = 16 + data.getUint16(24, true);
        const size = data.getUint16(26, true);
        const count = data.getUint16(28, true);
        const header = node.slice(0, start);
        const attrs: Bytes[] = [];
        for (let i = 0; i < count; i++) {
            const attr = node.slice(start + size * i, start + size * (i + 1));
            const field = view(attr);
            const name = pool.strings[field.getUint32(4, true)];
            if ((tag === "manifest" || tag === "application") && splitAttributes.has(name)) {
                continue;
            }
            if (attr[15] === 3) {
                const value = pool.strings[field.getUint32(16, true)];
                if (tag === "meta-data" && name === "name" && splitMetadata.has(value)) {
                    skippedDepth = 1;
                    break;
                }
                let replacement = value;
                if (
                    tag === "provider" &&
                    name === "name" &&
                    value === "io.sentry.android.core.SentryPerformanceProvider"
                ) {
                    // Repurpose Sentry's performance provider (harmless, runs at startup) to seed RPC.
                    replacement = rpcCacheProvider;
                    rpcProvider = true;
                } else if (tag === "manifest" && name === "package") {
                    if (value !== "com.discord") {
                        throw new Error("Expected the Discord base manifest.");
                    }
                    replacement = packageName;
                    renamed = true;
                } else if (
                    [
                        "authorities",
                        "permission",
                        "readPermission",
                        "writePermission",
                        "taskAffinity",
                        "process"
                    ].includes(name) ||
                    (name === "name" && ["permission", "uses-permission", "uses-permission-sdk-23"].includes(tag))
                ) {
                    replacement = value.replace(/(^|;)com\.discord(?=\.|;|$)/g, "$1" + packageName);
                } else if ((name === "name" || name === "targetActivity") && value.startsWith(".")) {
                    replacement = "com.discord" + value;
                }
                if (replacement !== value) {
                    const index = pool.strings.push(replacement) - 1;
                    field.setUint32(8, index, true);
                    field.setUint32(16, index, true);
                }
            }
            attrs.push(attr);
        }
        if (!skippedDepth) {
            view(header).setUint16(28, attrs.length, true);
            output.push(chunk(header, ...attrs));
        }
    }
    if (!renamed) {
        throw new Error("Missing Android application ID.");
    }
    if (!rpcProvider) {
        throw new Error("Missing the Sentry performance provider used to restore Android RPC.");
    }
    return chunk(input.slice(0, 8), pool.write(), ...output);
}
