import { it, expect, vi, afterEach } from "vitest";
import { createHash } from "node:crypto";
import {
  decodeSSE,
  HttpSwitchClient,
  SwitchGateway,
  switchReadiness,
} from "../../packages/switch-adapter/src/index.js";
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("decodes fragmented UTF-8 SSE and ignores incomplete frames", async () => {
  const bytes = new TextEncoder().encode(
    'event: message\r\nid: 7\r\ndata: {"body":"✦"}\r\n\r\ndata: {"incomplete":true}',
  );
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < bytes.length; i += 2)
        c.enqueue(bytes.slice(i, i + 2));
      c.close();
    },
  });
  const frames = [];
  for await (const f of decodeSSE(stream)) frames.push(f);
  expect(frames).toEqual([{ event: "message", id: "7", data: { body: "✦" } }]);
});
it("never invents an unavailable deployed operation", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ operations: {} }), { status: 200 }),
    );
  vi.stubGlobal("fetch", fetch);
  const c = new HttpSwitchClient("http://127.0.0.1:18000", "a", "TEST_KEY");
  await expect(c.operation("invented_operation", {})).rejects.toThrow(
    /does not expose/,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("does not publish a targeted message before a real connection is ready", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const c = new HttpSwitchClient("http://127.0.0.1:18000", "a", "TEST_KEY");
  await expect(c.mention(["other"], "request")).rejects.toThrow(/not ready/);
  expect(fetch).not.toHaveBeenCalled();
});

// These frames are isolated test fixtures for the sourced compatibility contract.
it("rejects an SSE frame whose multiline data exceeds the limit", async () => {
  const line = "data: " + "x".repeat(300000) + "\n";
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < 4; i++) c.enqueue(new TextEncoder().encode(line));
      c.close();
    },
  });
  await expect(async () => {
    for await (const _frame of decodeSSE(stream)) {
      /* no complete frame */
    }
  }).rejects.toThrow(/exceeded limit/);
});
it("establishes the sourced connection and roster before replaying a message", async () => {
  const abort = new AbortController();
  const order: string[] = [];
  const frames = [
    {
      event: "connection_state",
      data: {
        connection_id: "connection-test",
        agent_id: "agent-test",
        generation: 7,
        rooms: ["room-test"],
      },
    },
    {
      event: "message",
      id: "cursor-test",
      data: {
        type: "message",
        room_id: "room-test",
        payload: {
          addressed: true,
          sender: "opaque-transport-user",
          sender_kind: null,
          message_id: "message-test",
          body: "test",
          timestamp: 1,
        },
      },
    },
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const f of frames)
        c.enqueue(
          new TextEncoder().encode(
            `event: ${f.event}\n${f.id ? "id: " + f.id + "\n" : ""}data: ${JSON.stringify(f.data)}\n\n`,
          ),
        );
      c.close();
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
      const path = new URL(input).pathname;
      if (path.endsWith("/events")) return new Response(stream);
      if (path.endsWith("/ops"))
        return Response.json({
          operations: { connect_to_room: {}, list_participants: {} },
        });
      if (path.endsWith("/ops/list_participants"))
        return Response.json({
          result: [{ id: "agent-test", name: "test-agent", type: "agent" }],
        });
      return Response.json({ result: {} });
    }),
  );
  const client = new HttpSwitchClient(
    "http://127.0.0.1:18000",
    "agent-test",
    "TEST_KEY",
    {
      connectionId: "connection-test",
      onReady(participants) {
        expect(participants[0].id).toBe("agent-test");
        order.push("ready");
      },
      async saveCursor(cursor) {
        expect(cursor).toBe("cursor-test");
        order.push("cursor");
      },
    },
  );
  await client.onMessage(
    "room-test",
    async (event) => {
      expect(client.ready).toBe(true);
      expect(event.payload.sender_kind).toBeNull();
      order.push("message");
      abort.abort();
    },
    abort.signal,
  );
  expect(order).toEqual(["ready", "message", "cursor"]);
  expect(client.ready).toBe(false);
});
it("fails closed if Switch opens another connection identity", async () => {
  const state = {
    connection_id: "other-connection",
    agent_id: "agent-test",
    generation: 7,
    rooms: ["room-test"],
  };
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(
        `event: connection_state\ndata: ${JSON.stringify(state)}\n\n`,
      ),
    );
  vi.stubGlobal("fetch", fetch);
  const client = new HttpSwitchClient(
    "http://127.0.0.1:18000",
    "agent-test",
    "TEST_KEY",
    { connectionId: "expected-connection" },
  );
  await expect(
    client.onMessage("room-test", async () => {}, new AbortController().signal),
  ).rejects.toThrow(/different connection identity/);
  expect(fetch).toHaveBeenCalledTimes(1);
});

