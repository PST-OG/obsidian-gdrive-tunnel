import { Platform, requestUrl } from "obsidian";
import { DriveChange, DriveFile, DriveTokenData, FOLDER_MIME_TYPE } from "./types";

const DRIVE_API_BASE = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD_BASE = "https://www.googleapis.com/upload/drive/v3";
const OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const MOBILE_REDIRECT_URI = "http://127.0.0.1";

export interface OAuthCallbacks {
	onTokensUpdated: (tokens: DriveTokenData | null) => Promise<void>;
	getTokens: () => DriveTokenData | null;
	getClientCredentials: () => { clientId: string; clientSecret: string };
}

export interface MobileOAuthSession {
	authUrl: string;
	codeVerifier: string;
	state: string;
}

function base64UrlEncodeBytes(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i++) {
		binary += String.fromCharCode(bytes[i]);
	}
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

function randomBase64Url(byteLength: number): string {
	const bytes = new Uint8Array(byteLength);
	window.crypto.getRandomValues(bytes);
	return base64UrlEncodeBytes(bytes);
}

async function sha256Base64Url(input: string): Promise<string> {
	const encoded = new TextEncoder().encode(input);
	const digest = await window.crypto.subtle.digest("SHA-256", encoded);
	return base64UrlEncodeBytes(new Uint8Array(digest));
}

export class GoogleDriveClient {
	private callbacks: OAuthCallbacks;
	private refreshPromise: Promise<string> | null = null;

	constructor(callbacks: OAuthCallbacks) {
		this.callbacks = callbacks;
	}

	isAuthenticated(): boolean {
		const tokens = this.callbacks.getTokens();
		return Boolean(tokens?.accessToken && tokens?.refreshToken);
	}

	/**
	 * Builds an OAuth URL + PKCE session for Mobile (iOS/Android) where a local
	 * loopback server cannot be bound.
	 */
	async createMobileOAuthSession(): Promise<MobileOAuthSession> {
		const { clientId } = this.callbacks.getClientCredentials();
		if (!clientId.trim()) {
			throw new Error("Google OAuth Client ID is required.");
		}

		const codeVerifier = randomBase64Url(32);
		const codeChallenge = await sha256Base64Url(codeVerifier);
		const state = randomBase64Url(16);

		const authUrl = new URL(OAUTH_AUTH_URL);
		authUrl.searchParams.set("client_id", clientId.trim());
		authUrl.searchParams.set("redirect_uri", MOBILE_REDIRECT_URI);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("scope", DRIVE_SCOPE);
		authUrl.searchParams.set("access_type", "offline");
		authUrl.searchParams.set("prompt", "consent");
		authUrl.searchParams.set("code_challenge", codeChallenge);
		authUrl.searchParams.set("code_challenge_method", "S256");
		authUrl.searchParams.set("state", state);

		return {
			authUrl: authUrl.toString(),
			codeVerifier,
			state,
		};
	}

	async completeMobileOAuthFromUrl(
		redirectedUrl: string,
		session: MobileOAuthSession
	): Promise<DriveTokenData> {
		const { clientId, clientSecret } = this.callbacks.getClientCredentials();
		const parsed = new URL(redirectedUrl.trim());
		const error = parsed.searchParams.get("error");
		if (error) {
			throw new Error(`OAuth error: ${error}`);
		}
		const code = parsed.searchParams.get("code");
		const returnedState = parsed.searchParams.get("state");
		if (!code) {
			throw new Error("No authorization code found in the pasted URL.");
		}
		if (returnedState && returnedState !== session.state) {
			throw new Error("OAuth state mismatch. Please try signing in again.");
		}

		const tokens = await this.exchangeCodeForTokens(
			code,
			session.codeVerifier,
			MOBILE_REDIRECT_URI,
			clientId.trim(),
			clientSecret.trim()
		);
		await this.callbacks.onTokensUpdated(tokens);
		return tokens;
	}

