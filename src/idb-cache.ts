import { DriveFile } from "./types";

export interface CachedContentRecord {
	fileId: string;
	data: ArrayBuffer | string;
	byteSize: number;
	modifiedTime?: string;
	lastAccessed: number;
}

export interface PendingWriteRecord {
	path: string;
	fileId?: string;
	data: ArrayBuffer | string;
	isBinary: boolean;
	queuedAt: number;
}

const DB_NAME_PREFIX = "obsidian-gdrive-tunnel-";
const DB_VERSION = 1;
const STORE_CONTENT = "file_content";
const STORE_TREE = "tree_meta";
const STORE_QUEUE = "pending_writes";

/**
 * Bounded two-tier (RAM + IndexedDB) LRU cache.
 * Enforces a hard MB cap on IndexedDB so local storage never bloats,
 * while supporting pinned files/folders and an offline write queue.
 */
export class TwoTierCache {
	private dbName: string;
	private db: IDBDatabase | null = null;

	// Tier 1: RAM LRU
	private ram = new Map<string, { data: ArrayBuffer | string; byteSize: number; modifiedTime?: string }>();
	private ramBytes = 0;
	private ramMaxBytes: number;

	// Tier 2: IndexedDB bounded LRU
	private diskMaxBytes: number;
	private diskUsedBytes = 0;
	private pinnedIds = new Set<string>();

	constructor(vaultId: string, ramMaxMb: number, diskMaxMb: number, pinnedIds: string[] = []) {
		this.dbName = `${DB_NAME_PREFIX}${vaultId}`;
		this.ramMaxBytes = Math.max(0, ramMaxMb) * 1024 * 1024;
		this.diskMaxBytes = Math.max(0, diskMaxMb) * 1024 * 1024;
		this.pinnedIds = new Set(pinnedIds);
	}

