// One Omega workflow run per pull request round: Triage reads the gate and hands a brief to the
// Surgeon (Tirion), the Examiner checks the change, the Porter pushes it, and the Gatekeeper waits
// for SonarQube and decides. A checkpoint is written to disk after every step.
import { join } from "node:path";
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, agentStep, defineWorkflow, inputStep, outputStep, toolStep } from "@future-agi/omega-core";
import { readJson, removeFile, writeJson } from "./store.mjs";

export const ROLES = { triage: "triage", prepare: "orderly", surgeon: "surgeon", examine: "examiner", push: "porter", await_gate: "gatekeeper", decide: "gatekeeper" };

export const surgeonSpec = (provider) => ({
  id: "surgeon",
  name: "Surgeon",
  instructions: "You are the Surgeon on an overnight crew that repairs pull requests failing the SonarQube quality gate. Follow the brief exactly, make the smallest change that fixes the failed conditions, and obey its hard rules.",
  model: provider.id,
  tools: []
});

export function careWorkflow(provider) {
  const args = { arguments: { pr: "{{input.pr}}", round: "{{input.round}}" } };
  return defineWorkflow({
    id: "pull-request-care",
    name: "Pull request care",
    steps: [
      inputStep(),
      toolStep("triage", "triage", { ...args, retry: { maxAttempts: 3, backoffMs: 2_000 } }),
      toolStep("prepare", "prepare", args),
      agentStep("surgeon", surgeonSpec(provider), { input: "{{nodes.triage.content.brief}}" }),
      toolStep("examine", "examine", args),
      toolStep("push", "push", args),
      toolStep("await_gate", "await_gate", args),
      toolStep("decide", "decide", args),
      outputStep("final", { inputFrom: "nodes.decide.content" })
    ]
  }).workflow;
}

export const checkpointPath = (home) => join(home, "checkpoint.json");

export function createCare({ config, tools, provider, log }) {
  const registry = new ToolRegistry();
  for (const definition of tools) registry.register(definition);
  const runtime = new OmegaRuntime({ tools: registry, providers: new ProviderRegistry().register(provider) });
  const workflow = careWorkflow(provider);
  const file = checkpointPath(config.home);
  let item = null;

  const onEvent = (event) => {
    if (event.kind === "workflow.checkpointed") {
      writeJson(file, { item, workflowRunId: event.workflowRunId, checkpoint: event.checkpoint });
      const done = event.checkpoint.completedNodeIds ?? [];
      const last = done[done.length - 1];
      if (last && last !== "input" && last !== "final") {
        log.write("omega", "checkpoint saved", { pr: item?.pr, note: `after ${last}, next ${(event.checkpoint.nextNodeIds ?? []).join(",") || "none"}`, superstep: event.checkpoint.superstep });
      }
    } else if (event.kind === "workflow.step.started" && event.nodeId === "surgeon") {
      log.write("surgeon", "Tirion started work on the brief", { pr: item?.pr });
    }
  };
  const runner = new AgentWorkflowRunner({ runtime, agents: [surgeonSpec(provider)], onEvent });

  // Run one round for one pull request, continuing from a saved checkpoint for the same item if there is one.
  async function run(next) {
    item = next;
    const saved = readJson(file, null);
    let result;
    if (saved?.item?.pr === next.pr && saved.item.round === next.round && (saved.checkpoint.nextNodeIds ?? []).length > 0) {
      const done = (saved.checkpoint.completedNodeIds ?? []).filter((node) => node !== "input");
      log.write("omega", "RESUMED from checkpoint", { pr: next.pr, round: next.round, note: `not repeated: [${done.join(", ")}]; continuing at ${saved.checkpoint.nextNodeIds.join(",")}`, superstep: saved.checkpoint.superstep });
      result = await runner.resume(workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
    } else {
      removeFile(file);
      result = await runner.run(workflow, { input: next });
    }
    if (result.status !== "succeeded") {
      const failed = (result.steps ?? []).find((step) => step.status === "failed");
      throw new Error(`workflow ${result.status}${failed ? ` at ${failed.nodeId}: ${failed.error?.message ?? failed.error ?? ""}` : ""}`);
    }
    removeFile(file);
    return result.output;
  }

  return { run };
}
