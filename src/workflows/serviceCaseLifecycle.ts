import crypto from "crypto";
import { z } from "zod";

export const CaseStageSchema = z.enum([
  "INTAKE",
  "ASSIGNED",
  "IN_PROGRESS",
  "AWAITING_APPROVAL",
  "RESOLVED",
  "CLOSED",
  "ESCALATED"
]);

export type CaseStage = z.infer<typeof CaseStageSchema>;

export const CasePrioritySchema = z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
export type CasePriority = z.infer<typeof CasePrioritySchema>;

export const SlaPolicySchema = z.object({
  priority: CasePrioritySchema,
  responseTargetMinutes: z.number().int().positive(),
  resolutionTargetMinutes: z.number().int().positive()
}).refine((p) => p.resolutionTargetMinutes >= p.responseTargetMinutes, {
  message: "resolutionTargetMinutes must be >= responseTargetMinutes"
});

export type SlaPolicy = z.infer<typeof SlaPolicySchema>;

export const CreateServiceCaseInputSchema = z.object({
  caseId: z.string().trim().min(1),
  channel: z.enum(["WEB", "EMAIL", "BRANCH", "API"]),
  category: z.string().trim().min(1),
  priority: CasePrioritySchema,
  customerId: z.string().trim().min(1),
  createdAtIso: z.string().datetime()
});

export type CreateServiceCaseInput = z.infer<typeof CreateServiceCaseInputSchema>;

export interface AuditEntry {
  eventId: string;
  fromStage: CaseStage | null;
  toStage: CaseStage;
  actor: string;
  atIso: string;
  note: string;
}

export interface ServiceCaseRecord {
  caseId: string;
  channel: "WEB" | "EMAIL" | "BRANCH" | "API";
  category: string;
  priority: CasePriority;
  customerId: string;
  stage: CaseStage;
  assignee: string | null;
  createdAtMs: number;
  firstResponseAtMs: number | null;
  resolvedAtMs: number | null;
  escalated: boolean;
  escalationReasons: string[];
  history: AuditEntry[];
}

export interface QueueSlaReport {
  evaluatedAtIso: string;
  totalCases: number;
  activeBacklog: number;
  escalatedCases: string[];
  breachedResponseCases: string[];
  breachedResolutionCases: string[];
  stageCounts: Record<CaseStage, number>;
  auditDigest: string;
}

const ALLOWED_TRANSITIONS: Record<CaseStage, ReadonlyArray<CaseStage>> = {
  INTAKE: ["ASSIGNED", "ESCALATED"],
  ASSIGNED: ["IN_PROGRESS", "AWAITING_APPROVAL", "ESCALATED"],
  IN_PROGRESS: ["AWAITING_APPROVAL", "RESOLVED", "ESCALATED"],
  AWAITING_APPROVAL: ["IN_PROGRESS", "RESOLVED", "ESCALATED"],
  RESOLVED: ["CLOSED", "IN_PROGRESS", "ESCALATED"],
  ESCALATED: ["ASSIGNED", "IN_PROGRESS", "AWAITING_APPROVAL", "RESOLVED"],
  CLOSED: []
};

export class CaseLifecycleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CaseLifecycleError";
  }
}

export class ServiceCaseLifecycleEngine {
  private readonly policies = new Map<CasePriority, SlaPolicy>();
  private readonly cases = new Map<string, ServiceCaseRecord>();

  constructor(slaPolicies: SlaPolicy[]) {
    if (!slaPolicies.length) {
      throw new CaseLifecycleError("At least one SLA policy is required");
    }
    for (const raw of slaPolicies) {
      const parsed = SlaPolicySchema.parse(raw);
      if (this.policies.has(parsed.priority)) {
        throw new CaseLifecycleError(`Duplicate SLA policy for priority ${parsed.priority}`);
      }
      this.policies.set(parsed.priority, parsed);
    }
  }

  public createCase(rawInput: CreateServiceCaseInput): ServiceCaseRecord {
    const input = CreateServiceCaseInputSchema.parse(rawInput);
    if (!this.policies.has(input.priority)) {
      throw new CaseLifecycleError(`No SLA policy configured for priority ${input.priority}`);
    }
    if (this.cases.has(input.caseId)) {
      throw new CaseLifecycleError(`Case ${input.caseId} already exists`);
    }

    const record: ServiceCaseRecord = {
      caseId: input.caseId,
      channel: input.channel,
      category: input.category,
      priority: input.priority,
      customerId: input.customerId,
      stage: "INTAKE",
      assignee: null,
      createdAtMs: Date.parse(input.createdAtIso),
      firstResponseAtMs: null,
      resolvedAtMs: null,
      escalated: false,
      escalationReasons: [],
      history: [
        {
          eventId: `create-${input.caseId}`,
          fromStage: null,
          toStage: "INTAKE",
          actor: "system",
          atIso: input.createdAtIso,
          note: `Registered via ${input.channel}`
        }
      ]
    };

    this.cases.set(input.caseId, record);
    return record;
  }

  public getCase(caseId: string): ServiceCaseRecord {
    const found = this.cases.get(caseId);
    if (!found) {
      throw new CaseLifecycleError(`Unknown case ${caseId}`);
    }
    return found;
  }