// Isolated mocked Gateway responses test the exact source-backed HTTP boundary.
// They are not live Switch or Slack evidence.
function gatewayFixture(result: unknown) {
  const fetch = vi.fn(async (input: string | URL, _init?: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === "/gateway/auth/login")
      return Response.json(
        {},
        {
          headers: {
            "set-cookie": "switch_auth=TEST_SESSION; HttpOnly; Path=/",
          },
        },
      );
    return Response.json(result);
  });
  vi.stubGlobal("fetch", fetch);
  return {
    gateway: new SwitchGateway(
      "http://127.0.0.1:18000",
      "owner@test.invalid",
      "TEST_PASSWORD",
    ),
    fetch,
  };
}
function expectGatewayRequest(
  fetch: ReturnType<typeof vi.fn>,
  path: string,
  method = "GET",
  body?: unknown,
) {
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(fetch.mock.calls[0][0])).toBe(
    "http://127.0.0.1:18000/gateway/auth/login",
  );
  expect(fetch.mock.calls[0][1]).toMatchObject({
    method: "POST",
    body: JSON.stringify({
      email: "owner@test.invalid",
      password: "TEST_PASSWORD",
    }),
  });
  expect(String(fetch.mock.calls[1][0])).toBe(
    "http://127.0.0.1:18000/gateway" + path,
  );
  expect(fetch.mock.calls[1][1]).toMatchObject({
    method,
    headers: {
      Cookie: "switch_auth=TEST_SESSION",
      "Content-Type": "application/json",
    },
  });
  if (body === undefined)
    expect(fetch.mock.calls[1][1]).not.toHaveProperty("body");
  else expect(fetch.mock.calls[1][1]?.body).toBe(JSON.stringify(body));
}
it("reads the actual Gateway user and declared server contract through the session cookie", async () => {
  const user = {
    id: "owner-id",
    name: "Test owner",
    email: "owner@test.invalid",
    role: "admin",
    created_at: "2026-11-01",
    server: {
      version: "0.31.0",
      contracts: { "gateway-api": { speaks: 1, accepts: 1 } },
    },
    has_password: true,
  };
  const { gateway, fetch } = gatewayFixture(user);
  expect(await gateway.currentUser()).toEqual(user);
  expectGatewayRequest(fetch, "/auth/me");
});
it("lists only the current owner's registration keys without inventing plaintext key values", async () => {
  const key = {
    id: "test-key-id",
    label: "Creator registration",
    type: "registration",
    key_prefix: "hash-prefix",
    created_at: "2026-11-01",
  };
  const { gateway, fetch } = gatewayFixture([
    key,
    { ...key, id: "agent-key-id", type: "agent" },
  ]);
  expect(await gateway.listRegistrationKeys()).toEqual([key]);
  expectGatewayRequest(fetch, "/api-keys");
});
it("creates a personal registration key with the sourced label-only request", async () => {
  const key = {
    id: "test-key-id",
    label: "Creator registration",
    key: "TEST_REGISTRATION_KEY",
    created_at: "2026-11-01",
  };
  const { gateway, fetch } = gatewayFixture(key);
  expect(await gateway.createRegistrationKey("Creator registration")).toEqual(
    key,
  );
  expectGatewayRequest(fetch, "/api-keys", "POST", {
    label: "Creator registration",
  });
});
it("reveals an owned key only through the sourced encoded key-ID endpoint", async () => {
  const { gateway, fetch } = gatewayFixture({ key: "TEST_REGISTRATION_KEY" });
  expect(await gateway.revealRegistrationKey("opaque/key id")).toEqual({
    key: "TEST_REGISTRATION_KEY",
  });
  expectGatewayRequest(fetch, "/api-keys/opaque%2Fkey%20id/reveal");
});
it("reads owners and effective addressing rules without widening an existing policy", async () => {
  const agent = {
    id: "test-agent-id",
    name: "test-agent",
    owner_id: "owner-id",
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
    can_manage: true,
  };
  const { gateway, fetch } = gatewayFixture([agent]);
  expect(await gateway.listAgents()).toEqual([agent]);
  expectGatewayRequest(fetch, "/agents");
});
it("reads real bridge status metadata without requesting its stored connection secrets", async () => {
  const bridge = {
    bridge_id: "test-bridge-id",
    bridge_type: "slack",
    display_name: "Test Slack",
    status: "active",
    room_count: 1,
    home_url: "https://test.slack.com",
  };
  const { gateway, fetch } = gatewayFixture([bridge]);
  expect(await gateway.listBridges()).toEqual([bridge]);
  expectGatewayRequest(fetch, "/collaborations");
});
it("does not treat a legacy unverified platform claim as a confirmed Slack identity", async () => {
  const identity = {
    id: "test-external-row",
    bridge_id: "test-bridge-id",
    bridge_display_name: "Test Slack",
    bridge_type: "slack",
    external_user_id: "U_TEST",
    external_username: "creator",
    verified: true,
  };
  const { gateway, fetch } = gatewayFixture([
    identity,
    { ...identity, id: "unverified-row", verified: false },
  ]);
  expect(await gateway.listConfirmedIdentities()).toEqual([identity]);
  expectGatewayRequest(fetch, "/auth/me/identities");
});
it("does not send an onboarding request after Gateway authentication fails or expose a returned secret", async () => {
  const fetch = vi.fn(async () =>
    Response.json({ detail: "PRIVATE_TEST_PROVIDER_DETAIL" }, { status: 401 }),
  );
  vi.stubGlobal("fetch", fetch);
  const gateway = new SwitchGateway(
    "http://127.0.0.1:18000",
    "owner@test.invalid",
    "TEST_PASSWORD",
  );
  await expect(
    gateway.createRegistrationKey("Creator registration"),
  ).rejects.toThrow("Switch Gateway authentication failed");
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("rejects an onboarding response that omitted the source-required ownership field", async () => {
  const { gateway } = gatewayFixture([
    {
      id: "test-agent-id",
      name: "test-agent",
      addressing_policy: null,
      can_manage: true,
    },
  ]);
  await expect(gateway.listAgents()).rejects.toThrow();
});

it("requests the caller's real Slack identity link with mandatory human confirmation", async () => {
  const link = {
    id: "test-external-row",
    bridge_id: "test-bridge-id",
    external_user_id: "U_TEST",
    external_username: "creator",
    claimed_by: [],
    link_request: {
      user_id: "owner-id",
      code: {
        code: "TEST_LINK_CODE",
        expires_at: "2026-11-07T15:00:00Z",
        expires_in_seconds: 1800,
        instructions: "Post the actual code from the linked Slack account.",
      },
    },
  };
  const { gateway, fetch } = gatewayFixture(link);
  expect(
    await gateway.requestSlackIdentityLink("test-bridge-id", {
      externalUserId: "U_TEST",
      username: "creator",
    }),
  ).toEqual(link);
  expectGatewayRequest(
    fetch,
    "/collaborations/test-bridge-id/identities",
    "POST",
    {
      external_user_id: "U_TEST",
      username: "creator",
      expects_confirmation: true,
    },
  );
  expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).not.toHaveProperty(
    "user_id",
  );
});
it("accepts the sourced already-confirmed response without inventing another link code", async () => {
  const link = {
    id: "test-external-row",
    bridge_id: "test-bridge-id",
    external_user_id: "U_TEST",
    external_username: "creator",
    claimed_by: [
      { user_id: "owner-id", user_name: "Test owner", verified: true },
    ],
    link_request: null,
  };
  const { gateway } = gatewayFixture(link);
  expect(
    (
      await gateway.requestSlackIdentityLink("test-bridge-id", {
        externalUserId: "U_TEST",
        username: "creator",
      })
    ).link_request,
  ).toBeNull();
});
it("stops an idle SSE reader immediately when a real heartbeat request fails", async () => {
  vi.useFakeTimers();
  let ready!: () => void;
  const becameReady = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let cancelled = false;
  let transportSignal: AbortSignal | undefined;
  let beats = 0;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'event: connection_state\ndata: {"connection_id":"test-connection","agent_id":"test-agent","generation":1,"rooms":["test-room"]}\n\n',
        ),
      );
      // It deliberately stays idle: no event wakes the pending reader.
    },
    cancel() {
      cancelled = true;
    },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init?: RequestInit) => {
      const path = new URL(input).pathname;
      if (path.endsWith("/events")) {
        transportSignal = init?.signal as AbortSignal;
        return new Response(stream);
      }
      if (path.endsWith("/connection/beat")) {
        beats++;
        return Response.json({}, { status: beats === 1 ? 200 : 503 });
      }
      if (path.endsWith("/ops"))
        return Response.json({
          operations: { connect_to_room: {}, list_participants: {} },
        });
      if (path.endsWith("/ops/list_participants"))
        return Response.json({
          result: [{ id: "test-agent", name: "test-agent", type: "agent" }],
        });
      return Response.json({ result: {} });
    }),
  );
  const client = new HttpSwitchClient(
    "http://127.0.0.1:18000",
    "test-agent",
    "TEST_KEY",
    { connectionId: "test-connection", onReady: ready },
  );
  const running = client.onMessage(
    "test-room",
    async () => {},
    new AbortController().signal,
  );
  const failed = expect(running).rejects.toThrow(
    /connection\/beat returned 503/,
  );
  await becameReady;
  await vi.advanceTimersByTimeAsync(2000);
  await failed;
  expect(beats).toBe(2);
  expect(cancelled).toBe(true);
  expect(transportSignal?.aborted).toBe(true);
  expect(client.ready).toBe(false);
});

