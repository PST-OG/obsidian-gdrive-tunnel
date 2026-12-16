import { DataAdapter, Notice, Plugin, TFile, WorkspaceLeaf } from "obsidian";
import { GoogleDriveDataAdapter } from "./adapter/GoogleDriveDataAdapter";
import { MemoryCache } from "./cache";
import { GoogleDriveClient } from "./gdrive-api";
import { TwoTierCache } from "./idb-cache";
import { DriveQuickSwitcherModal } from "./modals/DriveQuickSwitcherModal";
import { GDriveTunnelSettingTab } from "./settings";
import { DeltaSyncManager } from "./sync/DeltaSyncManager";
import {
	DEFAULT_SETTINGS,
	DRIVE_EXPLORER_VIEW_TYPE,
	DRIVE_NOTE_VIEW_TYPE,
	DriveFile,
	GDriveTunnelSettings,
	isFolder,
} from "./types";
import { DriveExplorerView } from "./views/DriveExplorerView";
import { DriveNoteView } from "./views/DriveNoteView";

export default class GDriveTunnelPlugin extends Plugin {
	settings!: GDriveTunnelSettings;
	client!: GoogleDriveClient;
	memoryCache!: MemoryCache;
	twoTierCache!: TwoTierCache;

	private nativeAdapter: DataAdapter | null = null;
	private driveAdapter: GoogleDriveDataAdapter | null = null;
	private deltaSync: DeltaSyncManager | null = null;
	private statusBarEl: HTMLElement | null = null;
	private syncStatusText = "Idle";
	private pendingUploadsCount = 0;

