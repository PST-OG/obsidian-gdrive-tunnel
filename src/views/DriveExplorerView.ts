import { ItemView, Menu, Notice, setIcon, WorkspaceLeaf } from "obsidian";
import type GDriveTunnelPlugin from "../main";
import { FolderPickerModal } from "../modals/FolderPickerModal";
import { PromptModal } from "../modals/PromptModal";
import { DRIVE_EXPLORER_VIEW_TYPE, DriveFile, isFolder, isMarkdownFile } from "../types";

export class DriveExplorerView extends ItemView {
	private plugin: GDriveTunnelPlugin;
	private expandedFolders = new Set<string>();
	private folderChildren = new Map<string, DriveFile[]>();
	private loadingFolders = new Set<string>();
	private filterQuery = "";

	private treeContainerEl!: HTMLElement;
	private statusFooterEl!: HTMLElement;
	private filterInputEl!: HTMLInputElement;

	constructor(leaf: WorkspaceLeaf, plugin: GDriveTunnelPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return DRIVE_EXPLORER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return "Google Drive Vault";
	}

	getIcon(): string {
		return "cloud";
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("gdrive-explorer-view");

		// Top header bar
		const header = this.contentEl.createDiv({ cls: "gdrive-explorer-header" });
		const titleEl = header.createDiv({ cls: "gdrive-explorer-title" });
		const iconEl = titleEl.createSpan({ cls: "gdrive-explorer-title-icon" });
		setIcon(iconEl, "cloud");
		titleEl.createSpan({
			text: this.plugin.settings.rootFolderName || "Drive Tunnel",
		});

		const actions = header.createDiv({ cls: "gdrive-explorer-actions" });

		const newNoteBtn = actions.createEl("button", {
			cls: "clickable-icon",
			attr: { "aria-label": "New note in Drive root" },
		});
		setIcon(newNoteBtn, "file-plus");
		newNoteBtn.addEventListener("click", () => {
			const rootId = this.plugin.settings.rootFolderId;
			if (!rootId) {
				new Notice("Select a Drive vault folder first.");
				return;
			}
			this.promptCreateNote(rootId);
		});

		const newFolderBtn = actions.createEl("button", {
			cls: "clickable-icon",
			attr: { "aria-label": "New folder in Drive root" },
		});
		setIcon(newFolderBtn, "folder-plus");
		newFolderBtn.addEventListener("click", () => {
			const rootId = this.plugin.settings.rootFolderId;
			if (!rootId) {
				new Notice("Select a Drive vault folder first.");
				return;
			}
			this.promptCreateFolder(rootId);
		});

		const refreshBtn = actions.createEl("button", {
			cls: "clickable-icon",
			attr: { "aria-label": "Refresh Drive tree" },
		});
		setIcon(refreshBtn, "refresh-cw");
		refreshBtn.addEventListener("click", () => void this.refreshAll());

		// Filter input
		const filterWrap = this.contentEl.createDiv({ cls: "gdrive-filter-wrap" });
		this.filterInputEl = filterWrap.createEl("input", {
			type: "text",
			placeholder: "Filter loaded files...",
			cls: "gdrive-filter-input",
		});
		this.filterInputEl.addEventListener("input", () => {
			this.filterQuery = this.filterInputEl.value.trim().toLowerCase();
			this.renderTree();
		});

		// Scrollable tree container
		this.treeContainerEl = this.contentEl.createDiv({ cls: "gdrive-tree-container" });

		// Footer showing 0 disk usage
		this.statusFooterEl = this.contentEl.createDiv({ cls: "gdrive-explorer-footer" });

		await this.refreshAll();
	}

	getAllLoadedFiles(): DriveFile[] {
		const all: DriveFile[] = [];
		for (const items of this.folderChildren.values()) {
			all.push(...items);
		}
		return all;
	}

	async refreshAll(): Promise<void> {
		this.folderChildren.clear();
		if (!this.plugin.client.isAuthenticated() || !this.plugin.settings.rootFolderId) {
			this.renderTree();
			this.updateFooter();
			return;
		}

		const rootId = this.plugin.settings.rootFolderId;
		this.expandedFolders.add(rootId);
		await this.loadFolderChildren(rootId);
		this.renderTree();
		this.updateFooter();
	}