  public transitionCase(params: {
    caseId: string;
    eventId: string;
    targetStage: CaseStage;
    actor: string;
    atIso: string;
    assignee?: string;
    note?: string;
  }): { record: ServiceCaseRecord; idempotent: boolean } {
    const record = this.getCase(params.caseId);
    if (!params.eventId.trim() || !params.actor.trim()) {
      throw new CaseLifecycleError("eventId and actor must be non-empty");
    }
    const atMs = Date.parse(params.atIso);
    if (Number.isNaN(atMs)) {
      throw new CaseLifecycleError("atIso must be a valid ISO timestamp");
    }

    // Idempotent guard on repeated transition eventId
    if (record.history.some((entry) => entry.eventId === params.eventId)) {
      return { record, idempotent: true };
    }

    const target = CaseStageSchema.parse(params.targetStage);
    const allowed = ALLOWED_TRANSITIONS[record.stage];
    if (!allowed.includes(target)) {
      throw new CaseLifecycleError(`Invalid transition ${record.stage} -> ${target} for case ${record.caseId}`);
    }
    if (target === "ASSIGNED" && (!params.assignee || !params.assignee.trim())) {
      throw new CaseLifecycleError("assignee is required when transitioning to ASSIGNED");
    }

    const previousStage = record.stage;
    record.stage = target;
    if (params.assignee?.trim()) {
      record.assignee = params.assignee.trim();
    }
    if (record.firstResponseAtMs === null && (target === "ASSIGNED" || target === "IN_PROGRESS")) {
      record.firstResponseAtMs = atMs;
    }
    if (target === "RESOLVED") {
      record.resolvedAtMs = atMs;
    }
    if (target === "ESCALATED") {
      record.escalated = true;
      record.escalationReasons.push(params.note?.trim() || `Manual escalation by ${params.actor}`);
    }

    record.history.push({
      eventId: params.eventId,
      fromStage: previousStage,
      toStage: target,
      actor: params.actor.trim(),
      atIso: params.atIso,
      note: params.note?.trim() || ""
    });

    return { record, idempotent: false };
  }

  public evaluateSlaBacklog(nowIso: string): QueueSlaReport {
    const nowMs = Date.parse(nowIso);
    if (Number.isNaN(nowMs)) {
      throw new CaseLifecycleError("nowIso must be a valid ISO timestamp");
    }

    const stageCounts: Record<CaseStage, number> = {
      INTAKE: 0,
      ASSIGNED: 0,
      IN_PROGRESS: 0,
      AWAITING_APPROVAL: 0,
      RESOLVED: 0,
      CLOSED: 0,
      ESCALATED: 0
    };

    const breachedResponseCases: string[] = [];
    const breachedResolutionCases: string[] = [];
    const escalatedCases: string[] = [];

    for (const record of this.cases.values()) {
      const policy = this.policies.get(record.priority)!;
      const responseCutoffMs = record.createdAtMs + policy.responseTargetMinutes * 60_000;
      const resolutionCutoffMs = record.createdAtMs + policy.resolutionTargetMinutes * 60_000;

      const responseElapsed = record.firstResponseAtMs ?? nowMs;
      const resolutionElapsed = record.resolvedAtMs ?? nowMs;

      const responseBreached = responseElapsed > responseCutoffMs;
      const resolutionBreached = resolutionElapsed > resolutionCutoffMs && record.stage !== "CLOSED";

      if (responseBreached) {
        breachedResponseCases.push(record.caseId);
      }
      if (resolutionBreached) {
        breachedResolutionCases.push(record.caseId);
      }

      if ((responseBreached || resolutionBreached) && record.stage !== "RESOLVED" && record.stage !== "CLOSED") {
        if (!record.escalated) {
          record.escalated = true;
          const reason = resolutionBreached ? "SLA resolution target breached" : "SLA first-response target breached";
          record.escalationReasons.push(reason);
          if (record.stage !== "ESCALATED") {
            const fromStage = record.stage;
            record.stage = "ESCALATED";
            record.history.push({
              eventId: `auto-esc-${record.caseId}-${record.history.length}`,
              fromStage,
              toStage: "ESCALATED",
              actor: "sla-watchdog",
              atIso: nowIso,
              note: reason
            });
          }
        }
      }

      stageCounts[record.stage] += 1;
      if (record.escalated || record.stage === "ESCALATED") {
        escalatedCases.push(record.caseId);
      }
    }

    const activeBacklog =
      stageCounts.INTAKE +
      stageCounts.ASSIGNED +
      stageCounts.IN_PROGRESS +
      stageCounts.AWAITING_APPROVAL +
      stageCounts.ESCALATED;

    const digestPayload = {
      evaluatedAtIso: nowIso,
      totalCases: this.cases.size,
      activeBacklog,
      escalatedCases: [...escalatedCases].sort(),
      breachedResponseCases: [...breachedResponseCases].sort(),
      breachedResolutionCases: [...breachedResolutionCases].sort(),
      stageCounts
    };
    const auditDigest = crypto.createHash("sha256").update(JSON.stringify(digestPayload)).digest("hex");

    return {
      evaluatedAtIso: nowIso,
      totalCases: this.cases.size,
      activeBacklog,
      escalatedCases: escalatedCases.sort(),
      breachedResponseCases: breachedResponseCases.sort(),
      breachedResolutionCases: breachedResolutionCases.sort(),
      stageCounts,
      auditDigest
    };
  }
}
