import { App, TFile } from "obsidian";
import { GoogleDriveDataAdapter } from "../adapter/GoogleDriveDataAdapter";
import { GoogleDriveClient } from "../gdrive-api";
import { TwoTierCache } from "../idb-cache";

export interface DeltaSyncCallbacks {
	getLastChangeToken: () => string;
	setLastChangeToken: (token: string) => Promise<void>;
	getPollIntervalSec: () => number;
	onStatusChange: (status: string) => void;
}

export class DeltaSyncManager {
	private app: App;
	private client: GoogleDriveClient;
	private adapter: GoogleDriveDataAdapter;
	private cache: TwoTierCache;
	private callbacks: DeltaSyncCallbacks;
	private pollTimer: number | null = null;
	private isPolling = false;

	constructor(
		app: App,
		client: GoogleDriveClient,
		adapter: GoogleDriveDataAdapter,
		cache: TwoTierCache,
		callbacks: DeltaSyncCallbacks
	) {
		this.app = app;
		this.client = client;
		this.adapter = adapter;
		this.cache = cache;
		this.callbacks = callbacks;
	}

	start(): void {
		this.stop();
		const intervalSec = this.callbacks.getPollIntervalSec();
		if (intervalSec <= 0) return;

		this.pollTimer = window.setInterval(() => {
			void this.pollOnce();
		}, intervalSec * 1000);
	}

	stop(): void {
		if (this.pollTimer !== null) {
			window.clearInterval(this.pollTimer);
			this.pollTimer = null;
		}
	}

	async pollOnce(): Promise<void> {
		if (this.isPolling || !this.client.isAuthenticated()) return;
		this.isPolling = true;

		try {
			// 1. Flush any offline queued writes first
			await this.adapter.flushOfflineQueue();

			// 2. Ensure we have a startPageToken
			let token = this.callbacks.getLastChangeToken();
			if (!token) {
				token = await this.client.getStartPageToken();
				await this.callbacks.setLastChangeToken(token);
				return;
			}

			// 3. Fetch incremental changes from Google Drive
			const { changes, newStartPageToken } = await this.client.listChanges(token);
			if (changes.length > 0) {
				this.callbacks.onStatusChange("Syncing changes...");
				for (const change of changes) {
					const existingPath = this.adapter.getPathById(change.fileId);

					if (change.removed || change.file?.trashed) {
						if (existingPath) {
							this.adapter.removeIndexEntryById(change.fileId);
							await this.cache.deleteContent(change.fileId);
							const af = this.app.vault.getAbstractFileByPath(existingPath);
							if (af) {
								this.app.vault.trigger("delete", af);
							}
						}
						continue;
					}

					const file = change.file;
					if (!file) continue;

					const parentPath = this.adapter.resolveParentPathFromIds(file.parents);
					if (parentPath === null) {
						// File is outside our mounted Drive vault folder
						if (existingPath) {
							this.adapter.removeIndexEntryById(file.id);
							await this.cache.deleteContent(file.id);
						}
						continue;
					}

					const newPath = parentPath ? `${parentPath}/${file.name}` : file.name;
					this.adapter.setIndexEntry(newPath, file);
					await this.cache.deleteContent(file.id);

					if (existingPath && existingPath !== newPath) {
						const af = this.app.vault.getAbstractFileByPath(existingPath);
						if (af) {
							this.app.vault.trigger("rename", af, existingPath);
						}
					} else if (existingPath) {
						const af = this.app.vault.getAbstractFileByPath(newPath);
						if (af instanceof TFile) {
							this.app.vault.trigger("modify", af);
						}
					} else {
						// New remote file — trigger vault refresh
						const af = this.app.vault.getAbstractFileByPath(newPath);
						if (af) {
							this.app.vault.trigger("create", af);
						}
					}
				}
			}

			if (newStartPageToken && newStartPageToken !== token) {
				await this.callbacks.setLastChangeToken(newStartPageToken);
			}

			this.callbacks.onStatusChange("Synced");
		} catch (err) {
			console.warn("[GDriveTunnel] Delta poll failed:", err);
			this.callbacks.onStatusChange("Offline / Retry");
		} finally {
			this.isPolling = false;
		}
	}
}