	/**
	 * Desktop-only loopback HTTP server OAuth flow.
	 */
	async authenticateInteractive(): Promise<DriveTokenData> {
		if (Platform.isMobileApp) {
			throw new Error("Mobile detected: use the Mobile OAuth flow or Cross-Device Auth Bundle.");
		}

		const { clientId, clientSecret } = this.callbacks.getClientCredentials();
		if (!clientId.trim()) {
			throw new Error("Google OAuth Client ID is required.");
		}

		const codeVerifier = randomBase64Url(32);
		const codeChallenge = await sha256Base64Url(codeVerifier);
		const state = randomBase64Url(16);

		// Dynamic require so Obsidian Mobile never attempts to load Node's 'http' module
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const http = require("http") as typeof import("http");

		return new Promise<DriveTokenData>((resolve, reject) => {
			const server = http.createServer();
			let settled = false;

			const timeout = setTimeout(() => {
				if (!settled) {
					settled = true;
					server.close();
					reject(new Error("Google Drive sign-in timed out after 3 minutes."));
				}
			}, 180_000);

			server.on("request", async (req, res) => {
				try {
					if (!req.url) return;
					const address = server.address();
					const port = typeof address === "object" && address ? address.port : 0;
					const url = new URL(req.url, `http://127.0.0.1:${port}`);

					if (url.pathname !== "/callback") {
						res.writeHead(404);
						res.end("Not found");
						return;
					}

					const error = url.searchParams.get("error");
					const code = url.searchParams.get("code");
					const returnedState = url.searchParams.get("state");

					if (error) {
						res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
						res.end(`<h2>Authentication failed</h2><p>${error}</p><p>You can close this window.</p>`);
						if (!settled) {
							settled = true;
							clearTimeout(timeout);
							server.close();
							reject(new Error(`OAuth error: ${error}`));
						}
						return;
					}

					if (!code || returnedState !== state) {
						res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
						res.end("<h2>Invalid OAuth response</h2><p>Missing code or state mismatch.</p>");
						if (!settled) {
							settled = true;
							clearTimeout(timeout);
							server.close();
							reject(new Error("Invalid OAuth callback parameters."));
						}
						return;
					}

					const redirectUri = `http://127.0.0.1:${port}/callback`;
					const tokens = await this.exchangeCodeForTokens(
						code,
						codeVerifier,
						redirectUri,
						clientId.trim(),
						clientSecret.trim()
					);

					await this.callbacks.onTokensUpdated(tokens);

					res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
					res.end(
						`<html><body style="font-family:sans-serif;text-align:center;padding:48px;">
						<h2>Connected to Google Drive!</h2>
						<p>You can close this browser tab and return to Obsidian.</p>
						</body></html>`
					);

					if (!settled) {
						settled = true;
						clearTimeout(timeout);
						server.close();
						resolve(tokens);
					}
				} catch (err) {
					res.writeHead(500, { "Content-Type": "text/html; charset=utf-8" });
					res.end("<h2>Token exchange failed</h2><p>Check Obsidian developer console for details.</p>");
					if (!settled) {
						settled = true;
						clearTimeout(timeout);
						server.close();
						reject(err);
					}
				}
			});

			server.on("error", (err) => {
				if (!settled) {
					settled = true;
					clearTimeout(timeout);
					reject(err);
				}
			});

			server.listen(0, "127.0.0.1", () => {
				const address = server.address();
				if (!address || typeof address === "string") {
					settled = true;
					clearTimeout(timeout);
					server.close();
					reject(new Error("Failed to bind local OAuth callback server."));
					return;
				}

				const redirectUri = `http://127.0.0.1:${address.port}/callback`;
				const authUrl = new URL(OAUTH_AUTH_URL);
				authUrl.searchParams.set("client_id", clientId.trim());
				authUrl.searchParams.set("redirect_uri", redirectUri);
				authUrl.searchParams.set("response_type", "code");
				authUrl.searchParams.set("scope", DRIVE_SCOPE);
				authUrl.searchParams.set("access_type", "offline");
				authUrl.searchParams.set("prompt", "consent");
				authUrl.searchParams.set("code_challenge", codeChallenge);
				authUrl.searchParams.set("code_challenge_method", "S256");
				authUrl.searchParams.set("state", state);

				window.open(authUrl.toString(), "_blank");
			});
		});
	}

