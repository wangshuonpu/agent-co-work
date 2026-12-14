import { z } from 'zod';
import { planDepths } from '../shared/plan-graph.js';

const text = (length: number) => z.string().trim().max(length);
const name = text(100).min(1, '请填写名称');
const key = z.string().min(1).max(100);
export const roomRoleInput = z.object({
  name, description: text(500).default(''), memberIds: z.array(key).max(1000),
});
export const personInput = z.object({ name, role: z.enum(['admin', 'member']) });
export const identityInput = z.object({ personId: key });
const domainWorkflow = z.object({
  keywords: z.array(text(100).min(1)).max(20).default([]), applyToAll: z.boolean().default(false),
  steps: z.array(z.object({
    key, title: name, dependsOn: z.array(key).max(12).default([]), requiresReview: z.boolean().default(false),
    reviewerRoles: z.array(name).max(20).optional(), reviewerNames: z.array(name).max(20).optional(),
  }).strict().refine((step) => step.requiresReview || (!step.reviewerNames?.length && !step.reviewerRoles?.length), '请对指定审核人的步骤开启人审')).min(1).max(12),
}).strict().superRefine((flow, ctx) => {
  try { planDepths(flow.steps); }
  catch (error) { ctx.addIssue({ code: 'custom', message: error instanceof Error ? error.message : '无效的流程依赖' }); }
});
export const skillInput = z.object({ name, content: text(24000).min(1, '请上传或填写 Skill 内容'), workflow: domainWorkflow.optional() });
export const memoryInput = z.object({
  title: name, content: text(10000).min(1, '请填写记忆内容'), version: z.number().int().positive().optional(),
});
export const toolInput = z.object({
  name, url: z.url({ protocol: /^https?$/ }).max(2000).refine((raw) => {
    if (!URL.canParse(raw)) return false;
    const url = new URL(raw);
    return !url.username && !url.password && !url.hash && !url.search;
  }, '请输入不含凭据、参数和片段的 HTTP MCP 地址'),
  toolName: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/),
  tokenEnv: z.string().regex(/^COWORK_MCP_TOKEN_[A-Z0-9_]{1,64}$/).optional(),
}).strict();
const skillRefs = z.array(z.object({ id: key, version: z.number().int().positive() })).max(20).optional();
export const runnerKey = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
export const agentInput = z.object({
  execution: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('server') }),
    z.object({ mode: z.literal('runner'), runnerId: runnerKey }),
  ]).optional(),
  name, description: text(1000).default(''),
  capabilities: z.array(text(60).min(1)).max(20).default([]),
  instructions: text(16000).default(''), skill: text(24000).default(''), skillRefs, toolRefs: skillRefs, model: text(100).default(''),
});
export const teamInput = z.object({
  name, description: text(1000).default(''), leadId: key,
  workerIds: z.array(key).max(20).default([]),
  instructions: text(16000).default(''), skill: text(24000).default(''), skillRefs, toolRefs: skillRefs,
  knowledge: text(24000).default(''),
  shareMaterials: z.boolean().default(true),
});
export const roomInput = z.object({ name, teamId: key, people: z.array(key).max(100).default([]) });
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const fileRefInput = z.object({ roomId: key.nullable(), id: key, version: z.number().int().positive() }).strict();
const upload = z.object({
  name, mime: text(100), base64: z.base64().min(1).max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
}).strict();
export const personalFileInput = upload.extend({ expectedVersion: z.number().int().positive().optional() });
export const messageInput = z.object({
  attachments: z.array(z.union([fileRefInput, upload])).max(10).optional(),
  text: text(12000).default(''), targetId: key.nullable().default(null),
  replyId: key.nullable().default(null), mentionIds: z.array(key).max(50).default([]), clientKey: key,
}).refine(({ text, attachments }) => text || attachments?.length, '请输入消息或添加附件')
  .refine(({ attachments = [] }) => attachments.reduce((bytes, file) =>
    bytes + ('base64' in file ? Buffer.byteLength(file.base64, 'base64') : 0), 0) <= MAX_FILE_BYTES,
  '单条消息的本地附件合计不能超过 5 MB');
export const stepInput = z.object({
  key, title: name, instructions: text(12000).min(1), acceptance: text(2000).default(''),
  capability: text(60).default(''), agentId: key.nullable().default(null),
  dependsOn: z.array(key).max(12).default([]), requiresReview: z.boolean().default(false),
  reviewerRoleIds: z.array(key).max(50).optional(), reviewerId: key.nullable().default(null), reviewerIds: z.array(key).optional(), reviewAll: z.boolean().optional(),
  resourceIds: z.array(key).max(20).default([]),
});
export const planInput = z.object({
  title: name, goal: text(12000).min(1), steps: z.array(stepInput).min(1).max(12), workflowIds: z.array(key).max(20).optional(),
});
export const reviewInput = z.object({
  decision: z.enum(['approve', 'reject']), feedback: text(8000).default(''),
  attempt: z.number().int().positive(), artifactVersion: z.number().int().positive(),
});
export const artifactRevisionInput = reviewInput.pick({ attempt: true, artifactVersion: true }).extend({
  stepId: key, feedback: text(8000).min(1),
});
export type ArtifactRevisionInput = z.infer<typeof artifactRevisionInput>;

export const resourceInput = z.object({
  name, kind: z.enum(['file', 'memory']).default('file'), mime: text(100).default('text/markdown'),
  text: z.string().max(MAX_FILE_BYTES).optional(),
  base64: z.string().max(Math.ceil(MAX_FILE_BYTES / 3) * 4).optional(),
  expectedVersion: z.number().int().positive().optional(),
}).refine((entry) => (entry.text === undefined) !== (entry.base64 === undefined), '请选择一种资料内容');
export const teamResourceInput = resourceInput.safeExtend({
  kind: z.literal('file').default('file'), description: text(800).default(''),
  text: z.never().optional(),
  base64: z.base64().min(1, '请选择要上传的文件').max(Math.ceil(MAX_FILE_BYTES / 3) * 4),
});
export const versionInput = z.coerce.number().int().positive();
