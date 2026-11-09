// Wire contract verified against sandbox-quantum/switch 0d2a57ce643a57a56cd955f6a80324327558f0dd.
// This module is the sole boundary for Switch protocol and Gateway details.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { AppError } from "@creavate/shared";
const ConnectionStateSchema = z.object({
  connection_id: z.string(),
  agent_id: z.string(),
  generation: z.number().int().nonnegative(),
  rooms: z.array(z.string()),
});
const EventSchema = z.object({
  type: z.literal("message"),
  room_id: z.string(),
  payload: z.object({
    addressed: z.boolean(),
    sender: z.string(),
    sender_kind: z.string().nullable().optional(),
    message_id: z.string(),
    body: z.string(),
    timestamp: z.number(),
  }),
});
export type RoomMessage = z.infer<typeof EventSchema>;
export interface Participant {
  id: string;
  name: string;
  type: "agent" | "user";
}
export interface SwitchClient {
  registerAgent(
    name: string,
    registrationKey: string,
  ): Promise<{ id: string; api_key: string }>;
  joinRoom(roomId: string): Promise<unknown>;
  postMessage(
    roomId: string,
    content: string,
  ): Promise<{ ok: boolean; event_id: string }>;
  mention(names: string[], body: string): Promise<any>;
  onMessage(
    roomId: string,
    handler: (event: RoomMessage) => Promise<void>,
    signal: AbortSignal,
  ): Promise<void>;
  readHistory(roomId: string): Promise<{
    events: {
      sender: string;
      sender_name: string;
      body: string;
      timestamp: string;
    }[];
    has_more: boolean;
  }>;
  participants(): Promise<Participant[]>;
}
function switchBaseAddress(base: string): URL {
  let address: URL;
  try {
    address = new URL(base);
  } catch {
    throw new AppError(
      400,
      "Switch requires a valid HTTPS or loopback HTTP address",
    );
  }
  const localHttp =
    address.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(address.hostname);
  if (
    (!localHttp && address.protocol !== "https:") ||
    address.username ||
    address.password
  )
    throw new AppError(
      400,
      "Switch requires HTTPS or loopback HTTP without URL credentials",
    );
  return address;
}
/** GET /health/ready is documented and observed on the pinned Core deployment. */
export async function switchReadiness(base: string): Promise<boolean> {
  const address = switchBaseAddress(base);
  try {
    const response = await fetch(new URL("/health/ready", address), {
      method: "GET",
      signal: AbortSignal.timeout(5000),
      redirect: "error",
    });
    return response.status === 200;
  } catch {
    return false;
  }
}
export async function* decodeSSE(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
) {
  const reader = body.getReader(),
    decoder = new TextDecoder();
  // Abort fetch plus the reader: a quiet SSE stream otherwise leaves the next
  // read pending even after a failed heartbeat has marked the lease unusable.
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  let buffer = "",
    event = "message",
    data: string[] = [],
    id: string | undefined,
    frameSize = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      if (buffer.length > 1048576)
        throw new Error("Switch event exceeded limit");
      let n: number;
      while ((n = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, n).replace(/\r$/, "");
        buffer = buffer.slice(n + 1);
        frameSize += line.length;
        if (frameSize > 1048576) throw new Error("Switch event exceeded limit");
        if (line === "") {
          if (data.length)
            yield { event, id, data: JSON.parse(data.join("\n")) };
          event = "message";
          data = [];
          id = undefined;
          frameSize = 0;
        } else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}
export class HttpSwitchClient implements SwitchClient {
  readonly connectionId: string;
  private generation: number | undefined;
  private roomId?: string;
  private connected = false;
  constructor(
    private baseUrl: string,
    readonly agentId: string,
    private key: string,
    private options: {
      connectionId?: string;
      cursor?: string;
      saveCursor?: (cursor: string) => Promise<void>;
      onReady?: (participants: Participant[]) => Promise<void> | void;
    } = {},
  ) {
    this.connectionId = options.connectionId || randomUUID();
    switchBaseAddress(baseUrl);
  }
  private async request(
    path: string,
    method = "GET",
    body?: unknown,
    key = this.key,
  ) {
    const res = await fetch(new URL(path, this.baseUrl), {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "X-Switch-Connection-Id": this.connectionId,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok)
      throw new AppError(
        502,
        `Switch ${method} ${path.split("?")[0]} returned ${res.status}`,
      );
    return res.json();
  }
  async registerAgent(name: string, registrationKey: string) {
    return z.object({ id: z.string(), api_key: z.string() }).parse(
      await this.request(
        "/agents",
        "POST",
        {
          name,
          description: "Creavate " + name,
          connector_type: "creavate-opencode",
          integration_profile: {
            connection_model: "always_on",
            message_exchange: true,
            pre_invocation_mediation: [],
            post_invocation_mediation: [],
            event_reporting: [],
          },
          tools: [],
          models: [],
          metadata: {},
          overwrite: false,
        },
        registrationKey,
      ),
    );
  }
  async operation(name: string, args: unknown) {
    const catalog = await this.request(`/agents/${this.agentId}/ops`);
    if (!catalog.operations?.[name])
      throw new AppError(
        502,
        `Deployed Switch does not expose ${name}; review its protocol`,
      );
    const result = await this.request(
      `/agents/${this.agentId}/ops/${name}`,
      "POST",
      args,
    );
    return result.result;
  }
  async joinRoom(roomId: string) {
    this.roomId = roomId;
    return this.operation("connect_to_room", {
      room_id: roomId,
      include_general_instructions: false,
    });
  }
  async postMessage(roomId: string, content: string) {
    return z.object({ ok: z.literal(true), event_id: z.string() }).parse(
      await this.request(`/agents/${this.agentId}/message`, "POST", {
        room_id: roomId,
        content,
      }),
    );
  }
  async mention(names: string[], body: string) {
    if (!this.connected)
      throw new AppError(503, "Switch connection is not ready");
    return this.operation("send_targeted_message", {
      body,
      target_names: names,
    });
  }
  async participants(): Promise<Participant[]> {
    return z
      .array(
        z.object({
          id: z.string(),
          name: z.string(),
          type: z.enum(["agent", "user"]),
        }),
      )
      .parse(await this.operation("list_participants", {}));
  }
  async readHistory(roomId: string) {
    return z
      .object({
        events: z.array(
          z.object({
            sender: z.string(),
            sender_name: z.string(),
            body: z.string(),
            timestamp: z.string(),
          }),
        ),
        has_more: z.boolean(),
      })
      .parse(
        await this.request(
          `/agents/${this.agentId}/rooms/${roomId}/history?limit=100`,
        ),
      );
  }
  async onMessage(
    roomId: string,
    handler: (event: RoomMessage) => Promise<void>,
    signal: AbortSignal,
  ) {
    this.roomId = roomId;
    const transportAbort = new AbortController();
    const transportSignal = AbortSignal.any([signal, transportAbort.signal]);
    const u = new URL(`/agents/${this.agentId}/events`, this.baseUrl);
    u.search = new URLSearchParams({
      connection_id: this.connectionId,
      scope: "single",
      filter: "all",
      start_from: "head",
      rooms: roomId,
    }).toString();
    const res = await fetch(u, {
      headers: {
        Authorization: `Bearer ${this.key}`,
        Accept: "text/event-stream",
        ...(this.options.cursor
          ? { "Last-Event-ID": this.options.cursor }
          : {}),
      },
      signal: transportSignal,
    });
    if (!res.ok || !res.body)
      throw new AppError(502, `Switch SSE returned ${res.status}`);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let beatError: Error | undefined;
    try {
      for await (const frame of decodeSSE(res.body, transportSignal)) {
        if (signal.aborted) break;
        if (beatError) throw beatError;
        if (["gap", "evicted", "room_released"].includes(frame.event))
          throw new AppError(
            502,
            `Switch connection ${frame.event}; stop and reconcile history before restart`,
          );
        if (frame.event === "connection_state") {
          const state = ConnectionStateSchema.parse(frame.data);
          if (
            state.connection_id !== this.connectionId ||
            state.agent_id !== this.agentId
          )
            throw new Error("Switch returned a different connection identity");
          if (!state.rooms.includes(roomId))
            throw new Error("Switch did not claim the configured room");
          this.generation = state.generation;
          await this.request(
            `/agents/${this.agentId}/connection/beat`,
            "POST",
            { connection_id: this.connectionId, generation: this.generation },
          );
          heartbeat = setInterval(() => {
            void this.request(
              `/agents/${this.agentId}/connection/beat`,
              "POST",
              { connection_id: this.connectionId, generation: this.generation },
            ).catch((error: unknown) => {
              if (signal.aborted || transportAbort.signal.aborted) return;
              beatError =
                error instanceof Error
                  ? error
                  : new Error("Switch heartbeat failed");
              this.connected = false;
              transportAbort.abort();
            });
          }, 2000);
          await this.joinRoom(roomId);
          await this.options.onReady?.(await this.participants());
          this.connected = true;
        }
        if (frame.event === "message") {
          const event = EventSchema.parse(frame.data);
          if (event.room_id === roomId) await handler(event);
          if (frame.id) await this.options.saveCursor?.(frame.id);
        }
      }
      if (beatError) throw beatError;
      if (!signal.aborted)
        throw new AppError(
          502,
          "Switch stream ended; restart requires history reconciliation",
        );
    } catch (error) {
      if (beatError) throw beatError;
      if (!signal.aborted) throw error;
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      transportAbort.abort();
      this.connected = false;
    }
  }
  get ready() {
    return this.connected;
  }
}
async function gatewayRequest(
  base: string,
  email: string,
  password: string,
  path: string,
  method = "GET",
  body?: unknown,
) {
  const auth = await fetch(new URL("/gateway/auth/login", base), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });
  if (!auth.ok) throw new AppError(502, "Switch Gateway authentication failed");
  const cookie = auth.headers.get("set-cookie")?.split(";")[0];
  if (!cookie)
    throw new AppError(502, "Switch Gateway did not issue a session");
  const res = await fetch(new URL("/gateway" + path, base), {
    method,
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok)
    throw new AppError(502, `Switch Gateway ${path} returned ${res.status}`);
  return res.json();
}

// Source: gateway/schemas.py and gateway/{auth_routes,api_keys,agents,collaborations}.py
// at 0d2a57ce643a57a56cd955f6a80324327558f0dd. IDs stay opaque.
const GatewayUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.string(),
  created_at: z.string(),
  server: z.object({
    version: z.string().nullable(),
    contracts: z.record(
      z.string(),
      z.object({ speaks: z.number().int(), accepts: z.number().int() }),
    ),
  }),
  has_password: z.boolean().default(true),
});
const RegistrationKeySchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.string(),
  key_prefix: z.string(),
  created_at: z.string(),
});
const CreatedRegistrationKeySchema = z.object({
  id: z.string(),
  label: z.string(),
  key: z.string(),
  created_at: z.string(),
});
const AddressingDimensionSchema = z.union([
  z.literal("*"),
  z.array(z.string()),
]);
const GatewayAgentSchema = z.object({
  id: z.string(),
  name: z.string(),
  owner_id: z.string().nullable(),
  addressing_policy: z
    .object({
      rules: z.array(
        z.object({
          rooms: AddressingDimensionSchema,
          room_groups: AddressingDimensionSchema,
          users: AddressingDimensionSchema,
          agents: AddressingDimensionSchema,
          owner: z.boolean(),
          owner_agents: z.boolean(),
          platform: z.boolean(),
        }),
      ),
    })
    .nullable(),
  can_manage: z.boolean(),
});
const GatewayBridgeSchema = z.object({
  bridge_id: z.string(),
  bridge_type: z.string(),
  display_name: z.string(),
  status: z.string(),
  room_count: z.number().int().nonnegative(),
  home_url: z.string().nullable(),
});
const LinkedIdentitySchema = z.object({
  id: z.string(),
  bridge_id: z.string(),
  bridge_display_name: z.string(),
  bridge_type: z.string(),
  external_user_id: z.string(),
  external_username: z.string(),
  verified: z.boolean(),
});
const GatewayIdentityLinkSchema = z.object({
  id: z.string(),
  bridge_id: z.string(),
  external_user_id: z.string(),
  external_username: z.string(),
  claimed_by: z.array(
    z.object({
      user_id: z.string(),
      user_name: z.string(),
      verified: z.boolean(),
    }),
  ),
  link_request: z
    .object({
      user_id: z.string(),
      code: z
        .object({
          code: z.string(),
          expires_at: z.string(),
          expires_in_seconds: z.number().int(),
          instructions: z.string(),
        })
        .nullable(),
    })
    .nullable(),
});
export type GatewayUser = z.infer<typeof GatewayUserSchema>;
export type GatewayRegistrationKey = z.infer<typeof RegistrationKeySchema>;
export type GatewayCreatedRegistrationKey = z.infer<
  typeof CreatedRegistrationKeySchema
