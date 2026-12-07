import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyTestOutput,
  outputDigest,
  validateCheckPlan,
  localUrl,
} from "../src/checks.ts";

function results(
  status: "passed" | "failed",
  message = "AssertionError: expected 0 to be 1",
) {
  return JSON.stringify({
    numTotalTests: 1,
    numPassedTests: status === "passed" ? 1 : 0,
    numFailedTests: status === "failed" ? 1 : 0,
    testResults: [
      {
        assertionResults: [
          {
            fullName: "AC-1 sends one invitation",
            status,
            failureMessages: status === "failed" ? [message] : [],
          },
        ],
      },
    ],
  });
}

describe("RED and GREEN evidence", () => {
  it("rejects malformed report shapes, skipped RED cases and ignored runtime errors", () => {
    for (const value of [
      "null",
      '{"testResults":{}}',
      '{"testResults":[null]}',
    ])
      expect(classifyTestOutput(value, 0, "green", []).status).toBe(
        "unverified",
      );
    const report = JSON.parse(results("passed"));
    report.unhandledErrors = ["fixture error"];
    expect(
      classifyTestOutput(JSON.stringify(report), 0, "green", ["AC-1"]).status,
    ).toBe("failed");
    const red = JSON.parse(results("failed"));
    red.numTotalTests = 2;
    red.testResults[0].assertionResults.push({
      fullName: "AC-1 skipped edge",
      status: "pending",
    });
    expect(
      classifyTestOutput(JSON.stringify(red), 1, "red", ["AC-1"]).status,
    ).not.toBe("expected-red");
  });
  it("recognizes a behavioral assertion failure as expected RED", () => {
    expect(
      classifyTestOutput(results("failed"), 1, "red", ["AC-1"]),
    ).toMatchObject({ status: "expected-red", total: 1, failed: 1 });
  });
  it("recognizes assertion RED with real Vitest timeout-wrapper stack frames", () => {
    const message = "AssertionError: expected 'old subtitle' to contain 'new subtitle'\n" +
      "    at C:/project/tests/brand.test.ts:6:54\n" +
      "    at runWithTimeout (file:///project/node_modules/@vitest/runner/chunk-hooks.js:1863:10)";
    expect(classifyTestOutput(results("failed", message), 1, "red", ["AC-1"]))
      .toMatchObject({ status: "expected-red", total: 1, failed: 1 });
    expect(classifyTestOutput(results("failed", "Error: Test timed out in 5000ms\n    at runWithTimeout (runner.js:1:1)"), 1, "red", ["AC-1"]).status)
      .not.toBe("expected-red");
  });
  it("requires GREEN after implementation", () => {
    expect(
      classifyTestOutput(results("failed"), 1, "green", ["AC-1"]).status,
    ).toBe("failed");
    expect(
      classifyTestOutput(results("passed"), 0, "green", ["AC-1"]).status,
    ).toBe("passed");
  });
  it("rejects unexpectedly green new-behavior tests at the RED station", () => {
    expect(
      classifyTestOutput(results("passed"), 0, "red", ["AC-1"]).status,
    ).toBe("failed");
  });
  it("allows preservation tests to pass before implementation", () => {
    expect(
      classifyTestOutput(results("passed"), 0, "green", ["AC-1"]).status,
    ).toBe("passed");
  });
  it.each([
    "Cannot find module 'unrelated'",
    "SyntaxError: Unexpected token",
    "ECONNREFUSED",
    "TypeError: cannot read properties",
  ])("does not count %s as behavioral RED", (message) => {
    expect(
      classifyTestOutput(results("failed", message), 1, "red", ["AC-1"]).status,
    ).toBe("failed");
  });
  it("does not trust exit zero when tests are absent", () => {
    expect(
      classifyTestOutput(
        JSON.stringify({ numTotalTests: 0, testResults: [] }),
        0,
        "green",
        [],
      ).status,
    ).toBe("unverified");
  });
  it("rejects missing reports, skipped criteria, and unrelated failures", () => {
    expect(classifyTestOutput("not json", 1, "red", ["AC-1"]).status).toBe(
      "unverified",
    );
    expect(
      classifyTestOutput(results("passed"), 0, "green", ["AC-2"]).status,
    ).toBe("unverified");
    expect(
      classifyTestOutput(results("failed"), 1, "red", ["AC-2"]).status,
    ).not.toBe("expected-red");
  });
  it("rejects an exit error even with a passing report", () => {
    expect(
      classifyTestOutput(results("passed"), 1, "green", ["AC-1"]).status,
    ).toBe("failed");
  });
});

