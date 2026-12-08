import { useEffect, useState, type KeyboardEvent } from 'react';
import { Button, GenieChatMessageList, Spinner, useGenieChat } from '@databricks/appkit-ui/react';
import { AlertTriangle, ChevronDown, ChevronUp, Clock, RotateCcw, SendHorizontal, Sparkles } from 'lucide-react';
import { genieChatUrl, type AppConfigResponse } from '../../../shared/genie';
import { GENIE_SLOW_MS, genieNotice } from '../lib/genieNotice';

interface Props {
  /** From `GET /api/app-config`; null while loading or if the server isn't configured (link hidden). */
  linkConfig: AppConfigResponse | null;
  /** Suggested question for the selected state; replaces the draft whenever it changes. */
  suggestion: string | null;
  /** Changing this (the country) clears the prefilled draft. One Genie space serves both countries. */
  resetKey: string;
  placeholder: string;
}

/**
 * Docked Genie chat (genie plugin, `default` alias). Built from `useGenieChat` + `GenieChatMessageList`
 * instead of `<GenieChat>` because the drop-in component has no way to pre-fill its input.
 */
export function GeniePanel({ linkConfig, suggestion, resetKey, placeholder }: Props) {
  // `conversationId` is set by the plugin's SSE `message_start` event (or from ?conversationId= on reload)
  // and cleared by `reset()`, so the link appears with the first question and disappears on New conversation.
  const { messages, status, error, sendMessage, reset, conversationId, hasPreviousPage, fetchPreviousPage } =
    useGenieChat({ alias: 'default' });
  const chatUrl = genieChatUrl(linkConfig, conversationId);
  const [draft, setDraft] = useState('');
  const [lastSuggestion, setLastSuggestion] = useState<string | null>(null);
  const [lastResetKey, setLastResetKey] = useState(resetKey);
  const [expanded, setExpanded] = useState(false);
  const streaming = status === 'streaming';
  const [slow, setSlow] = useState(false);
  const [wasStreaming, setWasStreaming] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);

  // Adjust state while rendering when the props change (no effect needed).
  if (streaming !== wasStreaming) {
    setWasStreaming(streaming);
    setSlow(false);
  }
  // A new error opens the thread so it is never hidden behind a collapsed dock.
  if (error !== lastError) {
    setLastError(error);
    if (error) setExpanded(true);
  }
  if (resetKey !== lastResetKey) {
    setLastResetKey(resetKey);
    setLastSuggestion(suggestion);
    setDraft(suggestion ?? '');
  } else if (suggestion !== lastSuggestion) {
    setLastSuggestion(suggestion);
    if (suggestion) setDraft(suggestion);
  }

  // Fallback for answers that take unusually long (AppKit's server-side Genie timeout is 120 s).
  useEffect(() => {
    if (!streaming) return;
    const timer = setTimeout(() => setSlow(true), GENIE_SLOW_MS);
    return () => clearTimeout(timer);
  }, [streaming]);

  const notice = genieNotice({ status, error, slow, chatUrl });
  const busy = status === 'streaming' || status === 'loading-history';

  function send() {
    const text = draft.trim();
    if (!text || busy) return;
    sendMessage(text);
    setDraft('');
    setExpanded(true);
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter') {
      e.preventDefault();
      send();
    }
  }

  return (
    <section className={`genie-dock${expanded ? ' genie-dock--open' : ''}`} aria-label="Ask Genie">
      {expanded && (
        <div className="genie-dock__thread">
          {messages.length === 0 ? (
            <div className="genie-dock__empty">
              Ask about take rate, FPD15 and VGM by state, offer and channel, or about past decisions in the audit log.
            </div>
          ) : (
            <GenieChatMessageList
              messages={messages}
              status={status}
              hasPreviousPage={hasPreviousPage}
              onFetchPreviousPage={fetchPreviousPage}
              className="genie-dock__list"
            />
          )}
          {notice && (
            <div
              className={`genie-dock__notice genie-dock__notice--${notice.kind}`}
              role={notice.kind === 'error' ? 'alert' : 'status'}
            >
              {notice.kind === 'error' ? <AlertTriangle aria-hidden /> : <Clock aria-hidden />}
              <span>
                {notice.text}
                {notice.href ? ' - ' : '.'}
                {notice.href && (
                  <a href={notice.href} target="_blank" rel="noopener noreferrer">
                    open in Genie <span aria-hidden>↗</span>
                  </a>
                )}
              </span>
            </div>
          )}
        </div>
      )}
      <div className="genie-dock__bar">
        <span className="genie-dock__label">
          <Sparkles />
          Ask Genie
        </span>
        <input
          className="genie-dock__input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={placeholder}
          aria-label="Question for Genie"
          disabled={status === 'loading-history'}
        />
        <Button onClick={send} disabled={!draft.trim() || busy}>
          {status === 'streaming' ? <Spinner /> : <SendHorizontal />}
          Ask
        </Button>
        {chatUrl && (
          <a
            className="genie-dock__link"
            href={chatUrl}
            target="_blank"
            rel="noopener noreferrer"
            title="Open this conversation in Genie (new tab)"
          >
            Open in Genie <span aria-hidden>↗</span>
          </a>
        )}
        {(messages.length > 0 || conversationId || error) && (
          <Button variant="ghost" size="icon" onClick={reset} aria-label="New conversation" title="New conversation">
            <RotateCcw />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          onClick={() => setExpanded((v) => !v)}
          aria-label={expanded ? 'Collapse Genie' : 'Expand Genie'}
          title={expanded ? 'Collapse' : `Show conversation${messages.length ? ` (${messages.length})` : ''}`}
        >
          {expanded ? <ChevronDown /> : <ChevronUp />}
        </Button>
      </div>
    </section>
  );
}
