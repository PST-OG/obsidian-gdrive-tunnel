import { App, Notice, SuggestModal } from "obsidian";
import { GoogleDriveClient } from "../gdrive-api";
import { DriveFile, isFolder } from "../types";

export class DriveQuickSwitcherModal extends SuggestModal<DriveFile> {
	private client: GoogleDriveClient;
	private onChooseFile: (file: DriveFile) => void | Promise<void>;
	private indexedFiles: DriveFile[];

	constructor(
		app: App,
		client: GoogleDriveClient,
		indexedFiles: DriveFile[],
		onChooseFile: (file: DriveFile) => void | Promise<void>
	) {
		super(app);
		this.client = client;
		this.indexedFiles = indexedFiles.filter((f) => !isFolder(f));
		this.onChooseFile = onChooseFile;
		this.setPlaceholder("Type to search notes in your Google Drive vault...");
	}

	async getSuggestions(query: string): Promise<DriveFile[]> {
		const trimmed = query.trim().toLowerCase();
		if (!trimmed) {
			return this.indexedFiles.slice(0, 30);
		}

		const localMatches = this.indexedFiles.filter((f) =>
			f.name.toLowerCase().includes(trimmed)
		);
		if (localMatches.length > 0) {
			return localMatches.slice(0, 30);
		}

		// Fallback to live Drive API search if not yet expanded in explorer
		try {
			const remote = await this.client.searchFilesByName(query.trim());
			return remote.filter((f) => !isFolder(f)).slice(0, 30);
		} catch (err) {
			new Notice(`Drive search failed: ${err instanceof Error ? err.message : String(err)}`);
			return [];
		}
	}

	renderSuggestion(file: DriveFile, el: HTMLElement): void {
		el.createDiv({ text: file.name, cls: "gdrive-suggest-title" });
		const meta = file.modifiedTime
			? `Modified ${new Date(file.modifiedTime).toLocaleDateString()}`
			: "Google Drive";
		el.createDiv({ text: meta, cls: "gdrive-suggest-meta" });
	}

	onChooseSuggestion(file: DriveFile): void {
		void this.onChooseFile(file);
	}
}
