import { describe, expect, it } from 'vitest';
import { GENIE_SLOW_MS, GENIE_SLOW_TEXT, genieNotice } from './genieNotice';

const URL_ = 'https://example.cloud.databricks.com/genie/rooms/s/chats/c';

describe('genieNotice', () => {
  it('shows nothing while a normal answer streams or once it is done', () => {
    expect(genieNotice({ status: 'streaming', error: null, slow: false, chatUrl: URL_ })).toBeNull();
    expect(genieNotice({ status: 'idle', error: null, slow: false, chatUrl: URL_ })).toBeNull();
    // A late timer must not flag an answer that already finished.
    expect(genieNotice({ status: 'idle', error: null, slow: true, chatUrl: URL_ })).toBeNull();
  });

  it('shows the slow fallback with the conversation link after the threshold', () => {
    expect(genieNotice({ status: 'streaming', error: null, slow: true, chatUrl: URL_ })).toEqual({
      kind: 'slow',
      text: GENIE_SLOW_TEXT,
      href: URL_,
    });
    expect(GENIE_SLOW_TEXT).toBe('Genie is taking longer than expected');
    expect(GENIE_SLOW_MS).toBe(60_000);
  });

  it('keeps the slow note without a link when there is no conversation yet', () => {
    expect(genieNotice({ status: 'streaming', error: null, slow: true, chatUrl: null })).toMatchObject({
      kind: 'slow',
      href: null,
    });
  });

  it('turns SSE error events and connection failures into a visible message', () => {
    expect(
      genieNotice({ status: 'error', error: "You don't have access to this Genie Space.", slow: false, chatUrl: null })
    ).toEqual({ kind: 'error', text: "You don't have access to this Genie Space.", href: null });
    expect(genieNotice({ status: 'error', error: null, slow: false, chatUrl: URL_ })).toEqual({
      kind: 'error',
      text: 'Genie could not answer. Try again',
      href: URL_,
    });
    // An in-stream error (e.g. a failed query-result fetch) shows even if the stream is still open.
    expect(
      genieNotice({ status: 'streaming', error: 'Failed to fetch query result', slow: true, chatUrl: URL_ })
    ).toMatchObject({ kind: 'error' });
  });
});
