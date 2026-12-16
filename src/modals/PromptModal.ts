import { App, Modal, Setting } from "obsidian";

export class PromptModal extends Modal {
	private titleText: string;
	private placeholder: string;
	private initialValue: string;
	private submitLabel: string;
	private onSubmit: (value: string) => void | Promise<void>;

	constructor(
		app: App,
		options: {
			title: string;
			placeholder?: string;
			initialValue?: string;
			submitLabel?: string;
			onSubmit: (value: string) => void | Promise<void>;
		}
	) {
		super(app);
		this.titleText = options.title;
		this.placeholder = options.placeholder ?? "";
		this.initialValue = options.initialValue ?? "";
		this.submitLabel = options.submitLabel ?? "Confirm";
		this.onSubmit = options.onSubmit;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h3", { text: this.titleText });

		let value = this.initialValue;

		const setting = new Setting(contentEl).addText((text) => {
			text.setPlaceholder(this.placeholder)
				.setValue(this.initialValue)
				.onChange((v) => {
					value = v;
				});
			text.inputEl.style.width = "100%";
			text.inputEl.addEventListener("keydown", async (e) => {
				if (e.key === "Enter") {
					e.preventDefault();
					const trimmed = value.trim();
					if (trimmed) {
						this.close();
						await this.onSubmit(trimmed);
					}
				}
			});
			setTimeout(() => text.inputEl.focus(), 20);
		});
		setting.settingEl.style.borderTop = "none";

		new Setting(contentEl)
			.addButton((btn) =>
				btn.setButtonText("Cancel").onClick(() => this.close())
			)
			.addButton((btn) =>
				btn
					.setButtonText(this.submitLabel)
					.setCta()
					.onClick(async () => {
						const trimmed = value.trim();
						if (trimmed) {
							this.close();
							await this.onSubmit(trimmed);
						}
					})
			);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}
