import { App, Modal, Notice, setIcon } from "obsidian";
import { GoogleDriveClient } from "../gdrive-api";
import { DriveFile } from "../types";

interface BreadcrumbItem {
	id: string;
	name: string;
}

export class FolderPickerModal extends Modal {
	private client: GoogleDriveClient;
	private onSelect: (folder: { id: string; name: string }) => void | Promise<void>;
	private source: "my-drive" | "shared" = "my-drive";
	private breadcrumbs: BreadcrumbItem[] = [{ id: "root", name: "My Drive" }];
	private listEl!: HTMLElement;
	private breadcrumbEl!: HTMLElement;
	private selectBtn!: HTMLButtonElement;
	private myDriveTabBtn!: HTMLButtonElement;
	private sharedTabBtn!: HTMLButtonElement;

	constructor(
		app: App,
		client: GoogleDriveClient,
		onSelect: (folder: { id: string; name: string }) => void | Promise<void>
	) {
		super(app);
		this.client = client;
		this.onSelect = onSelect;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("gdrive-folder-picker-modal");

		contentEl.createEl("h3", { text: "Select Existing Google Drive Vault" });
		contentEl.createEl("p", {
			text: "Navigate to your existing Obsidian vault folder in My Drive or Shared with me, then click Select Current Folder.",
			cls: "setting-item-description",
		});

		const tabBar = contentEl.createDiv({ cls: "gdrive-picker-tabs" });
		this.myDriveTabBtn = tabBar.createEl("button", {
			text: "My Drive",
			cls: "gdrive-btn mod-cta",
		});
		this.sharedTabBtn = tabBar.createEl("button", {
			text: "Shared with me",
			cls: "gdrive-btn",
		});

		this.myDriveTabBtn.addEventListener("click", () => {
			this.source = "my-drive";
			this.breadcrumbs = [{ id: "root", name: "My Drive" }];
			this.updateTabs();
			void this.loadCurrentFolder();
		});

		this.sharedTabBtn.addEventListener("click", () => {
			this.source = "shared";
			this.breadcrumbs = [{ id: "__shared__", name: "Shared with me" }];
			this.updateTabs();
			void this.loadCurrentFolder();
		});

		this.breadcrumbEl = contentEl.createDiv({ cls: "gdrive-picker-breadcrumbs" });
		this.listEl = contentEl.createDiv({ cls: "gdrive-picker-list" });

		const footer = contentEl.createDiv({ cls: "gdrive-picker-footer" });
		const cancelBtn = footer.createEl("button", { text: "Cancel" });
		cancelBtn.addEventListener("click", () => this.close());

		this.selectBtn = footer.createEl("button", {
			text: "Select Current Folder",
			cls: "mod-cta",
		});
		this.selectBtn.addEventListener("click", async () => {
			const current = this.breadcrumbs[this.breadcrumbs.length - 1];
			if (current.id === "__shared__") {
				new Notice("Open a specific shared folder first.");
				return;
			}
			this.close();
			await this.onSelect(current);
		});

		this.updateTabs();
		void this.loadCurrentFolder();
	}

	private updateTabs(): void {
		this.myDriveTabBtn.toggleClass("mod-cta", this.source === "my-drive");
		this.sharedTabBtn.toggleClass("mod-cta", this.source === "shared");
	}

	private renderBreadcrumbs(): void {
		this.breadcrumbEl.empty();
		this.breadcrumbs.forEach((crumb, idx) => {
			if (idx > 0) {
				this.breadcrumbEl.createSpan({ text: " / ", cls: "gdrive-picker-sep" });
			}
			const link = this.breadcrumbEl.createEl("a", {
				text: crumb.name,
				cls: "gdrive-picker-crumb",
			});
			link.addEventListener("click", () => {
				this.breadcrumbs = this.breadcrumbs.slice(0, idx + 1);
				void this.loadCurrentFolder();
			});
		});
	}

	private async loadCurrentFolder(): Promise<void> {
		this.renderBreadcrumbs();
		this.listEl.empty();
		this.listEl.createDiv({ text: "Loading folders...", cls: "gdrive-picker-status" });

		const current = this.breadcrumbs[this.breadcrumbs.length - 1];
		this.selectBtn.disabled = current.id === "__shared__";

		try {
			const folders: DriveFile[] =
				current.id === "__shared__"
					? await this.client.listSharedFolders()
					: await this.client.listFolder(current.id, true);
			this.listEl.empty();

			if (folders.length === 0) {
				this.listEl.createDiv({
					text:
						current.id === "__shared__"
							? "No shared folders found."
							: "No subfolders here.",
					cls: "gdrive-picker-status",
				});
				return;
			}

			for (const folder of folders) {
				const row = this.listEl.createDiv({ cls: "gdrive-picker-row" });
				const iconSpan = row.createSpan({ cls: "gdrive-picker-icon" });
				setIcon(iconSpan, "folder");
				row.createSpan({ text: folder.name, cls: "gdrive-picker-name" });
				row.addEventListener("click", () => {
					this.breadcrumbs.push({ id: folder.id, name: folder.name });
					void this.loadCurrentFolder();
				});
			}
		} catch (err) {
			this.listEl.empty();
			const msg = err instanceof Error ? err.message : String(err);
			this.listEl.createDiv({ text: `Error: ${msg}`, cls: "gdrive-picker-error" });
			new Notice(`Failed to list Drive folders: ${msg}`);
		}
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
