import { assert, describe, it } from "@effect/vitest";

import {
  buildT3CodeOrchestrationInstructions,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("tailors orchestration sections by harness, role, linked environments, and browser access", () => {
    const claudeParent = buildT3CodeOrchestrationInstructions({
      harness: "claude",
      isChild: false,
      linkedEnvironments: false,
      browserToolsAvailable: false,
      toolSearchHints: true,
    });
    assert.include(claudeParent, "Claude `Agent`");
    assert.notInclude(claudeParent, "spawn_agent");
    assert.notInclude(claudeParent, "As a subagent or child");
    assert.notInclude(claudeParent, "t3_environment_links");
    assert.include(claudeParent, "Settings → Labs → Linked environments");
    assert.notInclude(claudeParent, "`preview_*`");
    assert.include(claudeParent, "`html_preview`");
    assert.include(claudeParent, "select:mcp__t3-code__request_secret");
    assert.notInclude(claudeParent, "T3 tools may load late");

    const claudeChild = buildT3CodeOrchestrationInstructions({
      harness: "claude",
      isChild: true,
      linkedEnvironments: false,
      browserToolsAvailable: false,
      toolSearchHints: true,
    });
    assert.include(claudeChild, "As a subagent or child");
    assert.notInclude(claudeChild, "orchestrator_capabilities");
    assert.notInclude(claudeChild, "create_threads");

    const codexParent = t3CodeOrchestrationSections({
      harness: "codex",
      isChild: false,
      browserToolsAvailable: true,
    }).join("\n\n");
    assert.include(codexParent, "Codex `spawn_agent`, then wait");
    assert.notInclude(codexParent, "Claude `Agent`");
    assert.include(codexParent, "`preview_*`");
    assert.notInclude(codexParent, "ToolSearch");
  });
});
