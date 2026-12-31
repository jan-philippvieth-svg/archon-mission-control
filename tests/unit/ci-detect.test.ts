import { describe, expect, test } from "bun:test";
import { BLOCK_PATTERNS, classifyAnnotations, runnerClass } from "../../src/ci/detect.ts";

describe("CI block classification", () => {
  test("both GitHub billing refusals classify as billing", () => {
    for (const message of [
      "The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings",
      "The job was not started because the spending limit for Actions and Packages has been exceeded.",
    ])
      expect(classifyAnnotations([{ message }])?.reason).toBe("billing");
  });

  test("a plain test failure is not a block", () => {
    expect(classifyAnnotations([{ message: "Process completed with exit code 1." }])).toBeNull();
    expect(classifyAnnotations([])).toBeNull();
  });

  test("every pattern matches the GitHub message it quotes", () => {
    for (const { reason, example } of BLOCK_PATTERNS)
      expect(classifyAnnotations([{ message: example }])?.reason).toBe(reason);
  });

  test("runner classes", () => {
    expect(runnerClass(["ubuntu-latest"])).toBe("standard");
    expect(runnerClass(["ubuntu-24.04-arm"])).toBe("standard");
    expect(runnerClass(["ubuntu-latest-8-cores"])).toBe("larger");
    expect(runnerClass(["self-hosted", "linux"])).toBe("self-hosted");
    expect(runnerClass([])).toBe("larger");
  });
});
