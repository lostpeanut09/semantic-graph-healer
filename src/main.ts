import { Plugin } from 'obsidian';
import { COMMANDS } from './commands';
import { SemanticGraphHealerSettingTab } from './settings';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema } from './types';

export default class SemanticGraphHealerPlugin extends Plugin {
	override async onload() {
		this.settings = parseJsonSafe(await this.loadData(), settingsSchema, DEFAULT_SETTINGS);
		this.addSettingTab(new SemanticGraphHealerSettingTab(this.app, this));
		for (const cmd of COMMANDS) {
			this.addCommand(cmd);
		}
	}

	override onunload() {}
}
