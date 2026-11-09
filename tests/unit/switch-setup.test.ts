// Isolated fixtures only: no accounts, registration, room messages or model calls.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayAgent } from "../../packages/switch-adapter/src/index.js";
const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  person: {} as Record<string, unknown>,
  slack: {} as Record<string, unknown>,
  agents: [] as GatewayAgent[],
  confirmed: [] as Record<string, unknown>[],
  bridges: [] as Record<string, unknown>[],
  rooms: [] as Record<string, unknown>[],
  ownsRegistration: true,
  registrations: [] as string[],
  stored: [] as { sql: string; args: unknown[] }[],
}));
vi.mock("../../apps/server/src/config.js", () => ({
  config: state.config,
  required(name: string) {
    const value = state.config[name];
    if (!value) throw new Error(name + " is not configured");
    return value;
  },
}));
vi.mock("../../apps/server/src/auth.js", () => ({
  owner: async () => state.person,
}));
vi.mock("../../apps/server/src/oauth.js", () => ({
  google: {},
  slackConnection: async () => state.slack,
}));
vi.mock("../../apps/server/src/db.js", () => ({
  query: async (sql: string, args: unknown[] = []) => {
    state.stored.push({ sql, args });
    return [];
  },
  one: vi.fn(),
  activity: vi.fn(),
  transition: vi.fn(),
  incrementHop: vi.fn(),
  audit: async (
    _ctx: unknown,
    _tool: string,
    _args: unknown,
    action: () => unknown,
  ) => action(),
  transaction: async (
    action: (database: {
      query: (sql: string, args: unknown[]) => Promise<unknown>;
    }) => unknown,
  ) =>
    action({
      query: async (sql: string, args: unknown[]) => {
        state.stored.push({ sql, args });
        return { rows: [] };
      },
    }),
}));
vi.mock("@creavate/switch-adapter", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../packages/switch-adapter/src/index.js")
    >();
  return {
    ...original,
    HttpSwitchClient: class {
      async registerAgent(name: string) {
        state.registrations.push(name);
        const agent = fixtureAgent(name);
        state.agents.push(agent);
        return { id: agent.id, api_key: "test-only-issued-key" };
      }
    },
    SwitchGateway: class {
      async currentUser() {
        return { id: "switch-human" };
      }
      async listAgents() {
        return state.agents;
      }
      async listBridges() {
        return state.bridges;
      }
      async listConfirmedIdentities() {
        return state.confirmed;
      }
      async ownsRegistrationKey() {
        return state.ownsRegistration;
      }
      async listRooms() {
        return state.rooms;
      }
      async getRoom(id: string) {
        return state.rooms.find((room) => room.id === id);
      }
      async adoptChannel(input: { bridgeId: string; channelId: string }) {
        const room = {
          id: "new-room",
          bridge_id: input.bridgeId,
          external_channel_id: input.channelId,
        };
        state.rooms.push(room);
        return room;
      }
      async addRoomAgents(id: string, agents: string[]) {
        state.stored.push({ sql: "gateway.addRoomAgents", args: [id, agents] });
      }
    },
  };
});
const { assertSwitchAgentBinding, setupSwitch, agentNames } = await import(
  "../../apps/server/src/runtime.js"
);
function fixtureAgent(name = "creavate-talent-manager"): GatewayAgent {
  return {
    id: name + "-id",
    name,
    owner_id: "switch-human",
    can_manage: true,
    addressing_policy: {
      rules: [
        {
          rooms: "*",
          room_groups: "*",
          users: [],
          agents: [],
          owner: true,
          owner_agents: true,
          platform: false,
        },
      ],
    },
  };
}
beforeEach(() => {
  for (const key of Object.keys(state.config)) delete state.config[key];
  Object.assign(state.config, {
    SWITCH_BASE_URL: "http://127.0.0.1:18000",
    SWITCH_GATEWAY_EMAIL: "owner@example.invalid",
    SWITCH_GATEWAY_PASSWORD: "test-only-password",
    SWITCH_REGISTRATION_KEY: "test-only-personal-key",
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    OPENCODE_BIN: "unused-test-binary",
    OPENCODE_MODEL: "test/model",
    AGENT_TIMEOUT_SECONDS: 30,
  });
  state.person = {
    id: "app-creator",
    slack_user_id: "SLACK_HUMAN",
    identity_verified_at: "2026-01-01",
  };
  state.slack = {
    channel_id: "SLACK_CHANNEL",
    bridge_id: "slack-bridge",
    slack_user_id: "SLACK_HUMAN",
  };
  state.confirmed = [
    {
      id: "confirmed-identity",
      bridge_id: "slack-bridge",
      bridge_type: "slack",
      external_user_id: "SLACK_HUMAN",
      verified: true,
    },
  ];
  state.bridges = [
    { bridge_id: "slack-bridge", bridge_type: "slack", status: "active" },
  ];
  state.rooms = [
    {
      id: "campaign-room",
      bridge_id: "slack-bridge",
      external_channel_id: "SLACK_CHANNEL",
    },
  ];
  state.agents = Object.values(agentNames).map((name) => fixtureAgent(name));
  for (const [role, prefix] of [
    ["talent-manager", "TALENT"],
    ["brand-agent", "BRAND"],
    ["campaign-agent", "CAMPAIGN"],
  ] as const) {
    state.config["SWITCH_" + prefix + "_ID"] = agentNames[role] + "-id";
    state.config["SWITCH_" + prefix + "_KEY"] = "test-only-existing-key";
  }
  state.ownsRegistration = true;
  state.registrations = [];
  state.stored = [];
});
describe("Switch ownership and addressing boundary", () => {
  it("accepts the sourced owner and same-owner agents policy", () => {
    expect(() =>
      assertSwitchAgentBinding(
        fixtureAgent(),
        "talent-manager",
        "switch-human",
      ),
    ).not.toThrow();
  });
  it("rejects a configured identity owned by someone else", () => {
    expect(() =>
      assertSwitchAgentBinding(
        { ...fixtureAgent(), owner_id: "other-human" },
        "talent-manager",
        "switch-human",
      ),
    ).toThrow(/another Switch owner/);
  });
  it("rejects a different registered name even if its key was configured", () => {
    expect(() =>
      assertSwitchAgentBinding(
        fixtureAgent("different-agent"),
        "talent-manager",
        "switch-human",
      ),
    ).toThrow(/does not match/);
  });
  it.each([null, { rules: [] }])(
    "rejects open no-policy or no-rules state",
    (policy) => {
      expect(() =>
        assertSwitchAgentBinding(
          { ...fixtureAgent(), addressing_policy: policy },
          "talent-manager",
          "switch-human",
        ),
      ).toThrow(/addressing policy/);
    },
  );
  it.each(["users", "agents"] as const)(
    "rejects a wildcard %s subject",
    (subject) => {
      const agent = fixtureAgent();
      agent.addressing_policy!.rules[0][subject] = "*";
      expect(() =>
        assertSwitchAgentBinding(agent, "talent-manager", "switch-human"),
      ).toThrow(/addressing policy/);
    },
  );
  it.each(["users", "agents"] as const)(
    "rejects explicit additional %s subjects",
    (subject) => {
      const agent = fixtureAgent();
      agent.addressing_policy!.rules[0][subject] = ["other-actor"];
      expect(() =>
        assertSwitchAgentBinding(agent, "talent-manager", "switch-human"),
      ).toThrow(/addressing policy/);
    },
  );
  it("rejects platform admission", () => {
    const agent = fixtureAgent();
    agent.addressing_policy!.rules[0].platform = true;
    expect(() =>
      assertSwitchAgentBinding(agent, "talent-manager", "switch-human"),
    ).toThrow(/addressing policy/);
  });
  it("rejects owner-only policy that cannot coordinate its own agents", () => {
    const agent = fixtureAgent();
    agent.addressing_policy!.rules[0].owner_agents = false;
    expect(() =>
      assertSwitchAgentBinding(agent, "talent-manager", "switch-human"),
    ).toThrow(/owner's agents/);
  });
  it("honors an owner-scoped campaign room without broadening it", () => {
    const agent = fixtureAgent();
    agent.addressing_policy!.rules[0].rooms = ["campaign-room"];
    expect(() =>
      assertSwitchAgentBinding(
        agent,
        "talent-manager",
        "switch-human",
        "campaign-room",
      ),
    ).not.toThrow();
    expect(() =>
      assertSwitchAgentBinding(
        agent,
        "talent-manager",
        "switch-human",
        "another-room",
      ),
    ).toThrow(/campaign room/);
  });
});
describe("Switch setup prerequisites before writes", () => {
  it("records only actual checked identities and room IDs for a configured fleet", async () => {
    const result = await setupSwitch("app-creator");
    expect(result).toMatchObject({
      room_id: "campaign-room",
      owner_id: "switch-human",
      bridge_id: "slack-bridge",
      creator_identity_id: "confirmed-identity",
    });
    expect(result.agents).toHaveLength(3);
    expect(state.registrations).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("test-only-existing-key");
  });
  it("rejects the wrong authenticated app creator before registration", async () => {
    await expect(setupSwitch("other-creator")).rejects.toThrow(
      /configured creator/,
    );
    expect(state.registrations).toHaveLength(0);
  });
  it("requires a channel before minting identities", async () => {
    state.slack.channel_id = null;
    await expect(setupSwitch("app-creator")).rejects.toThrow(
      /Select a Slack channel/,
    );
    expect(state.registrations).toHaveLength(0);
  });
  it("does not trust Slack connection fields without its verified application identity", async () => {
    state.person.identity_verified_at = null;
    await expect(setupSwitch("app-creator")).rejects.toThrow(
      /verify the creator/,
    );
    expect(state.registrations).toHaveLength(0);
  });
  it.each([false, true])(
    "requires confirmation of the matching Slack identity, even if a link row exists (%s)",
    async (wrongHuman) => {
      state.confirmed[0] = {
        ...state.confirmed[0],
        verified: wrongHuman,
        external_user_id: wrongHuman ? "OTHER_HUMAN" : "SLACK_HUMAN",
      };
      await expect(setupSwitch("app-creator")).rejects.toThrow(
        /Link and confirm/,
      );
      expect(state.registrations).toHaveLength(0);
    },
  );
  it("requires the selected Slack bridge to be active", async () => {
    state.bridges[0].status = "disconnected";
    await expect(setupSwitch("app-creator")).rejects.toThrow(
      /Start the selected Slack bridge/,
    );
    expect(state.registrations).toHaveLength(0);
  });
  it("rejects a bootstrap or other owner's registration key before creating anything", async () => {
    delete state.config.SWITCH_TALENT_ID;
    delete state.config.SWITCH_TALENT_KEY;
    state.agents = state.agents.filter(
      (agent) => agent.name !== agentNames["talent-manager"],
    );
    state.ownsRegistration = false;
    await expect(setupSwitch("app-creator")).rejects.toThrow(
      /personal registration key/,
    );
    expect(state.registrations).toHaveLength(0);
  });
  it("never overwrites a conflicting existing registered name", async () => {
    delete state.config.SWITCH_TALENT_ID;
    delete state.config.SWITCH_TALENT_KEY;
    await expect(setupSwitch("app-creator")).rejects.toThrow(
      /import its existing credential/,
    );
    expect(state.registrations).toHaveLength(0);
  });
});
