/**
 * Deep links from the docked Genie panel to the Genie UI in the workspace.
 *
 * Path format (matches the Genie API docs and links Genie itself emits):
 *   https://<workspace-host>/genie/rooms/<space_id>/chats/<conversation_id>
 */

/** `GET /api/app-config`: what the browser needs to build Genie links. Null when not configured. */
export interface AppConfigResponse {
  /** `https://<host>`, no trailing slash. */
  workspaceHost: string | null;
  genieSpaceId: string | null;
}

/**
 * Normalize `DATABRICKS_HOST` to `https://<host>` with no path or trailing slash. Databricks Apps inject it
 * without a scheme (`example.cloud.databricks.com`); local `.env` files usually include one. Returns null for
 * empty or unparseable values.
 */
export function normalizeWorkspaceHost(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (!url.hostname) return null;
    return `https://${url.host}`;
  } catch {
    return null;
  }
}

/** Server side: read the Genie link settings from the environment. */
export function genieLinkConfig(env: Record<string, string | undefined>): AppConfigResponse {
  return {
    workspaceHost: normalizeWorkspaceHost(env.DATABRICKS_HOST),
    genieSpaceId: env.DATABRICKS_GENIE_SPACE_ID?.trim() || null,
  };
}

/**
 * The Genie UI page for a conversation, or null (the link is hidden) when the host, space or conversation
 * is missing. The link only exists once a conversation has started.
 */
export function genieChatUrl(
  config: Partial<AppConfigResponse> | null | undefined,
  conversationId: string | null | undefined
): string | null {
  const host = normalizeWorkspaceHost(config?.workspaceHost);
  const space = config?.genieSpaceId?.trim();
  const conversation = conversationId?.trim();
  if (!host || !space || !conversation) return null;
  return `${host}/genie/rooms/${encodeURIComponent(space)}/chats/${encodeURIComponent(conversation)}`;
}
