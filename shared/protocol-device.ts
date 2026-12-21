/**
 * 设备中心 / 群组 / Hub 任务的跨端协议类型（server 与 web、桌面、手机共用）。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */
import type { PlanStep } from "./protocol.js";

/**
 * 设备中心 / 群组 / Hub 任务的跨端协议类型（server 与 web、桌面、手机共用）。
 * 从 protocol.ts 按域拆出；protocol.ts 继续作为统一出口。
 */

export interface DeviceTaskActivity {
	phase: "model" | "tool" | "waiting";
	text?: string;
	toolName?: string;
}
export interface DeviceTaskProgress extends DeviceTaskActivity {
	taskId: string;
	botId: string;
	attemptId: string;
	sequence: number;
}

export interface DeviceTaskPlanReadyFrame {
	type: "task_plan_ready";
	taskId: string;
	botId: string;
	attemptId: string;
	plan: {
		state: "ready";
		steps: PlanStep[];
		summary?: string;
	};
}

export interface DeviceTaskPlanAckFrame {
	type: "task_plan_ack";
	taskId: string;
	botId: string;
	attemptId: string;
	accepted: boolean;
}

export type DeviceTaskEventKind =
	| "user_message"
	| "bot_request"
	| "bot_reply"
	| "worker_result"
	| "execution_started"
	| "execution_completed"
	| "execution_failed"
	| "execution_interrupted"
	| "attention_requested"
	| "attention_resolved"
	| "delivery_recorded"
	| "review_recorded"
	| "conversation_closed"
	| "task_updated";
export interface DeviceTaskEvent {
	id: string;
	sequence: number;
	type: DeviceTaskEventKind;
	taskId?: string;
	sourceId: string;
	createdAt: number;
	text?: string;
}
export interface DeviceTaskReportedProgress {
	taskId: string;
	botId: string;
	updatedAt: number;
	provenance: "bot_reported";
	constraints: string[];
	progress: string;
	blockers: string[];
	nextSteps: string[];
}
export interface DeviceTaskState {
	revision: number;
	objective: string;
	currentTaskId: string;
	phase: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted" | "closed";
	latestRequest?: { taskId: string; sourceId: string; text: string };
	blocker?: { attentionId: string; taskId: string; question: string };
	lastOutcome?: { taskId: string; status: "completed" | "failed" | "interrupted"; text?: string };
	decisions: {
		attentionId: string;
		messageId: string;
		taskId: string;
		question?: string;
		answer?: string;
		questionTruncated?: boolean;
		answerTruncated?: boolean;
	}[];
	artifacts: { deliveryId: string; taskId: string }[];
	reported?: DeviceTaskReportedProgress;
}
export interface DeviceTaskUpdateRequest {
	sourceBotId: string;
	parentTaskId: string;
	expectedRevision: number;
	constraints?: string[];
	progress?: string;
	blockers?: string[];
	nextSteps?: string[];
}
export interface DeviceTaskStateResponse {
	taskState: DeviceTaskState;
	events: DeviceTaskEvent[];
}

export interface DeviceTaskClaim {
	taskId: string;
	attemptId: string;
	botId: string;
	leaseToken?: string;
	leaseGeneration?: number;
}
export interface DeviceTaskClaimResult {
	taskId: string;
	attemptId: string;
	accepted: boolean;
	reason?: string;
}
export interface DeviceTaskLeaseRenew {
	taskId: string;
	attemptId: string;
	botId: string;
	leaseToken?: string;
	leaseGeneration?: number;
	activitySequence?: number;
	hasActivity: boolean;
}
export interface DeviceTaskLeaseResult {
	taskId: string;
	attemptId: string;
	accepted: boolean;
	reason?: string;
}

export type DeviceExecutionMode = "chat" | "code";

export interface DeviceArtifactProducer {
	deviceId: string;
	botId: string;
	taskId: string;
	attemptId: string;
	contractDigest?: string;
	manifestDigest?: string;
}

export interface DeviceArtifactBaseline {
	repositoryId: string;
	commit: string;
}

export interface DeviceArtifact {
	id: string;
	digest: string;
	producer: DeviceArtifactProducer;
	baseline?: DeviceArtifactBaseline;
	inputTree?: string;
	outputTree?: string;
	patchBase64?: string;
	patchSha256?: string;
	createdAt: number;
}

