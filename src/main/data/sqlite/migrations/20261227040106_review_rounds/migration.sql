CREATE TABLE `__new_profile_settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	CONSTRAINT "profile_settings_review_rounds" CHECK("key" != 'reviewRounds' OR (json_type("value") = 'integer' AND json_extract("value", '$') BETWEEN 1 AND 10)),
	CONSTRAINT "profile_settings_key" CHECK("key" IN ('setupComplete','checkForUpdates','agyPluginOfferAnswered','hooks','agentHooks','restoreSessions','showNewChildren','closeFinishedAgents','wakeOrchestrator','wakeIntervalMinutes','concurrentChildren','reviewRounds','defaultAgent','recentRepositoryDays','unreadChildMinutes','autoRemoveMergedWorktrees','showPullRequests','showNestedRepositoryNames','middleClickPaste','copyOnSelect','terminalClipboardWrites','forges','forgeHosts','agents','agentArguments','worktreeLocation','panelColor','interfaceTheme','interfaceScale','terminalFontSize','terminalFont','terminalTheme','terminalCursorStyle','terminalCursorBlink','sound','codeFolder')),
	CONSTRAINT "profile_settings_json" CHECK(json_valid("value")),
	CONSTRAINT "profile_settings_boolean" CHECK("key" NOT IN ('setupComplete','checkForUpdates','agyPluginOfferAnswered','hooks','restoreSessions','closeFinishedAgents','wakeOrchestrator','autoRemoveMergedWorktrees','showPullRequests','showNestedRepositoryNames','middleClickPaste','copyOnSelect','terminalClipboardWrites','terminalCursorBlink') OR json_type("value") IN ('true','false')),
	CONSTRAINT "profile_settings_child_placement" CHECK("key" != 'showNewChildren' OR COALESCE(json_extract("value", '$') IN ('always','never','orchestrator'), 0)),
	CONSTRAINT "profile_settings_location" CHECK("key" != 'worktreeLocation' OR COALESCE(json_extract("value", '$') IN ('root','adjacent'), 0)),
	CONSTRAINT "profile_settings_cursor_style" CHECK("key" != 'terminalCursorStyle' OR COALESCE(json_extract("value", '$') IN ('block','bar','underline'), 0)),
	CONSTRAINT "profile_settings_panel" CHECK("key" != 'panelColor' OR COALESCE(json_extract("value", '$') IN ('vivid','subtle','plain'), 0))
) STRICT;
--> statement-breakpoint
INSERT INTO `__new_profile_settings`(`key`, `value`) SELECT `key`, `value` FROM `profile_settings`;--> statement-breakpoint
DROP TABLE `profile_settings`;--> statement-breakpoint
ALTER TABLE `__new_profile_settings` RENAME TO `profile_settings`;--> statement-breakpoint
CREATE TRIGGER `profile_settings_insert` AFTER INSERT ON `profile_settings` BEGIN INSERT INTO `_changes` (`table_name`) VALUES ('profile_settings'); END;--> statement-breakpoint
CREATE TRIGGER `profile_settings_update` AFTER UPDATE ON `profile_settings` BEGIN INSERT INTO `_changes` (`table_name`) VALUES ('profile_settings'); END;--> statement-breakpoint
CREATE TRIGGER `profile_settings_delete` AFTER DELETE ON `profile_settings` BEGIN INSERT INTO `_changes` (`table_name`) VALUES ('profile_settings'); END;
