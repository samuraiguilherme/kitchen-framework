import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { validateFeature } from "./domain.ts";
import { replaceFileSync } from "./atomic-file.ts";
import { withFileLock } from "./file-lock.ts";
import type { FeatureState } from "./types.ts";

export class Storage {
  constructor(readonly root: string) {}
  directory(feature: string): string {
    return path.join(
      this.root,
      ".kitchen",
      "features",
      validateFeature(feature),
    );
  }
  file(feature: string): string {
    return path.join(this.directory(feature), "state.json");
  }
  // Throws a clear, actionable error for a feature that was never started.
  requireStarted(feature: string): void {
    if (!existsSync(this.file(feature)))
      throw new Error(
        `Feature ${feature} has not been started in this project. Run kitchen start ${feature} --request-file <path> first.`,
      );
  }
  read(feature: string): FeatureState {
    this.requireStarted(feature);
    const state: FeatureState = JSON.parse(
      readFileSync(this.file(feature), "utf8"),
    );
    if (
      state.version !== 1 ||
      state.feature !== feature ||
      path.resolve(state.worktree) !==
        path.join(this.root, ".kitchen", "worktrees", feature)
    )
      throw new Error("Unsupported or inconsistent feature state.");
    return state;
  }
  save(state: FeatureState): void {
    mkdirSync(this.directory(state.feature), { recursive: true });
    const temp = this.file(state.feature) + "." + randomUUID() + ".tmp";
    writeFileSync(temp, JSON.stringify(state, null, 2));
    replaceFileSync(temp, this.file(state.feature));
  }
  async lock<T>(feature: string, action: () => Promise<T>): Promise<T> {
    mkdirSync(this.directory(feature), { recursive: true });
    return withFileLock(
      path.join(this.directory(feature), "feature.lock.d"),
      {
        mode: "fail-fast",
        legacyFile: path.join(this.directory(feature), "lock.json"),
        busyMessage: (owner) => `Feature is busy in process ${owner.pid}.`,
      },
      async () => {
        if (existsSync(this.file(feature))) {
          const state = this.read(feature);
          for (const record of Object.values(state.stations))
            if (record?.status === "running") {
              record.status = "failed";
              record.error =
                "Interrupted run recovered. Rerun this station; no approval was inferred.";
            }
          this.save(state);
        }
        return action();
      },
    );
  }
}
