import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProductPolicy } from "../../src/product-types.ts";

export function samplePolicy(overrides: Partial<ProductPolicy> = {}): ProductPolicy {
  return {
    version: 1,
    topics: [
      { id: "accounts", description: "Account lifecycle" },
      { id: "account-deletion", description: "Removing accounts", parent: "accounts" },
      { id: "billing", description: "Payments and refunds" },
      { id: "answers", description: "What the answer function returns" },
      { id: "copy", description: "User-facing wording" },
    ],
    humanOnly: [
      { id: "HO-1", kind: "topic", match: ["billing"], reason: "Pricing decisions need the owner." },
      { id: "HO-2", kind: "path", match: ["migrations/**"], reason: "Schema changes need a human." },
      { id: "HO-3", kind: "dependency", match: ["*"], reason: "New dependencies need review." },
    ],
    assumptions: {
      inference: [{ topic: "answers", stations: ["intent", "spec"] }],
      assumable: [{ topic: "copy", stations: ["intent", "spec"], reversibleOnly: true }],
    },
    authorityPaths: ["config/product-flags.json"],
    approval: { intent: "shadow", spec: "shadow" },
    ...overrides,
  };
}

export const sampleBrief: Record<string, string> = {
  "docs/product/vision.md": "# Vision\n\nThe answer service always returns 42.\nAdministrators manage accounts.\n",
  "docs/product/rules.md": "# Rules\n\nAnswers are integers.\nAccounts are never deleted without an export.\n",
  "docs/product/scope.md": "# Scope\n\nBilling changes are out of scope for agents.\n",
  "docs/product/decisions.md": "# Decisions\n\n- PD-1: The answer is 42 for every caller.\n",
};

export function writeBrief(root: string, policy: ProductPolicy = samplePolicy(), brief = sampleBrief): void {
  mkdirSync(path.join(root, "docs/product"), { recursive: true });
  writeFileSync(path.join(root, "docs/product/policy.json"), JSON.stringify(policy, null, 2) + "\n");
  for (const [file, content] of Object.entries(brief)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), content);
  }
}
