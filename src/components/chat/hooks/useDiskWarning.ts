import { useEffect, useState } from 'react';
import { diskWarning } from '../../../../shared/storage-status';
import { authenticatedFetch } from '../../../utils/api';

export function useDiskWarning(active: boolean) {
  const [warning, setWarning] = useState<ReturnType<typeof diskWarning>>(null);
  useEffect(() => {
    if (!active) return;
    let pending = false;
    const controller = new AbortController();
    const refresh = async () => {
      if (document.hidden || pending) return;
      pending = true;
      try {
        const response = await authenticatedFetch('/api/system/storage', { signal: controller.signal });
        if (!response.ok) return;
        const data = await response.json();
        if (!controller.signal.aborted && Number.isFinite(data.availableBytes)) {
          setWarning(diskWarning(data.availableBytes));
        }
      } catch {
        // A network failure says nothing about disk health.
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active]);
  return warning;
}