>;
export type GatewayAgent = z.infer<typeof GatewayAgentSchema>;
export type GatewayBridge = z.infer<typeof GatewayBridgeSchema>;
export type GatewayLinkedIdentity = z.infer<typeof LinkedIdentitySchema>;
export type GatewayIdentityLink = z.infer<typeof GatewayIdentityLinkSchema>;

/** Gateway request shapes verified against the pinned Gateway schemas/routes. */
export class SwitchGateway {
  constructor(
    private base: string,
    private email: string,
    private password: string,
  ) {
    switchBaseAddress(base);
  }
  private request(path: string, method = "GET", body?: unknown) {
    return gatewayRequest(
      this.base,
      this.email,
      this.password,
      path,
      method,
      body,
    );
  }
  async currentUser(): Promise<GatewayUser> {
    return GatewayUserSchema.parse(await this.request("/auth/me"));
  }
  async listRegistrationKeys(): Promise<GatewayRegistrationKey[]> {
    // The source route lists this signed-in user's visible keys of all types.
    // This onboarding method returns only personal registration keys.
    return z
      .array(RegistrationKeySchema)
      .parse(await this.request("/api-keys"))
      .filter((key) => key.type === "registration");
  }
  async ownsRegistrationKey(candidate: string): Promise<boolean> {
    const keys = await this.listRegistrationKeys();
    // Application preflight limit, not a claimed Switch API pagination limit.
    if (keys.length > 20)
      throw new AppError(
        409,
        "Too many personal registration keys for bounded ownership verification; review the keys in Switch first",
      );
    // The pinned catalogue exposes only key_hash[:12], not a plaintext prefix.
    const prefix = createHash("sha256")
      .update(candidate)
      .digest("hex")
      .slice(0, 12);
    const expected = Buffer.from(candidate);
    for (const entry of keys.filter((key) => key.key_prefix === prefix)) {
      const revealed = await this.revealRegistrationKey(entry.id);
      const actual = Buffer.from(revealed.key);
      if (
        actual.length === expected.length &&
        timingSafeEqual(actual, expected)
      )
        return true;
    }
    return false;
  }
  async createRegistrationKey(
    label: string,
  ): Promise<GatewayCreatedRegistrationKey> {
    // Only the owner supplies this key to registration; never publish the result.
    return CreatedRegistrationKeySchema.parse(
      await this.request("/api-keys", "POST", { label }),
    );
  }
  async revealRegistrationKey(id: string): Promise<{ key: string }> {
    return z
      .object({ key: z.string() })
      .parse(
        await this.request("/api-keys/" + encodeURIComponent(id) + "/reveal"),
      );
  }
  async listAgents(): Promise<GatewayAgent[]> {
    return z.array(GatewayAgentSchema).parse(await this.request("/agents"));
  }
  async listBridges(): Promise<GatewayBridge[]> {
    return z
      .array(GatewayBridgeSchema)
      .parse(await this.request("/collaborations"));
  }
  async listConfirmedIdentities(): Promise<GatewayLinkedIdentity[]> {
    // The route also includes legacy links marked verified=false. They must
    // not be presented as a confirmation of the current human's Slack account.
    return z
      .array(LinkedIdentitySchema)
      .parse(await this.request("/auth/me/identities"))
      .filter((identity) => identity.verified);
  }
  async requestSlackIdentityLink(
    bridgeId: string,
    input: { externalUserId: string; username: string },
  ): Promise<GatewayIdentityLink> {
    // Source ClaimIdentityRequest: omit user_id to link the authenticated
    // caller, and explicitly opt into the required human confirmation step.
    return GatewayIdentityLinkSchema.parse(
      await this.request(
        "/collaborations/" + encodeURIComponent(bridgeId) + "/identities",
        "POST",
        {
          external_user_id: input.externalUserId,
          username: input.username,
          expects_confirmation: true,
        },
      ),
    );
  }
  listRooms(): Promise<
    { id: string; external_channel_id: string; bridge_id: string }[]
  > {
    return this.request("/rooms");
  }
  getRoom(
    id: string,
  ): Promise<{ id: string; external_channel_id: string; bridge_id: string }> {
    return this.request("/rooms/" + encodeURIComponent(id));
  }
  adoptChannel(input: {
    name: string;
    description: string;
    bridgeId: string;
    channelId: string;
    agentIds: string[];
  }): Promise<{ id: string }> {
    return this.request("/rooms", "POST", {
      name: input.name,
      description: input.description,
      bridge_id: input.bridgeId,
      external_channel_id: input.channelId,
      agent_ids: input.agentIds,
    });
  }
  addRoomAgents(roomId: string, agentIds: string[]) {
    return this.request(
      "/rooms/" + encodeURIComponent(roomId) + "/agents",
      "POST",
      { agent_ids: agentIds },
    );
  }
  createSlackBridge(input: {
    workspaceId: string;
    workspaceName: string;
    botToken: string;
    appToken: string;
  }): Promise<{ bridge_id: string }> {
    return this.request("/collaborations", "POST", {
      bridge_type: "slack",
      display_name: "Creavate " + input.workspaceName,
      connection_config: {
        bot_token: input.botToken,
        app_token: input.appToken,
        workspace_id: input.workspaceId,
        agent_usergroups: false,
      },
      channel_creation_enabled: false,
    });
  }
}
