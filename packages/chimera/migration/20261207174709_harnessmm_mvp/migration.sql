CREATE TABLE `harnessmm_bank` (
	`graph_hash` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`turn_key` text NOT NULL,
	`route_hash` text NOT NULL,
	`epoch` text NOT NULL,
	`anchor_hash` text NOT NULL,
	`plan_json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_brief_evidence` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`graph_hash` text NOT NULL,
	`certificate_id` text NOT NULL,
	`commitment_index` integer,
	`commitment_hash` text,
	`tool` text NOT NULL,
	`exit_code` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_callback` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`turn_key` text NOT NULL,
	`route_hash` text NOT NULL,
	`epoch` text NOT NULL,
	`tool` text NOT NULL,
	`args_hash` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_certificate` (
	`id` text PRIMARY KEY,
	`graph_hash` text NOT NULL,
	`decision_id` text NOT NULL,
	`predecessor_receipt` text NOT NULL,
	`exact_args_json` text NOT NULL,
	`tool_receipt_hash` text NOT NULL,
	`bypassed_callback_id` text NOT NULL,
	`guard_json` text NOT NULL,
	`slow_calls_before` integer NOT NULL,
	`slow_calls_after` integer NOT NULL,
	`verified_absent` integer NOT NULL,
	`epoch` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_node` (
	`graph_hash` text NOT NULL,
	`node_id` text NOT NULL,
	`state` text NOT NULL,
	`call_id` text,
	`receipt_hash` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT `harnessmm_node_pk` PRIMARY KEY(`graph_hash`, `node_id`)
);
--> statement-breakpoint
CREATE TABLE `harnessmm_prefix` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`segment_key` text NOT NULL,
	`segment_hash` text NOT NULL,
	`prefix_hash` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_request` (
	`id` text PRIMARY KEY,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`call_id` text,
	`category` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`kind` text NOT NULL,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`status` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `harnessmm_usage` (
	`id` text PRIMARY KEY,
	`request_id` text NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`input_tokens` integer NOT NULL,
	`cache_read` integer NOT NULL,
	`cache_write` integer NOT NULL,
	`output_tokens` integer NOT NULL,
	`reasoning_tokens` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `harnessmm_bank_key_idx` ON `harnessmm_bank` (`session_id`,`turn_key`,`route_hash`,`epoch`);--> statement-breakpoint
CREATE INDEX `harnessmm_brief_evidence_graph_idx` ON `harnessmm_brief_evidence` (`graph_hash`,`created_at`);--> statement-breakpoint
CREATE INDEX `harnessmm_callback_session_idx` ON `harnessmm_callback` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `harnessmm_certificate_graph_idx` ON `harnessmm_certificate` (`graph_hash`,`created_at`);--> statement-breakpoint
CREATE INDEX `harnessmm_certificate_callback_idx` ON `harnessmm_certificate` (`bypassed_callback_id`);--> statement-breakpoint
CREATE INDEX `harnessmm_prefix_session_idx` ON `harnessmm_prefix` (`session_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `harnessmm_request_session_idx` ON `harnessmm_request` (`session_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `harnessmm_request_call_idx` ON `harnessmm_request` (`call_id`);--> statement-breakpoint
CREATE INDEX `harnessmm_usage_session_idx` ON `harnessmm_usage` (`session_id`,`created_at`);