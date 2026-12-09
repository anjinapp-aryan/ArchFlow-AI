import { describe, expect, it } from "vitest";
import {
  ASSISTANT_WORKFLOW_WEIGHT,
  peekAssistantWorkflow,
  readAssistantRequest,
} from "../../../packages/llm-instructions/src/index.ts";

/** Independent QA: adversarial checks of the assistant rate-limit weighting. */
describe("assistant QA: workflow weight cannot be dodged", () => {
  const weightOf = (raw: string) => {
    const w = peekAssistantWorkflow(raw);
    return w ? ASSISTANT_WORKFLOW_WEIGHT[w] : 1;
  };
  const spec = {
    schema: "archflow.requirements/1",
    title: "t",
    summary: "",
    requirements: [],
    assumptions: [],
    gaps: [],
    conflicts: [],
  };

  it("duplicate workflow keys: the weight follows the workflow that is actually run", () => {
    const raw = `{"workflow":"chat","input":${JSON.stringify({ spec })},"workflow":"alternatives"}`;
    const parsed = readAssistantRequest(raw);
    expect(parsed.ok && parsed.request.workflow).toBe("alternatives");
    expect(weightOf(raw)).toBe(ASSISTANT_WORKFLOW_WEIGHT.alternatives);
  });

  it("an escaped key name is still the workflow key", () => {
    const raw = `{"\\u0077orkflow":"alternatives","input":${JSON.stringify({ spec })}}`;
    const parsed = readAssistantRequest(raw);
    expect(parsed.ok && parsed.request.workflow).toBe("alternatives");
    expect(weightOf(raw)).toBe(ASSISTANT_WORKFLOW_WEIGHT.alternatives);
  });
});
