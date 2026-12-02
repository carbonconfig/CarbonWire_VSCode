import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type * as vscode from "vscode";
import type { MetaEntry } from "./collection-index";

const LEGACY_KEY = "metaCache";
/** Goes up when `FileMeta` gains something to read from the files: 2 added the URL. */
const VERSION = 2;

/**
 * The collection index's metadata cache, in a file in the extension's storage folder: with thousands
 * of requests it's too big for workspace state. Reads and writes run in turn, so a load sees the last save.
 */
export class MetaCacheFile {
	private queue: Promise<unknown> = Promise.resolve();

	constructor(private readonly file: string, private readonly workspaceState: vscode.Memento) {}

	load(): Promise<Record<string, MetaEntry> | undefined> {
		return this.enqueue(async () => {
			// Kept in workspace state up to 1.2.0; moved here on first load.
			const legacy = this.workspaceState.get<Record<string, MetaEntry>>(LEGACY_KEY);
			if (legacy !== undefined) await this.workspaceState.update(LEGACY_KEY, undefined);
			try {
				const parsed = JSON.parse(await readFile(this.file, "utf8")) as { version?: unknown; files?: Record<string, MetaEntry> } | null;
				if (parsed?.version === VERSION && parsed.files) return parsed.files;
				if (parsed && typeof parsed === "object") return outdated(parsed as Record<string, MetaEntry>);
			} catch {
				// Missing or unreadable: every file is read again.
			}
			return legacy && outdated(legacy);
		});
	}

	save(cache: Record<string, MetaEntry>): Promise<void> {
		const text = JSON.stringify({ version: VERSION, files: cache });
		return this.enqueue(async () => {
			const tmp = `${this.file}.tmp`;
			await mkdir(dirname(this.file), { recursive: true });
			await writeFile(tmp, text);
			await rename(tmp, this.file);
		}).catch(() => undefined);
	}

	private enqueue<T>(run: () => Promise<T>): Promise<T> {
		const next = this.queue.then(run, run);
		this.queue = next.catch(() => undefined);
		return next;
	}
}

/** Entries of an older version, shown until their files have been read again: a time of 0 matches none. */
function outdated(files: Record<string, MetaEntry>): Record<string, MetaEntry> {
	return Object.fromEntries(Object.entries(files).flatMap(([path, entry]) => (Array.isArray(entry) && entry.length === 4 ? [[path, [0, 0, entry[2], entry[3]] as MetaEntry]] : [])));
}
