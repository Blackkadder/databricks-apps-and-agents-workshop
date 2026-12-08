import { describe, expect, it } from 'vitest';
import { genieChatUrl, genieLinkConfig, normalizeWorkspaceHost } from './genie';

const SPACE = '0123456789abcdef0123456789abcdef';
const CONV = 'fedcba9876543210fedcba9876543210';
const HOST = 'https://example.cloud.databricks.com';

describe('normalizeWorkspaceHost', () => {
  it('adds https to the bare hostname Databricks Apps inject', () => {
    expect(normalizeWorkspaceHost('example.cloud.databricks.com')).toBe(HOST);
  });

  it('strips trailing slashes, paths and whitespace and keeps an explicit port', () => {
    expect(normalizeWorkspaceHost(`${HOST}/`)).toBe(HOST);
    expect(normalizeWorkspaceHost(`  ${HOST}///  `)).toBe(HOST);
    expect(normalizeWorkspaceHost(`${HOST}/?o=123`)).toBe(HOST);
    expect(normalizeWorkspaceHost('example.cloud.databricks.com/')).toBe(HOST);
    expect(normalizeWorkspaceHost('localhost:8443')).toBe('https://localhost:8443');
  });

  it('upgrades http to https', () => {
    expect(normalizeWorkspaceHost('http://example.cloud.databricks.com')).toBe(HOST);
  });

  it('returns null for missing or unusable values', () => {
    for (const bad of [undefined, null, '', '   ', 'ftp://host.example', 'https://', 'https://exa mple.com']) {
      expect(normalizeWorkspaceHost(bad)).toBeNull();
    }
  });
});

describe('genieChatUrl', () => {
  const config = { workspaceHost: HOST, genieSpaceId: SPACE };

  it('builds /genie/rooms/<space_id>/chats/<conversation_id>', () => {
    expect(genieChatUrl(config, CONV)).toBe(`${HOST}/genie/rooms/${SPACE}/chats/${CONV}`);
  });

  it('normalizes the host it is given', () => {
    expect(genieChatUrl({ workspaceHost: 'example.cloud.databricks.com/', genieSpaceId: SPACE }, CONV)).toBe(
      `${HOST}/genie/rooms/${SPACE}/chats/${CONV}`
    );
  });

  it('encodes ids so they cannot change the path', () => {
    expect(genieChatUrl(config, 'a/b?c')).toBe(`${HOST}/genie/rooms/${SPACE}/chats/a%2Fb%3Fc`);
  });

  it('hides the link (null) until there is a conversation, and when host or space is missing', () => {
    expect(genieChatUrl(config, null)).toBeNull();
    expect(genieChatUrl(config, undefined)).toBeNull();
    expect(genieChatUrl(config, '  ')).toBeNull();
    expect(genieChatUrl({ ...config, workspaceHost: null }, CONV)).toBeNull();
    expect(genieChatUrl({ ...config, genieSpaceId: null }, CONV)).toBeNull();
    expect(genieChatUrl({ ...config, genieSpaceId: ' ' }, CONV)).toBeNull();
    expect(genieChatUrl(null, CONV)).toBeNull();
    expect(genieChatUrl(undefined, CONV)).toBeNull();
  });
});

describe('genieLinkConfig', () => {
  it('reads DATABRICKS_HOST and DATABRICKS_GENIE_SPACE_ID', () => {
    expect(
      genieLinkConfig({
        DATABRICKS_HOST: 'example.cloud.databricks.com',
        DATABRICKS_GENIE_SPACE_ID: ` ${SPACE} `,
      })
    ).toEqual({ workspaceHost: HOST, genieSpaceId: SPACE });
  });

  it('returns nulls when they are not set', () => {
    expect(genieLinkConfig({})).toEqual({ workspaceHost: null, genieSpaceId: null });
    expect(genieLinkConfig({ DATABRICKS_HOST: '', DATABRICKS_GENIE_SPACE_ID: '' })).toEqual({
      workspaceHost: null,
      genieSpaceId: null,
    });
  });
});
