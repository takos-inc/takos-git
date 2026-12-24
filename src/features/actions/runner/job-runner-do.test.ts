import { describe, expect, test } from "bun:test";
import { ActionsJobRunner } from "./job-runner-do.ts";
import { ACTIONS_JOB_KIND, type ActionsJobDispatch, type ActionsJobResult } from "./contract.ts";
import type { DurableObjectNamespace, DurableObjectState } from "./cf-types.ts";

function sampleDispatch(): ActionsJobDispatch {
  return {
    kind: ACTIONS_JOB_KIND,
    runId: "run_1",
    jobId: "job_1",
    repoId: "repo_1",
    repoFullName: "acme/demo",
    commitSha: "a".repeat(40),
    callbackBaseUrl: "https://git.example.com",
    callbackToken: "token_1",
    timeoutMs: 5_000,
    env: {},
    secrets: [],
    steps: [
      {
        stepId: "step_1",
        number: 1,
        name: "Test",
        run: "echo hi",
        uses: null,
        with: {},
        shell: "sh",
        workingDirectory: null,
        env: {},
        continueOnError: false,
        timeoutMinutes: 1,
      },
    ],
  };
}

function makeHarness(runner?: { fetch(request: Request): Promise<Response> }) {
  const reported: ActionsJobResult[] = [];
  const pending: Promise<unknown>[] = [];
  const state: DurableObjectState = {
    waitUntil(promise) {
      pending.push(promise);
    },
  };
  const actionsRun: DurableObjectNamespace = {
    idFromName: (name) => name,
    get: () => ({
      async fetch(request) {
        reported.push((await request.json()) as ActionsJobResult);
        return Response.json({ ok: true });
      },
    }),
  };
  const jobRunner = new ActionsJobRunner(state, {
    ACTIONS_RUN: actionsRun,
    ...(runner ? { ACTIONS_RUNNER: runner } : {}),
  });
  return { jobRunner, reported, pending };
}

describe("ActionsJobRunner Edge 2.0.0 ACTIONS_RUNNER service binding", () => {
  test("dispatches to Container/2.0.0 Fetcher binding and relays result to coordinator", async () => {
    let seenPath = "";
    const dispatch = sampleDispatch();
    const expected: ActionsJobResult = {
      runId: dispatch.runId,
      jobId: dispatch.jobId,
      conclusion: "success",
      logsR2Key: "logs/job_1.log",
      steps: [
        {
          stepId: "step_1",
          number: 1,
          conclusion: "success",
          exitCode: 0,
          startedAt: 1,
          completedAt: 2,
        },
      ],
    };
    const { jobRunner, reported, pending } = makeHarness({
      async fetch(request) {
        seenPath = new URL(request.url).pathname;
        const body = (await request.json()) as ActionsJobDispatch;
        expect(body.jobId).toBe("job_1");
        return Response.json(expected);
      },
    });

    const response = await jobRunner.fetch(
      new Request("https://actions-job.internal/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(dispatch),
      }),
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);

    expect(seenPath).toBe("/runs/job_1");
    expect(reported).toEqual([expected]);
  });

  test("reports failure conclusion when ACTIONS_RUNNER returns non-2xx", async () => {
    const dispatch = sampleDispatch();
    const { jobRunner, reported, pending } = makeHarness({
      async fetch() {
        return new Response("runner overloaded", { status: 503 });
      },
    });

    const response = await jobRunner.fetch(
      new Request("https://actions-job.internal/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(dispatch),
      }),
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);

    expect(reported).toHaveLength(1);
    expect(reported[0]?.conclusion).toBe("failure");
    expect(reported[0]?.steps[0]?.errorMessage).toContain("503");
  });

  test("fails closed when neither ACTIONS_RUNNER nor @cloudflare/containers is attached", async () => {
    const dispatch = sampleDispatch();
    const { jobRunner, reported, pending } = makeHarness();

    const response = await jobRunner.fetch(
      new Request("https://actions-job.internal/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(dispatch),
      }),
    );
    expect(response.status).toBe(202);
    await Promise.all(pending);

    expect(reported).toHaveLength(1);
    expect(reported[0]?.conclusion).toBe("failure");
    expect(reported[0]?.steps[0]?.errorMessage).toContain(
      "Actions runner container is not attached",
    );
  });
});
