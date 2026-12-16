import { DataAdapter, DataWriteOptions, ListedFiles, normalizePath, Stat } from "obsidian";
import { GoogleDriveClient } from "../gdrive-api";
import { TwoTierCache } from "../idb-cache";
import { DriveFile, FOLDER_MIME_TYPE, guessMimeType, isFolder } from "../types";

export interface AdapterCallbacks {
	getRootFolderId: () => string;
	getConfigDir: () => string;
	getAutoSaveDelayMs: () => number;
	getSafeConflictCopies: () => boolean;
	onStatusChange: (status: string) => void;
	onPendingCountChange: (count: number) => void;
}

export class GoogleDriveDataAdapter implements DataAdapter {
	private nativeAdapter: DataAdapter;
	private client: GoogleDriveClient;
	private cache: TwoTierCache;
	private callbacks: AdapterCallbacks;

	/** Full path -> DriveFile metadata index (lightweight JSON, zero file contents) */
	private pathIndex = new Map<string, DriveFile>();
	/** fileId -> path reverse index for fast delta sync reconciliation */
	private idToPath = new Map<string, string>();
	/** Debounced upload timers per path */
	private uploadTimers = new Map<string, number>();
	/** Active in-flight downloads to deduplicate concurrent reads */
	private inflightReads = new Map<string, Promise<ArrayBuffer | string>>();
	/** In-memory Blob URLs for attachments served via getResourcePath */
	private blobUrls = new Map<string, string>();

	constructor(
		nativeAdapter: DataAdapter,
		client: GoogleDriveClient,
		cache: TwoTierCache,
		callbacks: AdapterCallbacks
	) {
		this.nativeAdapter = nativeAdapter;
		this.client = client;
		this.cache = cache;
		this.callbacks = callbacks;
	}

	getName(): string {
		return "GoogleDriveDataAdapter";
	}

	private isLocalConfigPath(path: string): boolean {
		const norm = normalizePath(path);
		const configDir = normalizePath(this.callbacks.getConfigDir() || ".obsidian");
		return norm === configDir || norm.startsWith(`${configDir}/`);
	}

	private normalize(path: string): string {
		const norm = normalizePath(path);
		return norm === "/" ? "" : norm;
	}

	// --- Index Management ---

	async hydrateIndexFromCacheOrDrive(): Promise<void> {
		const rootId = this.callbacks.getRootFolderId();
		if (!rootId) return;

		// 1. Instant startup from IndexedDB cached tree metadata
		const cachedTree = await this.cache.loadTreeMeta(rootId);
		if (cachedTree && cachedTree.length > 0) {
			this.setIndexEntries(cachedTree);
		}

		// 2. Refresh metadata tree from Google Drive in background (or foreground if empty)
		if (!cachedTree || cachedTree.length === 0) {
			await this.refreshFullTreeIndex();
		} else {
			void this.refreshFullTreeIndex();
		}
	}

	async refreshFullTreeIndex(): Promise<void> {
		const rootId = this.callbacks.getRootFolderId();
		if (!rootId || !this.client.isAuthenticated()) return;

		this.callbacks.onStatusChange("Indexing Drive...");
		try {
			const freshMap = await this.client.listFolderTreeRecursive(rootId);
			const entries = Array.from(freshMap.entries());
			this.setIndexEntries(entries);
			await this.cache.saveTreeMeta(rootId, entries);
			this.callbacks.onStatusChange("Synced");
		} catch (err) {
			console.error("[GDriveTunnel] Failed to refresh tree index:", err);
			this.callbacks.onStatusChange("Offline / Error");
		}
	}

	private setIndexEntries(entries: Array<[string, DriveFile]>): void {
		this.pathIndex.clear();
		this.idToPath.clear();
		for (const [p, file] of entries) {
			this.pathIndex.set(p, file);
			this.idToPath.set(file.id, p);
		}
	}

	getDriveFile(path: string): DriveFile | undefined {
		return this.pathIndex.get(this.normalize(path));
	}

	getAllEntries(): Array<{ path: string; file: DriveFile }> {
		const out: Array<{ path: string; file: DriveFile }> = [];
		for (const [path, file] of this.pathIndex.entries()) {
			out.push({ path, file });
		}
		return out;
	}

	getPathById(fileId: string): string | undefined {
		return this.idToPath.get(fileId);
	}