export interface DeviceWorkContractInput {
	id?: string;
	revision?: number;
	executionMode?: DeviceExecutionMode;
	goal?: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
}

export interface DeviceWorkContract {
	id: string;
	revision: number;
	digest: string;
	executionMode: DeviceExecutionMode;
	goal: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
	createdAt?: number;
}

export interface ContextManifest {
	version: 1;
	digest: string;
	contractId: string;
	contractRevision: number;
	contractDigest: string;
	executionPolicy?: { deviceId: string; botId: string; botRevision: number };
	context: unknown;
	taskState?: unknown;
	inputs?: unknown;
	policyRef?: string;
	truncationBudget?: number;
	createdAt: number;
}

export interface DeviceTaskEventFrame {
	type: "task_event";
	taskId: string;
	botId: string;
	attemptId: string;
	status: "running" | "completed" | "failed" | "interrupted";
	leaseToken?: string;
	leaseGeneration?: number;
	report?: string;
	error?: string;
	reportMetadata?: DeviceTaskReportMetadata;
	fingerprint?: string;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
}
export type DeviceTaskResultRejectReasonCode = "terminal_conflict" | "attempt_expired" | "legacy_lease_missing";
export interface DeviceTaskResultAck {
	taskId: string;
	attemptId: string;
	status: "completed" | "failed" | "interrupted";
	fingerprint?: string;
	accepted: boolean;
	reason?: string;
	permanent?: boolean;
	reasonCode?: DeviceTaskResultRejectReasonCode;
	contractDigest?: string;
	manifestDigest?: string;
	artifactDigest?: string;
}
export interface DeviceTaskResultAckFrame extends DeviceTaskResultAck {
	type: "task_result_ack";
}

export type DeviceDeliveryCheckInput = {
	command: string;
	status: "passed" | "failed" | "not_run";
	result?: string;
	exitCode?: number;
};
export type DeviceDeliveryCheck = DeviceDeliveryCheckInput & { source: "bot_reported" };
export interface DeviceDeliveryArtifactRef {
	artifactTaskId: string;
	attemptId: string;
	artifactId: string;
	artifactDigest: string;
	contractId: string;
	contractRevision: number;
	contractDigest: string;
	manifestDigest: string;
	baselineCommit: string;
	repositoryId: string;
	inputTree: string;
	outputTree: string;
}
export interface DeviceReviewCriterionResult {
	criterionIndex: number;
	verdict: "met" | "not_met";
	evidence: string;
}
export interface DeviceDeliveryRequest {
	sourceBotId: string;
	parentTaskId: string;
	idempotencyKey: string;
	artifactTaskId?: string;
	repository?: string;
	baseCommit?: string;
	commit?: string;
	branch?: string;
	summary: string;
	checks: DeviceDeliveryCheckInput[];
	limitations?: string[];
}
export interface DeviceDelivery extends Omit<
	DeviceDeliveryRequest,
	"sourceBotId" | "parentTaskId" | "idempotencyKey" | "checks" | "limitations" | "repository" | "baseCommit"
> {
	repository: string;
	baseCommit: string;
	artifactRef?: DeviceDeliveryArtifactRef;
	acceptanceCriteria?: string[];
	id: string;
	conversationId: string;
	accountId: string;
	roomId: string;
	botId: string;
	taskId: string;
	checks: DeviceDeliveryCheck[];
	limitations: string[];
	createdAt: number;
}
export interface DeviceReviewRequest {
	sourceBotId?: string;
	parentTaskId?: string;
	idempotencyKey: string;
	deliveryId: string;
	commit?: string;
	artifactDigest?: string;
	integrationId?: string;
	verificationDigest?: string;
	criteriaResults?: DeviceReviewCriterionResult[];
	verdict: "accepted" | "changes_requested";
	summary: string;
}
export interface DeviceReview extends Pick<
	DeviceReviewRequest,
	| "deliveryId"
	| "commit"
	| "verdict"
	| "summary"
	| "artifactDigest"
	| "integrationId"
	| "verificationDigest"
	| "criteriaResults"
