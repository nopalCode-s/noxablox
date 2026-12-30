'use client';

import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { createBrowserClient } from '@supabase/ssr';

type User = { id: string; email?: string };
type Project = { id: string; name: string; updated_at?: string };
type FileItem = { id: string; path: string; kind: 'file' | 'directory'; content: string; updated_at?: string };
type Provider = { id: string; label: string; provider_key: string; model_id: string; base_url: string };
type ChatMessage = { role: 'user' | 'assistant'; content: string; tools?: string[] };

const presets = [
  { key: 'openrouter', label: 'OpenRouter' },
  { key: 'gateway', label: 'Vercel AI Gateway' },
  { key: 'openai', label: 'OpenAI' },
  { key: 'deepseek', label: 'DeepSeek' },
  { key: 'groq', label: 'Groq' },
  { key: 'together', label: 'Together AI' },
  { key: 'fireworks', label: 'Fireworks AI' },
  { key: 'siliconflow', label: 'SiliconFlow' },
  { key: 'mistral', label: 'Mistral' },
];

export default function Home() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || '';
  const supabase = useMemo(() => supabaseUrl && supabaseKey ? createBrowserClient(supabaseUrl, supabaseKey) : null, [supabaseUrl, supabaseKey]);
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authMessage, setAuthMessage] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<FileItem[]>([]);
  const [activeFile, setActiveFile] = useState<FileItem | null>(null);
  const [code, setCode] = useState('');
  const [providers, setProviders] = useState<Provider[]>([]);
  const [providerId, setProviderId] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [conversationId, setConversationId] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [providerKey, setProviderKey] = useState('openrouter');
  const [providerLabel, setProviderLabel] = useState('OpenRouter');
  const [modelId, setModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [previewMode, setPreviewMode] = useState<'code' | 'preview'>('code');
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const loadProjects = useCallback(async () => {
    const response = await fetch('/api/workspace');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load projects.');
    setProjects(data.projects || []);
    return data.projects || [];
  }, []);

  const loadProviders = useCallback(async () => {
    const response = await fetch('/api/providers');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load model providers.');
    setProviders(data.providers || []);
    if (!providerId && data.providers?.[0]?.id) setProviderId(data.providers[0].id);
  }, [providerId]);

  const loadProject = useCallback(async (project: Project) => {
    const response = await fetch('/api/workspace?projectId=' + encodeURIComponent(project.id));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load workspace.');
    setActiveProject(data.project);
    setFiles(data.files || []);
    const htmlEntry = (data.files || []).find((item: FileItem) => item.kind === 'file' && item.path.toLowerCase() === 'index.html')
      || (data.files || []).find((item: FileItem) => item.kind === 'file' && item.path.toLowerCase().endsWith('/index.html'));
    if (htmlEntry) {
      setActiveFile(htmlEntry);
      setCode(htmlEntry.content || '');
      setPreviewMode('preview');
    } else {
      setActiveFile(null);
      setCode('');
      setPreviewMode('code');
    }
    setMessages([]);
    setConversationId('');
  }, []);

  useEffect(() => {
    if (!supabase) { setAuthReady(true); return; }
    supabase.auth.getUser().then(({ data, error }) => {
      if (error) setAuthMessage(error.message);
      setUser(data.user as User | null);
      setAuthReady(true);
    }).catch((error) => {
      setAuthMessage(error instanceof Error ? error.message : 'Could not connect to Supabase Auth.');
      setAuthReady(true);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, session) => setUser(session?.user as User | null));
    return () => data.subscription.unsubscribe();
  }, [supabase]);

  useEffect(() => {
    if (!user) return;
    Promise.all([loadProjects(), loadProviders()]).then(([list]) => {
      if (list.length) loadProject(list[0]).catch((error) => setNotice(error.message));
    }).catch((error) => setNotice(error.message));
  }, [user, loadProjects, loadProviders, loadProject]);

  async function handleAuth(event: FormEvent) {
    event.preventDefault();
    if (!supabase || authSubmitting) return;
    setAuthMessage('');
    setAuthSubmitting(true);
    try {
      if (authMode === 'login') {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) setAuthMessage(error.message);
      } else {
        const { data, error } = await supabase.auth.signUp({ email: email.trim(), password });
        if (error) {
          setAuthMessage(error.message);
        } else if (!data.session) {
          setAuthMessage('Akun sudah tercatat di Supabase Auth. Buka email untuk konfirmasi, lalu masuk. Profil aplikasi dibuat otomatis setelah akun dibuat.');
          setAuthMode('login');
        } else {
          setAuthMessage('Account created successfully.');
        }
      }
    } catch (error) {
      setAuthMessage(error instanceof Error ? error.message : 'Authentication request failed. Please try again.');
    } finally {
      setAuthSubmitting(false);
    }
  }

  async function createProject() {
    const name = window.prompt('Project name');
    if (!name?.trim()) return;
    const response = await fetch('/api/workspace', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }) });
    const data = await response.json();
    if (!response.ok) { setNotice(data.error || 'Create project failed.'); return; }
    await loadProjects();
    await loadProject(data.project);
  }

  async function refreshFiles() {
    if (!activeProject) return;
    const response = await fetch('/api/workspace?projectId=' + encodeURIComponent(activeProject.id));
    const data = await response.json();
    if (response.ok) {
      setFiles(data.files || []);
      if (activeFile) {
        const updated = (data.files || []).find((item: FileItem) => item.path === activeFile.path);
        if (updated) { setActiveFile(updated); setCode(updated.content || ''); }
      }
      return data.files || [];
    }
    throw new Error(data.error || 'Could not refresh files.');
  }

  async function saveFile() {
    if (!activeProject || !activeFile) return;
    const response = await fetch('/api/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save_file', projectId: activeProject.id, path: activeFile.path, content: code }) });
    const data = await response.json();
    if (!response.ok) { setNotice(data.error || 'Save failed.'); return; }
    setActiveFile(data.file);
    setNotice('Saved ' + activeFile.path);
    await refreshFiles();
  }

  async function createPath(kind: 'file' | 'folder') {
    if (!activeProject) return;
    const path = window.prompt(kind === 'file' ? 'File path (example: src/index.ts)' : 'Folder path (example: src/components)');
    if (!path?.trim()) return;
    let response: Response;
    if (kind === 'file') {
      response = await fetch('/api/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'save_file', projectId: activeProject.id, path, content: '' }) });
    } else {
      response = await fetch('/api/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'create_folder', projectId: activeProject.id, path }) });
    }
    const data = await response.json();
    if (!response.ok) { setNotice(data.error || 'Create path failed.'); return; }
    await refreshFiles();
    if (kind === 'file') { setActiveFile(data.file); setCode(''); }
  }

  async function deleteActiveFile() {
    if (!activeProject || !activeFile || !window.confirm('Delete ' + activeFile.path + '?')) return;
    const response = await fetch('/api/files', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'delete_path', projectId: activeProject.id, path: activeFile.path }) });
    const data = await response.json();
    if (!response.ok) { setNotice(data.error || 'Delete failed.'); return; }
    setActiveFile(null); setCode(''); await refreshFiles();
  }

  async function addProvider(event: FormEvent) {
    event.preventDefault();
    setSettingsError('');
    const response = await fetch('/api/providers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ providerKey, label: providerLabel, modelId, apiKey }) });
    const data = await response.json();
    if (!response.ok) { setSettingsError(data.error || 'Could not save provider.'); return; }
    setApiKey(''); setModelId('');
    await loadProviders();
    setShowSettings(false);
  }

  async function removeProvider(id: string) {
    if (!window.confirm('Remove this provider configuration?')) return;
    const response = await fetch('/api/providers?id=' + encodeURIComponent(id), { method: 'DELETE' });
    const data = await response.json();
    if (!response.ok) { setSettingsError(data.error || 'Could not remove provider.'); return; }
    await loadProviders();
    if (providerId === id) setProviderId('');
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();
    if (!prompt.trim() || !activeProject || !providerId || busy) return;
    const currentPrompt = prompt.trim();
    setPrompt(''); setNotice(''); setBusy(true);
    setMessages((old) => [...old, { role: 'user', content: currentPrompt }, { role: 'assistant', content: '', tools: [] }]);
    try {
      const response = await fetch('/api/agent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId: activeProject.id, providerId, conversationId, message: currentPrompt }) });
      if (!response.ok || !response.body) {
        const data = await response.json();
        throw new Error(data.error || 'Agent request failed.');
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let currentConversation = conversationId;
      function processBlock(block: string) {
        const lines = block.replace(/\r\n/g, '\n').split('\n');
        const eventName = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
        const dataLines = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim());
        if (!eventName || !dataLines.length) return;
        let payload: any;
        try { payload = JSON.parse(dataLines.join('\n')); } catch { return; }
        if (eventName === 'start') { currentConversation = payload.conversationId; setConversationId(currentConversation); }
        if (eventName === 'status') setNotice(payload.message || 'Agent is working…');
        if (eventName === 'delta') setMessages((old) => old.map((item, index) => index === old.length - 1 ? { ...item, content: item.content + payload.text } : item));
        if (eventName === 'tool') {
          const result = payload.result || {};
          const count = Array.isArray(result.files) ? result.files.length : Number(result.count || 0);
          const label = payload.name + (payload.status === 'done' ? ' · completed' + (count ? ' (' + count + ' files)' : '') : ' · running');
          setMessages((old) => old.map((item, index) => index === old.length - 1 ? { ...item, tools: [...(item.tools || []), label] } : item));
        }
        if (eventName === 'files') {
          const count = Array.isArray(payload.files) ? payload.files.length : 0;
          if (count) setNotice('Saved ' + count + ' file(s) to workspace…');
        }
        if (eventName === 'error') {
          setNotice(payload.message || 'Agent error.');
          setMessages((old) => old.map((item, index) => index === old.length - 1 && item.role === 'assistant' && !item.content ? { ...item, content: payload.message || 'Agent error.' } : item));
        }
        if (eventName === 'notice') setNotice(payload.message || 'Agent notice.');
        if (eventName === 'done') {
          setConversationId(payload.conversationId);
          const finalMessage = String(payload.text || (payload.filesWritten ? 'Workspace updated.' : 'Task finished without changing files.'));
          setMessages((old) => old.map((item, index) => index === old.length - 1 && item.role === 'assistant' ? { ...item, content: item.content || finalMessage } : item));
          if (payload.filesWritten) setNotice('Finished · ' + payload.filesWritten + ' file(s) changed.');
        }
      }
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || '';
        blocks.forEach(processBlock);
      }
      buffer += decoder.decode();
      if (buffer.trim()) processBlock(buffer);
      const refreshed = await refreshFiles();
      const htmlEntry = (refreshed || []).find((item: FileItem) => item.kind === 'file' && item.path.toLowerCase() === 'index.html') || (refreshed || []).find((item: FileItem) => item.kind === 'file' && item.path.toLowerCase().endsWith('/index.html'));
      const primaryEntry = htmlEntry || (refreshed || []).find((item: FileItem) => item.kind === 'file' && /^(app\/page\.(tsx|jsx)|src\/app\.(tsx|jsx)|src\/index\.(tsx|jsx)|index\.html)$/i.test(item.path));
      if (primaryEntry) {
        setActiveFile(primaryEntry);
        setCode(primaryEntry.content || '');
        setPreviewMode(htmlEntry ? 'preview' : 'code');
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Agent error.');
      setMessages((old) => old.map((item, index) => index === old.length - 1 && !item.content ? { ...item, content: 'I could not finish this request. Check the error above.' } : item));
    } finally { setBusy(false); }
  }

  if (!supabase) return <main className="setup-page"><div className="setup-card"><div className="brand"><div className="brand-mark">N</div><span>NoxCode</span></div><h1>Connect Supabase</h1><p>Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY in Vercel. Provider API keys are encrypted server-side.</p><p className="muted">Required: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, APP_ENCRYPTION_KEY.</p></div></main>;
  if (!authReady) return <main className="setup-page"><div className="setup-card"><h1>NoxCode</h1><p>Loading your workspace…</p></div></main>;
  if (!user) return <main className="auth-page"><form className="auth-card" onSubmit={handleAuth}><div className="brand"><div className="brand-mark">N</div><span>NoxCode</span></div><h1>{authMode === 'login' ? 'Welcome back' : 'Create your account'}</h1><p>Sign in to open your private AI coding workspace.</p><div className="auth-tabs"><button type="button" className={'btn ' + (authMode === 'login' ? 'primary' : '')} onClick={() => setAuthMode('login')}>Sign in</button><button type="button" className={'btn ' + (authMode === 'signup' ? 'primary' : '')} onClick={() => setAuthMode('signup')}>Create account</button></div><label><span className="field-label">Email</span><input className="field" type="email" required value={email} onChange={(event) => setEmail(event.target.value)} /></label><label><span className="field-label">Password</span><input className="field" type="password" minLength={8} required value={password} onChange={(event) => setPassword(event.target.value)} /></label>{authMessage ? <div className="inline-error">{authMessage}</div> : null}<button className="btn primary" type="submit" disabled={authSubmitting}>{authSubmitting ? 'Please wait…' : authMode === 'login' ? 'Sign in' : 'Create account'}</button><p className="muted">Authentication is handled by Supabase Auth. Your projects are isolated by account.</p></form></main>;

  const sortedFiles = [...files].sort((a, b) => a.path.localeCompare(b.path));

  return <main className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark">N</div><span className="brand-word">NoxCode</span></div>
      <section className="side-section"><div className="eyebrow">Workspace</div><button className="side-action" onClick={createProject}><span>＋ New project</span></button><div className="project-list">{projects.map((project) => <button key={project.id} className={'project-item ' + (activeProject?.id === project.id ? 'active' : '')} onClick={() => loadProject(project)}><span>◈</span><span>{project.name}</span></button>)}</div></section>
      <div className="side-bottom"><button className="side-action" onClick={() => setShowSettings(true)}><span>⚙ Model settings</span></button><div className="user-line"><div className="avatar">{(user.email || 'U').slice(0, 1).toUpperCase()}</div><span>{user.email}</span></div><button className="side-action" onClick={() => supabase.auth.signOut()}><span>↪ Sign out</span></button></div>
    </aside>

    <section className="main">
      <header className="topbar"><div className="top-title"><span className="status-dot" />{activeProject?.name || 'No project selected'}<span className="muted">/</span><span className="muted">Workspace</span></div><div className="top-actions"><span className="badge-text">Web agent · lightweight</span><button className="btn" onClick={() => setShowSettings(true)}>Model settings</button></div></header>
      <div className="workspace">
        <section className="files-panel"><div className="panel-heading"><span>EXPLORER</span><div className="tiny-actions"><button className="icon-btn" title="New file" onClick={() => createPath('file')}>＋</button><button className="icon-btn" title="New folder" onClick={() => createPath('folder')}>▱</button></div></div>
          {!activeProject ? <div className="empty-state">Create a project to start building.</div> : sortedFiles.length ? sortedFiles.map((file) => <button key={file.path} className={'tree-item ' + (activeFile?.path === file.path ? 'active' : '')} style={{ paddingLeft: (file.path.split('/').length - 1) * 10 + 8 }} onClick={() => { if (file.kind === 'file') { setActiveFile(file); setCode(file.content || ''); } }}><span className="kind-icon">{file.kind === 'directory' ? '▱' : '·'}</span><span className="path-label">{file.path.split('/').slice(-1)[0]}</span></button>) : <div className="empty-state">No files yet. Ask the agent to scaffold your project or create a file with ＋.</div>}
        </section>
        <section className="editor-panel"><div className="editor-head"><div className="file-tab">{activeFile?.path || 'No file open'}</div><div className="editor-actions">{activeFile?.path.toLowerCase().endsWith('.html') ? <><button className={'btn ' + (previewMode === 'code' ? 'primary' : 'ghost')} onClick={() => setPreviewMode('code')}>Code</button><button className={'btn ' + (previewMode === 'preview' ? 'primary' : 'ghost')} onClick={() => setPreviewMode('preview')}>Preview</button></> : null}{activeFile ? <><button className="btn ghost" onClick={deleteActiveFile}>Delete</button><button className="btn primary" onClick={saveFile}>Save</button></> : null}</div></div>{activeFile ? previewMode === 'preview' && activeFile.path.toLowerCase().endsWith('.html') ? <iframe className="preview-frame" title="Live HTML preview" srcDoc={code} sandbox="allow-scripts allow-forms allow-modals" referrerPolicy="no-referrer" /> : <textarea className="editor-area" spellCheck={false} value={code} onChange={(event) => setCode(event.target.value)} /> : <div className="empty-editor"><div><div style={{ fontSize: 24, marginBottom: 10 }}>⌘</div><strong>Project editor</strong><p>Select a file or ask NoxCode to create a project structure.</p></div></div>}</section>
        <section className="assistant-panel"><div className="assistant-head"><div><div className="assistant-title">NoxCode Agent</div><div className="muted" style={{ fontSize: 9, marginTop: 3 }}>Read · plan · create · edit · organize</div></div><select className="model-select" value={providerId} onChange={(event) => setProviderId(event.target.value)}><option value="">Choose model</option>{providers.map((provider) => <option key={provider.id} value={provider.id}>{provider.label} · {provider.model_id}</option>)}</select></div>
          <div className="chat-log">{messages.length === 0 ? <div className="welcome"><strong>What are we building?</strong>Describe a feature, bug, or project. The agent can inspect the workspace and create or edit files directly.</div> : messages.map((item, index) => <div key={index} className={'message ' + item.role}>{item.content || (busy && item.role === 'assistant' ? 'Thinking…' : '')}{(item.tools || []).map((tool, toolIndex) => <div key={toolIndex} className="tool-chip" style={{ marginTop: 7 }}>{tool}</div>)}</div>)}</div>
          <form className="chat-compose" onSubmit={sendMessage}><textarea className="prompt-input" value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={providers.length ? 'Ask the agent to build, edit, or explain…' : 'Add an AI provider in Model settings first…'} disabled={!activeProject || !providers.length || busy} /><div className="compose-foot"><span>{notice || (busy ? 'Agent is working…' : activeProject ? 'Changes are saved to your workspace' : 'Create or select a project')}</span><button className="btn primary" type="submit" disabled={!prompt.trim() || !activeProject || !providerId || busy}>{busy ? 'Working…' : 'Send ↗'}</button></div></form>
        </section>
      </div>
    </section>

    {showSettings ? <div className="overlay" onClick={() => setShowSettings(false)}><div className="modal" onClick={(event) => event.stopPropagation()}><h2>Model settings</h2><p>Connect an API provider. API keys are encrypted on the server and never sent back to your browser.</p><form className="form-stack" onSubmit={addProvider}><label><span className="field-label">Provider</span><select className="field" value={providerKey} onChange={(event) => { const found = presets.find((item) => item.key === event.target.value); setProviderKey(event.target.value); if (found) setProviderLabel(found.label); }} >{presets.map((item) => <option key={item.key} value={item.key}>{item.label}</option>)}</select></label><label><span className="field-label">Display name</span><input className="field" required value={providerLabel} onChange={(event) => setProviderLabel(event.target.value)} /></label><label><span className="field-label">Model ID</span><input className="field" required placeholder="Example: anthropic/claude-sonnet-4" value={modelId} onChange={(event) => setModelId(event.target.value)} /></label><label><span className="field-label">API key</span><input className="field" type="password" autoComplete="off" required value={apiKey} onChange={(event) => setApiKey(event.target.value)} placeholder="sk-…" /></label>{settingsError ? <div className="inline-error">{settingsError}</div> : null}<div className="modal-actions"><button type="button" className="btn" onClick={() => setShowSettings(false)}>Close</button><button type="submit" className="btn primary">Save provider</button></div></form>
          <div style={{ borderTop: '1px solid var(--line)', marginTop: 18, paddingTop: 14 }}><div className="panel-heading" style={{ padding: '0 0 8px' }}>CONNECTED PROVIDERS</div>{providers.length ? providers.map((provider) => <div key={provider.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '7px 0', fontSize: 10 }}><span>{provider.label} <span className="muted">· {provider.model_id}</span></span><button className="btn danger" onClick={() => removeProvider(provider.id)}>Remove</button></div>) : <div className="empty-state">No providers connected yet.</div>}</div>
        </div></div> : null}
  </main>;
}
