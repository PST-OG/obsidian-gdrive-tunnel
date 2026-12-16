import { App, Modal, Notice, Setting } from "obsidian";
import { GoogleDriveClient, MobileOAuthSession } from "../gdrive-api";

export class MobileAuthModal extends Modal {
	private client: GoogleDriveClient;
	private session: MobileOAuthSession;
	private onSuccess: () => void | Promise<void>;

	constructor(
		app: App,
		client: GoogleDriveClient,
		session: MobileOAuthSession,
		onSuccess: () => void | Promise<void>
	) {
		super(app);
		this.client = client;
		this.session = session;
		this.onSuccess = onSuccess;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h3", { text: "Mobile Google Drive Sign-In" });

		const steps = contentEl.createEl("ol", { cls: "gdrive-mobile-auth-steps" });
		steps.createEl("li", {
			text: "Tap 'Open Google Sign-In' below and approve access in your phone's browser.",
		});
		steps.createEl("li", {
			text: "When the browser redirects to http://127.0.0.1/?code=... (showing a 'site can't be reached' page), copy the full URL from your browser's address bar.",
		});
		steps.createEl("li", {
			text: "Paste that URL below and tap 'Connect'.",
		});

		new Setting(contentEl).addButton((btn) =>
			btn
				.setButtonText("Open Google Sign-In")
				.setCta()
				.onClick(() => {
					window.open(this.session.authUrl, "_blank");
				})
		);

		let pastedUrl = "";
		new Setting(contentEl)
			.setName("Redirected URL")
			.addText((text) => {
				text.setPlaceholder("http://127.0.0.1/?code=...")
					.onChange((v) => {
						pastedUrl = v;
					});
				text.inputEl.style.width = "100%";
			});

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText("Cancel").onClick(() => this.close())
			)
			.addButton((btn) =>
				btn
					.setButtonText("Connect")
					.setCta()
					.onClick(async () => {
						if (!pastedUrl.trim()) {
							new Notice("Paste the redirected URL first.");
							return;
						}
						try {
							btn.setDisabled(true);
							btn.setButtonText("Connecting...");
							await this.client.completeMobileOAuthFromUrl(
								pastedUrl,
								this.session
							);
							new Notice("Connected to Google Drive!");
							this.close();
							await this.onSuccess();
						} catch (err) {
							btn.setDisabled(false);
							btn.setButtonText("Connect");
							new Notice(
								`Sign-in failed: ${err instanceof Error ? err.message : String(err)}`
							);
						}
					})
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
