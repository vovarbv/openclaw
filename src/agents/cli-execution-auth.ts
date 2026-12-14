import type { CliSessionBinding } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import { resolveAuthProfileOrderWithMetadata } from "./auth-profiles/order.js";
import type { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { resolveCliBackendConfig, resolveCliRuntimeCanonicalProvider } from "./cli-backends.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";

const GOOGLE_GEMINI_CLI_PROVIDER_ID = "google-gemini-cli";
const GOOGLE_PROVIDER_ID = "google";
const CLAUDE_CLI_PROVIDER_ID = "claude-cli";

export class CliExecutionAuthProfileError extends Error {
  override name = "CliExecutionAuthProfileError";
}

export function cliBackendAcceptsAuthProfileForwarding(params: {
  provider: string;
  config: OpenClawConfig;
  agentId?: string;
}): boolean {
  const backend = resolveCliBackendConfig(params.provider, params.config, {
    agentId: params.agentId,
  });
  return backend?.id === GOOGLE_GEMINI_CLI_PROVIDER_ID || backend?.id === CLAUDE_CLI_PROVIDER_ID;
}

/**
 * Keep the session's account while it is usable, unless the user selects another or it was removed.
 * A user-selected profile fails closed rather than running as another account.
 */
export function selectCliExecutionAuthProfile(params: {
  cliExecutionProvider: string;
  authProfileProvider: string;
  modelId?: string;
  config: OpenClawConfig;
  store: AuthProfileStore;
  selected?: {
    authProfileId?: string;
    authProfileIdSource?: "auto" | "user";
  };
  sessionBinding?: CliSessionBinding;
  /** Native forks replay the bound session itself, so they must stay on its account. */
  retainSessionAccount?: boolean;
  readinessMode?: "execution" | "read-only";
  metadataSnapshot?: PluginMetadataSnapshot;
}):
  | { kind: "stored"; profileId: string; provider: string }
  | { kind: "native"; profileId: string }
  | undefined {
  const { store } = params;
  const now = Date.now();
  const inCooldown = (profileId: string) =>
    isProfileInCooldown(store, profileId, now, params.modelId);
  const selectedAuthProfileId = params.selected?.authProfileId?.trim();
  const hasExplicitSelection =
    selectedAuthProfileId && params.selected?.authProfileIdSource !== "auto";
  const sessionAuthProfileId = params.sessionBinding?.authProfileId?.trim();
  const nativeAuthProfileIds = resolveBundledCliBackendAuthPolicy(
    params.cliExecutionProvider,
  )?.nativeAuthProfileIds;
  if (!hasExplicitSelection && params.sessionBinding && !sessionAuthProfileId) {
    return undefined;
  }
  const retainedProfileId = hasExplicitSelection
    ? selectedAuthProfileId
    : sessionAuthProfileId &&
        (store.profiles[sessionAuthProfileId] ||
          nativeAuthProfileIds?.includes(sessionAuthProfileId))
      ? sessionAuthProfileId
      : undefined;
  const nativeProfileId = retainedProfileId ?? selectedAuthProfileId;
  if (nativeProfileId && nativeAuthProfileIds?.includes(nativeProfileId)) {
    return { kind: "native", profileId: nativeProfileId };
  }
  const canonicalProvider = resolveCliRuntimeCanonicalProvider({
    runtime: params.cliExecutionProvider,
    config: params.config,
    includeSetupRegistry: true,
    metadataSnapshot: params.metadataSnapshot,
  });
  const acceptsCredential = (credential: AuthProfileCredential, explicitSelection: boolean) =>
    credential.provider === params.cliExecutionProvider ||
    (credential.provider === canonicalProvider &&
      (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID
        ? explicitSelection || credential.type !== "api_key"
        : params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
          credential.type === "api_key"));
  let unavailableProfile: { kind: "stored"; profileId: string; provider: string } | undefined;
  if (retainedProfileId) {
    const credential = store.profiles[retainedProfileId];
    if (!credential) {
      throw new CliExecutionAuthProfileError(
        `No credentials found for profile "${retainedProfileId}".`,
      );
    }
    if (!acceptsCredential(credential, true)) {
      throw new CliExecutionAuthProfileError(
        `CLI backend "${params.cliExecutionProvider}" cannot use auth profile "${retainedProfileId}" owned by "${credential.provider}".`,
      );
    }
    const retained = {
      kind: "stored" as const,
      profileId: retainedProfileId,
      provider: credential.provider,
    };
    // The session binding keeps the native session warm, but a cooling or blocked account
    // cannot serve the turn; only an explicit user selection stays on it.
    if (hasExplicitSelection || params.retainSessionAccount || !inCooldown(retainedProfileId)) {
      return retained;
    }
    unavailableProfile = retained;
  }

  const providers = [params.cliExecutionProvider];
  if (
    canonicalProvider &&
    (params.cliExecutionProvider === CLAUDE_CLI_PROVIDER_ID ||
      (params.cliExecutionProvider === GOOGLE_GEMINI_CLI_PROVIDER_ID &&
        params.authProfileProvider === GOOGLE_PROVIDER_ID))
  ) {
    providers.push(canonicalProvider);
  }
  for (const provider of providers) {
    const order = resolveAuthProfileOrderWithMetadata({
      cfg: params.config,
      store,
      provider,
      preferredProfile:
        selectedAuthProfileId && !inCooldown(selectedAuthProfileId)
          ? selectedAuthProfileId
          : undefined,
      forModel: params.modelId,
      readinessMode: params.readinessMode,
      authAliasLookupParams: { metadataSnapshot: params.metadataSnapshot },
    });
    for (const profileId of order.profileIds) {
      const credential = store.profiles[profileId];
      if (
        credential &&
        acceptsCredential(credential, false) &&
        !nativeAuthProfileIds?.includes(profileId) &&
        // A replacement must be usable and must not move a subscription session onto metered billing.
        (!unavailableProfile || (!inCooldown(profileId) && credential.type !== "api_key"))
      ) {
        return { kind: "stored", profileId, provider: credential.provider };
      }
    }
    if (order.hasExplicitOrder) {
      break;
    }
  }
  // No usable replacement: keep the session's account rather than an ambient login or API key.
  return unavailableProfile;
}

export async function readCliExecutionAuthSelection(
  params: Omit<Parameters<typeof selectCliExecutionAuthProfile>[0], "store"> & {
    agentDir: string;
    loadAuthProfileStoreForRuntimeAsync?: typeof loadAuthProfileStoreForRuntimeAsync;
  },
) {
  const loadStore =
    params.loadAuthProfileStoreForRuntimeAsync ??
    (await import("./auth-profiles/store-runtime.js")).loadAuthProfileStoreForRuntimeAsync;
  const selected = params.selected?.authProfileId?.trim();
  const store = await loadStore(params.agentDir, {
    readOnly: true,
    allowKeychainPrompt: false,
    externalCliProviderIds: [params.cliExecutionProvider],
    profileId:
      selected && params.selected?.authProfileIdSource !== "auto"
        ? selected
        : (params.sessionBinding?.authProfileId?.trim() ?? selected),
  });
  return { selection: selectCliExecutionAuthProfile({ ...params, store }), store };
}

export async function resolveCliExecutionAuthSelection(
  params: Parameters<typeof readCliExecutionAuthSelection>[0],
) {
  return (await readCliExecutionAuthSelection(params)).selection;
}

export async function resolveCliExecutionAuthProfileId(
  params: Parameters<typeof resolveCliExecutionAuthSelection>[0],
): Promise<string | undefined> {
  const selection = await resolveCliExecutionAuthSelection(params);
  return selection?.kind === "stored" ? selection.profileId : undefined;
}
