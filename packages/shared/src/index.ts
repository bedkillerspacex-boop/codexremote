import { z } from "zod";

export const hookEventSchema = z.object({
  eventId: z.string().min(1),
  deviceId: z.string().optional(),
  sessionId: z.string().min(1),
  hookName: z.string().min(1),
  timestamp: z.string().min(1),
  cwd: z.string().optional(),
  payload: z.unknown(),
  requiresDecision: z.boolean().default(false)
});

export const clientCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("sendPrompt"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    prompt: z.string().min(1),
    sequence: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal("approvalDecision"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    approvalId: z.string().min(1),
    approved: z.boolean(),
    reason: z.string().optional(),
    sequence: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal("interruptTurn"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    sequence: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal("syncThreads"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    sequence: z.number().int().nonnegative()
  }),
  z.object({
    type: z.literal("readThread"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    sequence: z.number().int().nonnegative()
  })
]);

export const agentEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("agentStatus"),
    deviceId: z.string().min(1),
    status: z.enum(["online", "offline", "busy", "error"]),
    detail: z.string().optional()
  }),
  z.object({
    type: z.literal("codexEvent"),
    event: hookEventSchema
  }),
  z.object({
    type: z.literal("commandResult"),
    commandId: z.string().min(1),
    sessionId: z.string().min(1),
    ok: z.boolean(),
    output: z.string().optional(),
    error: z.string().optional()
  })
]);

export type HookEvent = z.infer<typeof hookEventSchema>;
export type ClientCommand = z.infer<typeof clientCommandSchema>;
export type AgentEvent = z.infer<typeof agentEventSchema>;

export type ServerToClientMessage =
  | { type: "hello"; userId: string }
  | { type: "sessionEvent"; event: HookEvent }
  | { type: "deviceStatus"; deviceId: string; online: boolean; detail?: string }
  | { type: "approvalUpdated"; approvalId: string; approved: boolean; reason?: string }
  | { type: "commandResult"; commandId: string; sessionId: string; ok: boolean; output?: string; error?: string };

export type ServerToAgentMessage =
  | { type: "hello"; deviceId: string }
  | { type: "command"; command: ClientCommand };
