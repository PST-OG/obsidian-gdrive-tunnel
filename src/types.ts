export const DRIVE_EXPLORER_VIEW_TYPE = "gdrive-tunnel-explorer";
export const DRIVE_NOTE_VIEW_TYPE = "gdrive-tunnel-note";

export type VaultMountMode = "virtual-vault" | "sidebar-tunnel";

export interface DriveFile {
	id: string;
	name: string;
	mimeType: string;
	parents?: string[];
	modifiedTime?: string;
	size?: string;
	trashed?: boolean;
}

export interface DriveChange {
	fileId: string;
	removed?: boolean;
	file?: DriveFile;
}

export interface DriveTokenData {
	accessToken: string;
	refreshToken: string;
	expiresAt: number; // Unix timestamp in ms
}

export interface GDriveTunnelSettings {
	clientId: string;
	clientSecret: string;
	tokens: DriveTokenData | null;
	rootFolderId: string;
	rootFolderName: string;
	/** "virtual-vault" mounts Drive as app.vault.adapter; "sidebar-tunnel" uses the standalone sidebar + note tabs */
	mountMode: VaultMountMode;
	/** Maximum in-memory cache size in MB (0 = no RAM caching). */
	memoryCacheMaxMb: number;
	/** Maximum IndexedDB local cache size in MB (bounded LRU, 0 = RAM-only). */
	diskCacheMaxMb: number;
	/** Never preload heavy media (images/PDFs/audio/video); only stream them when opened. */
	streamMediaOnDemand: boolean;
	/** Debounce delay in ms before uploading edits to Drive. */
	autoSaveDelayMs: number;
	/** Background delta polling interval in seconds (0 = manual sync only). */
	deltaPollIntervalSec: number;
	/** Create a conflict copy if remote Drive file changed since last read. */
	safeConflictCopies: boolean;
	/** Hide dotfiles / .obsidian folder in the Drive explorer */
	hideDotFiles: boolean;
	/** Saved Google Drive Changes API startPageToken for incremental delta polling */
	lastChangeToken: string;
	/** File/folder IDs pinned for offline retention (exempt from LRU eviction) */
	pinnedIds: string[];
}

export const DEFAULT_SETTINGS: GDriveTunnelSettings = {
	clientId: "",
	clientSecret: "",
	tokens: null,
	rootFolderId: "",
	rootFolderName: "",
	mountMode: "virtual-vault",
	memoryCacheMaxMb: 30,
	diskCacheMaxMb: 2048,
	streamMediaOnDemand: true,
	autoSaveDelayMs: 1500,
	deltaPollIntervalSec: 20,
	safeConflictCopies: true,
	hideDotFiles: true,
	lastChangeToken: "",
	pinnedIds: [],
};

export const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
export const GOOGLE_DOC_MIME_TYPE = "application/vnd.google-apps.document";

export function isFolder(file: DriveFile): boolean {
	return file.mimeType === FOLDER_MIME_TYPE;
}

export function isMarkdownFile(file: DriveFile): boolean {
	const lower = file.name.toLowerCase();
	return (
		lower.endsWith(".md") ||
		lower.endsWith(".markdown") ||
		file.mimeType === "text/markdown"
	);
}

export function isTextFile(file: DriveFile): boolean {
	const lower = file.name.toLowerCase();
	return (
		isMarkdownFile(file) ||
		lower.endsWith(".txt") ||
		lower.endsWith(".json") ||
		lower.endsWith(".canvas") ||
		lower.endsWith(".css") ||
		lower.endsWith(".js") ||
		lower.endsWith(".ts") ||
		lower.endsWith(".yaml") ||
		lower.endsWith(".yml") ||
		lower.endsWith(".csv") ||
		file.mimeType.startsWith("text/")
	);
}

export function isImageFile(file: DriveFile): boolean {
	const lower = file.name.toLowerCase();
	return (
		file.mimeType.startsWith("image/") ||
		lower.endsWith(".png") ||
		lower.endsWith(".jpg") ||
		lower.endsWith(".jpeg") ||
		lower.endsWith(".gif") ||
		lower.endsWith(".webp") ||
		lower.endsWith(".svg")
	);
}

export function isPdfFile(file: DriveFile): boolean {
	return (
		file.mimeType === "application/pdf" ||
		file.name.toLowerCase().endsWith(".pdf")
	);
}

export function isMediaOrBinaryPath(path: string): boolean {
	const lower = path.toLowerCase();
	return (
		lower.endsWith(".png") ||
		lower.endsWith(".jpg") ||
		lower.endsWith(".jpeg") ||
		lower.endsWith(".gif") ||
		lower.endsWith(".webp") ||
		lower.endsWith(".svg") ||
		lower.endsWith(".pdf") ||
		lower.endsWith(".mp3") ||
		lower.endsWith(".wav") ||
		lower.endsWith(".ogg") ||
		lower.endsWith(".m4a") ||
		lower.endsWith(".mp4") ||
		lower.endsWith(".webm") ||
		lower.endsWith(".mov") ||
		lower.endsWith(".zip")
	);
}

export function guessMimeType(path: string): string {
	const lower = path.toLowerCase();
	if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "text/markdown";
	if (lower.endsWith(".json") || lower.endsWith(".canvas")) return "application/json";
	if (lower.endsWith(".css")) return "text/css";
	if (lower.endsWith(".txt")) return "text/plain";
	if (lower.endsWith(".png")) return "image/png";
	if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
	if (lower.endsWith(".gif")) return "image/gif";
	if (lower.endsWith(".webp")) return "image/webp";
	if (lower.endsWith(".svg")) return "image/svg+xml";
	if (lower.endsWith(".pdf")) return "application/pdf";
	if (lower.endsWith(".mp3")) return "audio/mpeg";
	if (lower.endsWith(".wav")) return "audio/wav";
	if (lower.endsWith(".ogg")) return "audio/ogg";
	if (lower.endsWith(".m4a")) return "audio/mp4";
	if (lower.endsWith(".mp4")) return "video/mp4";
	if (lower.endsWith(".webm")) return "video/webm";
	return "application/octet-stream";
}
