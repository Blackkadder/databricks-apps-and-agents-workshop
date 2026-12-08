import { useEffect, useState } from 'react';
import { errorMessage, getJson } from '../api';

interface State<T> {
  key: string | null;
  data: T | null;
  error: string | null;
}

/**
 * GET a JSON endpoint whenever `url` or `refresh` changes. Keeps the last good data while a refresh is
 * in flight (so the map doesn't flicker); callers check identity fields when switching entities.
 */
export function useJson<T>(url: string | null, refresh = 0) {
  const key = url ? `${url}#${refresh}` : null;
  const [state, setState] = useState<State<T>>({ key: null, data: null, error: null });

  useEffect(() => {
    if (!url || !key) return;
    const controller = new AbortController();
    getJson<T>(url, controller.signal).then(
      (data) => setState({ key, data, error: null }),
      (error: unknown) => {
        if (!controller.signal.aborted) setState((prev) => ({ key, data: prev.data, error: errorMessage(error) }));
      }
    );
    return () => controller.abort();
  }, [url, key]);

  return {
    data: state.data,
    error: state.key === key ? state.error : null,
    loading: key !== null && state.key !== key,
  };
}
