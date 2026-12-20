import { randomUUID } from "node:crypto";
import { openAsBlob, statSync } from "node:fs";
import { link, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildApk } from "../src/android/build.ts";
import { downloadSplit } from "../src/android/download.ts";
import { defaultPackage, validatePackage } from "../src/android/manifest.ts";
import { generateKey } from "../src/android/sign.ts";
import { downloadSplits, latestAlpha, selectedSplits } from "../src/android/splits.ts";
import { writeArchive } from "./lib/archiveOutput.ts";
import { checkOutput } from "./lib/output.ts";
import { createProgressDisplay } from "./lib/progress.ts";

const progress = createProgressDisplay();

async function signingKey(path: string): Promise<JsonWebKey> {
    try {
        return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const staging = path + "." + randomUUID();
    try {
        await writeFile(staging, JSON.stringify(await generateKey()), { flag: "wx", mode: 0o600 });
        try {
            await link(staging, path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                throw error;
            }
        }
    } finally {
        await rm(staging, { force: true });
    }
    return JSON.parse(await readFile(path, "utf8"));
}

function defaultKeyPath(): string {
    const state = process.env.XDG_STATE_HOME ?? join(homedir(), ".local/state");
    const keyFile = "cli-signing-key.json";
    for (const legacyDirectory of ["discord-phoenix", "phoenix-android-patcher"]) {
        const legacyPath = join(state, legacyDirectory, keyFile);
        if (statSync(legacyPath, { throwIfNoEntry: false })) {
            return legacyPath;
        }
    }
    return join(state, "discord-phoenix-patcher", keyFile);
}

async function main() {
    const { values } = parseArgs({
        options: {
            architecture: { type: "string", default: "arm64_v8a" },
            density: { type: "string", default: "xxhdpi" },
            language: { type: "string", default: "en" },
            package: { type: "string", default: defaultPackage },
            input: { type: "string" },
            output: { type: "string" },
            force: { type: "boolean", short: "f", default: false },
            key: { type: "string" },
            help: { type: "boolean", short: "h" }
        }
    });
    if (values.help) {
        console.log(`Usage: node scripts/patchAndroid.ts [options]

--architecture arm64_v8a|armeabi_v7a|x86_64|x86
--density hdpi|xxhdpi
--language en|de
--package ID       Android application ID (default: ${defaultPackage})
--input DIRECTORY  Read base.apk and the selected config.*.apk files locally
--output FILE      Destination APK (defaults to the package name plus .apk)
--force, -f        Overwrite an existing APK
--key FILE         Local signing key (created on first use)`);
        return;
    }
    validatePackage(values.package);
    const output = values.output ?? values.package + ".apk";
    const destination = resolve(output);
    checkOutput(destination, values.force);

    const splits = selectedSplits(values.architecture, values.density, values.language);
    let files: Blob[];
    if (values.input) {
        progress.message("Loading local APKs…");
        const directory = values.input;
        files = await Promise.all(splits.map(split => openAsBlob(join(directory, split + ".apk"))));
    } else {
        progress.message("Looking up the latest Phoenix Android build…");
        const version = await latestAlpha();
        progress.message("Downloading APKs…");
        files = await downloadSplits(splits, split => downloadSplit(version, split), progress.update);
    }
    progress.message("Patching and signing the APK…");
    const key = await signingKey(values.key ?? defaultKeyPath());
    const rpcDex = new Uint8Array(await readFile(new URL("../rpc-cache/classes.dex", import.meta.url)));
    const apk = await buildApk(files, values.package, key, rpcDex, progress.update);
    const writeStatus = "Writing the APK";
    progress.message(writeStatus);
    await writeArchive(apk, destination, values.force, writeStatus, progress.update);
    progress.update({ status: "Android patch complete", completed: 1, total: 1 });
    progress.finish();
    console.log(output);
}

main().catch(error => {
    progress.clear();
    console.error(error.message);
    process.exitCode = 1;
});