> {
	artifactRef?: DeviceDeliveryArtifactRef;
	id: string;
	conversationId: string;
	accountId: string;
	roomId: string;
	reviewer: { type: "human" | "bot"; id: string };
	createdAt: number;
}
export interface DeviceHumanAttention {
	id: string;
	taskId: string;
	kind: "answer" | "decision";
	question: string;
	createdAt: number;
}
export interface DeviceConversation {
	taskState?: DeviceTaskState;
	attention?: DeviceHumanAttention;
	closed?: boolean;
	sourceBotId?: string;
	sourceConversationId?: string;
	parentTaskId?: string;
	id: string;
	accountId: string;
	roomId: string;
	botId: string;
	deviceId: string;
	botRevision: number;
	name: string;
	rootTaskId: string;
	dispatchDepth: number;
	latestTaskId: string;
	createdAt: number;
	updatedAt: number;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted" | "closed";
	latestDelivery?: DeviceDelivery;
	latestReview?: DeviceReview;
	deliveryCount: number;
	reviewCount: number;
	deliverySummaryTruncated?: boolean;
	latestIntegration?: DeviceIntegration;
	integrationCount?: number;
}
export interface DeviceConversationListResponse {
	conversations: DeviceConversation[];
}
export interface DeviceConversationDetailResponse {
	conversation: DeviceConversation;
	deliveries: DeviceDelivery[];
	reviews: DeviceReview[];
	integrations?: DeviceIntegration[];
}
export interface DeviceDeliveryResponse {
	delivery: DeviceDelivery;
}
export interface DeviceReviewResponse {
	review: DeviceReview;
}

// Global Resource Leases & Room Lock Info

export interface RoomActiveLock {
	lockKey: string;
	roomId: string;
	taskId: string;
	botId: string;
	deviceId?: string;
	acquiredAt: number;
	expiresAt: number;
}

export interface RoomLockWaiter {
	taskId: string;
	roomId: string;
	botId: string;
	lockKeys: string[];
	queuedAt: number;
}

export interface RoomLockInfo {
	roomId: string;
	activeLocks: RoomActiveLock[];
	waitingQueue: RoomLockWaiter[];
}

export interface RoomTaskCreateInput {
	text?: string;
	targetBotId?: string;
	targetBotIds?: string[];
	resourceLocks?: string[];
	kind?: "message" | "request" | "reply";
	requestId?: string;
	parentTaskId?: string;
	idempotencyKey?: string;
	planOnly?: boolean;
	replyToMessageId?: string;
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContractInput | DeviceWorkContract;
	goal?: string;
	constraints?: string[];
	acceptanceCriteria?: string[];
	baseline?: DeviceArtifactBaseline;
	inputArtifacts?: DeviceArtifact[];
	policyRef?: string;
	truncationBudget?: number;
}

export interface BlackboardSection {
	id: string;
	title: string;
	content: string;
	updatedAt: number;
	updatedBy: { type: "human" | "bot"; id: string; name: string };
}

export interface GroupBlackboard {
	version: number;
	updatedAt: number;
	updatedBy: { type: "human" | "bot"; id: string; name: string };
	title?: string;
	content: string;
	sections?: Record<string, BlackboardSection>;
}

export type GroupWebhookEventType = "message" | "task_completed" | "task_failed" | "delivery";

export interface GroupWebhook {
	id: string;
	roomId: string;
	name: string;
	type: "incoming" | "outgoing";
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
	token?: string;
	allowBotTrigger?: boolean;
	url?: string;
	secret?: string;
	events?: GroupWebhookEventType[];
	relayViaHub?: boolean;
}

/** 设备中心本地 Bot 注册表条目（宿主 `/api/local/bots` 与 Web 设备中心共用）。 */
export interface LocalBot {
	id: string;
	name: string;
	description: string;
	systemPrompt: string;
	cwd: string;
	model?: { provider: string; modelId: string };
	tools: string[];
	skills: string[];
	mcpServers: string[];
	enabled: boolean;
	/** 是否使用全局系统提示词（缺省为 true：沿用全局模板/规则；false：仅使用 Bot 自身提示词及必要环境段）。 */
	useGlobalPrompt?: boolean;
	/** 显式勾选的系统提示词来源段（未设时按 useGlobalPrompt 推导默认集合）。 */
	promptSections?: string[];
	revision: number;
	/**
	 * 身份元数据（存量数据 / 迁移包兼容）：Bot registry 不按它自动调度。
	 * 常驻由宿主 `plugins.alwaysOn` 承接，定时由 `schedule` 工具承接；这里只留痕，
	 * 不要在 UI 或工具里把它当成已接线的能力。见 docs/archive/agent-bot-design.md §8.2。
	 */
	trigger?: "on_demand" | "always_on" | "scheduled";
	/** 身份来源与修订：谁写的 systemPrompt、被改写几次。 */
	identity?: { authoredBy: "human" | "model"; authoredAt: number; modelRevision: number };
}