	private async exchangeCodeForTokens(
		code: string,
		codeVerifier: string,
		redirectUri: string,
		clientId: string,
		clientSecret: string
	): Promise<DriveTokenData> {
		const body = new URLSearchParams({
			code,
			client_id: clientId,
			redirect_uri: redirectUri,
			grant_type: "authorization_code",
			code_verifier: codeVerifier,
		});
		if (clientSecret) {
			body.set("client_secret", clientSecret);
		}

		const response = await requestUrl({
			url: OAUTH_TOKEN_URL,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});

		const json = response.json;
		if (!json.access_token) {
			throw new Error("No access token returned by Google.");
		}

		return {
			accessToken: json.access_token,
			refreshToken: json.refresh_token ?? "",
			expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
		};
	}

	async getValidAccessToken(): Promise<string> {
		const tokens = this.callbacks.getTokens();
		if (!tokens) {
			throw new Error("Not signed in to Google Drive.");
		}

		// Refresh 60s before expiry
		if (tokens.accessToken && Date.now() < tokens.expiresAt - 60_000) {
			return tokens.accessToken;
		}

		if (!tokens.refreshToken) {
			throw new Error("Session expired and no refresh token is available. Please sign in again.");
		}

		if (this.refreshPromise) {
			return this.refreshPromise;
		}

		this.refreshPromise = this.refreshAccessToken(tokens.refreshToken).finally(() => {
			this.refreshPromise = null;
		});
		return this.refreshPromise;
	}

	private async refreshAccessToken(refreshToken: string): Promise<string> {
		const { clientId, clientSecret } = this.callbacks.getClientCredentials();
		const body = new URLSearchParams({
			client_id: clientId.trim(),
			refresh_token: refreshToken,
			grant_type: "refresh_token",
		});
		if (clientSecret.trim()) {
			body.set("client_secret", clientSecret.trim());
		}

		const response = await requestUrl({
			url: OAUTH_TOKEN_URL,
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: body.toString(),
		});

		const json = response.json;
		if (!json.access_token) {
			throw new Error("Failed to refresh Google Drive access token.");
		}

		const updated: DriveTokenData = {
			accessToken: json.access_token,
			refreshToken: json.refresh_token ?? refreshToken,
			expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
		};
		await this.callbacks.onTokensUpdated(updated);
		return updated.accessToken;
	}

	async signOut(): Promise<void> {
		await this.callbacks.onTokensUpdated(null);
	}

