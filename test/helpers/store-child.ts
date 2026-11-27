// Appends decisions to a shared store from a child process.
//   node --import tsx store-child.ts <root> <id> <count> [crashPoint] [crashAfter]
import { DecisionStore } from "../../src/product-decisions.ts";
import { setFaultHook } from "../../src/faults.ts";

const [root, id, count, crashPoint, crashAfter] = process.argv.slice(2) as [string, string, string, string?, string?];
let appended = 0;
setFaultHook((point) => {
  if (point === crashPoint && appended >= Number(crashAfter ?? 0)) process.exit(91);
});
const store = new DecisionStore(root);
for (let index = 0; index < Number(count); index++) {
  await store.append({
    idempotencyKey: `${id}-${index}`,
    op: "add",
    kind: "agent",
    scope: "feature",
    appliesTo: { topics: ["t"], global: false },
    feature: `f${id}`,
    topic: "t",
    subject: `s${index}`,
    answer: `a${index}`,
    claims: [],
    derivedFrom: [],
    actor: "test",
    at: new Date().toISOString(),
  });
  appended++;
}