export interface DeviceTaskToolLifecycleFrame {
	type: "task_tool_lifecycle";
	taskId: string;
	botId: string;
	attemptId: string;
	sequence?: number;
	toolName: string;
	phase: "start" | "progress" | "end" | "failed";
	callId?: string;
	summary?: string;
	parametersPreview?: Record<string, unknown>;
	outputSnippet?: string;
	durationMs?: number;
}

export interface DeviceTaskJournalEntry {
	id: string;
	sequence: number;
	timestamp: number;
	taskId: string;
	botId: string;
	attemptId: string;
	type: "progress" | "tool_start" | "tool_progress" | "tool_end" | "tool_failed" | "status" | "error";
	phase?: "queued" | "running" | "waiting" | "completed" | "failed" | "interrupted";
	toolName?: string;
	toolCallId?: string;
	summary?: string;
	output?: string;
	parametersPreview?: Record<string, unknown>;
	reason?: string;
	metadata?: Record<string, string | number | boolean>;
}

export interface DeviceTaskJournalPage {
	taskId: string;
	items: DeviceTaskJournalEntry[];
	nextCursor?: string;
	hasMore: boolean;
	totalEvents: number;
	truncated: boolean;
	droppedCount: number;
	cursorExpired?: boolean;
	corrupted?: boolean;
	journalUnavailable?: boolean;
}

export interface DeviceTaskReportLocation {
	role: "hub" | "device";
	reportRef: string;
}

export interface DeviceTaskReportMetadata {
	sha256?: string;
	totalBytes: number;
	missing: boolean;
	rejected: boolean;
	uploadPending: boolean;
	publicError?: "report_quota_exceeded" | "report_missing" | "report_upload_pending";
}

export interface DeviceTaskReportMeta {
	taskId: string;
	attemptId: string;
	roomId: string;
	accountId: string;
	createdAt: number;
	updatedAt: number;
	totalBytes: number;
	totalChunks: number;
	receivedChunks: number;
	storageLocation: DeviceTaskReportLocation;
	quotaLimit: number;
	quotaExceeded: boolean;
	rejected: boolean;
	complete: boolean;
	sha256?: string;
	uploadPending?: boolean;
	missing?: boolean;
	publicError?: DeviceTaskReportMetadata["publicError"];
}

export interface DeviceTask {
	id: string;
	roomId: string;
	accountId: string;
	deviceId: string;
	botId: string;
	botName?: string;
	deviceName?: string;
	text: string;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted";
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContract;
	contextManifest?: ContextManifest;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
	resourceLocks?: string[];
	blockReason?: DeviceTaskBlockReason;
	blockReasonDetail?: string;
	createdAt: number;
	updatedAt: number;
	attemptId: string;
	parentTaskId?: string;
	conversationId?: string;
	queuedReason?: string;
	interruptedReason?: string;
	report?: string;
	attenuatedTools?: string[];
	dependsOnTaskId?: string;
}

export interface HubTask {
	id: string;
	attemptId: string;
	roomId: string;
	accountId: string;
	deviceId: string;
	botId: string;
	botRevision: number;
	text: string;
	status: "queued" | "waiting" | "running" | "completed" | "failed" | "interrupted";
	createdAt: number;
	updatedAt: number;
	executionMode?: DeviceExecutionMode;
	contract?: DeviceWorkContract;
	contextManifest?: ContextManifest;
	artifact?: DeviceArtifact;
	executionCompleted?: boolean;
	artifactProduced?: boolean;
	sourceBotId?: string;
	sourceConversationId?: string;
	conversationId?: string;
	parentTaskId?: string;
	rootTaskId?: string;
	dispatchDepth?: number;
	dispatchCount?: number;
	kind?: "message" | "request" | "reply" | "result";
	requestId?: string;
	resultOfTaskId?: string;
	resume?: boolean;
	planOnly?: boolean;
	resourceLocks?: string[];
	blockReason?: DeviceTaskBlockReason;
	blockReasonDetail?: string;
	report?: string;
	error?: string;
	reportMetadata?: DeviceTaskReportMetadata;
	cancelRequested?: boolean;
	stopConfirmed?: boolean;
	outcomeFingerprint?: string;
	outcomeCanonicalFingerprint?: string;
	terminalAcceptedLeaseGeneration?: number;
	leaseToken?: string;
	leaseGeneration?: number;
	lastHeartbeatAt?: number;
	recoveryUntil?: number;
	attenuatedTools?: string[];
	dependsOnTaskId?: string;
	[key: string]: unknown;
}