	async onload(): Promise<void> {
		await this.loadSettings();

		this.memoryCache = new MemoryCache(this.settings.memoryCacheMaxMb);
		const vaultKey = (this.app as unknown as { appId?: string }).appId || "default";
		this.twoTierCache = new TwoTierCache(
			vaultKey,
			this.settings.memoryCacheMaxMb,
			this.settings.diskCacheMaxMb,
			this.settings.pinnedIds
		);
		await this.twoTierCache.init();

		this.client = new GoogleDriveClient({
			getTokens: () => this.settings.tokens,
			onTokensUpdated: async (tokens) => {
				this.settings.tokens = tokens;
				await this.saveSettings();
			},
			getClientCredentials: () => ({
				clientId: this.settings.clientId,
				clientSecret: this.settings.clientSecret,
			}),
		});

		this.registerView(
			DRIVE_EXPLORER_VIEW_TYPE,
			(leaf) => new DriveExplorerView(leaf, this)
		);
		this.registerView(
			DRIVE_NOTE_VIEW_TYPE,
			(leaf) => new DriveNoteView(leaf, this)
		);

		// Status bar indicator
		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.addClass("gdrive-status-bar");
		this.statusBarEl.setAttribute("aria-label", "Click to sync with Google Drive");
		this.statusBarEl.addEventListener("click", () => {
			if (!this.client.isAuthenticated()) {
				(this.app as unknown as { setting: { open: () => void; openTabById: (id: string) => void } }).setting.open();
				(this.app as unknown as { setting: { openTabById: (id: string) => void } }).setting.openTabById(
					this.manifest.id
				);
				return;
			}
			void this.syncNow();
		});
		this.updateStatusBar();

		this.addRibbonIcon("cloud", "Open Google Drive Vault", () => {
			void this.activateExplorerView();
		});

		this.addCommand({
			id: "sync-now-gdrive",
			name: "Sync Now with Google Drive",
			callback: () => void this.syncNow(),
		});

		this.addCommand({
			id: "remount-gdrive-virtual-vault",
			name: "Mount / Remount Google Drive Virtual Vault",
			callback: () => void this.applyMountMode(),
		});

		this.addCommand({
			id: "open-gdrive-explorer",
			name: "Open Google Drive Vault Explorer",
			callback: () => void this.activateExplorerView(),
		});

		this.addCommand({
			id: "quick-open-gdrive-note",
			name: "Quick Open Note from Google Drive",
			callback: () => this.openQuickSwitcher(),
		});

		this.addCommand({
			id: "refresh-gdrive-explorer",
			name: "Refresh Google Drive Vault Tree",
			callback: () => void this.refreshExplorer(),
		});

		this.addCommand({
			id: "clear-gdrive-cache",
			name: "Clear Drive Cache (RAM + Local IndexedDB)",
			callback: async () => {
				this.memoryCache.clear();
				await this.twoTierCache.clearAllContent();
				this.updateExplorerFooter();
				this.updateStatusBar();
				new Notice("Cleared Google Drive RAM and local IndexedDB cache.");
			},
		});

		// Add context menu actions in Obsidian's native File Explorer when in Virtual Vault mode
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu, file) => {
				if (!this.driveAdapter || !(file instanceof TFile)) return;
				const driveFile = this.driveAdapter.getDriveFile(file.path);
				if (!driveFile) return;

				const isPinned = this.settings.pinnedIds.includes(driveFile.id);
				menu.addItem((item) =>
					item
						.setTitle(isPinned ? "Unpin from Offline Drive Cache" : "Pin Offline in Drive Cache")
						.setIcon("pin")
						.onClick(async () => {
							if (isPinned) {
								this.settings.pinnedIds = this.settings.pinnedIds.filter(
									(id) => id !== driveFile.id
								);
								new Notice(`Unpinned "${file.name}".`);
							} else {
								this.settings.pinnedIds.push(driveFile.id);
								// Ensure it's cached right away
								await this.driveAdapter?.readBinary(file.path);
								new Notice(`Pinned "${file.name}" for offline access.`);
							}
							this.twoTierCache.setPinnedIds(this.settings.pinnedIds);
							await this.saveSettings();
						})
				);
			})
		);

		this.addSettingTab(new GDriveTunnelSettingTab(this.app, this));

		// Mount virtual vault once workspace layout is ready
		this.app.workspace.onLayoutReady(() => {
			void this.applyMountMode();
		});
	}

	onunload(): void {
		this.unmountVirtualVault();
		this.memoryCache.clear();
		this.twoTierCache.close();
	}

	async applyMountMode(): Promise<void> {
		if (
			this.settings.mountMode === "virtual-vault" &&
			this.client.isAuthenticated() &&
			this.settings.rootFolderId
		) {
			await this.mountVirtualVault();
		} else {
			this.unmountVirtualVault();
		}
		this.updateStatusBar();
	}

	private async mountVirtualVault(): Promise<void> {
		if (!this.nativeAdapter) {
			this.nativeAdapter = this.app.vault.adapter;
		}

		if (this.driveAdapter) {
			await this.driveAdapter.hydrateIndexFromCacheOrDrive();
			await this.reconcileVaultWithDriveAdapter();
			this.deltaSync?.start();
			this.updateStatusBar();
			return;
		}

		this.driveAdapter = new GoogleDriveDataAdapter(
			this.nativeAdapter,
			this.client,
			this.twoTierCache,
			{
				getRootFolderId: () => this.settings.rootFolderId,
				getConfigDir: () => this.app.vault.configDir,
				getAutoSaveDelayMs: () => this.settings.autoSaveDelayMs,
				getSafeConflictCopies: () => this.settings.safeConflictCopies,
				onStatusChange: (status) => {
					this.syncStatusText = status;
					this.updateStatusBar();
				},
				onPendingCountChange: (count) => {
					this.pendingUploadsCount = count;
					this.updateStatusBar();
				},
			}
		);

		(this.app.vault as unknown as { adapter: DataAdapter }).adapter = this.driveAdapter;
		await this.driveAdapter.hydrateIndexFromCacheOrDrive();
		await this.reconcileVaultWithDriveAdapter();

		this.deltaSync = new DeltaSyncManager(
			this.app,
			this.client,
			this.driveAdapter,
			this.twoTierCache,
			{
				getLastChangeToken: () => this.settings.lastChangeToken,
				setLastChangeToken: async (token) => {
					this.settings.lastChangeToken = token;
					await this.saveSettings();
				},
				getPollIntervalSec: () => this.settings.deltaPollIntervalSec,
				onStatusChange: (status) => {
					this.syncStatusText = status;
					this.updateStatusBar();
				},
			}
		);
		this.deltaSync.start();

		const count = this.driveAdapter.getAllEntries().length;
		this.syncStatusText = "Mounted";
		this.updateStatusBar();
		new Notice(
			`Mounted Google Drive vault: ${this.settings.rootFolderName || "Drive"} (${count} items)`
		);
	}

	/**
	 * Notifies Obsidian's internal Vault fileMap about all folders & files
	 * in GoogleDriveDataAdapter so they appear in the native File Explorer immediately.
	 */
	async reconcileVaultWithDriveAdapter(): Promise<void> {
		if (!this.driveAdapter) return;
		const vaultInternal = this.app.vault as unknown as {
			onChange?: (type: string, path: string) => Promise<void> | void;
			reconcileFile?: (oldPath: string, newPath: string) => Promise<void> | void;
		};

		const entries = this.driveAdapter.getAllEntries();
		const folders = entries
			.filter((e) => isFolder(e.file))
			.sort((a, b) => a.path.split("/").length - b.path.split("/").length);
		const files = entries.filter((e) => !isFolder(e.file));

		for (const { path } of [...folders, ...files]) {
			if (this.app.vault.getAbstractFileByPath(path)) continue;
			try {
				if (typeof vaultInternal.onChange === "function") {
					await vaultInternal.onChange("raw", path);
				} else if (typeof vaultInternal.reconcileFile === "function") {
					await vaultInternal.reconcileFile(path, path);
				}
			} catch {
				// Ignore individual path reconciliation errors
			}
		}
	}

	private unmountVirtualVault(): void {
		this.deltaSync?.stop();
		this.deltaSync = null;

		if (this.nativeAdapter) {
			(this.app.vault as unknown as { adapter: DataAdapter }).adapter = this.nativeAdapter;
		}
		this.driveAdapter?.dispose();
		this.driveAdapter = null;
		this.syncStatusText = this.settings.mountMode === "sidebar-tunnel" ? "Tunnel Mode" : "Not Mounted";
		this.updateStatusBar();
	}

	async syncNow(): Promise<void> {
		if (!this.client.isAuthenticated()) {
			new Notice("Sign in to Google Drive in settings first.");
			return;
		}
		if (this.driveAdapter) {
			await this.driveAdapter.flushOfflineQueue();
			await this.deltaSync?.pollOnce();
			await this.driveAdapter.refreshFullTreeIndex();
			await this.reconcileVaultWithDriveAdapter();
			new Notice("Google Drive sync complete.");
		} else {
			await this.refreshExplorer();
			new Notice("Google Drive explorer refreshed.");
		}
		this.updateStatusBar();
	}

	updateStatusBar(): void {
		if (!this.statusBarEl) return;
		if (!this.client.isAuthenticated()) {
			this.statusBarEl.setText("☁️ Drive: Not signed in");
			return;
		}
		const stats = this.twoTierCache.getStats();
		const pending =
			this.pendingUploadsCount > 0 ? ` · ${this.pendingUploadsCount} queued` : "";
		this.statusBarEl.setText(
			`☁️ Drive: ${this.syncStatusText}${pending} · ${stats.diskUsedMb}/${stats.diskMaxMb} MB`
		);
	}

	async loadSettings(): Promise<void> {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings(): Promise<void> {
		await this.saveData(this.settings);
	}

	async activateExplorerView(): Promise<void> {
		const { workspace } = this.app;
		let leaf: WorkspaceLeaf | null = null;
		const leaves = workspace.getLeavesOfType(DRIVE_EXPLORER_VIEW_TYPE);

		if (leaves.length > 0) {
			leaf = leaves[0];
		} else {
			leaf = workspace.getLeftLeaf(false);
			if (leaf) {
				await leaf.setViewState({
					type: DRIVE_EXPLORER_VIEW_TYPE,
					active: true,
				});
			}
		}

		if (leaf) {
			workspace.revealLeaf(leaf);
		}
	}

	async openDriveFile(file: DriveFile, targetLeaf?: WorkspaceLeaf): Promise<void> {
		const leaf = targetLeaf ?? this.app.workspace.getLeaf("tab");
		await leaf.setViewState({
			type: DRIVE_NOTE_VIEW_TYPE,
			active: true,
			state: {
				fileId: file.id,
				fileName: file.name,
				mimeType: file.mimeType,
			},
		});
		this.app.workspace.revealLeaf(leaf);
		this.updateExplorerFooter();
	}

	async openWikilink(linkText: string, sourceLeaf?: WorkspaceLeaf): Promise<void> {
		const cleanTarget = linkText.split("|")[0].split("#")[0].trim();
		if (!cleanTarget) return;

		const loadedFiles = this.getExplorerLoadedFiles();
		const targetLower = cleanTarget.toLowerCase();
		const match = loadedFiles.find((f) => {
			if (isFolder(f)) return false;
			const nameLower = f.name.toLowerCase();
			return nameLower === targetLower || nameLower === `${targetLower}.md`;
		});

		if (match) {
			await this.openDriveFile(match, sourceLeaf);
			return;
		}

		try {
			const remote = await this.client.searchFilesByName(cleanTarget);
			const remoteMatch = remote.find((f) => {
				if (isFolder(f)) return false;
				const nameLower = f.name.toLowerCase();
				return nameLower === targetLower || nameLower === `${targetLower}.md`;
			});

			if (remoteMatch) {
				await this.openDriveFile(remoteMatch, sourceLeaf);
			} else {
				new Notice(`Could not find "${cleanTarget}" in Google Drive.`);
			}
		} catch (err) {
			new Notice(`Wikilink lookup failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	openQuickSwitcher(): void {
		if (!this.client.isAuthenticated()) {
			new Notice("Sign in to Google Drive in settings first.");
			return;
		}
		const loaded = this.getExplorerLoadedFiles();
		new DriveQuickSwitcherModal(this.app, this.client, loaded, (file) =>
			this.openDriveFile(file)
		).open();
	}

	private getExplorerLoadedFiles(): DriveFile[] {
		const leaves = this.app.workspace.getLeavesOfType(DRIVE_EXPLORER_VIEW_TYPE);
		if (leaves.length === 0) return [];
		const view = leaves[0].view;
		if (view instanceof DriveExplorerView) {
			return view.getAllLoadedFiles();
		}
		return [];
	}

	async refreshExplorer(): Promise<void> {
		const leaves = this.app.workspace.getLeavesOfType(DRIVE_EXPLORER_VIEW_TYPE);
		for (const leaf of leaves) {
			if (leaf.view instanceof DriveExplorerView) {
				await leaf.view.refreshAll();
			}
		}
	}

	updateExplorerFooter(): void {
		const leaves = this.app.workspace.getLeavesOfType(DRIVE_EXPLORER_VIEW_TYPE);
		for (const leaf of leaves) {
			if (leaf.view instanceof DriveExplorerView) {
				leaf.view.updateFooter();
			}
		}
	}
}