function ownershipFixture(
  keys: unknown[],
  revealed = "TEST_PERSONAL_REGISTRATION_KEY",
) {
  const fetch = vi.fn(async (input: string | URL) => {
    const path = new URL(input).pathname;
    if (path === "/gateway/auth/login")
      return Response.json(
        {},
        {
          headers: {
            "set-cookie": "switch_auth=TEST_SESSION; HttpOnly; Path=/",
          },
        },
      );
    if (path === "/gateway/api-keys") return Response.json(keys);
    if (path.endsWith("/reveal")) return Response.json({ key: revealed });
    throw new Error("Unexpected mocked endpoint");
  });
  vi.stubGlobal("fetch", fetch);
  return {
    gateway: new SwitchGateway(
      "http://127.0.0.1:18000",
      "owner@test.invalid",
      "TEST_PASSWORD",
    ),
    fetch,
  };
}
function ownedKey(type = "registration") {
  return {
    id: "personal-key-id",
    label: "Creator registration",
    type,
    key_prefix: createHash("sha256")
      .update("TEST_PERSONAL_REGISTRATION_KEY")
      .digest("hex")
      .slice(0, 12),
    created_at: "2026-11-01",
  };
}
it("proves personal registration key ownership using hash prefix then exact revealed key match", async () => {
  const { gateway, fetch } = ownershipFixture([ownedKey()]);
  expect(
    await gateway.ownsRegistrationKey("TEST_PERSONAL_REGISTRATION_KEY"),
  ).toBe(true);
  expect(
    fetch.mock.calls.filter(([input]) =>
      new URL(input).pathname.endsWith("/reveal"),
    ),
  ).toHaveLength(1);
});
it("refuses a bootstrap key without revealing any key", async () => {
  const { gateway, fetch } = ownershipFixture([ownedKey("bootstrap")]);
  expect(
    await gateway.ownsRegistrationKey("TEST_PERSONAL_REGISTRATION_KEY"),
  ).toBe(false);
  expect(
    fetch.mock.calls.filter(([input]) =>
      new URL(input).pathname.endsWith("/reveal"),
    ),
  ).toHaveLength(0);
});
it("does not accept a matching hash prefix as proof if the actual key differs", async () => {
  const { gateway } = ownershipFixture(
    [ownedKey()],
    "DIFFERENT_TEST_REGISTRATION_KEY",
  );
  expect(
    await gateway.ownsRegistrationKey("TEST_PERSONAL_REGISTRATION_KEY"),
  ).toBe(false);
});
it("does not reveal unrelated keys and bounds ownership verification before any reveals", async () => {
  const { gateway, fetch } = ownershipFixture(
    Array.from({ length: 21 }, (_, index) => ({
      ...ownedKey(),
      id: "personal-key-" + index,
    })),
  );
  await expect(
    gateway.ownsRegistrationKey("TEST_PERSONAL_REGISTRATION_KEY"),
  ).rejects.toThrow(/bounded ownership verification/);
  expect(
    fetch.mock.calls.filter(([input]) =>
      new URL(input).pathname.endsWith("/reveal"),
    ),
  ).toHaveLength(0);
});

