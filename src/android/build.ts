import { MissingPhoenixHostExperimentError, patchPhoenixHost } from "../native/host.ts";
import type { Bytes } from "../shared/binary.ts";
import type { Progress } from "../shared/progress.ts";
import { type Entry, pack, readZip, replaceEntry, unpack } from "../shared/zip.ts";
import { patchPhoenix } from "./dex.ts";
import { editManifest, validatePackage } from "./manifest.ts";
import { mergeResources } from "./resources.ts";
import { signApk } from "./sign.ts";

export async function buildApk(
    files: Blob[],
    packageName: string,
    key: JsonWebKey,
    rpcDex: Bytes,
    progress: (update: Progress) => void
) {
    validatePackage(packageName);
    progress({ status: "Reading APKs…", completed: 0, total: 4 });
    if (files.length !== 4) {
        throw new Error("Expected a base APK and three configuration splits.");
    }
    const [base, architecture, density, language] = await Promise.all(files.map(readZip));
    const hosts = architecture.filter(entry => /^lib\/[^/]+\/liblibdiscord_wasm_host\.so$/.test(entry.name));
    if (!hosts.length) {
        throw new Error("This architecture has no Phoenix host.");
    }
    progress({ status: "Patching Phoenix…", completed: 1, total: 4 });
    for (const host of hosts) {
        const abi = host.name.split("/")[1];
        const app = architecture.find(entry => entry.name === `lib/${abi}/libapp.so`);
        for (const entry of app ? [host, app] : [host]) {
            const bytes = await unpack(entry);
            try {
                patchPhoenixHost(bytes, abi);
            } catch (error) {
                if (error instanceof MissingPhoenixHostExperimentError && entry === host && app) {
                    continue;
                }
                throw new Error(`${entry.name}: ${error instanceof Error ? error.message : error}`, { cause: error });
            }
            await replaceEntry(entry, bytes, false);
            break;
        }
    }

    const output = new Map<string, Entry>();
    for (const [index, entries] of [base, architecture, density, language].entries()) {
        for (const entry of entries) {
            if (
                entry.name.endsWith("/") ||
                entry.name === "stamp-cert-sha256" ||
                /^META-INF\/(MANIFEST\.MF|[^/]+\.(SF|RSA|DSA|EC))$/i.test(entry.name)
            ) {
                continue;
            }
            if (index && (entry.name === "AndroidManifest.xml" || entry.name === "resources.arsc")) {
                continue;
            }
            if (output.has(entry.name)) {
                throw new Error("Duplicate APK entry: " + entry.name);
            }
            if (entry.name.endsWith(".so") && entry.method !== 0) {
                await replaceEntry(entry, await unpack(entry), false);
            }
            output.set(entry.name, entry);
        }
    }

    let patched = false;
    for (const entry of base.filter(entry => /^classes\d*\.dex$/.test(entry.name))) {
        const bytes = await unpack(entry);
        if (await patchPhoenix(bytes)) {
            await replaceEntry(entry, bytes, true);
            patched = true;
            break;
        }
    }
    if (!patched) {
        throw new Error("This build has no Phoenix launcher.");
    }

    progress({ status: "Merging Android resources…", completed: 2, total: 4 });
    const manifest = output.get("AndroidManifest.xml");
    const resources = output.get("resources.arsc");
    if (!manifest || !resources) {
        throw new Error("Missing base manifest or resources.");
    }
    await replaceEntry(manifest, editManifest(await unpack(manifest), packageName), true);
    const tables = await Promise.all(
        [base, density, language].map(entries => {
            const table = entries.find(entry => entry.name === "resources.arsc");
            if (!table) {
                throw new Error("Missing split resource table.");
            }
            return unpack(table);
        })
    );
    await replaceEntry(resources, mergeResources(tables, packageName), false);

    let lastDex = 1;
    for (const name of output.keys()) {
        const match = /^classes(\d*)\.dex$/.exec(name);
        if (match) {
            lastDex = Math.max(lastDex, Number(match[1] || 1));
        }
    }
    const rpcEntry: Entry = {
        name: `classes${lastDex + 1}.dex`,
        method: 0,
        crc: 0,
        size: 0,
        body: new Blob()
    };
    await replaceEntry(rpcEntry, rpcDex, true);
    output.set(rpcEntry.name, rpcEntry);

    progress({ status: "Signing APK…", completed: 3, total: 4 });
    const apk = await signApk(pack([...output.values()]), key);
    progress({ status: "APK built.", completed: 4, total: 4 });
    return apk;
}
