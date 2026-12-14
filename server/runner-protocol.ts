import { z } from 'zod';
import type { RunRequest } from './runtime.js';
import { memoryInput } from './validation.js';

export type RunnerAssignment = Pick<RunRequest, 'system' | 'prompt' | 'model' | 'mcpTools'> & {
  runId: string;
  agentId: string;
  role: 'lead' | 'worker';
  tools: { readResource: boolean; readMemory: boolean; saveTaskMemory: boolean };
};

const usageInput = z.object({
  inputTokens: z.number().optional(), outputTokens: z.number().optional(), cacheReadTokens: z.number().optional(),
  cacheWriteTokens: z.number().optional(), durationApiMs: z.number().optional(), costUsd: z.number().optional(), turns: z.number().optional(),
});

export const runnerUpdatesInput = z.object({
  text: z.string().max(150_000).optional(),
  observations: z.array(z.object({
    kind: z.enum(['runtime_ready', 'first_text', 'model_turn', 'model_generation', 'api_retry', 'model_error',
      'tool_started', 'tool_complete', 'tool_failed', 'tool_result_received', 'result']),
    detail: z.object({
      model: z.string().optional(), tool: z.string().optional(), toolError: z.string().optional(),
      usage: usageInput.optional(), result: z.string().optional(), stopReason: z.string().optional(),
    }).optional(),
    trace: z.object({
      startedAt: z.iso.datetime().optional(), input: z.unknown().optional(), output: z.unknown().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    }).optional(),
  })).max(24),
});
export type RunnerUpdates = z.infer<typeof runnerUpdatesInput>;

export const runnerToolInput = z.discriminatedUnion('name', [
  z.object({ name: z.literal('readResource'), resourceId: z.string().max(100) }),
  z.object({ name: z.literal('readMemory'), memoryId: z.string().max(100) }),
  z.object({ name: z.literal('saveTaskMemory'), note: memoryInput.extend({
    suggestedScope: z.enum(['team', 'agent']).optional(),
  }) }),
]);
export type RunnerTool = z.infer<typeof runnerToolInput>;
export const runnerResultInput = z.object({ text: z.string().trim().min(1).max(150_000) });