it("probes actual Core readiness status without credentials or a guessed payload", async () => {
  const fetch = vi.fn(
    async (_input: string | URL, _init?: RequestInit) =>
      new Response("source-independent-body", { status: 200 }),
  );
  vi.stubGlobal("fetch", fetch);
  expect(await switchReadiness("http://127.0.0.1:18000")).toBe(true);
  expect(String(fetch.mock.calls[0][0])).toBe(
    "http://127.0.0.1:18000/health/ready",
  );
  expect(fetch.mock.calls[0][1]).toMatchObject({
    method: "GET",
    redirect: "error",
  });
  expect(fetch.mock.calls[0][1]).not.toHaveProperty("headers");
});
it("does not claim readiness from a non-200 response or a network failure", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("not-ready", { status: 503 })),
  );
  expect(await switchReadiness("http://127.0.0.1:18000")).toBe(false);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("TEST_NETWORK_FAILURE");
    }),
  );
  expect(await switchReadiness("http://127.0.0.1:18000")).toBe(false);
});
it("refuses remote plaintext or URL credentials before an authenticated Gateway request or readiness probe", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect(
    () =>
      new SwitchGateway(
        "http://remote.example.invalid",
        "owner@test.invalid",
        "TEST_PASSWORD",
      ),
  ).toThrow(/HTTPS or loopback HTTP/);
  expect(
    () =>
      new SwitchGateway(
        "https://user:TEST_URL_PASSWORD@remote.example.invalid",
        "owner@test.invalid",
        "TEST_PASSWORD",
      ),
  ).toThrow(/without URL credentials/);
  await expect(switchReadiness("ftp://127.0.0.1:18000")).rejects.toThrow(
    /HTTPS or loopback HTTP/,
  );
  expect(fetch).not.toHaveBeenCalled();
});