export interface DeviceTaskDetails {
	task: DeviceTask;
	reportMeta?: DeviceTaskReportMeta;
	latestProgress?: DeviceTaskProgress;
	interactionCount: number;
	interactions: {
		id: string;
		kind: string;
		question?: string;
		resolved: boolean;
		decision?: string;
	}[];
	deliveries: {
		id: string;
		commit?: string;
		artifactRef?: DeviceDeliveryArtifactRef;
		branch?: string;
		summary: string;
		passed: boolean;
		reportedCheckCount?: number;
	}[];
	journalUnavailable?: boolean;
}

export type DeviceIntegrationStatus =
	| "preparing"
	| "prepared"
	| "conflict"
	| "verifying"
	| "verified"
	| "applying"
	| "applied"
	| "cancelling"
	| "failed"
	| "cancelled";

export interface DeviceIntegrationValidationCommand {
	command: string;
	status: "pending" | "running" | "passed" | "failed";
	exitCode?: number;
	output?: string;
}

export interface DeviceIntegrationVerificationPlan {
	commands: string[];
	digest: string;
	authorizedByAccountId: string;
	authorizedAt: number;
}
export interface DeviceIntegrationVerificationResult {
	command: string;
	status: "passed" | "failed";
	exitCode: number;
	outputDigest: string;
	outputPreview: string;
}
export interface DeviceIntegrationVerificationFacts {
	planDigest: string;
	artifactDigest?: string;
	materializedCommit: string;
	treeBefore: string;
	treeAfter: string;
	results: DeviceIntegrationVerificationResult[];
}
export interface DeviceIntegrationVerification extends DeviceIntegrationVerificationFacts {
	digest: string;
	verifiedAt: number;
}
export type DeviceGitObjectFormat = "sha1" | "sha256";
export interface DevicePublishIntentFacts {
	version: 1;
	id: string;
	accountId: string;
	roomId: string;
	conversationId: string;
	integrationId: string;
	targetDeviceId: string;
	targetBotId: string;
	targetBotRevision: number;
	actor: { accountId: string; botId?: string; botRevision?: number; botDeviceId?: string; taskId?: string };
	repositoryId: string;
	objectFormat: DeviceGitObjectFormat;
	targetRef: string;
	expectedOld: string;
	preparedTree: string;
	materializedCommit: string;
	createdAt: number;
	delivery: { id: string; commit?: string; artifactRef?: DeviceDeliveryArtifactRef };
	review: DeviceReview;
	verificationPlan: DeviceIntegrationVerificationPlan;
	verification: DeviceIntegrationVerification;
}
export interface DevicePublishIntent extends DevicePublishIntentFacts {
	digest: string;
	candidateSha: string;
}
export interface DevicePublishReceipt {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	outcome: "applied";
	proof: "cas_exit" | "target_exact" | "target_descendant";
	observedAt: number;
	targetSha?: string;
}
export interface DevicePublishObservation {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	observedAt: number;
	target: "candidate" | "descendant" | "expected_old" | "other" | "missing" | "unknown";
	targetSha?: string;
	phase: "absent" | "prepared" | "cas_started" | "cas_rejected" | "applied" | "closed" | "unknown";
	retryable: boolean;
	error?: string;
}
export interface DevicePublishStop {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
	closed: boolean;
	stopConfirmed: boolean;
	pastEffect: "applied" | "not_applied" | "unknown";
	fencedAt: number;
	stoppedAt?: number;
}
export interface DevicePublicationResult {
	status: "applied" | "pending" | "cancelled";
	publishReceipt?: DevicePublishReceipt;
	publishObservation?: DevicePublishObservation;
	publishStop?: DevicePublishStop;
	cleanupPending?: boolean;
}
export interface DeviceIntegrationResumeRequest {
	intentId: string;
	intentDigest: string;
	candidateSha: string;
}
export interface DeviceIntegration {
	id: string;
	accountId: string;
	roomId: string;
	conversationId: string;
	deliveryId: string;
	commit?: string;
	reviewId?: string;
	artifactRef?: DeviceDeliveryArtifactRef;
	materializedCommit?: string;
	preparedTree?: string;
	objectFormat?: DeviceGitObjectFormat;
	repositoryId?: string;
	publishIntent?: DevicePublishIntent;
	publishReceipt?: DevicePublishReceipt;
	publishObservation?: DevicePublishObservation;
	publishStop?: DevicePublishStop;
	verificationPlan?: DeviceIntegrationVerificationPlan;
	verification?: DeviceIntegrationVerification;
	targetBotId: string;
	targetBotRevision: number;
	targetDeviceId?: string;
	targetBranch: string;
	expectedTargetSha: string;
	newCommitSha?: string;
	status: DeviceIntegrationStatus;
	conflicts?: string[];
	diff?: string;
	validationCommands: DeviceIntegrationValidationCommand[];
	error?: string;
	cleanupPending?: boolean;
	verificationMayBeRunning?: boolean;
	currentOpId?: string;
	createdAt: number;
	updatedAt: number;
}

