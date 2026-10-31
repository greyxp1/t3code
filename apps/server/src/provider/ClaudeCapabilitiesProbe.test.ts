import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, type ServerProvider } from "@t3tools/contracts";
import { vi } from "vite-plus/test";
import * as ClaudeSdk from "@anthropic-ai/claude-agent-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";

import {
  buildClaudeCapabilitiesProbeQueryOptions,
  probeClaudeWorkspaceSnapshot,
  probeClaudeCapabilities,
} from "./ClaudeProvider.ts";

vi.mock("@anthropic-ai/claude-agent-sdk", { spy: true });

const hostPath = process.env.PATH;

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);

it("drops strict MCP mode, and only that, next to an administrator's managed-mcp.json", () => {
  const options = buildClaudeCapabilitiesProbeQueryOptions({
    executablePath: "/usr/bin/claude",
    abortController: new AbortController(),
    environment: { HOME: "/home/user" },
    cwd: undefined,
    managedMcpConfig: true,
    spawnVia: undefined,
  });

  // Claude exits before initializing when handed --strict-mcp-config here.
  assert.equal(options.strictMcpConfig, undefined);
  assert.deepEqual(options.mcpServers, {});
  assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
});

it.effect("keeps the machine's slash commands while a workspace probe fails", () =>
  Effect.gen(function* () {
    const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(
      () =>
        ({
          initializationResult: () => Promise.reject(new Error("probe timed out")),
        }) as unknown as ReturnType<typeof ClaudeSdk.query>,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped();
    const snapshot = yield* probeClaudeWorkspaceSnapshot(
      yield* decodeClaudeSettings({ binaryPath: "claude" }),
      {
        skills: [],
        slashCommands: [{ name: "compact" }, { name: "code-review" }],
      } as unknown as ServerProvider,
      workspace,
      { PATH: hostPath, HOME: workspace },
    );
    assert.deepEqual(
      snapshot.slashCommands.map((command) => command.name),
      ["compact", "code-review"],
    );
    assert.strictEqual(snapshot.slashCommandsPending, true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["1", true])(
  "keeps the probe subprocess alive for gateway discovery flag %s",
  (enabled) =>
    Effect.gen(function* () {
      let abortSignal: AbortSignal | undefined;
      const query = vi.spyOn(ClaudeSdk, "query").mockImplementation(({ options }) => {
        abortSignal = options?.abortController?.signal;
        return {
          initializationResult: async () => ({
            account: { email: "dev@example.com", subscriptionType: "pro", tokenSource: "oauth" },
            commands: [{ name: "review", description: "Review changes", argumentHint: "[path]" }],
            models: [{ value: "gateway/claude-relay", displayName: "Relay", description: "" }],
          }),
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () =>
            new Promise((_, reject) => reject(new Error("usage unavailable"))),
        } as ReturnType<typeof ClaudeSdk.query>;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => query.mockRestore()));
      const fileSystem = yield* FileSystem.FileSystem;
      const configDir = yield* fileSystem.makeTempDirectoryScoped();
      // Claude Code also reads these from settings.json, which is where gateway users set them.
      yield* fileSystem.writeFileString(
        `${configDir}/settings.json`,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: "https://gateway.example",
            CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: enabled,
            CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS: 1000,
          },
        }),
      );
      const capabilities = yield* probeClaudeCapabilities(
        yield* decodeClaudeSettings({ binaryPath: "claude" }),
        { PATH: (yield* HostProcess.Environment).PATH, CLAUDE_CONFIG_DIR: configDir },
      );
      assert.deepEqual(
        capabilities.models?.map((model) => model.value),
        ["gateway/claude-relay"],
      );
      assert.equal(abortSignal?.aborted, false);
      yield* TestClock.adjust("1 second");
      assert.equal(abortSignal?.aborted, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