	private async loadFolderChildren(folderId: string): Promise<void> {
		if (this.loadingFolders.has(folderId)) return;
		this.loadingFolders.add(folderId);
		this.renderTree();

		try {
			const files = await this.plugin.client.listFolder(folderId, false);
			const filtered = this.plugin.settings.hideDotFiles
				? files.filter((f) => !f.name.startsWith("."))
				: files;
			this.folderChildren.set(folderId, filtered);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Failed to load Drive folder: ${msg}`);
		} finally {
			this.loadingFolders.delete(folderId);
			this.renderTree();
			this.updateFooter();
		}
	}

	private renderTree(): void {
		this.treeContainerEl.empty();

		if (!this.plugin.client.isAuthenticated()) {
			const empty = this.treeContainerEl.createDiv({ cls: "gdrive-empty-state" });
			empty.createEl("p", {
				text: "Connect your Google Drive account in settings to stream your vault.",
			});
			const btn = empty.createEl("button", {
				text: "Open Settings",
				cls: "mod-cta",
			});
			btn.addEventListener("click", () => {
				(this.app as unknown as { setting: { open: () => void; openTabById: (id: string) => void } }).setting.open();
				(this.app as unknown as { setting: { openTabById: (id: string) => void } }).setting.openTabById(
					this.plugin.manifest.id
				);
			});
			return;
		}

		const rootId = this.plugin.settings.rootFolderId;
		if (!rootId) {
			const empty = this.treeContainerEl.createDiv({ cls: "gdrive-empty-state" });
			empty.createEl("p", {
				text: "Choose which Google Drive folder contains your Obsidian vault.",
			});
			const btn = empty.createEl("button", {
				text: "Pick Vault Folder",
				cls: "mod-cta",
			});
			btn.addEventListener("click", () => {
				new FolderPickerModal(this.app, this.plugin.client, async (folder) => {
					this.plugin.settings.rootFolderId = folder.id;
					this.plugin.settings.rootFolderName = folder.name;
					await this.plugin.saveSettings();
					await this.refreshAll();
				}).open();
			});
			return;
		}

		if (this.loadingFolders.has(rootId) && !this.folderChildren.has(rootId)) {
			this.treeContainerEl.createDiv({
				text: "Connecting to Google Drive...",
				cls: "gdrive-tree-status",
			});
			return;
		}

		const rootChildren = this.folderChildren.get(rootId) ?? [];
		if (rootChildren.length === 0) {
			this.treeContainerEl.createDiv({
				text: "This Drive folder is empty.",
				cls: "gdrive-tree-status",
			});
			return;
		}

		this.renderFolderItems(rootChildren, this.treeContainerEl, 0);
	}

	private renderFolderItems(items: DriveFile[], parentEl: HTMLElement, depth: number): void {
		for (const item of items) {
			const folder = isFolder(item);

			if (this.filterQuery && !folder && !item.name.toLowerCase().includes(this.filterQuery)) {
				continue;
			}

			const row = parentEl.createDiv({ cls: "gdrive-tree-item" });
			row.style.paddingLeft = `${8 + depth * 16}px`;

			if (folder) {
				const isExpanded = this.expandedFolders.has(item.id);
				const chevron = row.createSpan({ cls: "gdrive-tree-chevron" });
				setIcon(chevron, isExpanded ? "chevron-down" : "chevron-right");

				const icon = row.createSpan({ cls: "gdrive-tree-icon" });
				setIcon(icon, isExpanded ? "folder-open" : "folder");

				row.createSpan({ text: item.name, cls: "gdrive-tree-label" });

				row.addEventListener("click", () => {
					if (this.expandedFolders.has(item.id)) {
						this.expandedFolders.delete(item.id);
						this.renderTree();
					} else {
						this.expandedFolders.add(item.id);
						if (!this.folderChildren.has(item.id)) {
							void this.loadFolderChildren(item.id);
						} else {
							this.renderTree();
						}
					}
				});

				row.addEventListener("contextmenu", (evt) => {
					this.showContextMenu(evt, item);
				});

				if (isExpanded) {
					if (this.loadingFolders.has(item.id)) {
						const loading = parentEl.createDiv({
							text: "Loading...",
							cls: "gdrive-tree-status",
						});
						loading.style.paddingLeft = `${24 + depth * 16}px`;
					} else {
						const children = this.folderChildren.get(item.id) ?? [];
						this.renderFolderItems(children, parentEl, depth + 1);
					}
				}
			} else {
				const spacer = row.createSpan({ cls: "gdrive-tree-chevron-spacer" });
				spacer.setText("");

				const icon = row.createSpan({ cls: "gdrive-tree-icon" });
				setIcon(icon, isMarkdownFile(item) ? "file-text" : "file");

				row.createSpan({ text: item.name, cls: "gdrive-tree-label" });

				const sizeLabel = this.formatBytes(item.size);
				const dateLabel = item.modifiedTime
					? new Date(item.modifiedTime).toLocaleDateString(undefined, {
							month: "short",
							day: "numeric",
					  })
					: "";
				const metaParts = [sizeLabel, dateLabel].filter(Boolean);
				if (metaParts.length > 0) {
					row.createSpan({
						text: metaParts.join(" · "),
						cls: "gdrive-tree-meta",
					});
				}

				const fullDate = item.modifiedTime
					? new Date(item.modifiedTime).toLocaleString()
					: "Unknown";
				row.setAttribute(
					"title",
					`${item.name}\nID: ${item.id}\nSize: ${sizeLabel || "—"}\nModified: ${fullDate}`
				);

				row.addEventListener("click", () => {
					void this.plugin.openDriveFile(item);
				});

				row.addEventListener("contextmenu", (evt) => {
					this.showContextMenu(evt, item);
				});
			}
		}
	}

	private showContextMenu(evt: MouseEvent, item: DriveFile): void {
		const menu = new Menu();

		if (isFolder(item)) {
			menu.addItem((mi) =>
				mi
					.setTitle("New Note Here")
					.setIcon("file-plus")
					.onClick(() => this.promptCreateNote(item.id))
			);
			menu.addItem((mi) =>
				mi
					.setTitle("New Subfolder")
					.setIcon("folder-plus")
					.onClick(() => this.promptCreateFolder(item.id))
			);
			menu.addItem((mi) =>
				mi
					.setTitle("Refresh Folder")
					.setIcon("refresh-cw")
					.onClick(() => {
						this.expandedFolders.add(item.id);
						void this.loadFolderChildren(item.id);
					})
			);
		} else {
			menu.addItem((mi) =>
				mi
					.setTitle("Open in Drive Tab")
					.setIcon("cloud")
					.onClick(() => void this.plugin.openDriveFile(item))
			);
		}

		menu.addSeparator();

		menu.addItem((mi) =>
			mi
				.setTitle("Rename")
				.setIcon("pencil")
				.onClick(() => {
					new PromptModal(this.app, {
						title: `Rename "${item.name}"`,
						initialValue: item.name,
						submitLabel: "Rename",
						onSubmit: async (newName) => {
							try {
								await this.plugin.client.renameFile(item.id, newName);
								new Notice(`Renamed to "${newName}"`);
								const parentId = item.parents?.[0] ?? this.plugin.settings.rootFolderId;
								await this.loadFolderChildren(parentId);
							} catch (err) {
								new Notice(`Rename failed: ${err instanceof Error ? err.message : String(err)}`);
							}
						},
					}).open();
				})
		);

		menu.addItem((mi) =>
			mi
				.setTitle("Move to Drive Trash")
				.setIcon("trash")
				.onClick(async () => {
					try {
						await this.plugin.client.trashFile(item.id);
						this.plugin.memoryCache.delete(item.id);
						new Notice(`Moved "${item.name}" to Google Drive trash.`);
						const parentId = item.parents?.[0] ?? this.plugin.settings.rootFolderId;
						await this.loadFolderChildren(parentId);
					} catch (err) {
						new Notice(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
					}
				})
		);

		menu.showAtMouseEvent(evt);
	}

	private promptCreateNote(parentFolderId: string): void {
		new PromptModal(this.app, {
			title: "New Note in Google Drive",
			placeholder: "My Note.md",
			submitLabel: "Create",
			onSubmit: async (rawName) => {
				const name = rawName.endsWith(".md") ? rawName : `${rawName}.md`;
				try {
					const created = await this.plugin.client.createTextFile(
						name,
						parentFolderId,
						`# ${name.replace(/\.md$/i, "")}\n\n`
					);
					this.expandedFolders.add(parentFolderId);
					await this.loadFolderChildren(parentFolderId);
					await this.plugin.openDriveFile(created);
				} catch (err) {
					new Notice(`Failed to create note: ${err instanceof Error ? err.message : String(err)}`);
				}
			},
		}).open();
	}

	private promptCreateFolder(parentFolderId: string): void {
		new PromptModal(this.app, {
			title: "New Folder in Google Drive",
			placeholder: "Folder Name",
			submitLabel: "Create",
			onSubmit: async (name) => {
				try {
					await this.plugin.client.createFolder(name, parentFolderId);
					this.expandedFolders.add(parentFolderId);
					await this.loadFolderChildren(parentFolderId);
				} catch (err) {
					new Notice(`Failed to create folder: ${err instanceof Error ? err.message : String(err)}`);
				}
			},
		}).open();
	}

	updateFooter(): void {
		if (!this.statusFooterEl) return;
		const stats = this.plugin.memoryCache.getStats();
		this.statusFooterEl.setText(
			`0 MB on disk · ${stats.usedMb}/${stats.maxMb} MB in RAM (${stats.itemCount} cached)`
		);
	}

	private formatBytes(sizeStr?: string): string {
		if (!sizeStr) return "";
		const bytes = Number(sizeStr);
		if (!Number.isFinite(bytes) || bytes <= 0) return "";
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
		return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
	}
}
