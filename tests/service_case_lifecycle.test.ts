import { describe, it, expect } from "vitest";
import {
  CaseLifecycleError,
  ServiceCaseLifecycleEngine,
  SlaPolicy
} from "../src/workflows/serviceCaseLifecycle.js";

const DEFAULT_POLICIES: SlaPolicy[] = [
  { priority: "CRITICAL", responseTargetMinutes: 15, resolutionTargetMinutes: 120 },
  { priority: "HIGH", responseTargetMinutes: 60, resolutionTargetMinutes: 480 },
  { priority: "MEDIUM", responseTargetMinutes: 240, resolutionTargetMinutes: 1440 }
];

describe("Service Case Lifecycle & SLA Escalation Engine", () => {
  it("validates policy configuration and duplicate guards", () => {
    expect(() => new ServiceCaseLifecycleEngine([])).toThrow(CaseLifecycleError);
    expect(() => new ServiceCaseLifecycleEngine([
      { priority: "HIGH", responseTargetMinutes: 120, resolutionTargetMinutes: 60 }
    ])).toThrow();
    expect(() => new ServiceCaseLifecycleEngine([
      { priority: "HIGH", responseTargetMinutes: 30, resolutionTargetMinutes: 60 },
      { priority: "HIGH", responseTargetMinutes: 45, resolutionTargetMinutes: 90 }
    ])).toThrow(CaseLifecycleError);

    const engine = new ServiceCaseLifecycleEngine(DEFAULT_POLICIES);
    expect(() =>
      engine.createCase({
        caseId: "CASE-404",
        channel: "API",
        category: "billing_dispute",
        priority: "LOW",
        customerId: "cust-1",
        createdAtIso: "2026-12-21T00:00:00.000Z"
      })
    ).toThrow(CaseLifecycleError);
  });

  it("executes full happy-path lifecycle with idempotent replay protection", () => {
    const engine = new ServiceCaseLifecycleEngine(DEFAULT_POLICIES);
    engine.createCase({
      caseId: "CASE-1001",
      channel: "WEB",
      category: "device_repair",
      priority: "HIGH",
      customerId: "cust-nz-42",
      createdAtIso: "2026-12-21T00:00:00.000Z"
    });

    const assign1 = engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-1",
      targetStage: "ASSIGNED",
      actor: "dispatcher",
      assignee: "tech-ana",
      atIso: "2026-12-21T00:15:00.000Z"
    });
    expect(assign1.idempotent).toBe(false);
    expect(assign1.record.assignee).toBe("tech-ana");

    // Replay same eventId is idempotent
    const replay = engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-1",
      targetStage: "ASSIGNED",
      actor: "dispatcher",
      assignee: "tech-ana",
      atIso: "2026-12-21T00:15:00.000Z"
    });
    expect(replay.idempotent).toBe(true);
    expect(replay.record.history).toHaveLength(2);

    engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-2",
      targetStage: "IN_PROGRESS",
      actor: "tech-ana",
      atIso: "2026-12-21T00:30:00.000Z"
    });
    engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-3",
      targetStage: "AWAITING_APPROVAL",
      actor: "tech-ana",
      atIso: "2026-12-21T01:00:00.000Z",
      note: "Quote sent for replacement power module"
    });
    engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-4",
      targetStage: "RESOLVED",
      actor: "tech-ana",
      atIso: "2026-12-21T03:00:00.000Z"
    });
    engine.transitionCase({
      caseId: "CASE-1001",
      eventId: "evt-5",
      targetStage: "CLOSED",
      actor: "qa-lead",
      atIso: "2026-12-21T03:30:00.000Z"
    });

    const summary = engine.evaluateSlaBacklog("2026-12-21T04:00:00.000Z");
    expect(summary.totalCases).toBe(1);
    expect(summary.activeBacklog).toBe(0);
    expect(summary.stageCounts.CLOSED).toBe(1);
    expect(summary.breachedResponseCases).toEqual([]);
    expect(summary.breachedResolutionCases).toEqual([]);
    expect(summary.auditDigest).toHaveLength(64);
  });

  it("enforces transition guards and required assignee", () => {
    const engine = new ServiceCaseLifecycleEngine(DEFAULT_POLICIES);
    engine.createCase({
      caseId: "CASE-ERR",
      channel: "BRANCH",
      category: "service_fault",
      priority: "CRITICAL",
      customerId: "cust-2",
      createdAtIso: "2026-12-21T00:00:00.000Z"
    });

    expect(() =>
      engine.transitionCase({
        caseId: "CASE-ERR",
        eventId: "e1",
        targetStage: "RESOLVED",
        actor: "ops",
        atIso: "2026-12-21T00:05:00.000Z"
      })
    ).toThrow(CaseLifecycleError);

    expect(() =>
      engine.transitionCase({
        caseId: "CASE-ERR",
        eventId: "e2",
        targetStage: "ASSIGNED",
        actor: "ops",
        atIso: "2026-12-21T00:05:00.000Z"
      })
    ).toThrow(CaseLifecycleError);

    expect(() => engine.getCase("MISSING")).toThrow(CaseLifecycleError);
  });

  it("auto-escalates ageing SLA response and resolution breaches deterministically", () => {
    const engine = new ServiceCaseLifecycleEngine(DEFAULT_POLICIES);

    // Case A: CRITICAL, unresponded after 30m (response target = 15m)
    engine.createCase({
      caseId: "CASE-CRIT-1",
      channel: "EMAIL",
      category: "interconnect_outage",
      priority: "CRITICAL",
      customerId: "carrier-7",
      createdAtIso: "2026-12-21T00:00:00.000Z"
    });

    // Case B: HIGH, responded on time at 20m, still unresolved at 9h (resolution target = 8h)
    engine.createCase({
      caseId: "CASE-HIGH-2",
      channel: "WEB",
      category: "firmware_fault",
      priority: "HIGH",
      customerId: "workshop-9",
      createdAtIso: "2026-12-21T00:00:00.000Z"
    });
    engine.transitionCase({
      caseId: "CASE-HIGH-2",
      eventId: "e-h1",
      targetStage: "ASSIGNED",
      actor: "lead",
      assignee: "eng-sam",
      atIso: "2026-12-21T00:20:00.000Z"
    });

    const report = engine.evaluateSlaBacklog("2026-12-21T09:00:00.000Z");
    expect(report.totalCases).toBe(2);
    expect(report.activeBacklog).toBe(2);
    expect(report.stageCounts.ESCALATED).toBe(2);
    expect(report.breachedResponseCases).toEqual(["CASE-CRIT-1"]);
    expect(report.breachedResolutionCases).toEqual(["CASE-CRIT-1", "CASE-HIGH-2"]);
    expect(report.escalatedCases).toEqual(["CASE-CRIT-1", "CASE-HIGH-2"]);
    expect(engine.getCase("CASE-CRIT-1").history.at(-1)?.actor).toBe("sla-watchdog");
  });
});
