import { describe, expect, it } from "vitest";
import type { WorkflowInstance } from "@dotbep/core";

function createInstance(
  trackedAsset: WorkflowInstance["trackedAsset"],
): WorkflowInstance {
  return {
    id: "instance-serialization-001",
    workflowId: "workflow-001",
    trackedAsset,
    currentNodeId: "node-review",
    status: "active",
    initiatedBy: "user-001",
    createdAt: "2026-12-07T10:00:00.000Z",
    updatedAt: "2026-12-07T11:00:00.000Z",
    history: [
      {
        type: "transition",
        id: "history-transition-001",
        edgeId: "edge-start-review",
        fromNodeId: "node-start",
        toNodeId: "node-review",
        trigger: {
          eventId: "event-submit",
          actor: "user-001",
          softwareId: "dotbep-test",
          payload: {
            comment: "Expediente enviado",
            approved: true,
            quantity: 12,
            metadata: {
              source: "compatibility-test",
              tags: ["bim", "workflow"],
            },
          },
        },
        actor: "user-001",
        timestamp: "2026-12-07T10:10:00.000Z",
        auto: false,
        notes: "Inicio de revisión",
      },
      {
        type: "automationAttempt",
        id: "history-automation-001",
        nodeId: "node-review",
        automationId: "automation-001",
        timestamp: "2026-12-07T10:20:00.000Z",
        success: false,
        error: "Error controlado de prueba",
      },
      {
        type: "automationRevert",
        id: "history-revert-001",
        fromNodeId: "node-review",
        toNodeId: "node-review",
        actor: "system",
        timestamp: "2026-12-07T10:21:00.000Z",
      },
      {
        type: "effectExecution",
        id: "history-effect-001",
        effectId: "effect-notification",
        fromEdgeId: "edge-start-review",
        timestamp: "2026-12-07T10:22:00.000Z",
        success: false,
        error: "Notificación no enviada",
      },
      {
        type: "cancellation",
        id: "history-cancellation-001",
        actor: "user-002",
        reason: "Registro de variante para compatibilidad",
        timestamp: "2026-12-07T10:23:00.000Z",
      },
      {
        type: "transitionDenied",
        id: "history-denied-001",
        reason: "INVALID_PAYLOAD",
        actor: "user-003",
        eventId: "event-invalid",
        timestamp: "2026-12-07T10:24:00.000Z",
      },
    ],
  } satisfies WorkflowInstance;
}

function jsonRoundTrip<T>(value: T): T {
  const serialized = JSON.stringify(value);

  if (serialized === undefined) {
    throw new Error("JSON.stringify devolvió undefined");
  }

  return JSON.parse(serialized) as T;
}

describe("WorkflowInstance JSON compatibility", () => {
  it("preserves all six history record variants", () => {
    const instance = createInstance({
      source: "internal",
      type: "deliverable",
      id: "deliverable-001",
    });

    const recovered = jsonRoundTrip(instance);

    expect(recovered).toEqual(instance);
    expect(recovered.history).toHaveLength(6);

    expect(recovered.history.map((entry) => entry.type)).toEqual([
      "transition",
      "automationAttempt",
      "automationRevert",
      "effectExecution",
      "cancellation",
      "transitionDenied",
    ]);
  });

  it("preserves an internal trackedAsset", () => {
    const instance = createInstance({
      source: "internal",
      type: "deliverable",
      id: "deliverable-002",
    });

    expect(jsonRoundTrip(instance).trackedAsset).toEqual(
      instance.trackedAsset,
    );
  });

  it("preserves an external trackedAsset", () => {
    const instance = createInstance({
      source: "external",
      url: "https://example.invalid/expediente/001",
      label: "Expediente externo",
    });

    expect(jsonRoundTrip(instance).trackedAsset).toEqual(
      instance.trackedAsset,
    );
  });

  it("preserves history order, timestamps and nested event payload", () => {
    const instance = createInstance({
      source: "internal",
      type: "deliverable",
      id: "deliverable-003",
    });

    const recovered = jsonRoundTrip(instance);

    expect(recovered.history).toEqual(instance.history);

    const transition = recovered.history[0];

    expect(transition.type).toBe("transition");

    if (transition.type === "transition") {
      expect(transition.trigger.payload).toEqual({
        comment: "Expediente enviado",
        approved: true,
        quantity: 12,
        metadata: {
          source: "compatibility-test",
          tags: ["bim", "workflow"],
        },
      });
    } else {
      throw new Error("La primera entrada debería ser transition");
    }
  });

  it("preserves absence of optional instance fields", () => {
    const instance = createInstance({
      source: "internal",
      type: "deliverable",
      id: "deliverable-004",
    });

    const recovered = jsonRoundTrip(instance);

    expect("parentInstanceId" in recovered).toBe(false);
    expect("parentNodeId" in recovered).toBe(false);
  });

  it("rejects BigInt payloads during JSON serialization", () => {
    const value = {
      eventId: "event-bigint",
      payload: {
        amount: BigInt(9007199254740991),
      },
    };

    expect(() => JSON.stringify(value)).toThrow();
  });

  it("rejects circular payloads during JSON serialization", () => {
    const payload: Record<string, unknown> = {};
    payload.self = payload;

    const value = {
      eventId: "event-circular",
      payload,
    };

    expect(() => JSON.stringify(value)).toThrow();
  });

  it("detects silent loss of undefined payload properties", () => {
    const value = {
      eventId: "event-undefined",
      payload: {
        comment: "Prueba",
        optionalValue: undefined,
      },
    };

    const recovered = jsonRoundTrip(value);

    expect(
      Object.prototype.hasOwnProperty.call(value.payload, "optionalValue"),
    ).toBe(true);

    expect(
      Object.prototype.hasOwnProperty.call(
        recovered.payload,
        "optionalValue",
      ),
    ).toBe(false);

    expect(JSON.stringify(recovered)).not.toContain("optionalValue");
  });
});