describe("failure digests for the next author pass", () => {
  const root = path.resolve("C:/work/project");
  const message = "AssertionError: expected 0 to be 42 // Object.is equality\n\n- Expected\n+ Received\n\n- 42\n+ 0\n" +
    `    at ${root.replaceAll("\\", "/")}/node_modules/@vitest/runner/dist/index.js:1:1\n` +
    `    at Object.<anonymous> (file:///${root.replaceAll("\\", "/")}/src/answer.test.ts:6:54)\n` +
    "    at runWithTimeout (file:///C:/elsewhere/runner.js:1:1)";
  it("names the failing test, its diagnostic and first project frame without the stack", () => {
    const result = classifyTestOutput(results("failed", message), 1, "green", ["AC-1"], root);
    expect(result.status).toBe("failed");
    expect(result.failures).toEqual([{
      test: "AC-1 sends one invitation",
      message: "AssertionError: expected 0 to be 42 // Object.is equality\n\n- Expected\n+ Received\n\n- 42\n+ 0",
      location: "src/answer.test.ts:6:54",
    }]);
    expect(result.failuresOmitted).toBeUndefined();
  });
  it("adds no digest to passing GREEN or established RED", () => {
    expect(classifyTestOutput(results("passed"), 0, "green", ["AC-1"]).failures).toBeUndefined();
    expect(classifyTestOutput(results("failed"), 1, "red", ["AC-1"]).failures).toBeUndefined();
  });
  it("explains RED that failed for an infrastructure reason", () => {
    const result = classifyTestOutput(
      results("failed", "TypeError: answer is not a function\n    at src/answer.test.ts:3:1"), 1, "red", ["AC-1"]);
    expect(result.status).toBe("failed");
    expect(result.failures?.[0]).toMatchObject({ message: "TypeError: answer is not a function", location: "src/answer.test.ts:3:1" });
  });
  it("reports a test file that failed to load before running any test", () => {
    const report = {
      numTotalTests: 0, numPassedTests: 0, numFailedTests: 0, numFailedTestSuites: 1,
      testResults: [{
        name: `${root}/src/answer.test.ts`, status: "failed", assertionResults: [],
        message: "Failed to load url ./answer (resolved id: ./answer) in src/answer.test.ts. Does the file exist?",
      }],
    };
    const result = classifyTestOutput(JSON.stringify(report), 1, "green", [], root);
    expect(result.status).toBe("unverified");
    expect(result.failures).toEqual([{
      test: "src/answer.test.ts",
      message: "Failed to load url ./answer (resolved id: ./answer) in src/answer.test.ts. Does the file exist?",
    }]);
  });
  it("bounds the number and size of failures", () => {
    const report = {
      numTotalTests: 10, numPassedTests: 0, numFailedTests: 10,
      testResults: [{ assertionResults: Array.from({ length: 10 }, (_, index) => ({
        fullName: `AC-1 case ${index}`, status: "failed", failureMessages: [`AssertionError: ${"x".repeat(5000)}`],
      })) }],
    };
    const result = classifyTestOutput(JSON.stringify(report), 1, "green", ["AC-1"]);
    expect(result.failures).toHaveLength(8);
    expect(result.failuresOmitted).toBe(2);
    expect(result.failures![0]!.message.length).toBeLessThanOrEqual(601);
  });
  it("keeps the tail of a failed command's output, relative to the check root", () => {
    const output = `${"noise\n".repeat(1000)}${root}/src/answer.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.`;
    const digest = outputDigest(output, root);
    expect(digest.failures).toHaveLength(1);
    expect(digest.failures![0]!.test).toBe("command output");
    expect(digest.failures![0]!.message.length).toBeLessThanOrEqual(1501);
    expect(digest.failures![0]!.message).toMatch(/src\/answer\.ts\(3,7\): error TS2322.*$/);
    expect(digest.failures![0]!.message).not.toContain(root.replaceAll("\\", "/"));
    expect(outputDigest("  \n")).toEqual({});
  });
});

describe("local, explicit test plans", () => {
  it.each([
    "http://localhost:9000",
    "http://127.0.0.1:9000",
    "http://[::1]:9000",
  ])("allows %s", (url) => {
    expect(localUrl(url)).toBe(true);
  });
  it.each([
    "https://app.example.com",
    "http://localhost.evil.test",
    "file:///tmp/a",
    "http://user:pass@localhost",
  ])("rejects %s", (url) => {
    expect(localUrl(url)).toBe(false);
  });
  it("rejects unsupported profiles and uncovered criteria", () => {
    const findings = validateCheckPlan(
      ["AC-1", "AC-2"],
      [
        {
          id: "unit",
          profile: "unknown",
          files: ["src/a.test.ts"],
          acIds: ["AC-1"],
          required: true,
          expectation: "red",
        },
      ],
      {},
      ["src/a.test.ts"],
    );
    expect(findings.some((item) => item.rule === "unknown-profile")).toBe(true);
    expect(findings.some((item) => item.rule === "uncovered-criterion")).toBe(
      true,
    );
  });
  it("requires a unit test profile for tests-first implementation", () => {
    expect(
      validateCheckPlan(
        ["AC-1"],
        [
          {
            id: "manual",
            profile: "manual",
            files: [],
            acIds: ["AC-1"],
            required: true,
            expectation: "green",
          },
        ],
        { manual: { kind: "manual" } },
        [],
      ).some((item) => item.rule === "unit-tests-required"),
    ).toBe(true);
  });
});
