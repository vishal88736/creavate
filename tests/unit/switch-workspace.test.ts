// All provider doubles below are isolated to this automated unit test.
import { beforeEach, it, expect, vi } from "vitest";
const doubles = vi.hoisted(() => ({
  one: vi.fn(),
  query: vi.fn(),
  audit: vi.fn(),
  slackConnection: vi.fn(),
  slackApi: vi.fn(),
  readiness: vi.fn(),
  currentUser: vi.fn(),
  links: vi.fn(),
  bridges: vi.fn(),
  requestLink: vi.fn(),
  listAgents: vi.fn(),
  ownsKey: vi.fn(),
  identities: vi.fn(),
  history: vi.fn(),
}));
vi.mock("../../apps/server/src/config.js", () => ({
  config: {
    NODE_ENV: "test",
    SWITCH_BASE_URL: "http://127.0.0.1:18000",
    SWITCH_GATEWAY_EMAIL: "test-owner@example.invalid",
    SWITCH_GATEWAY_PASSWORD: "test-only-password",
    SWITCH_REGISTRATION_KEY: "test-only-key",
  },
  required: (key: string) =>
    key === "SWITCH_GATEWAY_EMAIL"
      ? "test-owner@example.invalid"
      : "test-only-value",
}));
vi.mock("../../apps/server/src/db.js", () => ({
  one: doubles.one,
  query: doubles.query,
  audit: doubles.audit,
}));
vi.mock("../../apps/server/src/oauth.js", () => ({
  slackConnection: doubles.slackConnection,
  slackApi: doubles.slackApi,
}));
vi.mock("../../apps/server/src/runtime.js", () => ({
  agentNames: {
    "talent-manager": "talent",
    "brand-agent": "brand",
    "campaign-agent": "campaign",
  },
  identities: doubles.identities,
  assertSwitchAgentBinding: vi.fn(),
  runtime: { status: () => ({ running: false, ready: false }) },
}));
vi.mock("@creavate/switch-adapter", () => ({
  switchReadiness: doubles.readiness,
  SwitchGateway: class {
    currentUser = doubles.currentUser;
    listConfirmedIdentities = doubles.links;
    listBridges = doubles.bridges;
    requestSlackIdentityLink = doubles.requestLink;
    listAgents = doubles.listAgents;
    ownsRegistrationKey = doubles.ownsKey;
  },
  HttpSwitchClient: class {
    readHistory = doubles.history;
  },
}));
import {
  requestSwitchCreatorLink,
  readSwitchRoom,
  switchWorkspaceStatus,
} from "../../apps/server/src/switch-workspace.js";
beforeEach(() => {
  vi.clearAllMocks();
  doubles.one.mockResolvedValue({
    slack_user_id: "U_TEST_CREATOR",
    identity_verified_at: "2026-11-01",
  });
  doubles.slackConnection.mockResolvedValue({
    slack_user_id: "U_TEST_CREATOR",
    bridge_id: "bridge-test",
    access_token: "test-only-token",
  });
  doubles.links.mockResolvedValue([]);
  doubles.bridges.mockResolvedValue([
    { bridge_id: "bridge-test", bridge_type: "slack", status: "active" },
  ]);
  doubles.slackApi.mockResolvedValue({
    user: {
      id: "U_TEST_CREATOR",
      name: "actual-test-directory-name",
      is_bot: false,
      deleted: false,
    },
  });
  doubles.audit.mockImplementation(async (_ctx, _tool, _args, run) => {
    const value = await run();
    return value;
  });
  doubles.requestLink.mockResolvedValue({
    bridge_id: "bridge-test",
    external_user_id: "U_TEST_CREATOR",
    link_request: {
      code: {
        code: "TEST_ONLY_CLAIM",
        expires_at: "2026-11-08T00:00:00Z",
        instructions: "Actual test provider instruction TEST_ONLY_CLAIM",
      },
    },
  });
  doubles.query.mockResolvedValue([]);
  doubles.readiness.mockResolvedValue(true);
  doubles.currentUser.mockResolvedValue({ id: "switch-owner" });
  doubles.listAgents.mockResolvedValue([]);
  doubles.ownsKey.mockResolvedValue(true);
  doubles.identities.mockResolvedValue({
    "talent-manager": { name: "talent" },
    "brand-agent": { name: "brand" },
    "campaign-agent": { name: "campaign" },
  });
});
it("denies a different Slack identity before issuing a Switch claim", async () => {
  doubles.one.mockResolvedValue({
    slack_user_id: "U_OTHER",
    identity_verified_at: "2026-11-01",
  });
  await expect(requestSwitchCreatorLink("creator-test")).rejects.toThrow(
    /verified creator/,
  );
  expect(doubles.requestLink).not.toHaveBeenCalled();
});
it("denies a bot account even when the stored creator ID matches", async () => {
  doubles.slackApi.mockResolvedValue({
    user: { id: "U_TEST_CREATOR", name: "bot", is_bot: true },
  });
  await expect(requestSwitchCreatorLink("creator-test")).rejects.toThrow(
    /Slack human/,
  );
  expect(doubles.requestLink).not.toHaveBeenCalled();
});
it("returns only actual Switch instructions and audits metadata without the claim code", async () => {
  let auditResult: unknown;
  doubles.audit.mockImplementation(async (_ctx, _tool, _args, run) => {
    auditResult = await run();
    return auditResult;
  });
  const result = await requestSwitchCreatorLink("creator-test");
  expect(result.code).toBe("TEST_ONLY_CLAIM");
  expect(result.instructions).toBe(
    "Actual test provider instruction TEST_ONLY_CLAIM",
  );
  expect(doubles.requestLink).toHaveBeenCalledWith("bridge-test", {
    externalUserId: "U_TEST_CREATOR",
    username: "actual-test-directory-name",
  });
  expect(JSON.stringify(auditResult)).not.toContain("TEST_ONLY_CLAIM");
  expect(JSON.stringify(auditResult)).not.toContain("test-only-token");
});
it("does not reissue a challenge for an actually confirmed identity", async () => {
  doubles.links.mockResolvedValue([
    {
      bridge_type: "slack",
      bridge_id: "bridge-test",
      external_user_id: "U_TEST_CREATOR",
      verified: true,
    },
  ]);
  await expect(requestSwitchCreatorLink("creator-test")).resolves.toEqual({
    verified: true,
    instructions: null,
    code: null,
    expires_at: null,
  });
  expect(doubles.requestLink).not.toHaveBeenCalled();
});
it("fails closed when Switch returns neither a challenge nor confirmed link", async () => {
  doubles.requestLink.mockResolvedValue({
    bridge_id: "bridge-test",
    external_user_id: "U_TEST_CREATOR",
    link_request: null,
  });
  await expect(requestSwitchCreatorLink("creator-test")).rejects.toThrow(
    /did not issue/,
  );
});
it("returns an honest unconfigured room without fabricating conversation", async () => {
  const result = await readSwitchRoom("creator-test");
  expect(result.connected).toBe(false);
  expect(result.events).toEqual([]);
  expect(doubles.history).not.toHaveBeenCalled();
});
it("does not claim Gateway or owner verification when Core is unreachable", async () => {
  doubles.readiness.mockResolvedValue(false);
  const result = await switchWorkspaceStatus("creator-test");
  expect(result).toMatchObject({
    core_reachable: false,
    gateway_connected: false,
    owner_verified: false,
    creator_linked: false,
  });
  expect(doubles.currentUser).not.toHaveBeenCalled();
});
