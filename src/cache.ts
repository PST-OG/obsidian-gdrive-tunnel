/**
 * Pure in-memory LRU cache for streamed Google Drive file contents.
 * Uses zero local disk storage.
 */
interface CacheEntry {
	data: ArrayBuffer | string;
	byteSize: number;
	modifiedTime?: string;
}

export class MemoryCache {
	private cache = new Map<string, CacheEntry>();
	private currentBytes = 0;
	private maxBytes: number;

	constructor(maxMb: number) {
		this.maxBytes = Math.max(0, maxMb) * 1024 * 1024;
	}

	setMaxMb(maxMb: number): void {
		this.maxBytes = Math.max(0, maxMb) * 1024 * 1024;
		this.evictIfNeeded();
	}

	get(fileId: string, modifiedTime?: string): ArrayBuffer | string | null {
		if (this.maxBytes === 0) return null;
		const entry = this.cache.get(fileId);
		if (!entry) return null;

		// Invalidate if remote modifiedTime changed
		if (modifiedTime && entry.modifiedTime && entry.modifiedTime !== modifiedTime) {
			this.delete(fileId);
			return null;
		}

		// Refresh LRU order
		this.cache.delete(fileId);
		this.cache.set(fileId, entry);
		return entry.data;
	}

	set(fileId: string, data: ArrayBuffer | string, modifiedTime?: string): void {
		if (this.maxBytes === 0) return;

		const byteSize =
			typeof data === "string"
				? new TextEncoder().encode(data).byteLength
				: data.byteLength;

		// Don't cache single items larger than the entire cache budget
		if (byteSize > this.maxBytes) return;

		if (this.cache.has(fileId)) {
			this.delete(fileId);
		}

		this.cache.set(fileId, { data, byteSize, modifiedTime });
		this.currentBytes += byteSize;
		this.evictIfNeeded();
	}

	delete(fileId: string): void {
		const existing = this.cache.get(fileId);
		if (existing) {
			this.currentBytes -= existing.byteSize;
			this.cache.delete(fileId);
		}
	}

	clear(): void {
		this.cache.clear();
		this.currentBytes = 0;
	}

	getStats(): { itemCount: number; usedMb: number; maxMb: number } {
		return {
			itemCount: this.cache.size,
			usedMb: Number((this.currentBytes / (1024 * 1024)).toFixed(2)),
			maxMb: Number((this.maxBytes / (1024 * 1024)).toFixed(2)),
		};
	}

	private evictIfNeeded(): void {
		while (this.currentBytes > this.maxBytes && this.cache.size > 0) {
			const oldestKey = this.cache.keys().next().value;
			if (oldestKey === undefined) break;
			this.delete(oldestKey);
		}
	}
}
