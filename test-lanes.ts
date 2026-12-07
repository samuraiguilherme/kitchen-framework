// Unclassified/new files stay in integration, so the full gate cannot silently
// lose coverage. Keep OS/process/network tests out of the edit-time core lane.
export const coreTests = [
  "approval-fingerprint", "checks", "config", "deepseek-retry", "doctor", "domain", "evaluate",
  "lessons", "manual-checks", "metrics", "product-agent", "progress", "product-claims", "product-contracts",
  "provider-executable", "provider-progress", "providers",
  "rad-regressions", "readiness", "repair", "replay", "review-value", "test-plan", "test-environment",
  "timings", "token-budget", "usage",
].map(name => `test/${name}.test.ts`);
