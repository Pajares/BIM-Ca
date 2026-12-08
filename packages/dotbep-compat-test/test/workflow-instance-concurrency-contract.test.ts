import { describe, it, expect } from "vitest";
import type { WorkflowInstance } from "@dotbep/core";

interface VersionedInstance {
  instance: WorkflowInstance;
  version: number;
}

class VersionConflictError extends Error {
  constructor(
    public readonly expectedVersion: number,
    public readonly actualVersion: number
  ) {
    super(
      `Version conflict: expected ${expectedVersion}, actual ${actualVersion}`
    );
    this.name = "VersionConflictError";
  }
}

class InMemoryVersionedStore {
  private rows = new Map<string, VersionedInstance>();

  async seed(instance: WorkflowInstance): Promise<void> {
    this.rows.set(instance.id, {
      instance: structuredClone(instance),
      version: 1,
    });
  }

  async getVersionedInstance(
    instanceId: string
  ): Promise<VersionedInstance | null> {
    const row = this.rows.get(instanceId);
    return row ? structuredClone(row) : null;
  }

  async saveInstance(
    instance: WorkflowInstance,
    expectedVersion: number
  ): Promise<number> {
    const current = this.rows.get(instance.id);

    if (!current) {
      throw new Error("INSTANCE_NOT_FOUND");
    }

    if (current.version !== expectedVersion) {
      throw new VersionConflictError(
        expectedVersion,
        current.version
      );
    }

    const nextVersion = current.version + 1;

    this.rows.set(instance.id, {
      instance: structuredClone(instance),
      version: nextVersion,
    });

    return nextVersion;
  }
}

function createInstance(): WorkflowInstance {
  return {
    id: "concurrency-instance-001",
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

describe("VersionedInstanceStore: contrato de concurrencia", () => {
  it("rechaza la segunda escritura basada en una version obsoleta", async () => {
    const store = new InMemoryVersionedStore();
    await store.seed(createInstance());

    const [readerA, readerB] = await Promise.all([
      store.getVersionedInstance("concurrency-instance-001"),
      store.getVersionedInstance("concurrency-instance-001"),
    ]);

    expect(readerA).not.toBeNull();
    expect(readerB).not.toBeNull();
    expect(readerA!.version).toBe(1);
    expect(readerB!.version).toBe(1);

    const writerA = structuredClone(readerA!.instance);
    writerA.currentNodeId = "approved";

    const writerB = structuredClone(readerB!.instance);
    writerB.currentNodeId = "rejected";

    const versionAfterA = await store.saveInstance(
      writerA,
      readerA!.version
    );

    expect(versionAfterA).toBe(2);

    await expect(
      store.saveInstance(writerB, readerB!.version)
    ).rejects.toThrow(VersionConflictError);

    const persisted = await store.getVersionedInstance(
      "concurrency-instance-001"
    );

    expect(persisted).not.toBeNull();
    expect(persisted!.version).toBe(2);
    expect(persisted!.instance.currentNodeId).toBe("approved");
  });

  it("incrementa la version despues de cada escritura valida", async () => {
    const store = new InMemoryVersionedStore();
    await store.seed(createInstance());

    const first = await store.getVersionedInstance(
      "concurrency-instance-001"
    );

    const changed = structuredClone(first!.instance);
    changed.currentNodeId = "review-2";

    const nextVersion = await store.saveInstance(
      changed,
      first!.version
    );

    expect(nextVersion).toBe(2);

    const second = await store.getVersionedInstance(
      "concurrency-instance-001"
    );

    expect(second!.version).toBe(2);

    second!.instance.currentNodeId = "completed";

    const finalVersion = await store.saveInstance(
      second!.instance,
      second!.version
    );

    expect(finalVersion).toBe(3);
  });

  it("no permite guardar una instancia inexistente", async () => {
    const store = new InMemoryVersionedStore();

    await expect(
      store.saveInstance(createInstance(), 1)
    ).rejects.toThrow("INSTANCE_NOT_FOUND");
  });
});
