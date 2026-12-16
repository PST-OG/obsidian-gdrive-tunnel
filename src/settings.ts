import { App, Notice, Platform, PluginSettingTab, Setting } from "obsidian";
import type GDriveTunnelPlugin from "./main";
import { FolderPickerModal } from "./modals/FolderPickerModal";
import { MobileAuthModal } from "./modals/MobileAuthModal";
import { VaultMountMode } from "./types";

export class GDriveTunnelSettingTab extends PluginSettingTab {
	private plugin: GDriveTunnelPlugin;

	constructor(app: App, plugin: GDriveTunnelPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "Google Drive Tunnel Settings" });

		const infoBox = containerEl.createDiv({ cls: "gdrive-settings-info" });
		infoBox.createEl("p", {
			text: "Tip for maximum privacy: Share ONLY your Obsidian vault folder with a dedicated secondary Google account, and authorize that account below. Your own OAuth Client ID keeps 100% of credentials under your control.",
		});

		new Setting(containerEl)
			.setName("Google OAuth Client ID")
			.setDesc("OAuth 2.0 Client ID (Desktop app type) from Google Cloud Console.")
			.addText((text) =>
				text
					.setPlaceholder("123456789-xxxx.apps.googleusercontent.com")
					.setValue(this.plugin.settings.clientId)
					.onChange(async (value) => {
						this.plugin.settings.clientId = value.trim();
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Google OAuth Client Secret")
			.setDesc("Client Secret from your Google Cloud Desktop OAuth client (if required).")
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("GOCSPX-...")
					.setValue(this.plugin.settings.clientSecret)
					.onChange(async (value) => {
						this.plugin.settings.clientSecret = value.trim();
						await this.plugin.saveSettings();
					});
			});

		const isSignedIn = this.plugin.client.isAuthenticated();
		new Setting(containerEl)
			.setName("Google Drive Account")
			.setDesc(
				isSignedIn
					? "Connected to Google Drive."
					: "Not connected yet. Click Sign In to authorize access in your browser."
			)
			.addButton((btn) => {
				if (isSignedIn) {
					btn.setButtonText("Sign Out").onClick(async () => {
						await this.plugin.client.signOut();
						this.plugin.memoryCache.clear();
						await this.plugin.twoTierCache.clearAllContent();
						await this.plugin.applyMountMode();
						new Notice("Signed out of Google Drive.");
						this.display();
						await this.plugin.refreshExplorer();
					});
				} else {
					btn
						.setButtonText("Sign In with Google")
						.setCta()
						.onClick(async () => {
							try {
								if (!Platform.isMobileApp) {
									btn.setDisabled(true);
									btn.setButtonText("Waiting for browser...");
									await this.plugin.client.authenticateInteractive();
									new Notice("Connected to Google Drive!");
									await this.plugin.applyMountMode();
									this.display();
									await this.plugin.refreshExplorer();
								} else {
									const session =
										await this.plugin.client.createMobileOAuthSession();
									new MobileAuthModal(
										this.app,
										this.plugin.client,
										session,
										async () => {
											await this.plugin.applyMountMode();
											this.display();
											await this.plugin.refreshExplorer();
										}
									).open();
								}
							} catch (err) {
								const msg = err instanceof Error ? err.message : String(err);
								new Notice(`Sign-in failed: ${msg}`);
								this.display();
							}
						});
				}
			});

		new Setting(containerEl)
			.setName("Google Drive Vault Folder")
			.setDesc(
				this.plugin.settings.rootFolderId
					? `Current: ${this.plugin.settings.rootFolderName || this.plugin.settings.rootFolderId} (${this.plugin.settings.rootFolderId})`
					: "No vault folder selected."
			)
			.addButton((btn) =>
				btn
					.setButtonText("Browse Drive Folders")
					.setDisabled(!isSignedIn)
					.onClick(() => {
						new FolderPickerModal(this.app, this.plugin.client, async (folder) => {
							this.plugin.settings.rootFolderId = folder.id;
							this.plugin.settings.rootFolderName = folder.name;
							this.plugin.settings.lastChangeToken = "";
							await this.plugin.saveSettings();
							await this.plugin.applyMountMode();
							this.display();
							await this.plugin.refreshExplorer();
						}).open();
					})
			)
			.addButton((btn) =>
				btn
					.setButtonText("Open Explorer")
					.setDisabled(!isSignedIn || !this.plugin.settings.rootFolderId)
					.onClick(async () => {
						await this.plugin.activateExplorerView();
					})
			)
			.addText((text) =>
				text
					.setPlaceholder("Or paste Folder ID")
					.setValue(this.plugin.settings.rootFolderId)
					.onChange(async (value) => {
						this.plugin.settings.rootFolderId = value.trim();
						if (!value.trim()) {
							this.plugin.settings.rootFolderName = "";
						}
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Mount Mode" });

		new Setting(containerEl)
			.setName("Vault Integration Mode")
			.setDesc(
				"Virtual Vault Mode mounts Google Drive as Obsidian's native filesystem (enabling Graph View, Search, Backlinks, and Live Preview). Tunnel Sidebar Mode keeps your local vault untouched and opens Drive files in separate tabs."
			)
			.addDropdown((dd) =>
				dd
					.addOption("virtual-vault", "Virtual Vault Mode (native Obsidian mount)")
					.addOption("sidebar-tunnel", "Tunnel Sidebar Mode (standalone)")
					.setValue(this.plugin.settings.mountMode)
					.onChange(async (val) => {
						this.plugin.settings.mountMode = val as VaultMountMode;
						await this.plugin.saveSettings();
						await this.plugin.applyMountMode();
					})
			);

		containerEl.createEl("h3", { text: "Bounded Local Cache & Streaming" });

		const stats = this.plugin.twoTierCache.getStats();
		const presetValues = ["0", "256", "512", "1024", "2048", "4096"];
		const currentStr = String(this.plugin.settings.diskCacheMaxMb);
		const initialPreset = presetValues.includes(currentStr) ? currentStr : "custom";

		new Setting(containerEl)
			.setName("Local Caching Limit (MB)")
			.setDesc(
				`Choose how much local storage to use for quick-access caching (Currently ${stats.diskUsedMb} / ${stats.diskMaxMb} MB). Oldest unpinned files auto-evict when full. Pick 0 MB for RAM-only.`
			)
			.addDropdown((dd) =>
				dd
					.addOption("0", "0 MB (RAM-only, 0 disk)")
					.addOption("256", "256 MB")
					.addOption("512", "512 MB")
					.addOption("1024", "1 GB (1024 MB)")
					.addOption("2048", "2 GB (2048 MB)")
					.addOption("4096", "4 GB (4096 MB)")
					.addOption("custom", "Custom (MB)")
					.setValue(initialPreset)
					.onChange(async (val) => {
						if (val !== "custom") {
							const mb = Number(val);
							this.plugin.settings.diskCacheMaxMb = mb;
							this.plugin.twoTierCache.setLimits(
								this.plugin.settings.memoryCacheMaxMb,
								mb
							);
							await this.plugin.saveSettings();
							this.plugin.updateStatusBar();
							this.display();
						}
					})
			)
			.addText((text) => {
				text.inputEl.type = "number";
				text.inputEl.min = "0";
				text.inputEl.style.width = "88px";
				text
					.setPlaceholder("MB")
					.setValue(String(this.plugin.settings.diskCacheMaxMb))
					.onChange(async (val) => {
						const parsed = Math.max(0, Math.floor(Number(val) || 0));
						this.plugin.settings.diskCacheMaxMb = parsed;
						this.plugin.twoTierCache.setLimits(
							this.plugin.settings.memoryCacheMaxMb,
							parsed
						);
						await this.plugin.saveSettings();
						this.plugin.updateStatusBar();
					});
			})
			.addButton((btn) =>
				btn.setButtonText("Clear Cache").onClick(async () => {
					this.plugin.memoryCache.clear();
					await this.plugin.twoTierCache.clearAllContent();
					this.plugin.updateExplorerFooter();
					this.plugin.updateStatusBar();
					new Notice("Cleared RAM and local IndexedDB cache.");
					this.display();
				})
			);

		new Setting(containerEl)
			.setName("In-Memory RAM Cache Limit (MB)")
			.setDesc("Keeps active notes in RAM for <1ms switching.")
			.addSlider((slider) =>
				slider
					.setLimits(0, 200, 5)
					.setValue(this.plugin.settings.memoryCacheMaxMb)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.memoryCacheMaxMb = value;
						this.plugin.memoryCache.setMaxMb(value);
						this.plugin.twoTierCache.setLimits(
							value,
							this.plugin.settings.diskCacheMaxMb
						);
						await this.plugin.saveSettings();
						this.plugin.updateExplorerFooter();
					})
			);

		new Setting(containerEl)
			.setName("Stream Heavy Media On-Demand")
			.setDesc(
				"Never preload images, PDFs, audio, or videos—stream them via in-memory blob URLs only when you open a note containing them."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.streamMediaOnDemand)
					.onChange(async (value) => {
						this.plugin.settings.streamMediaOnDemand = value;
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Sync & Conflict Protection" });

		new Setting(containerEl)
			.setName("Auto-Save / Upload Debounce (ms)")
			.setDesc("Coalesces rapid typing into a single upload to Google Drive.")
			.addSlider((slider) =>
				slider
					.setLimits(500, 10000, 500)
					.setValue(this.plugin.settings.autoSaveDelayMs)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.autoSaveDelayMs = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Background Delta Polling (seconds)")
			.setDesc(
				"How often to check Google Drive for changes made on other devices (0 = manual sync only)."
			)
			.addSlider((slider) =>
				slider
					.setLimits(0, 120, 5)
					.setValue(this.plugin.settings.deltaPollIntervalSec)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.deltaPollIntervalSec = value;
						await this.plugin.saveSettings();
						await this.plugin.applyMountMode();
					})
			);

		new Setting(containerEl)
			.setName("Safe Conflict Copies")
			.setDesc(
				"If a note was modified on another device while you were editing, save your version as a timestamped conflict copy instead of overwriting."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.safeConflictCopies)
					.onChange(async (value) => {
						this.plugin.settings.safeConflictCopies = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Hide dotfiles (.obsidian, .trash, etc.)")
			.setDesc("Hide hidden files and folders in the standalone Drive explorer.")
			.addToggle((toggle) =>
				toggle.setValue(this.plugin.settings.hideDotFiles).onChange(async (value) => {
					this.plugin.settings.hideDotFiles = value;
					await this.plugin.saveSettings();
					await this.plugin.refreshExplorer();
				})
			);
	}
}
