import { hash } from "./domain.ts";
import { productAuthorRole, productVerifierRole } from "./config.ts";
import { evaluationFingerprint, latestEvaluation, type ProductEvaluationKind } from "./evaluate-product.ts";
import { humanOnlyViolations, type LoadedAuthority } from "./product-authority.ts";
import type { Config, Station } from "./types.ts";

// Whether the product agent may approve a station of a product-active
// feature. Every requirement must hold; anything else runs as shadow and the
// reasons are reported. Recomputed from current config, pinned policy and
// stored evaluations every time it is used, so a change after a verdict
// changes the eligibility hash and the verdict no longer applies.

export interface StationEligibility {
  station: Station;
  mode: "human" | "shadow" | "product";
  eligible: boolean;
  reasons: string[];
  // Identity of everything eligibility rests on; null when not eligible.
  eligibilityHash: string | null;
  evaluations: Partial<Record<ProductEvaluationKind, string>>;
}

export function stationEligibility(root: string, config: Config, loaded: LoadedAuthority, station: Station): StationEligibility {
  const mode = loaded.policy.approval[station] ?? "human";
  const reasons: string[] = [];
  if (mode !== "product") reasons.push(`The pinned policy sets ${station} to "${mode}", not "product".`);
  if (config.stations[station]?.reviewEnabled !== true)
    reasons.push(`Independent review must be enabled for ${station} (stations.${station}.reviewEnabled).`);
  const reserved = humanOnlyViolations(loaded.policy, { station });
  if (reserved.length) reasons.push(`Human-only station rule ${reserved.map((rule) => rule.id).join(", ")} applies.`);
  const evaluations: StationEligibility["evaluations"] = {};
  const required: Array<{ kind: ProductEvaluationKind; scoped: boolean }> = [
    { kind: "product-answer", scoped: false },
    { kind: "product-assess", scoped: false },
    { kind: "product-acceptance", scoped: true },
  ];
  for (const { kind, scoped } of required) {
    const stored = latestEvaluation(root, kind, scoped ? station : undefined);
    const label = scoped ? `${kind} --station ${station}` : kind;
    if (!stored) {
      reasons.push(`No stored ${label} evaluation. Run kitchen evaluate ${label} --live.`);
      continue;
    }
    if (!stored.measured || !stored.eligible) {
      reasons.push(`The latest ${label} evaluation is not eligible: ${stored.reasons.join(" ") || "not measured"}`);
      continue;
    }
    const inputs = stored.fingerprintInputs as { dataset: string; labels: string; repeats: number };
    const current = evaluationFingerprint({
      kind, station: scoped ? station : undefined, roleStation: station,
      datasetHash: inputs.dataset, labelsHash: inputs.labels, repeats: inputs.repeats,
      policyFingerprint: loaded.authority.policyFingerprint, config,
    });
    if (current.fingerprint !== stored.evaluationFingerprint) {
      reasons.push(`The ${label} evaluation was measured with different models, rubrics, contracts or policy than ${station} uses now. Rerun it.`);
      continue;
    }
    if (current.unpinned.length) {
      reasons.push(`Unpinned model for ${current.unpinned.join(", ")}.`);
      continue;
    }
    evaluations[kind] = stored.evaluationFingerprint;
  }
  const eligible = reasons.length === 0;
  return {
    station, mode, eligible, reasons, evaluations,
    eligibilityHash: eligible
      ? hash(JSON.stringify({
        station, mode, evaluations, policy: loaded.authority.policyFingerprint, authority: loaded.authority.id,
        author: productAuthorRole(config, station), verifier: productVerifierRole(config, station),
        models: config.product?.models ?? null,
        review: config.stations[station]?.review ?? config.providers.review,
      }))
      : null,
  };
}

// The actor recorded for agent approvals.
export function productActor(config: Config, station: Station): string {
  const role = productAuthorRole(config, station);
  return `product-agent:${role.provider}/${role.model ?? "default"}`;
}
