/** Show the "taking longer than expected" notice after this long. Typical answers take 20-35 s. */
export const GENIE_SLOW_MS = 60_000;

export type GenieNotice =
  | { kind: 'error'; text: string; href: string | null }
  | { kind: 'slow'; text: string; href: string | null }
  | null;

/** Rendered as "Genie is taking longer than expected - open in Genie ↗" (the last part is the link). */
export const GENIE_SLOW_TEXT = 'Genie is taking longer than expected';
const GENIE_ERROR_FALLBACK = 'Genie could not answer. Try again';

/**
 * What to show under the Genie thread, so the user never sees an endless spinner:
 * - a visible error (from an SSE `error` event or a failed connection), with the Genie link if there is one;
 * - after GENIE_SLOW_MS of streaming, a "taking longer than expected" note that links to the conversation.
 */
export function genieNotice(input: {
  status: string;
  error: string | null;
  slow: boolean;
  chatUrl: string | null;
}): GenieNotice {
  if (input.error || input.status === 'error') {
    const message = input.error?.trim() || GENIE_ERROR_FALLBACK;
    return { kind: 'error', text: message, href: input.chatUrl };
  }
  if (input.slow && input.status === 'streaming') return { kind: 'slow', text: GENIE_SLOW_TEXT, href: input.chatUrl };
  return null;
}
