import { AppError, type Role } from "@creavate/shared";
import {
  HttpSwitchClient,
  SwitchGateway,
  switchReadiness,
} from "@creavate/switch-adapter";
import { config, required } from "./config.js";
import { audit, one, query } from "./db.js";
import { slackApi, slackConnection } from "./oauth.js";
import {
  agentNames,
  assertSwitchAgentBinding,
  identities,
  runtime,
} from "./runtime.js";
function gateway() {
  return new SwitchGateway(
    config.SWITCH_BASE_URL,
    required("SWITCH_GATEWAY_EMAIL"),
    required("SWITCH_GATEWAY_PASSWORD"),
  );
}
export async function switchWorkspaceStatus(uid: string) {
  const result = {
    core_reachable: await switchReadiness(config.SWITCH_BASE_URL),
    gateway_connected: false,
    owner_verified: false,
    creator_linked: false,
    registration_key_owned: false,
    agents: [] as {
      role: Role;
      id: string | null;
      name: string;
      policy_verified: boolean;
    }[],
    error: null as string | null,
  };
  if (!result.core_reachable) {
    result.error = "Start Switch Core before connecting the room.";
    return result;
  }
  if (!config.SWITCH_GATEWAY_EMAIL || !config.SWITCH_GATEWAY_PASSWORD) {
    result.error = "Switch Gateway credentials are not configured.";
    return result;
  }
  try {
    const client = gateway();
    const user = await client.currentUser();
    result.gateway_connected = true;
    const [registered, linked, saved] = await Promise.all([
      client.listAgents(),
      client.listConfirmedIdentities(),
      identities(uid),
    ]);
    if (config.SWITCH_REGISTRATION_KEY)
      result.registration_key_owned = await client.ownsRegistrationKey(
        config.SWITCH_REGISTRATION_KEY,
      );
    const room = (
      await query("select switch_id from switch_rooms where user_id=$1", [uid])
    )[0];
    let ownersMatch = true;
    for (const role of Object.keys(agentNames) as Role[]) {
      const expected = saved[role];
      const deployed = expected.id
        ? registered.find((agent) => agent.id === expected.id)
        : undefined;
      let verified = false;
      if (deployed && expected.id) {
        ownersMatch = ownersMatch && deployed.owner_id === user.id;
        try {
          assertSwitchAgentBinding(deployed, role, user.id, room?.switch_id);
          verified = true;
        } catch {
          /* Status exposes the real failed check without changing policy. */
        }
      }
      result.agents.push({
        role,
        id: expected.id || null,
        name: agentNames[role],
        policy_verified: verified,
      });
    }
    result.owner_verified = ownersMatch && result.registration_key_owned;
    const slack = (
      await query(
        "select workspace_id,slack_user_id,bridge_id from slack_connections where user_id=$1",
        [uid],
      )
    )[0];
    const creator = await one(
      "select slack_user_id,identity_verified_at from users where id=$1",
      [uid],
    );
    result.creator_linked =
      !!slack?.bridge_id &&
      !!creator.identity_verified_at &&
      creator.slack_user_id === slack.slack_user_id &&
      linked.some(
        (identity) =>
          identity.bridge_type === "slack" &&
          identity.bridge_id === slack.bridge_id &&
          identity.external_user_id === slack.slack_user_id,
      );
    if (!result.registration_key_owned)
      result.error =
        "Configure a personal registration key belonging to this Switch owner.";
    else if (!slack)
      result.error = "Connect Slack so the creator can join the Switch room.";
    else if (!result.creator_linked)
      result.error =
        "Verify your Slack identity in Switch before registering agents.";
    else if (result.agents.some((agent) => !agent.id))
      result.error =
        "Connect the room to register the three Switch identities.";
    else if (result.agents.some((agent) => !agent.policy_verified))
      result.error =
        "A Switch agent owner or addressing policy does not match this workspace.";
  } catch (error) {
    result.error =
      error instanceof AppError
        ? error.message
        : "Switch setup could not be verified. Check the local service and credentials.";
  }
  return result;
}
export async function requestSwitchCreatorLink(uid: string) {
  const person = await one(
    "select slack_user_id,identity_verified_at from users where id=$1",
    [uid],
  );
  const slack = await slackConnection(uid);
  if (
    !person.identity_verified_at ||
    !slack.slack_user_id ||
    person.slack_user_id !== slack.slack_user_id
  )
    throw new AppError(
      403,
      "Connect Slack through your verified creator profile before linking Switch.",
    );
  const bridgeId = "bridge_id" in slack ? slack.bridge_id : undefined;
  if (!bridgeId)
    throw new AppError(
      409,
      "Register the Slack bridge in Switch before verifying your identity.",
    );
  const client = gateway();
  const confirmed = await client.listConfirmedIdentities();
  if (
    confirmed.some(
      (identity) =>
        identity.bridge_type === "slack" &&
        identity.bridge_id === bridgeId &&
        identity.external_user_id === slack.slack_user_id,
    )
  )
    return { verified: true, instructions: null, code: null, expires_at: null };
  const bridges = await client.listBridges();
  if (
    !bridges.some(
      (bridge) =>
        bridge.bridge_id === bridgeId &&
        bridge.bridge_type === "slack" &&
        bridge.status === "active",
    )
  )
    throw new AppError(
      409,
      "The Slack bridge must be active in Switch before linking.",
    );
  const info = await slackApi(slack.access_token, "users.info", {
    user: slack.slack_user_id,
  });
  if (
    !info.user ||
    info.user.id !== slack.slack_user_id ||
    info.user.is_bot ||
    info.user.deleted ||
    !info.user.name
  )
    throw new AppError(
      403,
      "Only the OAuth-linked Slack human can link this Switch owner.",
    );
  let link:
    | Awaited<ReturnType<SwitchGateway["requestSlackIdentityLink"]>>
    | undefined;
  await audit(
    { userId: uid, role: "talent-manager" },
    "switch.requestIdentityLink",
    { bridge_id: bridgeId, slack_user_id: slack.slack_user_id },
    async () => {
      link = await client.requestSlackIdentityLink(bridgeId, {
        externalUserId: slack.slack_user_id,
        username: info.user.name,
      });
      // The temporary proof is shown only to its authenticated human. Audit
      // metadata records the actual request, never the claim code or instructions.
      return {
        bridge_id: link.bridge_id,
        external_user_id: link.external_user_id,
        confirmation_required: !!link.link_request?.code,
        expires_at: link.link_request?.code?.expires_at || null,
      };
    },
  );
  const challenge = link?.link_request?.code;
  if (!challenge) {
    const verified = (await client.listConfirmedIdentities()).some(
      (identity) =>
        identity.bridge_id === bridgeId &&
        identity.external_user_id === slack.slack_user_id,
    );
    if (!verified)
      throw new AppError(
        409,
        "Switch did not issue a confirmation code. Inspect the identity link in Switch.",
      );
    return { verified: true, instructions: null, code: null, expires_at: null };
  }
  return {
    verified: false,
    instructions: challenge.instructions,
    code: challenge.code,
    expires_at: challenge.expires_at,
  };
}
export async function readSwitchRoom(uid: string) {
  const room =
    (
      await query(
        "select switch_id,platform,channel_id from switch_rooms where user_id=$1",
        [uid],
      )
    )[0] || null;
  const agents = await query(
    "select role,switch_id,name from switch_agents where user_id=$1 order by role",
    [uid],
  );
  if (!room)
    return {
      connected: false,
      room: null,
      events: [],
      has_more: false,
      agents,
      runtime: runtime.status(),
    };
  const credentials = (await identities(uid))["talent-manager"];
  if (!credentials.id || !credentials.key)
    throw new AppError(
      409,
      "Register Talent Manager before reading the Switch room.",
    );
  const history = await audit(
    { userId: uid, role: "talent-manager" },
    "switch.readHistory.dashboard",
    { room_id: room.switch_id },
    () =>
      new HttpSwitchClient(
        config.SWITCH_BASE_URL,
        credentials.id!,
        credentials.key!,
      ).readHistory(room.switch_id),
  );
  return {
    connected: true,
    room,
    events: history.events,
    has_more: history.has_more,
    agents,
    runtime: runtime.status(),
  };
}
