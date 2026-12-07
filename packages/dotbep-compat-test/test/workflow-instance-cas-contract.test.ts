import { describe, expect, it } from "vitest";
import type { WorkflowInstance } from "@dotbep/core";

type VersionToken = string;

interface VersionedInstance {
  instance: WorkflowInstance;
  version: VersionToken;
}

class InstanceVersionConflictError extends Error {
  readonly code = "INSTANCE_VERSION_CONFLICT";

  constructor(
    readonly instanceId: string,
    readonly expectedVersion: VersionToken | null,
    readonly actualVersion: VersionToken | null,
  ) {
    super(
      `Instance version conflict for ${instanceId}: expected ${expectedVersion}, actual ${actualVersion}`,
    );
    this.name = "InstanceVersionConflictError";
  }
}

/**
 * Executable prototype of the proposed compare-and-swap contract.
 * This is deliberately an in-memory contract test, not an @dotbep/core adapter.
 */
class InMemoryCasStore {
  private readonly rows = new Map<string, VersionedInstance>();

  async getVersionedInstance(
    instanceId: string,
  ): Promise<VersionedInstance | null> {
    const row = this.rows.get(instanceId);
    return row ? structuredClone(row) : null;
  }

  async saveVersionedInstance(
    instance: WorkflowInstance,
    expectedVersion: VersionToken | null,
  ): Promise<VersionToken> {
    const current = this.rows.get(instance.id);
    const actualVersion = current?.version ?? null;

    if (actualVersion !== expectedVersion) {
      throw new InstanceVersionConflictError(
        instance.id,
        expectedVersion,
        actualVersion,
      );
    }

    const nextVersion = current
      ? String(Number(current.version) + 1)
      : "1";

    this.rows.set(instance.id, {
      instance: structuredClone(instance),
      version: nextVersion,
    });

    return nextVersion;
  }

  async deleteVersionedInstance(
    instanceId: string,
    expectedVersion: VersionToken,
  ): Promise<void> {
    const current = this.rows.get(instanceId);
    const actualVersion = current?.version ?? null;

    if (actualVersion !== expectedVersion) {
      throw new InstanceVersionConflictError(
        instanceId,
        expectedVersion,
        actualVersion,
      );
    }

    this.rows.delete(instanceId);
  }
}

function createInstance(): WorkflowInstance {
  return {
    id: "cas-instance-001",
    workflowId: "workflow-test-001",
    trackedAsset: {
      source: "internal",
      type: "deliverable",
      id: "deliverable-001",
    },
    currentNodeId: "review",
    status: "active",
    history: [],
    createdAt: "2026-12-07T19:00:00.000Z",
    updatedAt: "2026-12-07T19:00:00.000Z",
    initiatedBy: "test-user",
  };
}

describe("Proposed VersionedInstanceStore compare-and-swap contract", () => {
  it("allows only one of two concurrent writers using the same version", async () => {
    const store = new InMemoryCasStore();
    const initial = createInstance();

    const initialVersion = await store.saveVersionedInstance(initial, null);
    expect(initialVersion).toBe("1");

    const [readerA, readerB] = await Promise.all([
      store.getVersionedInstance(initial.id),
      store.getVersionedInstance(initial.id),
    ]);

    expect(readerA?.version).toBe("1");
    expect(readerB?.version).toBe("1");

    const writerA = structuredClone(readerA!.instance);
    writerA.currentNodeId = "approved";

    const writerB = structuredClone(readerB!.instance);
    writerB.currentNodeId = "returned";

    const outcomes = await Promise.all([
      store.saveVersionedInstance(writerA, readerA!.version).then(
        (version) => ({ kind: "saved" as const, version }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      store.saveVersionedInstance(writerB, readerB!.version).then(
        (version) => ({ kind: "saved" as const, version }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
    ]);

    const saved = outcomes.filter((outcome) => outcome.kind === "saved");
    const rejected = outcomes.filter((outcome) => outcome.kind === "rejected");

    expect(saved).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    if (rejected[0]?.kind !== "rejected") {
      throw new Error("Expected exactly one rejected stale writer");
    }

    expect(rejected[0].error).toBeInstanceOf(InstanceVersionConflictError);
    expect(
      (rejected[0].error as InstanceVersionConflictError).code,
    ).toBe("INSTANCE_VERSION_CONFLICT");

    const persisted = await store.getVersionedInstance(initial.id);
    expect(persisted?.version).toBe("2");
    expect(["approved", "returned"]).toContain(
      persisted?.instance.currentNodeId,
    );
  });

  it("accepts a subsequent write when the winning writer uses its new version", async () => {
    const store = new InMemoryCasStore();
    const instance = createInstance();

    const version1 = await store.saveVersionedInstance(instance, null);
    const read1 = await store.getVersionedInstance(instance.id);

    const update1 = structuredClone(read1!.instance);
    update1.currentNodeId = "review-2";
    const version2 = await store.saveVersionedInstance(update1, version1);

    const update2 = structuredClone(update1);
    update2.currentNodeId = "completed";
    const version3 = await store.saveVersionedInstance(update2, version2);

    expect(version2).toBe("2");
    expect(version3).toBe("3");

    const persisted = await store.getVersionedInstance(instance.id);
    expect(persisted?.version).toBe("3");
    expect(persisted?.instance.currentNodeId).toBe("completed");
  });

  it("treats a null expected version as insert-only and rejects duplicate creation", async () => {
    const store = new InMemoryCasStore();
    const instance = createInstance();

    await store.saveVersionedInstance(instance, null);

    await expect(
      store.saveVersionedInstance(instance, null),
    ).rejects.toBeInstanceOf(InstanceVersionConflictError);
  });

  it("requires the current version to delete an instance", async () => {
    const store = new InMemoryCasStore();
    const instance = createInstance();

    const version = await store.saveVersionedInstance(instance, null);

    await expect(
      store.deleteVersionedInstance(instance.id, "stale-token"),
    ).rejects.toBeInstanceOf(InstanceVersionConflictError);

    await store.deleteVersionedInstance(instance.id, version);
    expect(await store.getVersionedInstance(instance.id)).toBeNull();
  });
});
