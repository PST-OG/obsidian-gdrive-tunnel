import { ItemView, MarkdownRenderer, Notice, setIcon, ViewStateResult, WorkspaceLeaf } from "obsidian";
import type GDriveTunnelPlugin from "../main";
import {
	DRIVE_NOTE_VIEW_TYPE,
	DriveFile,
	GOOGLE_DOC_MIME_TYPE,
	isImageFile,
	isMarkdownFile,
	isPdfFile,
	isTextFile,
} from "../types";

export interface DriveNoteViewState {
	[key: string]: unknown;
	fileId?: string;
	fileName?: string;
	mimeType?: string;
}

export class DriveNoteView extends ItemView {
	private plugin: GDriveTunnelPlugin;
	private file: DriveFile | null = null;
	private mode: "read" | "edit" = "read";
	private content = "";
	private savedContent = "";
	private isDirty = false;
	private isSaving = false;
	private isLoading = false;
	private autoSaveTimer: number | null = null;
	private activeObjectUrl: string | null = null;

	private headerTitleEl!: HTMLElement;
	private statusBadgeEl!: HTMLElement;
	private modeToggleBtn!: HTMLButtonElement;
	private saveBtn!: HTMLButtonElement;
	private bodyEl!: HTMLElement;
	private editorEl: HTMLTextAreaElement | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: GDriveTunnelPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return DRIVE_NOTE_VIEW_TYPE;
	}

	getDisplayText(): string {
		if (!this.file) return "Drive Note";
		return this.isDirty ? `● ${this.file.name}` : this.file.name;
	}

	getIcon(): string {
		return "cloud";
	}

	async onOpen(): Promise<void> {
		this.contentEl.empty();
		this.contentEl.addClass("gdrive-note-view");

		const toolbar = this.contentEl.createDiv({ cls: "gdrive-note-toolbar" });
		const titleWrap = toolbar.createDiv({ cls: "gdrive-note-title-wrap" });
		const cloudIcon = titleWrap.createSpan({ cls: "gdrive-note-cloud-icon" });
		setIcon(cloudIcon, "cloud");
		this.headerTitleEl = titleWrap.createSpan({
			text: "No file loaded",
			cls: "gdrive-note-title",
		});
		this.statusBadgeEl = titleWrap.createSpan({
			text: "0 KB on disk",
			cls: "gdrive-note-badge",
		});

		const actions = toolbar.createDiv({ cls: "gdrive-note-actions" });

		this.modeToggleBtn = actions.createEl("button", {
			text: "Edit",
			cls: "gdrive-btn",
		});
		this.modeToggleBtn.addEventListener("click", () => {
			if (!this.file) return;
			this.mode = this.mode === "read" ? "edit" : "read";
			this.renderBody();
		});

		this.saveBtn = actions.createEl("button", {
			text: "Save",
			cls: "gdrive-btn mod-cta",
		});
		this.saveBtn.style.display = "none";
		this.saveBtn.addEventListener("click", () => void this.saveToDrive());

		const refreshBtn = actions.createEl("button", {
			cls: "gdrive-btn gdrive-icon-btn",
			attr: { "aria-label": "Reload from Google Drive" },
		});
		setIcon(refreshBtn, "refresh-cw");
		refreshBtn.addEventListener("click", () => {
			if (this.file) {
				void this.loadFile(this.file, true);
			}
		});

		this.bodyEl = this.contentEl.createDiv({ cls: "gdrive-note-body" });

		// Support Ctrl/Cmd+S inside this view
		this.registerDomEvent(this.contentEl, "keydown", (evt: KeyboardEvent) => {
			if ((evt.ctrlKey || evt.metaKey) && evt.key.toLowerCase() === "s") {
				if (this.file && this.mode === "edit") {
					evt.preventDefault();
					void this.saveToDrive();
				}
			}
		});
	}

	async setState(state: DriveNoteViewState, result: ViewStateResult): Promise<void> {
		await super.setState(state, result);
		if (state?.fileId && this.plugin.client.isAuthenticated()) {
			try {
				const meta = await this.plugin.client.getFileMetadata(state.fileId);
				await this.loadFile(meta);
			} catch {
				if (state.fileName && state.mimeType) {
					await this.loadFile({
						id: state.fileId,
						name: state.fileName,
						mimeType: state.mimeType,
					});
				}
			}
		}
	}

	getState(): DriveNoteViewState {
		return {
			fileId: this.file?.id,
			fileName: this.file?.name,
			mimeType: this.file?.mimeType,
		};
	}

	async loadFile(file: DriveFile, forceRefresh = false): Promise<void> {
		this.clearAutoSaveTimer();
		this.revokeObjectUrl();

		this.file = file;
		this.isDirty = false;
		this.isLoading = true;
		this.mode = "read";
		this.updateToolbar();
		(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();

		this.bodyEl.empty();
		this.bodyEl.createDiv({
			text: `Streaming "${file.name}" from Google Drive...`,
			cls: "gdrive-note-loading",
		});

		try {
			if (isImageFile(file) || isPdfFile(file)) {
				let buf = !forceRefresh
					? (this.plugin.memoryCache.get(file.id, file.modifiedTime) as ArrayBuffer | null)
					: null;
				if (!buf) {
					buf = await this.plugin.client.downloadArrayBuffer(file.id);
					this.plugin.memoryCache.set(file.id, buf, file.modifiedTime);
				}
				const blob = new Blob([buf], {
					type: isPdfFile(file) ? "application/pdf" : file.mimeType || "image/png",
				});
				this.activeObjectUrl = URL.createObjectURL(blob);
				this.isLoading = false;
				this.renderBinaryBody(file);
			} else if (isTextFile(file) || file.mimeType === GOOGLE_DOC_MIME_TYPE) {
				let text = !forceRefresh
					? (this.plugin.memoryCache.get(file.id, file.modifiedTime) as string | null)
					: null;
				if (text === null) {
					text = await this.plugin.client.downloadText(file.id, file.mimeType);
					this.plugin.memoryCache.set(file.id, text, file.modifiedTime);
				}
				this.content = text;
				this.savedContent = text;
				this.isLoading = false;
				this.renderBody();
			} else {
				this.isLoading = false;
				this.bodyEl.empty();
				this.bodyEl.createDiv({
					text: `Preview not supported for "${file.name}" (${file.mimeType}).`,
					cls: "gdrive-note-unsupported",
				});
			}
		} catch (err) {
			this.isLoading = false;
			this.bodyEl.empty();
			const msg = err instanceof Error ? err.message : String(err);
			this.bodyEl.createDiv({
				text: `Failed to stream file from Google Drive: ${msg}`,
				cls: "gdrive-note-error",
			});
			new Notice(`Drive Tunnel: ${msg}`);
		}

		this.updateToolbar();
	}

	private renderBinaryBody(file: DriveFile): void {
		this.bodyEl.empty();
		if (!this.activeObjectUrl) return;

		if (isImageFile(file)) {
			const wrap = this.bodyEl.createDiv({ cls: "gdrive-media-wrap" });
			wrap.createEl("img", {
				cls: "gdrive-image-preview",
				attr: { src: this.activeObjectUrl, alt: file.name },
			});
		} else if (isPdfFile(file)) {
			this.bodyEl.createEl("iframe", {
				cls: "gdrive-pdf-preview",
				attr: { src: this.activeObjectUrl },
			});
		}
	}

	private renderBody(): void {
		this.bodyEl.empty();
		this.editorEl = null;
		this.updateToolbar();

		if (!this.file || this.isLoading) return;

		if (this.mode === "read") {
			const previewEl = this.bodyEl.createDiv({
				cls: "markdown-preview-view gdrive-markdown-preview",
			});
			if (isMarkdownFile(this.file) || this.file.mimeType === GOOGLE_DOC_MIME_TYPE) {
				void MarkdownRenderer.render(this.app, this.content, previewEl, "", this).then(() => {
					// Intercept internal [[wikilinks]] and resolve them inside Google Drive
					previewEl.querySelectorAll("a.internal-link").forEach((el) => {
						el.addEventListener("click", (evt) => {
							evt.preventDefault();
							const href = el.getAttribute("data-href") || el.textContent || "";
							if (href) {
								void this.plugin.openWikilink(href, this.leaf);
							}
						});
					});
				});
			} else {
				const pre = previewEl.createEl("pre", { cls: "gdrive-plain-preview" });
				pre.createEl("code", { text: this.content });
			}
		} else {
			const textarea = this.bodyEl.createEl("textarea", {
				cls: "gdrive-editor-textarea",
			});
			textarea.value = this.content;
			this.editorEl = textarea;

			textarea.addEventListener("input", () => {
				this.content = textarea.value;
				this.isDirty = this.content !== this.savedContent;
				this.updateToolbar();
				(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
				this.scheduleAutoSave();
			});

			// Support Tab indentation in editor
			textarea.addEventListener("keydown", (evt: KeyboardEvent) => {
				if (evt.key === "Tab") {
					evt.preventDefault();
					const start = textarea.selectionStart;
					const end = textarea.selectionEnd;
					textarea.value =
						textarea.value.substring(0, start) +
						"\t" +
						textarea.value.substring(end);
					textarea.selectionStart = textarea.selectionEnd = start + 1;
					this.content = textarea.value;
					this.isDirty = this.content !== this.savedContent;
					this.updateToolbar();
					this.scheduleAutoSave();
				}
			});

			setTimeout(() => textarea.focus(), 10);
		}
	}

	private updateToolbar(): void {
		if (!this.headerTitleEl) return;

		if (!this.file) {
			this.headerTitleEl.setText("No file loaded");
			this.modeToggleBtn.style.display = "none";
			this.saveBtn.style.display = "none";
			return;
		}

		this.headerTitleEl.setText(this.file.name);

		const isEditable =
			isTextFile(this.file) && this.file.mimeType !== GOOGLE_DOC_MIME_TYPE;

		this.modeToggleBtn.style.display = isEditable ? "inline-flex" : "none";
		this.modeToggleBtn.setText(this.mode === "read" ? "Edit" : "Reading View");

		if (isEditable && (this.isDirty || this.isSaving)) {
			this.saveBtn.style.display = "inline-flex";
			this.saveBtn.setText(this.isSaving ? "Saving..." : "Save to Drive");
			this.saveBtn.disabled = this.isSaving;
		} else {
			this.saveBtn.style.display = "none";
		}

		if (this.isSaving) {
			this.statusBadgeEl.setText("Syncing to Drive...");
		} else if (this.isDirty) {
			this.statusBadgeEl.setText("Unsaved changes");
		} else {
			this.statusBadgeEl.setText("Streamed · 0 KB on disk");
		}
	}

	private scheduleAutoSave(): void {
		this.clearAutoSaveTimer();
		const delay = this.plugin.settings.autoSaveDelayMs;
		if (delay > 0) {
			this.autoSaveTimer = window.setTimeout(() => {
				if (this.isDirty) {
					void this.saveToDrive();
				}
			}, delay);
		}
	}

	private clearAutoSaveTimer(): void {
		if (this.autoSaveTimer !== null) {
			window.clearTimeout(this.autoSaveTimer);
			this.autoSaveTimer = null;
		}
	}

	async saveToDrive(): Promise<void> {
		if (!this.file || this.isSaving || !this.isDirty) return;
		this.clearAutoSaveTimer();

		this.isSaving = true;
		this.updateToolbar();

		try {
			const updated = await this.plugin.client.updateTextFile(
				this.file.id,
				this.content,
				isMarkdownFile(this.file) ? "text/markdown" : "text/plain"
			);
			this.file = updated;
			this.savedContent = this.content;
			this.isDirty = false;
			this.plugin.memoryCache.set(updated.id, this.content, updated.modifiedTime);
			new Notice(`Saved "${updated.name}" to Google Drive.`);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			new Notice(`Failed to save to Drive: ${msg}`);
		} finally {
			this.isSaving = false;
			this.updateToolbar();
			(this.leaf as unknown as { updateHeader?: () => void }).updateHeader?.();
		}
	}

	private revokeObjectUrl(): void {
		if (this.activeObjectUrl) {
			URL.revokeObjectURL(this.activeObjectUrl);
			this.activeObjectUrl = null;
		}
	}

	async onClose(): Promise<void> {
		this.clearAutoSaveTimer();
		if (this.isDirty && this.file) {
			await this.saveToDrive();
		}
		this.revokeObjectUrl();
		this.content = "";
		this.savedContent = "";
	}
}