	setIndexEntry(path: string, file: DriveFile): void {
		const norm = this.normalize(path);
		const oldPath = this.idToPath.get(file.id);
		if (oldPath && oldPath !== norm) {
			this.pathIndex.delete(oldPath);
		}
		this.pathIndex.set(norm, file);
		this.idToPath.set(file.id, norm);
	}

	removeIndexEntryByPath(path: string): void {
		const norm = this.normalize(path);
		const file = this.pathIndex.get(norm);
		if (file) {
			this.idToPath.delete(file.id);
		}
		this.pathIndex.delete(norm);
	}

	removeIndexEntryById(fileId: string): string | undefined {
		const path = this.idToPath.get(fileId);
		if (path) {
			this.pathIndex.delete(path);
			this.idToPath.delete(fileId);
		}
		return path;
	}

	resolveParentPathFromIds(parentIds?: string[]): string | null {
		if (!parentIds || parentIds.length === 0) return null;
		const rootId = this.callbacks.getRootFolderId();
		for (const pid of parentIds) {
			if (pid === rootId) return "";
			const p = this.idToPath.get(pid);
			if (p !== undefined) return p;
		}
		return null;
	}

	// --- DataAdapter Methods ---

	async exists(normalizedPath: string, sensitive?: boolean): Promise<boolean> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.exists(normalizedPath, sensitive);
		}
		const norm = this.normalize(normalizedPath);
		if (norm === "") return true;
		return this.pathIndex.has(norm);
	}

	async stat(normalizedPath: string): Promise<Stat | null> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.stat(normalizedPath);
		}
		const norm = this.normalize(normalizedPath);
		if (norm === "") {
			return { type: "folder", ctime: 0, mtime: Date.now(), size: 0 };
		}
		const file = this.pathIndex.get(norm);
		if (!file) return null;

		const mtime = file.modifiedTime ? Date.parse(file.modifiedTime) : Date.now();
		return {
			type: isFolder(file) ? "folder" : "file",
			ctime: mtime,
			mtime,
			size: file.size ? Number(file.size) : 0,
		};
	}

	async list(normalizedPath: string): Promise<ListedFiles> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.list(normalizedPath);
		}

		const norm = this.normalize(normalizedPath);
		const prefix = norm ? `${norm}/` : "";
		const files: string[] = [];
		const folders: string[] = [];

		for (const [entryPath, entry] of this.pathIndex.entries()) {
			if (!entryPath.startsWith(prefix)) continue;
			const rest = entryPath.slice(prefix.length);
			// Immediate children only (no nested '/')
			if (!rest || rest.includes("/")) continue;
			if (isFolder(entry)) {
				folders.push(entryPath);
			} else {
				files.push(entryPath);
			}
		}

		// Also include local .obsidian folder at root so Obsidian sees its config dir
		if (norm === "") {
			const configDir = normalizePath(this.callbacks.getConfigDir() || ".obsidian");
			if (!folders.includes(configDir)) {
				folders.push(configDir);
			}
		}

		return { files, folders };
	}

	async read(normalizedPath: string): Promise<string> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.read(normalizedPath);
		}
		const norm = this.normalize(normalizedPath);
		const file = this.pathIndex.get(norm);
		if (!file) {
			throw new Error(`File not found in Google Drive vault: ${norm}`);
		}

		const cached = await this.cache.getContent(file.id, file.modifiedTime);
		if (typeof cached === "string") {
			return cached;
		}
		if (cached instanceof ArrayBuffer) {
			return new TextDecoder().decode(cached);
		}

		const inflightKey = `text:${file.id}`;
		const existing = this.inflightReads.get(inflightKey);
		if (existing) {
			const res = await existing;
			return typeof res === "string" ? res : new TextDecoder().decode(res);
		}

		const promise = this.client.downloadText(file.id, file.mimeType).then(async (text) => {
			await this.cache.setContent(file.id, text, file.modifiedTime);
			return text;
		}).finally(() => {
			this.inflightReads.delete(inflightKey);
		});

		this.inflightReads.set(inflightKey, promise);
		return promise as Promise<string>;
	}

	async readBinary(normalizedPath: string): Promise<ArrayBuffer> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.readBinary(normalizedPath);
		}
		const norm = this.normalize(normalizedPath);
		const file = this.pathIndex.get(norm);
		if (!file) {
			throw new Error(`Binary file not found in Google Drive vault: ${norm}`);
		}

		const cached = await this.cache.getContent(file.id, file.modifiedTime);
		if (cached instanceof ArrayBuffer) {
			this.ensureBlobUrl(norm, cached, file.mimeType);
			return cached;
		}
		if (typeof cached === "string") {
			return new TextEncoder().encode(cached).buffer;
		}

		const inflightKey = `bin:${file.id}`;
		const existing = this.inflightReads.get(inflightKey);
		if (existing) {
			const res = await existing;
			return res instanceof ArrayBuffer ? res : new TextEncoder().encode(res).buffer;
		}

		const promise = this.client.downloadArrayBuffer(file.id).then(async (buf) => {
			await this.cache.setContent(file.id, buf, file.modifiedTime);
			this.ensureBlobUrl(norm, buf, file.mimeType);
			return buf;
		}).finally(() => {
			this.inflightReads.delete(inflightKey);
		});

		this.inflightReads.set(inflightKey, promise);
		return promise as Promise<ArrayBuffer>;
	}

	async write(
		normalizedPath: string,
		data: string,
		_options?: DataWriteOptions
	): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.write(normalizedPath, data, _options);
		}

		const norm = this.normalize(normalizedPath);
		const existing = this.pathIndex.get(norm);
		const nowIso = new Date().toISOString();

		if (existing) {
			await this.cache.setContent(existing.id, data, existing.modifiedTime);
		} else {
			// Optimistically create placeholder entry in pathIndex until upload completes
			const placeholder: DriveFile = {
				id: `pending:${norm}`,
				name: norm.split("/").pop() || norm,
				mimeType: guessMimeType(norm),
				modifiedTime: nowIso,
				size: String(new TextEncoder().encode(data).byteLength),
			};
			this.setIndexEntry(norm, placeholder);
			await this.cache.setContent(placeholder.id, data, nowIso);
		}

		this.scheduleUpload(norm, data, false);
	}

	async writeBinary(
		normalizedPath: string,
		data: ArrayBuffer,
		_options?: DataWriteOptions
	): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.writeBinary(normalizedPath, data, _options);
		}

		const norm = this.normalize(normalizedPath);
		const existing = this.pathIndex.get(norm);
		const nowIso = new Date().toISOString();
		const mimeType = guessMimeType(norm);

		if (existing) {
			await this.cache.setContent(existing.id, data, existing.modifiedTime);
			this.ensureBlobUrl(norm, data, mimeType);
		} else {
			const placeholder: DriveFile = {
				id: `pending:${norm}`,
				name: norm.split("/").pop() || norm,
				mimeType,
				modifiedTime: nowIso,
				size: String(data.byteLength),
			};
			this.setIndexEntry(norm, placeholder);
			await this.cache.setContent(placeholder.id, data, nowIso);
			this.ensureBlobUrl(norm, data, mimeType);
		}

		this.scheduleUpload(norm, data, true);
	}

	async append(
		normalizedPath: string,
		data: string,
		options?: DataWriteOptions
	): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.append(normalizedPath, data, options);
		}
		let current = "";
		if (await this.exists(normalizedPath)) {
			current = await this.read(normalizedPath);
		}
		await this.write(normalizedPath, current + data, options);
	}

	async appendBinary(
		normalizedPath: string,
		data: ArrayBuffer,
		options?: DataWriteOptions
	): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.appendBinary(normalizedPath, data, options);
		}
		let current = new ArrayBuffer(0);
		if (await this.exists(normalizedPath)) {
			current = await this.readBinary(normalizedPath);
		}
		const combined = new Uint8Array(current.byteLength + data.byteLength);
		combined.set(new Uint8Array(current), 0);
		combined.set(new Uint8Array(data), current.byteLength);
		await this.writeBinary(normalizedPath, combined.buffer, options);
	}

	async process(
		normalizedPath: string,
		fn: (data: string) => string,
		options?: DataWriteOptions
	): Promise<string> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.process(normalizedPath, fn, options);
		}
		const current = await this.read(normalizedPath);
		const updated = fn(current);
		if (updated !== current) {
			await this.write(normalizedPath, updated, options);
		}
		return updated;
	}

	getResourcePath(normalizedPath: string): string {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.getResourcePath(normalizedPath);
		}
		const norm = this.normalize(normalizedPath);
		const existingBlob = this.blobUrls.get(norm);
		if (existingBlob) {
			return existingBlob;
		}

		// Kick off async streaming into RAM + Blob URL so it's ready on re-render
		void this.readBinary(norm).catch(() => undefined);
		return "";
	}

	async mkdir(normalizedPath: string): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.mkdir(normalizedPath);
		}
		await this.ensureFolderChain(this.normalize(normalizedPath));
	}

	async trashSystem(normalizedPath: string): Promise<boolean> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.trashSystem(normalizedPath);
		}
		await this.remove(normalizedPath);
		return true;
	}

	async trashLocal(normalizedPath: string): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.trashLocal(normalizedPath);
		}
		await this.remove(normalizedPath);
	}

	async rmdir(normalizedPath: string, _recursive: boolean): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.rmdir(normalizedPath, _recursive);
		}
		await this.remove(normalizedPath);
	}

	async remove(normalizedPath: string): Promise<void> {
		if (this.isLocalConfigPath(normalizedPath)) {
			return this.nativeAdapter.remove(normalizedPath);
		}
		const norm = this.normalize(normalizedPath);
		const file = this.pathIndex.get(norm);
		if (!file) return;

		this.revokeBlobUrl(norm);
		this.removeIndexEntryByPath(norm);
		await this.cache.deleteContent(file.id);

		if (!file.id.startsWith("pending:")) {
			await this.client.trashFile(file.id);
		}
	}

	async rename(normalizedPath: string, normalizedNewPath: string): Promise<void> {
		if (
			this.isLocalConfigPath(normalizedPath) &&
			this.isLocalConfigPath(normalizedNewPath)
		) {
			return this.nativeAdapter.rename(normalizedPath, normalizedNewPath);
		}

		const oldNorm = this.normalize(normalizedPath);
		const newNorm = this.normalize(normalizedNewPath);
		const file = this.pathIndex.get(oldNorm);
		if (!file) {
			throw new Error(`Cannot rename missing Drive file: ${oldNorm}`);
		}

		const newName = newNorm.split("/").pop() || newNorm;
		const newParentPath = newNorm.includes("/")
			? newNorm.slice(0, newNorm.lastIndexOf("/"))
			: "";
		const newParentId = await this.ensureFolderChain(newParentPath);
		const oldParentId = file.parents?.[0];

		const updated = await this.client.moveAndRenameFile(
			file.id,
			newName,
			newParentId,
			oldParentId
		);

		this.removeIndexEntryByPath(oldNorm);
		this.setIndexEntry(newNorm, updated);

		// If folder renamed, update child paths in index
		if (isFolder(file)) {
			const oldPrefix = `${oldNorm}/`;
			const newPrefix = `${newNorm}/`;
			const toUpdate: Array<[string, DriveFile]> = [];
			for (const [p, entry] of this.pathIndex.entries()) {
				if (p.startsWith(oldPrefix)) {
					toUpdate.push([newPrefix + p.slice(oldPrefix.length), entry]);
					this.pathIndex.delete(p);
				}
			}
			for (const [np, entry] of toUpdate) {
				this.setIndexEntry(np, entry);
			}
		}
	}

	async copy(normalizedPath: string, normalizedNewPath: string): Promise<void> {
		if (
			this.isLocalConfigPath(normalizedPath) &&
			this.isLocalConfigPath(normalizedNewPath)
		) {
			return this.nativeAdapter.copy(normalizedPath, normalizedNewPath);
		}
		const buf = await this.readBinary(normalizedPath);
		await this.writeBinary(normalizedNewPath, buf);
	}

	// --- Debounced Uploads, Conflict Protection & Offline Queue ---

	private scheduleUpload(path: string, data: ArrayBuffer | string, isBinary: boolean): void {
		const existingTimer = this.uploadTimers.get(path);
		if (existingTimer !== undefined) {
			window.clearTimeout(existingTimer);
		}

		const delay = Math.max(250, this.callbacks.getAutoSaveDelayMs());
		const timer = window.setTimeout(() => {
			this.uploadTimers.delete(path);
			void this.performUpload(path, data, isBinary);
		}, delay);

		this.uploadTimers.set(path, timer);
	}

	private async performUpload(
		path: string,
		data: ArrayBuffer | string,
		isBinary: boolean
	): Promise<void> {
		this.callbacks.onStatusChange("Syncing...");
		const existing = this.pathIndex.get(path);
		const mimeType = guessMimeType(path);

		try {
			let updatedFile: DriveFile;

			if (existing && !existing.id.startsWith("pending:")) {
				// Safe Conflict Protection: check if remote changed since we cached it
				if (this.callbacks.getSafeConflictCopies() && existing.modifiedTime) {
					const remoteMeta = await this.client.getFileMetadata(existing.id);
					if (
						remoteMeta.modifiedTime &&
						remoteMeta.modifiedTime !== existing.modifiedTime
					) {
						const parentId =
							remoteMeta.parents?.[0] ?? this.callbacks.getRootFolderId();
						const stamp = new Date()
							.toISOString()
							.replace(/[:.]/g, "-")
							.slice(0, 16);
						const conflictName = existing.name.includes(".")
							? existing.name.replace(/(\.[^.]+)$/, ` (conflict ${stamp})$1`)
							: `${existing.name} (conflict ${stamp})`;

						if (isBinary) {
							await this.client.createBinaryFile(
								conflictName,
								parentId,
								data as ArrayBuffer,
								mimeType
							);
						} else {
							await this.client.createTextFile(
								conflictName,
								parentId,
								data as string,
								mimeType
							);
						}
						// Refresh remote version into cache
						this.setIndexEntry(path, remoteMeta);
						await this.cache.removeQueuedWrite(path);
						this.callbacks.onStatusChange("Conflict copy saved");
						return;
					}
				}

				updatedFile = isBinary
					? await this.client.updateBinaryFile(existing.id, data as ArrayBuffer, mimeType)
					: await this.client.updateTextFile(existing.id, data as string, mimeType);
			} else {
				const parentPath = path.includes("/")
					? path.slice(0, path.lastIndexOf("/"))
					: "";
				const parentId = await this.ensureFolderChain(parentPath);
				const fileName = path.split("/").pop() || path;

				updatedFile = isBinary
					? await this.client.createBinaryFile(fileName, parentId, data as ArrayBuffer, mimeType)
					: await this.client.createTextFile(fileName, parentId, data as string, mimeType);

				if (existing?.id.startsWith("pending:")) {
					await this.cache.deleteContent(existing.id);
				}
			}

			this.setIndexEntry(path, updatedFile);
			await this.cache.setContent(updatedFile.id, data, updatedFile.modifiedTime);
			await this.cache.removeQueuedWrite(path);
			await this.updatePendingCount();
			this.callbacks.onStatusChange("Synced");
		} catch (err) {
			console.warn("[GDriveTunnel] Upload failed, queueing for offline retry:", err);
			await this.cache.enqueueWrite({
				path,
				fileId: existing?.id,
				data,
				isBinary,
				queuedAt: Date.now(),
			});
			await this.updatePendingCount();
			this.callbacks.onStatusChange("Offline (queued)");
		}
	}

	async flushOfflineQueue(): Promise<void> {
		const queued = await this.cache.getQueuedWrites();
		this.callbacks.onPendingCountChange(queued.length);
		if (queued.length === 0) return;

		for (const item of queued) {
			await this.performUpload(item.path, item.data, item.isBinary);
		}
	}

	private async updatePendingCount(): Promise<void> {
		const queued = await this.cache.getQueuedWrites();
		this.callbacks.onPendingCountChange(queued.length);
	}

	private async ensureFolderChain(folderPath: string): Promise<string> {
		const rootId = this.callbacks.getRootFolderId();
		if (!folderPath) return rootId;

		const existing = this.pathIndex.get(folderPath);
		if (existing && isFolder(existing)) {
			return existing.id;
		}

		const parts = folderPath.split("/").filter(Boolean);
		let currentPath = "";
		let parentId = rootId;

		for (const part of parts) {
			currentPath = currentPath ? `${currentPath}/${part}` : part;
			const node = this.pathIndex.get(currentPath);
			if (node && isFolder(node)) {
				parentId = node.id;
			} else {
				const created = await this.client.createFolder(part, parentId);
				this.setIndexEntry(currentPath, created);
				parentId = created.id;
			}
		}

		return parentId;
	}

	private ensureBlobUrl(path: string, data: ArrayBuffer, mimeType?: string): string {
		this.revokeBlobUrl(path);
		const blob = new Blob([data], { type: mimeType || guessMimeType(path) });
		const url = URL.createObjectURL(blob);
		this.blobUrls.set(path, url);
		return url;
	}

	private revokeBlobUrl(path: string): void {
		const existing = this.blobUrls.get(path);
		if (existing) {
			URL.revokeObjectURL(existing);
			this.blobUrls.delete(path);
		}
	}

	dispose(): void {
		for (const timer of this.uploadTimers.values()) {
			window.clearTimeout(timer);
		}
		this.uploadTimers.clear();
		for (const url of this.blobUrls.values()) {
			URL.revokeObjectURL(url);
		}
		this.blobUrls.clear();
	}
}
