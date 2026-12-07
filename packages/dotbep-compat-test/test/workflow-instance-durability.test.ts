import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkflowInstance } from "@dotbep/core";

const FORMAT = "dotbep.workflow-instance";
const FORMAT_VERSION = 1;

function createInstance(): WorkflowInstance {
  return {
    id: "instance-durability-001",
    workflowId: "workflow-test-001",
    trackedAsset: {
      source: "internal",
      type: "deliverable",
      id: "deliverable-001",
    },
    currentNodeId: "review",
    status: "active",
    history: [
      {
        type: "transition",
        id: "transition-001",
        edgeId: "edge-001",
        fromNodeId: "start",
        toNodeId: "review",
        trigger: {
          eventId: "event-001",
          actor: "test-user",
          payload: {
            comment: "Prueba de persistencia",
            sequence: 17,
            nested: {
              verified: true,
            },
          },
        },
        actor: "test-user",
        timestamp: "2026-12-07T20:00:00.000Z",
      },
    ],
    createdAt: "2026-12-07T19:00:00.000Z",
    updatedAt: "2026-12-07T20:00:00.000Z",
    initiatedBy: "test-user",
  };
}

describe("WorkflowInstance: persistencia entre procesos", () => {
  it("recupera la instancia desde disco en un proceso Node independiente", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "dotbep-durability-")
    );

    try {
      const filePath = join(directory, "instance.json");
      const original = createInstance();

      const envelope = {
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        instance: original,
      };

      await writeFile(
        filePath,
        JSON.stringify(envelope, null, 2),
        { encoding: "utf8", flag: "wx" }
      );

      const childScript = `
        const fs = require("node:fs");
        const filePath = process.argv[1];
        const envelope = JSON.parse(
          fs.readFileSync(filePath, "utf8")
        );

        if (envelope.format !== "${FORMAT}") {
          throw new Error("Formato no reconocido");
        }

        if (envelope.formatVersion !== ${FORMAT_VERSION}) {
          throw new Error("Versión no reconocida");
        }

        process.stdout.write(JSON.stringify(envelope.instance));
      `;

      const childOutput = execFileSync(
        process.execPath,
        ["-e", childScript, filePath],
        {
          encoding: "utf8",
          timeout: 15000,
          windowsHide: true,
        }
      );

      const recovered = JSON.parse(childOutput);

      expect(recovered).toEqual(original);
      expect(recovered.id).toBe(original.id);
      expect(recovered.history).toHaveLength(1);
      expect(
        recovered.history[0].trigger.payload.nested.verified
      ).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("conserva el identificador y la versión del formato", async () => {
    const directory = await mkdtemp(
      join(tmpdir(), "dotbep-format-")
    );

    try {
      const filePath = join(directory, "instance.json");

      const envelope = {
        format: FORMAT,
        formatVersion: FORMAT_VERSION,
        instance: createInstance(),
      };

      await writeFile(
        filePath,
        JSON.stringify(envelope),
        { encoding: "utf8", flag: "wx" }
      );

      const stored = JSON.parse(
        await readFile(filePath, "utf8")
      );

      expect(stored.format).toBe(FORMAT);
      expect(stored.formatVersion).toBe(FORMAT_VERSION);
      expect(stored.instance.id).toBe("instance-durability-001");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
