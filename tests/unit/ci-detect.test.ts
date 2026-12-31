import { describe, expect, test } from "bun:test";
import { BLOCK_PATTERNS, jobBlock, runnerClass } from "../../src/ci/detect.ts";

const refused = { name: "e2e", conclusion: "failure", started_at: null, steps: [] };
const ran = { started_at: "2026-06-01T10:00:00Z", steps: [{ name: "Run", status: "completed" }] };
const classify = (message: string, job: Parameters<typeof jobBlock>[0] = refused) =>
  jobBlock(job, [{ message }]);

describe("CI block classification", () => {
  test("both GitHub billing refusals classify as billing", () => {
    for (const message of [
      "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings",
      "The job was not started because the spending limit for Actions and Packages has been exceeded.",
    ])
      expect(classify(message)?.reason).toBe("billing");
  });

  test("a plain test failure is not a block", () => {
    expect(classify("Process completed with exit code 1.", { ...refused, ...ran })).toBeNull();
    expect(jobBlock({ ...refused, ...ran }, [])).toBeNull();
  });

  test("every pattern matches the GitHub message it quotes", () => {
    for (const { reason, example } of BLOCK_PATTERNS)
      expect(classify(example)?.reason).toBe(reason);
  });

  test("a job that ran fails on its own output; only a lost runner or a storage quota blocks it", () => {
    const job = { ...refused, ...ran };
    for (const message of [
      "API rate limit exceeded for user ID 1.",
      "Request failed: 500 Internal Server Error",
      "The usage limit has been reached for this account.",
      "The job was not started because the spending limit for Actions and Packages has been exceeded.",
    ])
      expect(classify(message, job)).toBeNull();
    expect(
      classify("The self-hosted runner: build-1 lost communication with the server.", job)?.reason,
    ).toBe("outage");
    expect(
      classify("Failed to CreateArtifact: Artifact storage quota has been hit.", job)?.reason,
    ).toBe("quota");
  });

  test("a failed job that never ran a step is a refusal whatever its annotation says", () => {
    expect(classify("Some reworded GitHub notice.")).toEqual({
      reason: "unrecognised",
      detail: "job e2e never started: Some reworded GitHub notice.",
    });
    expect(jobBlock(refused, [])?.detail).toBe(
      "job e2e never started and GitHub gave no annotation",
    );
    expect(jobBlock({ ...refused, conclusion: "cancelled" }, [])).toBeNull();
    expect(
      classify("usage limit has been reached", { ...refused, conclusion: "cancelled" })?.reason,
    ).toBe("quota");
    expect(jobBlock({ ...refused, conclusion: "success" }, [])).toBeNull();
  });

  test("runner classes", () => {
    expect(runnerClass(["ubuntu-latest"])).toBe("standard");
    expect(runnerClass(["ubuntu-24.04-arm"])).toBe("standard");
    expect(runnerClass(["ubuntu-latest-8-cores"])).toBe("larger");
    expect(runnerClass(["self-hosted", "linux"])).toBe("self-hosted");
    expect(runnerClass([])).toBe("larger");
  });
});
