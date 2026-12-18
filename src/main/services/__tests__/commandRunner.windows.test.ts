import * as cp from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import type { RunEvent } from "../../types/shared";
import { CommandRunner } from "../commandRunner";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

it.runIf(process.platform === "win32").each(["runs", "runs with spaces"])(
  "reports a failed Windows command and a clean retry on the same runner (%s)",
  async (directory) => {
    const real = await vi.importActual<typeof cp>("node:child_process");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "projecto-exit-"));
    const project = path.join(dir, "Project with spaces");
    const runsDir = path.join(dir, directory);
    const runner = new CommandRunner(runsDir);
    const events: RunEvent[] = [];
    const unsubscribe = runner.onRunEvent((event) => events.push(event));
    const runs: string[] = [];
    const exits: Promise<unknown[]>[] = [];
    let stderr = "";

    // Replace only the visible Windows Terminal host. Keep the generated
    // PowerShell arguments, batch script, log tailer and exit files intact.
    vi.mocked(cp.spawn).mockImplementation((file, args) => {
      const shell = Array.isArray(args) ? args.indexOf("powershell.exe") : -1;
      if (file !== "wt.exe" || !Array.isArray(args) || shell < 0) {
        throw new Error("Expected a Windows Terminal wrapper");
      }
      const child = real.spawn("powershell.exe", args.slice(shell + 1), {
        cwd: project,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 15_000,
      });
      child.stderr.setEncoding("utf8").on("data", (text: string) => {
        stderr += text;
      });
      exits.push(once(child, "close"));
      return child;
    });

    try {
      await fs.mkdir(project);
      await fs.writeFile(
        path.join(project, "fixture.cmd"),
        "@echo off\r\necho attempt-%1\r\nexit /b %1\r\n",
      );
      for (const code of [7, 0]) {
        const { runId } = await runner.runCommand({
          projectId: "fixture",
          projectName: "Exit test",
          projectPath: project,
          terminalStrategy: "os-external",
          command: {
            id: "fixture-command",
            label: "Fixture",
            cwd: project,
            command: `fixture.cmd ${code}`,
            runOnLaunch: true,
          },
        });
        runs.push(runId);
        expect(new Set(runs).size).toBe(runs.length);
        expect(exits).toHaveLength(runs.length);
        expect(await exits.at(-1), stderr).toEqual([code, null]);
        const base = path.join(runsDir, runId);
        expect(await fs.readFile(base + ".exit", "utf8")).toBe(String(code));
        await expect(fs.stat(base + ".process")).rejects.toMatchObject({
          code: "ENOENT",
        });
        await vi.waitFor(
          () => {
            expect(events).toContainEqual(
              expect.objectContaining({
                runId,
                kind: "status",
                exitCode: code,
                status: code === 0 ? "completed" : "failed",
              }),
            );
          },
          { timeout: 5000 },
        );
      }

      // Allow another poll after completion to expose duplicate events.
      await delay(600);
      for (const [index, runId] of runs.entries()) {
        const own = events.filter((event) => event.runId === runId);
        const statuses = own.filter((event) => event.kind === "status");
        expect(statuses.map((event) => event.status)).toEqual([
          "started",
          "spawned",
          index === 0 ? "failed" : "completed",
        ]);
        const output = own
          .filter((event) => event.kind === "stdout")
          .map((event) => event.message)
          .join("");
        const log = await fs.readFile(
          path.join(runsDir, runId + ".log"),
          "utf8",
        );
        for (const text of [output, log]) {
          expect(text).toContain(index === 0 ? "attempt-7" : "attempt-0");
          expect(text).not.toContain(index === 0 ? "attempt-0" : "attempt-7");
        }
      }
    } finally {
      unsubscribe();
      await Promise.allSettled(exits);
      for (const id of runs) await runner.clearExternalRunState(id);
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  50_000,
);
