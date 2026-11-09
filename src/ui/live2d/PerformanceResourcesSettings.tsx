import { useCallback, useRef, useState } from 'react';
import { usePerformanceResourceData } from './resources/usePerformanceResourceData';
import { PerformanceLibraryView } from './resources/PerformanceLibraryView';
import { usePerformanceIssueNotifications } from './resources/usePerformanceIssueNotifications';
import './performanceResources.css';

export function PerformanceResourcesSettings({ onDirtyChange, active = true }: { onDirtyChange?: (dirty: boolean) => void; active?: boolean }) {
  const data = usePerformanceResourceData();
  usePerformanceIssueNotifications(data, active);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const run = useCallback(async (action: () => Promise<unknown>, success = '') => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(true); setError(''); setMessage('');
    try { const result = await action(); if (result !== false) setMessage(success); data.refresh(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { busyRef.current = false; setBusy(false); }
  }, [data.refresh]);
  if (!data.packages) return <p className="settings-dialog__message">动作资源服务不可用。请重新打开项目。</p>;
  return <div className="performance-resources">
    {error && <p className="performance-resources__error" role="alert">{error}</p>}
    {message && <p className="settings-dialog__message--success" role="status">{message}</p>}
    {!data.project && <p className="performance-library__hint">打开项目后可收录动作和编辑说明。</p>}
    <PerformanceLibraryView key={data.project?.rootPath ?? 'no-project'} data={data} busy={busy} run={run} notify={setError} active={active} onDirtyChange={onDirtyChange} />
  </div>;
}
