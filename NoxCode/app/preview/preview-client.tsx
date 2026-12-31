'use client';

import { useCallback, useEffect, useState } from 'react';

type RuntimeResult = {
  url?: string;
  framework?: string;
  httpStatus?: number;
  note?: string;
  error?: string;
};

type Check = {
  name: string;
  exitCode: number;
  stdout: string;
  stderr: string;
};

type DebugResult = {
  checks: Check[];
  passed: number;
  failed: number;
  success: boolean;
};

export default function PreviewClient({ projectId }: { projectId: string }) {
  const [url, setUrl] = useState('');
  const [framework, setFramework] = useState('');
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(true);
  const [debugging, setDebugging] = useState(false);
  const [error, setError] = useState('');
  const [debugResult, setDebugResult] = useState<DebugResult | null>(null);
  const [frameKey, setFrameKey] = useState(0);

  const startPreview = useCallback(async () => {
    if (!projectId) {
      setError('Project ID is missing. Open Preview from a project workspace.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/runtime', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start', projectId }),
      });
      const data = await response.json() as RuntimeResult;
      if (!response.ok) throw new Error(data.error || 'Could not start the project preview.');
      if (!data.url) throw new Error('The runtime did not return a preview URL.');
      setUrl(data.url);
      setFramework(data.framework || 'Project runtime');
      setNote(data.note || '');
      setFrameKey((value) => value + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Preview startup failed.');
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void startPreview();
  }, [startPreview]);

  async function runDiagnostics() {
    if (!projectId || debugging) return;
    setDebugging(true);
    setError('');
    try {
      const response = await fetch('/api/runtime', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'debug', projectId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Diagnostics failed to start.');
      setDebugResult(data as DebugResult);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Diagnostics failed.');
    } finally {
      setDebugging(false);
    }
  }

  return (
    <main className="preview-shell">
      <header className="preview-topbar">
        <div className="preview-brand">
          <div className="brand-mark">N</div>
          <div>
            <strong>NoxCode Preview</strong>
            <span>{framework || 'Isolated project runtime'} · project {projectId.slice(0, 8) || 'unknown'}</span>
          </div>
        </div>
        <div className="preview-actions">
          <button className="btn" onClick={() => void startPreview()} disabled={loading || !projectId}>
            {loading ? 'Starting…' : '↻ Refresh runtime'}
          </button>
          <button className="btn" onClick={() => void runDiagnostics()} disabled={debugging || loading || !url}>
            {debugging ? 'Checking…' : 'Run diagnostics'}
          </button>
          {url ? <a className="btn primary" href={url} target="_blank" rel="noopener noreferrer">Open separately ↗</a> : null}
        </div>
      </header>

      <section className="preview-workspace">
        <div className="preview-canvas">
          {loading ? (
            <div className="preview-placeholder">
              <div className="runtime-spinner" />
              <strong>Starting isolated runtime</strong>
              <p>Syncing files, preparing Node.js / Python dependencies, and launching the dev server.</p>
            </div>
          ) : error && !url ? (
            <div className="preview-placeholder">
              <div className="preview-error-mark">!</div>
              <strong>Preview could not start</strong>
              <p>{error}</p>
              <button className="btn primary" onClick={() => void startPreview()}>Try again</button>
            </div>
          ) : url ? (
            <iframe
              key={frameKey}
              className="preview-live-frame"
              src={url}
              title="Live project preview"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; fullscreen; gyroscope; picture-in-picture"
              allowFullScreen
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className="preview-placeholder">
              <strong>No preview available</strong>
              <p>Select a project and launch its preview from the editor.</p>
            </div>
          )}
        </div>

        <aside className="preview-inspector">
          <div className="inspector-heading">
            <div>
              <span className="eyebrow">RUNTIME</span>
              <h2>Environment</h2>
            </div>
            <span className={'runtime-pill ' + (url ? 'online' : loading ? 'starting' : 'offline')}>
              <i />{url ? 'Online' : loading ? 'Starting' : 'Offline'}
            </span>
          </div>
          <div className="runtime-facts">
            <div><span>JavaScript</span><strong>Node.js 24 · npm 11</strong></div>
            <div><span>Python</span><strong>Python 3.14 · pip</strong></div>
            <div><span>3D / WebGL</span><strong>Three.js via npm</strong></div>
            <div><span>Workspace</span><strong>Isolated microVM</strong></div>
          </div>
          {url ? <div className="preview-url-block"><span>LIVE URL</span><a href={url} target="_blank" rel="noopener noreferrer">{url}</a></div> : null}
          {note ? <p className="preview-safety-note">{note}</p> : null}
          {error && url ? <div className="inline-error">{error}</div> : null}

          <div className="diagnostics-block">
            <div className="diagnostics-title">
              <div><span className="eyebrow">DEBUGGING</span><h2>Project checks</h2></div>
              <button className="icon-btn" title="Run diagnostics" onClick={() => void runDiagnostics()} disabled={debugging || loading}>↻</button>
            </div>
            <p>Run the production build, TypeScript checks, and Python syntax/tests in the same isolated project environment.</p>
            <button className="btn primary diagnostics-button" onClick={() => void runDiagnostics()} disabled={debugging || loading || !url}>
              {debugging ? 'Running checks…' : 'Run project diagnostics'}
            </button>
            {debugResult ? (
              <div className="diagnostics-results">
                <div className={'diagnostics-summary ' + (debugResult.failed === 0 ? 'passed' : 'failed')}>
                  <strong>{debugResult.passed}/{debugResult.checks.length} checks passed</strong>
                  <span>{debugResult.failed ? debugResult.failed + ' needs attention' : 'No reported errors'}</span>
                </div>
                {debugResult.checks.map((check, index) => (
                  <details className="diagnostic-check" key={check.name + index} open={check.exitCode !== 0}>
                    <summary>
                      <span className={check.exitCode === 0 ? 'check-ok' : 'check-fail'}>{check.exitCode === 0 ? '✓' : '!'}</span>
                      <strong>{check.name}</strong>
                      <small>{check.exitCode === 0 ? 'Passed' : 'Exit ' + check.exitCode}</small>
                    </summary>
                    {check.stdout ? <pre>{check.stdout}</pre> : null}
                    {check.stderr ? <pre className="diagnostic-stderr">{check.stderr}</pre> : null}
                  </details>
                ))}
              </div>
            ) : null}
          </div>
        </aside>
      </section>
    </main>
  );
}
