export type Role = 'admin' | 'member';
export type RoomRole = {
  id: string; name: string; description: string; memberIds: string[]; version: number;
};
export const ALL_MEMBERS = 'all-members';
export type ReviewRole = Pick<RoomRole, 'id' | 'name' | 'memberIds'>;
export type Person = { id: string; name: string; role: Role };
export type AuthMode = 'demo' | 'invite';
export type InvitePerson = Person & { account: 'unregistered' | 'active' | 'disabled'; username: string | null };
export type RunnerConnection = { state: 'online' | 'busy' | 'offline' | 'unseen'; lastSeenAt: string | null };
export type RoomRunnerStatus = { state: RunnerConnection['state'] | 'missing' | 'invalid' | 'unauthorized' };
export type RunnerDevice = RunnerConnection & { id: string; name: string; expiresAt: string; revokedAt: string | null; roomIds: string[] };

export type SkillRef = { id: string; version: number };
export type DomainWorkflow = {
  keywords: string[];
  applyToAll: boolean;
  steps: { key: string; title: string; dependsOn: string[]; requiresReview: boolean; reviewerNames?: string[]; reviewerRoles?: string[] }[];
};
export type Skill = SkillRef & { name: string; content: string; workflow?: DomainWorkflow };

export const READ_MATERIAL_TOOL = { id: 'read-material', version: 1, name: '读取群聊资料', kind: 'builtin' } as const;
export type McpTool = SkillRef & { kind: 'mcp'; name: string; url: string; toolName: string; tokenEnv?: string };
export type Tool = typeof READ_MATERIAL_TOOL | McpTool;

export type AgentExecution = { mode: 'server' } | { mode: 'runner'; runnerId: string };

export type AgentInput = {
  execution?: AgentExecution;
  name: string;
  description: string;
  capabilities: string[];
  instructions: string;
  skill: string;
  skillRefs?: SkillRef[];
  toolRefs?: SkillRef[];
  model: string;
};

export type Agent = AgentInput & { id: string; version: number };
export type TeamInput = {
  name: string;
  description: string;
  leadId: string;
  workerIds: string[];
  instructions: string;
  skill: string;
  skillRefs?: SkillRef[];
  toolRefs?: SkillRef[];
  knowledge: string;
  shareMaterials: boolean;
};

export type Team = TeamInput & { id: string; version: number; agents: Agent[] };
export type Room = {
  id: string;
  ownerId?: string;
  name: string;
  teamName: string;
  teamVersion: number;
  teamId?: string;
  createdAt: string;
  unreadMentions?: number;
  latestMentionMessageId?: string | null;
  latestMentionSeq?: number | null;
};
export type RoomAgent = AgentInput & {
  id: string;
  definitionId: string;
  version: number;
  role: 'lead' | 'worker';
};
export type ReviewRequest = { stepId: string; attempt: number; artifactVersion: number; reviewerIds: string[] };
export type FileRef = { roomId: string | null; id: string; version: number };
export type AttachmentInput = FileRef | { name: string; mime: string; base64: string };
export type MessageAttachment = Pick<Resource, 'id' | 'version' | 'name'>;
export type LibraryItem = Resource & (
  | { visibility: 'private'; roomId: null; roomName: null }
  | { visibility: 'room'; roomId: string; roomName: string }
);
export type Message = {
  attachments?: MessageAttachment[];
  id: string;
  seq: number;
  authorId: string | null;
  authorType: 'person' | 'agent' | 'system';
  authorName: string;
  text: string;
  targetId: string | null;
  replyId: string | null;
  planId: string | null;
  mentionIds?: string[];
  reviewRequest?: ReviewRequest;
  createdAt: string;
};

export type MemoryScope = 'team' | 'agent' | 'task';
export type MemoryVersion = { version: number; title: string; content: string; author: string; createdAt: string };
export type MemoryInput = Pick<MemoryVersion, 'title' | 'content'> & { version?: number };
export type Memory = MemoryVersion & { id: string; scope: MemoryScope; sourcePlanId: string | null;
  suggestedScope: 'team' | 'agent' | null; suggestedAgentId: string | null };
export type MemorySuggestion = Memory & { planId: string; planTitle: string };
export type LegacyAgentMemory = Memory & { teamName: string };

export type ResourceKind = 'file' | 'memory' | 'artifact';
export type Resource = {
  id: string;
  name: string;
  kind: ResourceKind;
  mime: string;
  version: number;
  updatedAt: string;
  authorName: string;
  size: number;
};
export type TeamResource = Resource & { description: string };
export type ResourceVersion = {
  name?: string;
  version: number;
  mime: string;
  size: number;
  createdAt: string;
  authorName: string;
};