	async init(): Promise<void> {
		if (this.db) return;
		this.db = await new Promise<IDBDatabase>((resolve, reject) => {
			const req = indexedDB.open(this.dbName, DB_VERSION);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE_CONTENT)) {
					const store = db.createObjectStore(STORE_CONTENT, { keyPath: "fileId" });
					store.createIndex("lastAccessed", "lastAccessed", { unique: false });
				}
				if (!db.objectStoreNames.contains(STORE_TREE)) {
					db.createObjectStore(STORE_TREE, { keyPath: "key" });
				}
				if (!db.objectStoreNames.contains(STORE_QUEUE)) {
					db.createObjectStore(STORE_QUEUE, { keyPath: "path" });
				}
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => reject(req.error ?? new Error("Failed to open IndexedDB"));
		});

		await this.recalculateDiskUsage();
		await this.evictDiskIfNeeded();
	}

	setLimits(ramMaxMb: number, diskMaxMb: number): void {
		this.ramMaxBytes = Math.max(0, ramMaxMb) * 1024 * 1024;
		this.diskMaxBytes = Math.max(0, diskMaxMb) * 1024 * 1024;
		this.evictRamIfNeeded();
		void this.evictDiskIfNeeded();
	}

	setPinnedIds(ids: string[]): void {
		this.pinnedIds = new Set(ids);
	}

	// --- Tree Metadata Persistence ---

	async saveTreeMeta(rootFolderId: string, entries: Array<[string, DriveFile]>): Promise<void> {
		if (!this.db) return;
		await this.txPut(STORE_TREE, {
			key: `tree:${rootFolderId}`,
			entries,
			updatedAt: Date.now(),
		});
	}

	async loadTreeMeta(rootFolderId: string): Promise<Array<[string, DriveFile]> | null> {
		if (!this.db) return null;
		const rec = await this.txGet<{ key: string; entries: Array<[string, DriveFile]> }>(
			STORE_TREE,
			`tree:${rootFolderId}`
		);
		return rec?.entries ?? null;
	}

	// --- File Content Cache (RAM + Bounded IndexedDB) ---

	async getContent(fileId: string, modifiedTime?: string): Promise<ArrayBuffer | string | null> {
		// 1. Check RAM
		if (this.ramMaxBytes > 0) {
			const ramEntry = this.ram.get(fileId);
			if (ramEntry) {
				if (modifiedTime && ramEntry.modifiedTime && ramEntry.modifiedTime !== modifiedTime) {
					this.deleteFromRam(fileId);
				} else {
					// Refresh LRU
					this.ram.delete(fileId);
					this.ram.set(fileId, ramEntry);
					return ramEntry.data;
				}
			}
		}

		// 2. Check IndexedDB
		if (this.diskMaxBytes > 0 && this.db) {
			const diskEntry = await this.txGet<CachedContentRecord>(STORE_CONTENT, fileId);
			if (diskEntry) {
				if (modifiedTime && diskEntry.modifiedTime && diskEntry.modifiedTime !== modifiedTime) {
					await this.deleteContent(fileId);
					return null;
				}
				// Touch lastAccessed
				diskEntry.lastAccessed = Date.now();
				void this.txPut(STORE_CONTENT, diskEntry);
				// Promote to RAM
				this.putInRam(fileId, diskEntry.data, diskEntry.byteSize, diskEntry.modifiedTime);
				return diskEntry.data;
			}
		}

		return null;
	}

	async setContent(fileId: string, data: ArrayBuffer | string, modifiedTime?: string): Promise<void> {
		const byteSize =
			typeof data === "string"
				? new TextEncoder().encode(data).byteLength
				: data.byteLength;

		this.putInRam(fileId, data, byteSize, modifiedTime);

		if (this.diskMaxBytes > 0 && this.db) {
			const isPinned = this.pinnedIds.has(fileId);
			// Skip caching single unpinned files larger than the entire disk cap
			if (!isPinned && byteSize > this.diskMaxBytes) {
				return;
			}

			const existing = await this.txGet<CachedContentRecord>(STORE_CONTENT, fileId);
			if (existing) {
				this.diskUsedBytes = Math.max(0, this.diskUsedBytes - existing.byteSize);
			}

			const record: CachedContentRecord = {
				fileId,
				data,
				byteSize,
				modifiedTime,
				lastAccessed: Date.now(),
			};
			await this.txPut(STORE_CONTENT, record);
			this.diskUsedBytes += byteSize;
			await this.evictDiskIfNeeded();
		}
	}

	async deleteContent(fileId: string): Promise<void> {
		this.deleteFromRam(fileId);
		if (this.db) {
			const existing = await this.txGet<CachedContentRecord>(STORE_CONTENT, fileId);
			if (existing) {
				this.diskUsedBytes = Math.max(0, this.diskUsedBytes - existing.byteSize);
				await this.txDelete(STORE_CONTENT, fileId);
			}
		}
	}

	async clearAllContent(): Promise<void> {
		this.ram.clear();
		this.ramBytes = 0;
		this.diskUsedBytes = 0;
		if (this.db) {
			await this.txClear(STORE_CONTENT);
		}
	}

	// --- Offline Write Queue ---

	async enqueueWrite(record: PendingWriteRecord): Promise<void> {
		if (!this.db) return;
		await this.txPut(STORE_QUEUE, record);
	}

	async removeQueuedWrite(path: string): Promise<void> {
		if (!this.db) return;
		await this.txDelete(STORE_QUEUE, path);
	}

	async getQueuedWrites(): Promise<PendingWriteRecord[]> {
		if (!this.db) return [];
		return this.txGetAll<PendingWriteRecord>(STORE_QUEUE);
	}

	// --- Stats ---

	getStats(): {
		ramUsedMb: number;
		ramMaxMb: number;
		diskUsedMb: number;
		diskMaxMb: number;
		ramCount: number;
	} {
		return {
			ramUsedMb: Number((this.ramBytes / (1024 * 1024)).toFixed(2)),
			ramMaxMb: Number((this.ramMaxBytes / (1024 * 1024)).toFixed(2)),
			diskUsedMb: Number((this.diskUsedBytes / (1024 * 1024)).toFixed(2)),
			diskMaxMb: Number((this.diskMaxBytes / (1024 * 1024)).toFixed(2)),
			ramCount: this.ram.size,
		};
	}

	close(): void {
		this.ram.clear();
		this.ramBytes = 0;
		if (this.db) {
			this.db.close();
			this.db = null;
		}
	}

	// --- Internal Helpers ---

	private putInRam(fileId: string, data: ArrayBuffer | string, byteSize: number, modifiedTime?: string): void {
		if (this.ramMaxBytes === 0 || byteSize > this.ramMaxBytes) return;
		if (this.ram.has(fileId)) {
			this.deleteFromRam(fileId);
		}
		this.ram.set(fileId, { data, byteSize, modifiedTime });
		this.ramBytes += byteSize;
		this.evictRamIfNeeded();
	}

	private deleteFromRam(fileId: string): void {
		const existing = this.ram.get(fileId);
		if (existing) {
			this.ramBytes -= existing.byteSize;
			this.ram.delete(fileId);
		}
	}

	private evictRamIfNeeded(): void {
		while (this.ramBytes > this.ramMaxBytes && this.ram.size > 0) {
			const oldestKey = this.ram.keys().next().value;
			if (oldestKey === undefined) break;
			this.deleteFromRam(oldestKey);
		}
	}

	private async recalculateDiskUsage(): Promise<void> {
		if (!this.db) return;
		const all = await this.txGetAll<CachedContentRecord>(STORE_CONTENT);
		this.diskUsedBytes = all.reduce((sum, item) => sum + (item.byteSize || 0), 0);
	}

	private async evictDiskIfNeeded(): Promise<void> {
		if (!this.db) return;
		if (this.diskMaxBytes === 0) {
			await this.txClear(STORE_CONTENT);
			this.diskUsedBytes = 0;
			return;
		}
		if (this.diskUsedBytes <= this.diskMaxBytes) return;

		const all = await this.txGetAll<CachedContentRecord>(STORE_CONTENT);
		// Sort oldest-accessed first, skipping pinned files
		all.sort((a, b) => a.lastAccessed - b.lastAccessed);
		for (const item of all) {
			if (this.diskUsedBytes <= this.diskMaxBytes) break;
			if (this.pinnedIds.has(item.fileId)) continue;
			await this.txDelete(STORE_CONTENT, item.fileId);
			this.diskUsedBytes = Math.max(0, this.diskUsedBytes - item.byteSize);
		}
	}

	private txGet<T>(storeName: string, key: IDBValidKey): Promise<T | undefined> {
		return new Promise((resolve, reject) => {
			if (!this.db) return resolve(undefined);
			const tx = this.db.transaction(storeName, "readonly");
			const req = tx.objectStore(storeName).get(key);
			req.onsuccess = () => resolve(req.result as T | undefined);
			req.onerror = () => reject(req.error);
		});
	}

	private txGetAll<T>(storeName: string): Promise<T[]> {
		return new Promise((resolve, reject) => {
			if (!this.db) return resolve([]);
			const tx = this.db.transaction(storeName, "readonly");
			const req = tx.objectStore(storeName).getAll();
			req.onsuccess = () => resolve((req.result as T[]) ?? []);
			req.onerror = () => reject(req.error);
		});
	}

	private txPut(storeName: string, value: unknown): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.db) return resolve();
			const tx = this.db.transaction(storeName, "readwrite");
			tx.objectStore(storeName).put(value);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}

	private txDelete(storeName: string, key: IDBValidKey): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.db) return resolve();
			const tx = this.db.transaction(storeName, "readwrite");
			tx.objectStore(storeName).delete(key);
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}

	private txClear(storeName: string): Promise<void> {
		return new Promise((resolve, reject) => {
			if (!this.db) return resolve();
			const tx = this.db.transaction(storeName, "readwrite");
			tx.objectStore(storeName).clear();
			tx.oncomplete = () => resolve();
			tx.onerror = () => reject(tx.error);
		});
	}
}