	async listSharedFolders(): Promise<DriveFile[]> {
		const token = await this.getValidAccessToken();
		const url = new URL(`${DRIVE_API_BASE}/files`);
		url.searchParams.set(
			"q",
			`sharedWithMe = true and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`
		);
		url.searchParams.set(
			"fields",
			"files(id, name, mimeType, parents, modifiedTime, size)"
		);
		url.searchParams.set("orderBy", "name_natural");
		url.searchParams.set("pageSize", "200");
		url.searchParams.set("supportsAllDrives", "true");
		url.searchParams.set("includeItemsFromAllDrives", "true");

		const response = await requestUrl({
			url: url.toString(),
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		return response.json.files ?? [];
	}

	/**
	 * Lists immediate children (folders + files) of a given Google Drive folder.
	 * Only fetches lightweight metadata — zero file contents downloaded.
	 */
	async listFolder(folderId: string, foldersOnly = false): Promise<DriveFile[]> {
		const token = await this.getValidAccessToken();
		const results: DriveFile[] = [];
		let pageToken: string | undefined;

		const queryParts = [`'${folderId}' in parents`, "trashed = false"];
		if (foldersOnly) {
			queryParts.push(`mimeType = '${FOLDER_MIME_TYPE}'`);
		}
		const q = queryParts.join(" and ");

		do {
			const url = new URL(`${DRIVE_API_BASE}/files`);
			url.searchParams.set("q", q);
			url.searchParams.set("fields", "nextPageToken, files(id, name, mimeType, parents, modifiedTime, size)");
			url.searchParams.set("orderBy", "folder,name_natural");
			url.searchParams.set("pageSize", "1000");
			url.searchParams.set("supportsAllDrives", "true");
			url.searchParams.set("includeItemsFromAllDrives", "true");
			if (pageToken) {
				url.searchParams.set("pageToken", pageToken);
			}

			const response = await requestUrl({
				url: url.toString(),
				method: "GET",
				headers: { Authorization: `Bearer ${token}` },
			});

			const json = response.json;
			if (Array.isArray(json.files)) {
				results.push(...json.files);
			}
			pageToken = json.nextPageToken;
		} while (pageToken);

		return results;
	}

	/**
	 * Searches for files by name across Drive (or within a specific folder if desired).
	 */
	async searchFilesByName(query: string): Promise<DriveFile[]> {
		const token = await this.getValidAccessToken();
		const escaped = query.replace(/'/g, "\\'");
		const url = new URL(`${DRIVE_API_BASE}/files`);
		url.searchParams.set("q", `name contains '${escaped}' and trashed = false`);
		url.searchParams.set("fields", "files(id, name, mimeType, parents, modifiedTime, size)");
		url.searchParams.set("pageSize", "50");
		url.searchParams.set("supportsAllDrives", "true");
		url.searchParams.set("includeItemsFromAllDrives", "true");

		const response = await requestUrl({
			url: url.toString(),
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});

		return response.json.files ?? [];
	}

	async getFileMetadata(fileId: string): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		return response.json;
	}

	/**
	 * Streams a file's text content into memory without writing to disk.
	 */
	async downloadText(fileId: string, mimeType?: string): Promise<string> {
		const token = await this.getValidAccessToken();
		const isGoogleDoc = mimeType === "application/vnd.google-apps.document";
		const url = isGoogleDoc
			? `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}/export?mimeType=text/markdown`
			: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;

		const response = await requestUrl({
			url,
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		return response.text;
	}

	/**
	 * Streams a binary file (image, PDF, etc.) into an ArrayBuffer in memory.
	 */
	async downloadArrayBuffer(fileId: string): Promise<ArrayBuffer> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		return response.arrayBuffer;
	}

	/**
	 * Writes updated text content directly back to Google Drive.
	 */
	async updateTextFile(fileId: string, content: string, mimeType = "text/markdown"): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": `${mimeType}; charset=utf-8`,
			},
			body: content,
		});
		return response.json;
	}

	/**
	 * Creates a new text/markdown file in Google Drive inside parentFolderId.
	 */
	async createTextFile(
		name: string,
		parentFolderId: string,
		content = "",
		mimeType = "text/markdown"
	): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const boundary = "-------obsidian_gdrive_tunnel_" + Date.now();
		const metadata = JSON.stringify({
			name,
			parents: [parentFolderId],
			mimeType,
		});

		const multipartBody =
			`--${boundary}\r\n` +
			`Content-Type: application/json; charset=UTF-8\r\n\r\n` +
			`${metadata}\r\n` +
			`--${boundary}\r\n` +
			`Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
			`${content}\r\n` +
			`--${boundary}--`;

		const url = `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": `multipart/related; boundary=${boundary}`,
			},
			body: multipartBody,
		});
		return response.json;
	}

	async createFolder(name: string, parentFolderId: string): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/files?fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				name,
				mimeType: FOLDER_MIME_TYPE,
				parents: [parentFolderId],
			}),
		});
		return response.json;
	}

	async renameFile(fileId: string, newName: string): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: newName }),
		});
		return response.json;
	}

	async trashFile(fileId: string): Promise<void> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`;
		await requestUrl({
			url,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ trashed: true }),
		});
	}

	async updateBinaryFile(
		fileId: string,
		data: ArrayBuffer,
		mimeType = "application/octet-stream"
	): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": mimeType,
			},
			body: data,
		});
		return response.json;
	}

	async createBinaryFile(
		name: string,
		parentFolderId: string,
		data: ArrayBuffer,
		mimeType = "application/octet-stream"
	): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const boundary = "-------obsidian_gdrive_bin_" + Date.now();
		const metadata = JSON.stringify({
			name,
			parents: [parentFolderId],
			mimeType,
		});

		const encoder = new TextEncoder();
		const preamble = encoder.encode(
			`--${boundary}\r\n` +
				`Content-Type: application/json; charset=UTF-8\r\n\r\n` +
				`${metadata}\r\n` +
				`--${boundary}\r\n` +
				`Content-Type: ${mimeType}\r\n\r\n`
		);
		const epilogue = encoder.encode(`\r\n--${boundary}--`);

		const combined = new Uint8Array(
			preamble.byteLength + data.byteLength + epilogue.byteLength
		);
		combined.set(preamble, 0);
		combined.set(new Uint8Array(data), preamble.byteLength);
		combined.set(epilogue, preamble.byteLength + data.byteLength);

		const url = `${DRIVE_UPLOAD_BASE}/files?uploadType=multipart&fields=id,name,mimeType,parents,modifiedTime,size&supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": `multipart/related; boundary=${boundary}`,
			},
			body: combined.buffer,
		});
		return response.json;
	}

	async moveAndRenameFile(
		fileId: string,
		newName: string,
		addParentId?: string,
		removeParentId?: string
	): Promise<DriveFile> {
		const token = await this.getValidAccessToken();
		const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`);
		url.searchParams.set("fields", "id,name,mimeType,parents,modifiedTime,size");
		url.searchParams.set("supportsAllDrives", "true");
		if (addParentId && addParentId !== removeParentId) {
			url.searchParams.set("addParents", addParentId);
			if (removeParentId) {
				url.searchParams.set("removeParents", removeParentId);
			}
		}

		const response = await requestUrl({
			url: url.toString(),
			method: "PATCH",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ name: newName }),
		});
		return response.json;
	}

	async getStartPageToken(): Promise<string> {
		const token = await this.getValidAccessToken();
		const url = `${DRIVE_API_BASE}/changes/startPageToken?supportsAllDrives=true`;
		const response = await requestUrl({
			url,
			method: "GET",
			headers: { Authorization: `Bearer ${token}` },
		});
		return response.json.startPageToken;
	}

	async listChanges(
		pageToken: string
	): Promise<{ changes: DriveChange[]; newStartPageToken?: string }> {
		const token = await this.getValidAccessToken();
		const changes: DriveChange[] = [];
		let currentToken: string | undefined = pageToken;
		let newStartPageToken: string | undefined;

		while (currentToken) {
			const url = new URL(`${DRIVE_API_BASE}/changes`);
			url.searchParams.set("pageToken", currentToken);
			url.searchParams.set("pageSize", "500");
			url.searchParams.set("supportsAllDrives", "true");
			url.searchParams.set("includeItemsFromAllDrives", "true");
			url.searchParams.set(
				"fields",
				"nextPageToken, newStartPageToken, changes(fileId, removed, file(id, name, mimeType, parents, modifiedTime, size, trashed))"
			);

			const response = await requestUrl({
				url: url.toString(),
				method: "GET",
				headers: { Authorization: `Bearer ${token}` },
			});

			const json = response.json;
			if (Array.isArray(json.changes)) {
				changes.push(...json.changes);
			}
			if (json.newStartPageToken) {
				newStartPageToken = json.newStartPageToken;
			}
			currentToken = json.nextPageToken;
		}

		return { changes, newStartPageToken };
	}

	/**
	 * Builds a full path -> DriveFile metadata index for a Drive vault folder
	 * without downloading any file contents.
	 */
	async listFolderTreeRecursive(
		rootFolderId: string
	): Promise<Map<string, DriveFile>> {
		const pathMap = new Map<string, DriveFile>();

		const walk = async (folderId: string, prefix: string): Promise<void> => {
			const children = await this.listFolder(folderId, false);
			const subfolders: Array<{ id: string; path: string }> = [];

			for (const child of children) {
				// Skip .obsidian in remote Drive so local .obsidian stays authoritative
				if (!prefix && child.name === ".obsidian") continue;
				const childPath = prefix ? `${prefix}/${child.name}` : child.name;
				pathMap.set(childPath, child);
				if (child.mimeType === FOLDER_MIME_TYPE) {
					subfolders.push({ id: child.id, path: childPath });
				}
			}

			// Walk subfolders with bounded concurrency (4 at a time)
			for (let i = 0; i < subfolders.length; i += 4) {
				const batch = subfolders.slice(i, i + 4);
				await Promise.all(batch.map((sf) => walk(sf.id, sf.path)));
			}
		};

		await walk(rootFolderId, "");
		return pathMap;
	}
}