export type StepInput = {
  key: string;
  title: string;
  instructions: string;
  acceptance: string;
  capability: string;
  agentId: string | null;
  dependsOn: string[];
  requiresReview: boolean;
  reviewerRoleIds?: string[];
  reviewerId?: string | null;
  reviewerIds?: string[];
  reviewAll?: boolean;
  resourceIds: string[];
};
export function reviewMembers(step: Pick<StepInput, 'reviewerId' | 'reviewerIds'>): string[] {
  return [...new Set(step.reviewerIds ?? (step.reviewerId ? [step.reviewerId] : []))];
}

export type PlanInput = { title: string; goal: string; steps: StepInput[]; workflowIds?: string[] };
export type StepStatus = 'draft' | 'pending' | 'queued' | 'running' | 'review' | 'complete' | 'failed' | 'cancelled';
export const stepArtifactName = (title: string) => `${title}.md`;
export function pendingReviewers(step: Step): string[] {
  if (step.status !== 'review') return [];
  const approved = new Set(step.reviews.filter((review) => review.decision === 'approve'
    && review.attempt === step.attempt && review.artifactVersion === step.artifactVersion).map(({ reviewerId }) => reviewerId));
  return step.reviewerIds.filter((id) => !approved.has(id));
}
export type Step = StepInput & {
  reviewRoles?: ReviewRole[];
  reviewerIds: string[];
  id: string;
  status: StepStatus;
  runnerId?: string | null;
  attempt: number;
  artifactId: string | null;
  artifactVersion: number | null;
  error: string | null;
  reviews: Review[];
};

export type Review = {
  id: string;
  attempt: number;
  artifactVersion: number;
  reviewerId: string;
  reviewerName: string;
  decision: 'approve' | 'reject';
  feedback: string;
  createdAt: string;
};
export type Plan = {
  id: string;
  title: string;
  goal: string;
  version: number;
  status: 'draft' | 'active' | 'complete';
  archivedAt?: string;
  workflows?: (SkillRef & { name: string })[];
  createdAt: string;
  steps: Step[];
};
export type ChatJob = {
  id: string;
  runnerId?: string | null;
  agentId: string;
  messageId: string;
  status: 'queued' | 'running' | 'failed';
  error: string | null;
  runId: string | null;
  runStatus: AgentRunStatus | null;
  startedAt: string | null;
  timeoutMs: number | null;
  phase: AgentRunEventKind | null;
};
export type LiveReply = {
  jobId: string;
  agentId: string;
  stepId: string | null;
  attempt: number | null;
  text: string;
  done: boolean;
  activity?: StepActivity;
  lastTool?: { name: string; status: 'succeeded' | 'failed'; error?: string };
  modelStopReason?: string;
};
export type StepActivity = 'waiting' | 'processing' | 'reading' | 'read' | 'read_failed' | 'retrying' | 'writing';
export type AgentRunStatus = 'running' | 'complete' | 'failed' | 'timeout' | 'interrupted' | 'cancelled';
export type AgentRunEventKind = 'started' | 'request' | 'demo_response' | 'runtime_ready' | 'first_text' | 'model_turn'
  | 'model_generation' | 'api_retry' | 'model_error' | 'tool_started' | 'tool_complete' | 'tool_failed' | 'tool_result_received'
  | 'result' | 'complete' | 'failed' | 'timeout' | 'interrupted' | 'cancelled';
export type AgentUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationApiMs?: number;
  costUsd?: number;
  turns?: number;
};
export type AgentRunEventTrace = {
  startedAt?: string;
  input?: unknown;
  output?: unknown;
  metadata?: Record<string, unknown>;
};
export type AgentRunEvent = {
  id: number;
  kind: AgentRunEventKind;
  createdAt: string;
  detail: { model?: string; tool?: string; toolError?: string; usage?: AgentUsage; result?: string; stopReason?: string };
  trace?: AgentRunEventTrace;
};
export type AgentRunTrace = {
  input?: { system: string; prompt: string } | null;
  output?: string | null;
};
export type AgentRunDetail = {
  run: AgentRun;
  events: AgentRunEvent[];
  trace?: AgentRunTrace;
};
export type AgentRunDetailResponse = AgentRunDetail & { langfuseEnabled: boolean };
export type AgentRun = {
  id: string;
  jobId: string;
  agentId: string;
  agentName: string;
  kind: 'chat' | 'step';
  messageId: string | null;
  stepId: string | null;
  stepTitle: string | null;
  attempt: number;
  runtime: 'sdk' | 'cli' | 'demo' | null;
  model: string | null;
  status: AgentRunStatus;
  startedAt: string;
  finishedAt: string | null;
  timeoutMs: number | null;
  idleTimeoutMs: number | null;
  error: string | null;
  exportStatus: 'disabled' | 'pending' | 'sent' | 'failed';
  exportError?: string | null;
  traceUrl: string | null;
};
export type RoomSnapshot = {
  room: Room;
  members: Person[];
  roles: RoomRole[];
  canManageRoles: boolean;
  agents: RoomAgent[];
  messages: Message[];
  resources: Resource[];
  plans: Plan[];
  chatJobs: ChatJob[];
  cursor: number;
};
