import { describe, expect, it } from "vitest";
import {
  Bep,
  Runtime,
  type InstanceStore,
  type WorkflowInstance,
} from "@dotbep/core";

class SharedMapStore implements InstanceStore {
  private readBarrier: {
    expectedReads: number;
    reads: number;
    release: () => void;
    promise: Promise<void>;
  } | null = null;

  lastBarrierReadCount = 0;

  constructor(
    private readonly records: Map<string, WorkflowInstance>,
  ) {}

  armReadBarrier(expectedReads: number): void {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });

    this.readBarrier = {
      expectedReads,
      reads: 0,
      release,
      promise,
    };
  }

  async listInstances(): Promise<WorkflowInstance[]> {
    return [...this.records.values()].map((instance) => structuredClone(instance));
  }

  async getInstance(id: string): Promise<WorkflowInstance | null> {
    // Capture the snapshot before waiting. Two concurrent engine operations
    // therefore receive the same initial state when the barrier is armed.
    const instance = this.records.get(id);
    const snapshot = instance ? structuredClone(instance) : null;
    const barrier = this.readBarrier;

    if (barrier) {
      barrier.reads += 1;

      if (barrier.reads === barrier.expectedReads) {
        this.lastBarrierReadCount = barrier.reads;
        this.readBarrier = null;
        barrier.release();
      }

      await barrier.promise;
    }

    return snapshot;
  }

  async saveInstance(instance: WorkflowInstance): Promise<void> {
    this.records.set(instance.id, structuredClone(instance));
  }

  async deleteInstance(id: string): Promise<void> {
    this.records.delete(id);
  }
}

describe("@dotbep/core engine concurrency with competing transitions", () => {
  it.each([false, true])(
    "detects a lost update with synchronized reads: %s",
    async (synchronizeReads) => {
      const bep = Bep.create({
        name: "Concurrent workflow test",
        code: "PE-WORKFLOW-CONCURRENCY-001",
      });

      const [{ id: actionId }] = bep.actions.add([
        { name: "Review deliverable" },
      ]).succeeded;

      bep.events.add([
        {
          id: "approve-review",
          name: "Approve review",
          payload: [{ key: "comment", type: "string", required: true }],
        },
        {
          id: "request-changes",
          name: "Request changes",
          payload: [{ key: "comment", type: "string", required: true }],
        },
      ]);

      const [{ id: workflowId }] = bep.workflows.add([
        {
          name: "Competing review transitions",
          description: "Two concurrent events compete from the same process node",
          diagram: {
            direction: "LR",
            nodes: {
              start: { type: "start" },
              review: {
                type: "process",
                actionId,
                responsibleEmails: ["reviewer@example.invalid"],
              },
              end: { type: "end" },
            },
            edges: {
              startToReview: { from: "start", to: "review" },
              reviewToApproved: {
                from: "review",
                to: "end",
                triggerEventId: "approve-review",
              },
              reviewToReturned: {
                from: "review",
                to: "end",
                triggerEventId: "request-changes",
              },
            },
          },
        },
      ]).succeeded;

      const records = new Map<string, WorkflowInstance>();
      const store = new SharedMapStore(records);

      if (synchronizeReads) {
        store.armReadBarrier(2);
      }

      // skipRaci is enabled only for this isolated compatibility experiment.
      bep.engine.init({
        runtime: new Runtime(),
        storage: store,
        events: { skipRaci: true },
      });

      const instance = await bep.engine.workflows.create(
        workflowId,
        {
          source: "external",
          url: "https://example.invalid/deliverables/concurrent.ifc",
          label: "Concurrent test deliverable",
        },
        "coordinator@example.invalid",
      );

      expect(instance).not.toBeNull();
      expect(instance!.status).toBe("active");

      const [approval, returnRequest] = await Promise.all([
        bep.engine.workflows.emit(instance!.id, {
          eventId: "approve-review",
          actor: "reviewer-a@example.invalid",
          payload: { comment: "Approved" },
        }),
        bep.engine.workflows.emit(instance!.id, {
          eventId: "request-changes",
          actor: "reviewer-b@example.invalid",
          payload: { comment: "Changes requested" },
        }),
      ]);

      expect(approval.success).toBe(true);
      expect(returnRequest.success).toBe(true);

      if (
        !approval.success ||
        !returnRequest.success ||
        !approval.instance ||
        !returnRequest.instance
      ) {
        throw new Error("An engine operation did not return a valid instance");
      }

      const approvalTransition = approval.instance.history.find(
        (entry) =>
          entry.type === "transition" &&
          entry.edgeId === "reviewToApproved",
      );
      const returnTransition = returnRequest.instance.history.find(
        (entry) =>
          entry.type === "transition" &&
          entry.edgeId === "reviewToReturned",
      );

      expect(approvalTransition).toBeDefined();
      expect(returnTransition).toBeDefined();

      const persisted = await store.getInstance(instance!.id);
      expect(persisted).not.toBeNull();

      const competingTransitions = persisted!.history.filter(
        (entry) =>
          entry.type === "transition" &&
          (entry.edgeId === "reviewToApproved" ||
            entry.edgeId === "reviewToReturned"),
      );

      // Both engine calls succeed, but last-write-wins retains only one
      // of the two competing transitions in the shared Map store.
      expect(competingTransitions).toHaveLength(1);
      expect(persisted!.currentNodeId).toBe("end");

      const persistedTransition = competingTransitions[0];
      if (!persistedTransition || persistedTransition.type !== "transition") {
        throw new Error("No valid persisted competing transition was found");
      }

      expect(
        ["reviewToApproved", "reviewToReturned"],
      ).toContain(persistedTransition.edgeId);

      if (synchronizeReads) {
        expect(store.lastBarrierReadCount).toBe(2);
      }
    },
  );
});
