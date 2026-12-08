import { useState } from 'react';
import { Button, Spinner } from '@databricks/appkit-ui/react';
import { connectSSE } from '@databricks/appkit-ui/js';
import { ExternalLink, Play } from 'lucide-react';
import { errorMessage } from '../api';

/** Shape of each SSE event from `POST /api/jobs/bandit/run?stream=true` (jobs plugin `runAndWait`). */
interface RunEvent {
  status?: string;
  run?: { run_page_url?: string; state?: { life_cycle_state?: string; result_state?: string; state_message?: string } };
  error?: string;
}

type RunState =
  | { phase: 'idle' }
  | { phase: 'running'; status: string; url?: string }
  | { phase: 'done'; url?: string }
  | { phase: 'failed'; message: string; url?: string };

const TERMINAL = new Set(['TERMINATED', 'SKIPPED', 'INTERNAL_ERROR']);

export function RunBanditButton({ onFinished }: { onFinished: () => void }) {
  const [run, setRun] = useState<RunState>({ phase: 'idle' });

  async function start() {
    setRun({ phase: 'running', status: 'STARTING' });
    let last: RunEvent | null = null;
    let failure: string | null = null;
    await connectSSE<Record<string, never>>({
      url: '/api/jobs/bandit/run?stream=true',
      payload: {},
      // Never retry: a retried POST would trigger a second job run.
      maxRetries: 0,
      timeout: 15 * 60 * 1000,
      onMessage: (message) => {
        try {
          const event = JSON.parse(message.data) as RunEvent;
          if (event.error) failure = event.error;
          else {
            last = event;
            setRun({ phase: 'running', status: event.status ?? 'RUNNING', url: event.run?.run_page_url });
          }
        } catch {
          // Ignore heartbeats / non-JSON frames.
        }
        return Promise.resolve();
      },
      onError: (error) => {
        failure = errorMessage(error);
      },
    });

    const final = last as RunEvent | null;
    const url = final?.run?.run_page_url;
    const result = final?.run?.state?.result_state;
    if (failure) {
      setRun({ phase: 'failed', message: failure, url });
    } else if (final?.status && TERMINAL.has(final.status) && result === 'SUCCESS') {
      setRun({ phase: 'done', url });
      onFinished();
    } else if (final?.status && TERMINAL.has(final.status)) {
      setRun({
        phase: 'failed',
        message: final.run?.state?.state_message || `Run ended: ${result ?? final.status}`,
        url,
      });
    } else {
      setRun({ phase: 'failed', message: 'Status stream ended before the run finished. Check the Jobs UI.', url });
    }
  }

  const running = run.phase === 'running';
  return (
    <div className="run-now">
      {run.phase === 'running' && (
        <span className="run-pill run-pill--running">
          <Spinner />
          {run.status.toLowerCase().replace(/_/g, ' ')}
        </span>
      )}
      {run.phase === 'done' && <span className="run-pill run-pill--ok">Run succeeded · data refreshed</span>}
      {run.phase === 'failed' && (
        <span className="run-pill run-pill--failed" title={run.message}>
          Run failed: {run.message}
        </span>
      )}
      {run.phase !== 'idle' && run.url && (
        <a className="run-link" href={run.url} target="_blank" rel="noreferrer" title="Open run in Databricks">
          <ExternalLink />
        </a>
      )}
      <Button size="sm" onClick={() => void start()} disabled={running}>
        <Play />
        Run now
      </Button>
    </div>
  );
}
