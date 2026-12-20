import rpcDexUrl from "../../../rpc-cache/classes.dex?url";
import { buildApk } from "../../android/build.ts";
import { latestAlpha, selectedSplits } from "../../android/splits.ts";
import type { Progress } from "../../shared/progress.ts";
import sharedKey from "./browser-signing-key.json";

export interface BuildRequest {
    architecture: string;
    density: string;
    language: string;
    packageName: string;
    key?: JsonWebKey;
}

export interface SplitProgress {
    split: string;
    loaded: number;
    total?: number;
    done: boolean;
}

export type BuildMessage =
    | Progress
    | { downloads: SplitProgress[] }
    | { download: SplitProgress }
    | { error: string }
    | { apk: Blob; filename: string };

function notify(message: BuildMessage) {
    self.postMessage(message);
}

const retryDelays = [500, 1000, 2000];
const stallTimeout = 60_000;

async function downloadApk(version: number, split: string): Promise<Blob> {
    const url = `/api/download?${new URLSearchParams({ version: String(version), split })}`;
    const chunks: BlobPart[] = [];
    let loaded = 0;
    let total: number | undefined;

    for (let attempt = 0; ; attempt++) {
        const resume = total !== undefined && loaded > 0 && loaded < total;
        const controller = new AbortController();
        const abortStalledDownload = () =>
            controller.abort(new Error(`No download data received for ${stallTimeout / 1000} seconds.`));
        let timer = setTimeout(abortStalledDownload, stallTimeout);
        let retry = true;

        try {
            const response = await fetch(url, {
                cache: attempt === 0 ? "default" : "no-store",
                headers: resume ? { Range: `bytes=${loaded}-` } : undefined,
                signal: controller.signal
            });
            if (response.status !== 200 && response.status !== 206) {
                retry = response.status === 408 || response.status === 429 || response.status >= 500;
                if (resume && response.status === 416) {
                    total = undefined;
                    retry = true;
                }
                const detail = response.headers.get("Content-Type")?.startsWith("text/plain")
                    ? (await response.text()).trim()
                    : "";
                throw new Error(detail || `The download endpoint returned HTTP ${response.status}.`);
            }
            if (response.status === 206) {
                const contentRange = response.headers.get("Content-Range");
                if (!resume || total === undefined || contentRange !== `bytes ${loaded}-${total - 1}/${total}`) {
                    total = undefined;
                    throw new Error("The server returned an unexpected APK byte range.");
                }
            } else {
                chunks.length = 0;
                loaded = 0;
                total = Number(response.headers.get("X-APK-Size")) || undefined;
                notify({ download: { split, loaded, total, done: false } });
            }
            if (!response.body) {
                throw new Error("The server returned no APK data.");
            }

            let nextProgress = 0;
            for await (const chunk of response.body) {
                clearTimeout(timer);
                timer = setTimeout(abortStalledDownload, stallTimeout);
                chunks.push(chunk);
                loaded += chunk.byteLength;
                const now = performance.now();
                if (now >= nextProgress) {
                    notify({ download: { split, loaded, total, done: false } });
                    nextProgress = now + 100;
                }
            }
            if (!loaded) {
                throw new Error("The server returned an empty APK.");
            }
            if (total !== undefined && loaded !== total) {
                throw new Error(`The download size did not match the expected ${total.toLocaleString()} bytes.`);
            }

            const file = new Blob(chunks);
            notify({ download: { split, loaded, total: loaded, done: true } });
            return file;
        } catch (error) {
            const failure = controller.signal.aborted ? controller.signal.reason : error;
            if (!retry || attempt === retryDelays.length) {
                const detail = failure instanceof Error ? failure.message : "Download failed.";
                const bytes = loaded > 0 ? ` Received ${loaded.toLocaleString()} bytes.` : "";
                throw new Error(`Could not download ${split}.apk for version ${version}. ${detail}${bytes}`, {
                    cause: failure
                });
            }
        } finally {
            clearTimeout(timer);
            controller.abort();
        }

        await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
    }
}

self.onmessage = async ({ data }: MessageEvent<BuildRequest>) => {
    try {
        const { architecture, density, language, packageName, key = sharedKey } = data;
        const version = await latestAlpha();
        const splits = selectedSplits(architecture, density, language);
        notify({ downloads: splits.map(split => ({ split, loaded: 0, done: false })) });
        const files = await Promise.all(splits.map(split => downloadApk(version, split)));
        const rpcDex = fetch(rpcDexUrl)
            .then(response => response.arrayBuffer())
            .then(bytes => new Uint8Array(bytes));
        const apk = await buildApk(files, packageName, key, await rpcDex, notify);
        notify({ apk, filename: `${packageName}-${version}-${architecture}.apk` });
    } catch (error) {
        console.error(error);
        notify({ error: error instanceof Error ? error.message : "Could not build the APK." });
    }
};
