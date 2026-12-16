/**
 * Shared model-archive installer (Supertonic, Piper, Kokoro): `.part` -> archive -> temp extract -> rename into
 * place -> `.download-complete` sentinel (rpiv-voice convention), so an interrupted download never looks installed.
 * Progress is reported per phase. With `sha256` the archive is verified before extraction; a corrupt download is
 * deleted and fetched once more from scratch. An interrupted download keeps its `.part` and resumes (HTTP Range).
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const SENTINEL_FILE = ".download-complete";
export { SHERPA_TTS_RELEASE } from "./model-manifest.ts";

export interface TtsDownloadProgress {
	phase: "downloading" | "extracting" | "verifying";
	bytesReceived?: number;
	totalBytes?: number;
	percent?: number;
}

export interface DownloadDeps {
	fetch?: typeof fetch;
	/** Extracts `archive` (.tar.bz2) into `dest`. */
	extract?: (archive: string, dest: string) => Promise<void>;
	url?: string;
	/** Overrides the spec's pinned hash (tests); null = do not verify. */
	sha256?: string | null;
}

/** What to install: one `.tar.bz2` whose top-level folder starts with `innerPrefix` and passes `at`. */
export interface ArchiveSpec<P> {
	/** Installed-folder name under baseDir, also the archive file name (without `.tar.bz2`). */
	name: string;
	url: string;
	/** Expected sha256 (hex) of the archive; absent = not verified. */
	sha256?: string;
	/** Human name for messages ("Supertonic", "Piper fr"). */
	label: string;
	innerPrefix: string;
	/** Complete model in exactly this folder (undefined = missing/incomplete). */
	at(dir: string): P | undefined;
	/** An existing install under `baseDir` (default: `at(baseDir)` or `at(baseDir/<name>)`). */
	find?(baseDir: string): P | undefined;
}

export const nonEmpty = (p: string): boolean => {
	try {
		return statSync(p).size > 0;
	} catch {
		return false;
	}
};

export const tarExtract = (archive: string, dest: string): Promise<void> =>
	new Promise((resolve, reject) => {
		const p = spawn("tar", ["-xjf", archive, "-C", dest], { stdio: ["ignore", "ignore", "pipe"] });
		let err = "";
		p.stderr.on("data", (b: Buffer) => (err += b.toString()));
		p.on("error", (e) => reject(new Error(`tar failed to start: ${e.message}`)));
		p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}: ${err.trim().slice(0, 200)}`))));
	});

export function findInstalled<P>(spec: ArchiveSpec<P>, baseDir: string): P | undefined {
	return spec.find ? spec.find(baseDir) : (spec.at(baseDir) ?? spec.at(join(baseDir, spec.name)));
}

/** Downloads + installs `spec` into `baseDir/<spec.name>/`. Returns the model; reuses an existing install. */
export async function ensureArchiveInstalled<P>(
	spec: ArchiveSpec<P>,
	baseDir: string,
	onProgress: (p: TtsDownloadProgress) => void,
	signal?: AbortSignal,
	deps: DownloadDeps = {},
): Promise<P> {
	const existing = findInstalled(spec, baseDir);
	if (existing) return existing;
	const doFetch = deps.fetch ?? fetch;
	const extract = deps.extract ?? tarExtract;
	mkdirSync(baseDir, { recursive: true });
	const archive = join(baseDir, `${spec.name}.tar.bz2`);
	const part = `${archive}.part`;
	const tmp = join(baseDir, `.extract-${process.pid}`);
	const sha256Of = (file: string): Promise<string> =>
		new Promise((resolve, reject) => {
			const h = createHash("sha256");
			createReadStream(file).on("data", (c) => h.update(c)).on("error", reject).on("end", () => resolve(h.digest("hex")));
		});
	/** Fetches into `.part` (resuming a leftover one) and moves the result to `archive`. */
	const fetchArchive = async (fresh: boolean): Promise<void> => {
		if (fresh) rmSync(part, { force: true });
		const have = nonEmpty(part) ? statSync(part).size : 0;
		const res = await doFetch(deps.url ?? spec.url, { signal, redirect: "follow", headers: have > 0 ? { Range: `bytes=${have}-` } : undefined });
		let offset = have;
		if (res.status === 416) {
			// the leftover is unusable (or already complete): start over
			rmSync(part, { force: true });
			return fetchArchive(true);
		}
		if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
		if (res.status !== 206) offset = 0; // server ignored Range: it sends the whole file
		const length = Number(res.headers.get("content-length")) || undefined;
		const total = length === undefined ? undefined : length + offset;
		let received = offset;
		let lastEmit = 0;
		const body = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
		body.on("data", (c: Buffer) => {
			received += c.length;
			const now = Date.now();
			if (now - lastEmit >= 250) {
				lastEmit = now;
				onProgress({ phase: "downloading", bytesReceived: received, totalBytes: total, percent: total ? Math.floor((received / total) * 100) : undefined });
			}
		});
		await pipeline(body, createWriteStream(part, { flags: offset > 0 ? "a" : "w" }), { signal });
		onProgress({ phase: "downloading", bytesReceived: received, totalBytes: total, percent: total ? 100 : undefined });
		renameSync(part, archive);
	};
	const expected = deps.sha256 === undefined ? spec.sha256 : (deps.sha256 ?? undefined);
	let ok = false;
	try {
		await fetchArchive(false);
		if (expected) {
			onProgress({ phase: "verifying" });
			if ((await sha256Of(archive)) !== expected) {
				rmSync(archive, { force: true });
				await fetchArchive(true); // corrupt (or a bad resume): one clean re-fetch
				if ((await sha256Of(archive)) !== expected) throw new Error(`${spec.label} archive failed its sha256 check twice (corrupted or replaced upstream); nothing was installed`);
			}
		}
		onProgress({ phase: "extracting" });
		mkdirSync(tmp, { recursive: true });
		await extract(archive, tmp);
		onProgress({ phase: "verifying" });
		const inner = readdirSync(tmp).find((n) => n.startsWith(spec.innerPrefix)) ?? "";
		if (!inner || !spec.at(join(tmp, inner))) throw new Error(`the archive did not contain the expected ${spec.label} model files`);
		const finalDir = join(baseDir, spec.name);
		rmSync(finalDir, { recursive: true, force: true });
		renameSync(join(tmp, inner), finalDir);
		writeFileSync(join(finalDir, SENTINEL_FILE), `${new Date().toISOString()}\n`);
		const done = spec.at(finalDir);
		if (!done || !existsSync(join(finalDir, SENTINEL_FILE))) throw new Error("installed files failed verification");
		ok = true;
		return done;
	} finally {
		// an interrupted/failed fetch keeps its `.part` so the next run resumes it
		for (const p of ok ? [part, archive, tmp] : [archive, tmp]) rmSync(p, { recursive: true, force: true });
	}
}