export interface DeviceIntegrationPrepareRequest {
	deliveryId: string;
	targetBotId: string;
	targetBranch?: string;
	idempotencyKey?: string;
}

export interface DeviceIntegrationVerifyRequest {
	commands: string[];
}

export interface DeviceIntegrationApplyRequest {
	expectedTargetSha: string;
}

export interface DeviceIntegrationResponse {
	integration: DeviceIntegration;
}

export interface DeviceIntegrationListResponse {
	integrations: DeviceIntegration[];
	canResumePublication?: boolean;
}

export interface DeviceExecutionSettings {
	maxActiveTasks: number;
	maxWaitingTasks: number;
	starvationThresholdMs: number;
	maxSkipsBeforeStarvation: number;
	maxDispatchDepth: number;
	maxDispatchBudget: number;
	allowBotMentions: boolean;
	groupContextBytes: number;
	groupRetentionLimit: number;
	fileSyncMaxBytes: number;
	fileSyncMaxFiles: number;
	fileSyncStagedBytes: number;
	resourceLockDefaultTtlMs: number;
	blackboardMaxBytes: number;
	taskReportExcerptBytes?: number;
	maxResourceLocksPerTask?: number;
	botMentionBudgetPerTurn?: number;
}

export type DeviceTaskBlockReason =
	| "none"
	| "max_concurrency_reached"
	| "bot_busy"
	| "workspace_conflict"
	| "workspace_blocked"
	| "room_fairness_yield"
	| "resource_locked"
	| "dependency"
	| "dependency_waiting";

export type DeviceBlockedTaskReason = "unconfirmed_stop" | "workspace_blocked";

export interface DeviceWaitingTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	queuedAt: number;
	queuePosition: number;
	blockReason: DeviceTaskBlockReason;
	blockReasonDetail: string;
	cancelable: boolean;
}

export interface DeviceRunningTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	startedAt: number;
}

export interface DeviceBlockedTaskSnapshot {
	taskId: string;
	attemptId: string;
	roomId: string;
	botId: string;
	reason: DeviceBlockedTaskReason;
}
export interface DeviceTaskSchedulerSnapshot {
	settings: DeviceExecutionSettings;
	activeCount: number;
	waitingCount: number;
	blockedCount: number;
	running: DeviceRunningTaskSnapshot[];
	waiting: DeviceWaitingTaskSnapshot[];
	blocked: DeviceBlockedTaskSnapshot[];
}
export interface DeviceFileTransferProgress {
	transferId: string;
	roomId: string;
	sourceBotId: string;
	targetBotId: string;
	status: "staging" | "staged" | "applied" | "cancelled" | "failed";
	totalBytes: number;
	transferredBytes: number;
	totalFiles: number;
	completedFiles: number;
	totalChunks: number;
	receivedChunks: number[];
	percent: number;
	error?: string;
}
export interface DeviceFileTransferPreviewItem {
	path: string;
	size: number;
	sha256: string;
	baseline: string | null;
	status: "create" | "identical" | "conflict";
}
