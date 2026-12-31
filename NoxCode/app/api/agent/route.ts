import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';
import { decryptSecret } from '@/lib/crypto';
import { assertTextSize, normalizeWorkspacePath } from '@/lib/paths';
import { debugProject, runProjectCommand, startProjectPreview } from '@/lib/sandbox-runtime';

export const runtime = 'nodejs';
export const maxDuration = 300;

const ALLOWED_HOSTS = new Set(['openrouter.ai', 'api.openai.com', 'api.deepseek.com', 'api.groq.com', 'api.together.xyz', 'api.fireworks.ai', 'api.siliconflow.cn', 'api.mistral.ai', 'ai-gateway.vercel.sh']);

const toolSpecs = [
  { type: 'function', function: { name: 'list_files', description: 'List the files and folders in the current project. Use this before editing an unfamiliar project.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'read_file', description: 'Read the complete text content of a project file.', parameters: { type: 'object', properties: { path: { type: 'string', description: 'Workspace-relative path.' } }, required: ['path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'write_file', description: 'Create a new file or replace the contents of an existing file. Parent folders are created as folder entries automatically.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } },
  { type: 'function', function: { name: 'write_files', description: 'Write a complete set of application files in one call. Use this for multi-file apps. Each file must contain complete working source, not placeholders. Parent folders are created automatically.', parameters: { type: 'object', properties: { files: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } }, required: ['files'], additionalProperties: false } } },
  { type: 'function', function: { name: 'create_folder', description: 'Create a folder in the project workspace.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'delete_path', description: 'Delete a file or folder and its descendants from the project. Use only when the user requested deletion or the task clearly requires removing generated files.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } },
  { type: 'function', function: { name: 'move_path', description: 'Move or rename a file or folder while preserving its descendants.', parameters: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'], additionalProperties: false } } },
  { type: 'function', function: { name: 'run_command', description: 'Run a safe, direct command in the isolated project runtime for scripts, tests, and inspecting runtime errors. For missing npm or Python libraries, use install_dependencies to save them in the project manifest; Preview and Debug download them automatically before execution. Do not use shell commands or secrets.', parameters: { type: 'object', properties: { command: { type: 'string', enum: ['npm','npx','node','python','python3','pip','pip3','pytest','uv','git','ls','find','grep','cat','sed','head','tail','pwd','which','tsc','vite'] }, args: { type: 'array', items: { type: 'string' }, maxItems: 30 }, cwd: { type: 'string', description: 'Optional project-relative folder.' } }, required: ['command','args'], additionalProperties: false } } },
  { type: 'function', function: { name: 'install_dependencies', description: 'Add missing third-party libraries to the project manifest. Use runtime=node for npm packages and runtime=python for PyPI packages. After this tool succeeds, immediately call debug_project to trigger automatic download and verify dependencies are ready before claiming the module is installed.', parameters: { type: 'object', properties: { runtime: { type: 'string', enum: ['node','python'] }, packages: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } }, development: { type: 'boolean' } }, required: ['runtime','packages'], additionalProperties: false } } },
  { type: 'function', function: { name: 'debug_project', description: 'Run project diagnostics in the isolated runtime: production build, TypeScript check, and Python syntax/tests when applicable. Inspect every returned error and fix it.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
  { type: 'function', function: { name: 'start_preview', description: 'Install project dependencies as needed, start the project dev server in the isolated runtime, and return its live preview URL.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
];

async function runTool(name: string, args: Record<string, unknown>, db: Awaited<ReturnType<typeof getUserDb>>, userId: string, projectId: string) {
  if (name === 'list_files') {
    const { data, error } = await db.from('project_files').select('path,kind,updated_at').eq('project_id', projectId).eq('user_id', userId).order('path').limit(500);
    if (error) throw error;
    return { files: data || [] };
  }

  if (name === 'read_file') {
    const path = normalizeWorkspacePath(String(args.path || ''));
    const { data, error } = await db.from('project_files').select('content,kind').eq('project_id', projectId).eq('user_id', userId).eq('path', path).maybeSingle();
    if (error) throw error;
    if (!data) return { error: 'File not found: ' + path };
    if (data.kind === 'directory') return { error: 'That path is a folder, not a file.' };
    return { path, content: String(data.content || '').slice(0, 120000) };
  }

  if (name === 'write_file') {
    const path = normalizeWorkspacePath(String(args.path || ''));
    const content = String(args.content ?? '');
    assertTextSize(content);
    const parentParts = path.split('/').slice(0, -1);
    for (let i = 1; i <= parentParts.length; i++) {
      const folder = parentParts.slice(0, i).join('/');
      const { error: folderError } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path: folder, kind: 'directory', content: '' }, { onConflict: 'project_id,path', ignoreDuplicates: true });
      if (folderError) throw folderError;
    }
    const { error } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path, kind: 'file', content, updated_at: new Date().toISOString() }, { onConflict: 'project_id,path' });
    if (error) throw error;
    const needsRuntimeSync = /(^|\/)(package\.json|requirements\.txt)$/i.test(path) || /\.(?:html|js|jsx|mjs|cjs|ts|tsx|py)$/i.test(path);
    return {
      ok: true,
      files: [{ path, bytes: new TextEncoder().encode(content).byteLength }],
      ...(needsRuntimeSync ? { dependencies: { installDeferred: true, message: 'Source saved. Missing packages are downloaded automatically when Preview or Debug starts.' } } : {}),
    };
  }

  if (name === 'write_files') {
    const incoming = Array.isArray(args.files) ? args.files : [];
    if (!incoming.length || incoming.length > 24) throw new Error('write_files accepts 1 to 24 files.');
    const files = incoming.map((entry) => {
      if (!entry || typeof entry !== 'object') throw new Error('Each file needs a path and content.');
      const file = entry as Record<string, unknown>;
      const path = normalizeWorkspacePath(String(file.path || ''));
      const content = String(file.content ?? '');
      assertTextSize(content);
      return { path, content };
    });
    if (new Set(files.map((file) => file.path)).size !== files.length) throw new Error('Duplicate paths are not allowed in a batch.');
    const folderPaths = new Set<string>();
    for (const file of files) {
      const parts = file.path.split('/');
      for (let i = 1; i < parts.length; i++) folderPaths.add(parts.slice(0, i).join('/'));
    }
    if (folderPaths.size) {
      const folders = Array.from(folderPaths).map((path) => ({
        user_id: userId, project_id: projectId, path, kind: 'directory', content: '',
      }));
      const { error: folderError } = await db.from('project_files').upsert(folders, {
        onConflict: 'project_id,path', ignoreDuplicates: true,
      });
      if (folderError) throw folderError;
    }
    const rows = files.map((file) => ({
      user_id: userId, project_id: projectId, path: file.path, kind: 'file',
      content: file.content, updated_at: new Date().toISOString(),
    }));
    const { error } = await db.from('project_files').upsert(rows, { onConflict: 'project_id,path' });
    if (error) throw error;
    const needsRuntimeSync = files.some((file) => /(^|\/)(package\.json|requirements\.txt)$/i.test(file.path) || /\.(?:html|js|jsx|mjs|cjs|ts|tsx|py)$/i.test(file.path));
    return {
      ok: true,
      files: files.map((file) => ({ path: file.path, bytes: new TextEncoder().encode(file.content).byteLength })),
      ...(needsRuntimeSync ? { dependencies: { installDeferred: true, message: 'Source saved. Missing packages are downloaded automatically when Preview or Debug starts.' } } : {}),
    };
  }

  if (name === 'create_folder') {
    const path = normalizeWorkspacePath(String(args.path || ''));
    const { error } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path, kind: 'directory', content: '' }, { onConflict: 'project_id,path', ignoreDuplicates: true });
    if (error) throw error;
    return { ok: true, path };
  }

  if (name === 'delete_path') {
    const path = normalizeWorkspacePath(String(args.path || ''));
    const { data, error } = await db.from('project_files').select('id,path').eq('project_id', projectId).eq('user_id', userId);
    if (error) throw error;
    const ids = (data || []).filter((entry) => entry.path === path || entry.path.startsWith(path + '/')).map((entry) => entry.id);
    if (ids.length) {
      const { error: deleteError } = await db.from('project_files').delete().in('id', ids).eq('user_id', userId);
      if (deleteError) throw deleteError;
    }
    return { ok: true, deleted: ids.length, path };
  }

  if (name === 'install_dependencies') {
    const runtime = String(args.runtime || '');
    const packages = Array.isArray(args.packages) ? args.packages.map((item) => String(item).trim()).filter(Boolean) : [];
    const development = args.development === true;
    if (!['node', 'python'].includes(runtime)) throw new Error('Choose runtime=node or runtime=python.');
    if (!packages.length || packages.length > 20) throw new Error('Provide 1 to 20 package names.');

    if (runtime === 'node') {
      const valid = /^(?:@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*|[a-z0-9][a-z0-9._-]*)(?:@[a-z0-9*.+~^<>=_-]+)?$/i;
      for (const spec of packages) if (!valid.test(spec)) throw new Error('Invalid npm package specifier: ' + spec);
      const { data: current, error: readError } = await db.from('project_files').select('content').eq('project_id', projectId).eq('user_id', userId).eq('path', 'package.json').maybeSingle();
      if (readError) throw readError;
      let manifest: Record<string, any> = {};
      try { manifest = current?.content ? JSON.parse(String(current.content)) : {}; }
      catch { throw new Error('package.json is invalid JSON. Ask the agent to repair it before installing packages.'); }
      const section = development ? 'devDependencies' : 'dependencies';
      manifest[section] = manifest[section] && typeof manifest[section] === 'object' ? manifest[section] : {};
      for (const spec of packages) {
        const slash = spec.startsWith('@') ? spec.indexOf('/') : -1;
        const versionAt = spec.indexOf('@', slash >= 0 ? slash + 1 : 0);
        const name = versionAt >= 0 ? spec.slice(0, versionAt) : spec;
        const version = versionAt >= 0 ? spec.slice(versionAt + 1) : 'latest';
        manifest[section][name] = version;
      }
      const content = JSON.stringify({ name: manifest.name || 'noxcode-workspace', private: true, ...manifest }, null, 2);
      const { error } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path: 'package.json', kind: 'file', content, updated_at: new Date().toISOString() }, { onConflict: 'project_id,path' });
      if (error) throw error;
    } else {
      const valid = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9_,.-]+\])?(?:\s*(?:===|==|~=|!=|<=|>=|<|>)\s*[A-Za-z0-9.*+!_-]+)?$/;
      for (const spec of packages) if (!valid.test(spec)) throw new Error('Invalid PyPI requirement: ' + spec);
      const { data: current, error: readError } = await db.from('project_files').select('content').eq('project_id', projectId).eq('user_id', userId).eq('path', 'requirements.txt').maybeSingle();
      if (readError) throw readError;
      const existing = String(current?.content || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const existingNames = new Set(existing.map((line) => line.split(/[=<>!~\[]/, 1)[0].toLowerCase()));
      const merged = existing.slice();
      for (const spec of packages) {
        const key = spec.split(/[=<>!~\[]/, 1)[0].toLowerCase();
        if (!existingNames.has(key)) merged.push(spec);
      }
      const content = merged.join('\n') + '\n';
      const { error } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path: 'requirements.txt', kind: 'file', content, updated_at: new Date().toISOString() }, { onConflict: 'project_id,path' });
      if (error) throw error;
    }
    return {
      ok: true,
      savedToManifest: true,
      installDeferred: true,
      runtime,
      packages,
      message: 'Dependency manifest updated. Packages will be downloaded automatically on the next Preview or Debug run.',
    };
  }

  if (name === 'run_command') {
    const command = String(args.command || '');
    const commandArgs = Array.isArray(args.args) ? args.args.map(String) : [];
    return runProjectCommand(userId, projectId, command, commandArgs, String(args.cwd || '.'));
  }

  if (name === 'debug_project') {
    return debugProject(userId, projectId);
  }

  if (name === 'start_preview') {
    return startProjectPreview(userId, projectId);
  }

  if (name === 'move_path') {
    const from = normalizeWorkspacePath(String(args.from || ''));
    const to = normalizeWorkspacePath(String(args.to || ''));
    if (to === from || to.startsWith(from + '/')) throw new Error('Cannot move a path into itself.');
    const { data, error } = await db.from('project_files').select('id,path,kind,content').eq('project_id', projectId).eq('user_id', userId);
    if (error) throw error;
    const matches = (data || []).filter((entry) => entry.path === from || entry.path.startsWith(from + '/'));
    if (!matches.length) return { error: 'Source path not found.' };
    const now = new Date().toISOString();
    for (const entry of matches) {
      const nextPath = to + entry.path.slice(from.length);
      const { error: insertError } = await db.from('project_files').upsert({ user_id: userId, project_id: projectId, path: nextPath, kind: entry.kind, content: entry.content, updated_at: now }, { onConflict: 'project_id,path' });
      if (insertError) throw insertError;
    }
    const ids = matches.map((entry) => entry.id);
    const { error: deleteError } = await db.from('project_files').delete().in('id', ids).eq('user_id', userId);
    if (deleteError) throw deleteError;
    return { ok: true, from, to, moved: matches.length };
  }

  return { error: 'Unknown tool: ' + name };
}


function looksLikeBuildRequest(prompt: string) {
  return /\b(build|create|make|generate|implement|scaffold|develop|website|web app|dashboard|landing page|e-?commerce|online store|shop|storefront|buat|bikin|buatkan|bangun|implementasikan|toko online|aplikasi|situs)\b/i.test(prompt);
}

function parseFileBundle(raw: string): Array<{ path: string; content: string }> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(trimmed.slice(first, last + 1));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate.replace(/^\uFEFF/, ''));
      const rawFiles = Array.isArray(parsed) ? parsed : parsed?.files;
      if (!Array.isArray(rawFiles)) continue;
      const files = rawFiles
        .filter((item: any) => item && typeof item.path === 'string' && typeof item.content === 'string')
        .map((item: any) => ({ path: item.path.trim(), content: item.content }))
        .filter((item: any) => item.path && item.content.trim());
      if (files.length) return files.slice(0, 24);
    } catch {
      // Try the next response envelope.
    }
  }
  return null;
}

function parseTextFileBundle(raw: string): Array<{ path: string; content: string }> | null {
  const files: Array<{ path: string; content: string }> = [];
  const marker = /^\s*(?:#{1,4}\s*)?(?:FILE|PATH)\s*:\s*(.+?)\s*$/gim;
  const matches = Array.from(raw.matchAll(marker));
  for (let index = 0; index < matches.length; index++) {
    const match = matches[index];
    const start = (match.index || 0) + match[0].length;
    const end = index + 1 < matches.length ? (matches[index + 1].index || raw.length) : raw.length;
    const section = raw.slice(start, end);
    const code = section.match(/```[^\n]*\n([\s\S]*?)```/);
    const content = (code?.[1] ?? section).trim();
    const filePath = match[1].trim().replace(/^`|`$/g, '');
    if (filePath && content) files.push({ path: filePath, content });
  }
  if (files.length) return files.slice(0, 24);

  const xml = /<file\s+path=["']([^"']+)["']\s*>([\s\S]*?)<\/file>/gi;
  let item: RegExpExecArray | null;
  while ((item = xml.exec(raw))) {
    const content = item[2].trim().replace(/^```[^\n]*\n/, '').replace(/\n```$/, '');
    if (item[1].trim() && content) files.push({ path: item[1].trim(), content });
  }
  return files.length ? files.slice(0, 24) : null;
}

function extractResponseText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('');
  }
  return '';
}

function parseWriteFilesToolBundle(data: any): Array<{ path: string; content: string }> | null {
  const calls = data?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(calls)) return null;
  for (const call of calls) {
    if (call?.function?.name !== 'write_files') continue;
    try {
      const args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function.arguments;
      if (!Array.isArray(args?.files)) continue;
      const files = args.files
        .filter((item: any) => item && typeof item.path === 'string' && typeof item.content === 'string' && item.content.trim())
        .map((item: any) => ({ path: item.path, content: item.content }));
      if (files.length) return files.slice(0, 24);
    } catch { /* Try the next write_files call. */ }
  }
  return null;
}

function sseResponse(run: (send: (event: string, payload: unknown) => void) => Promise<void>) {
  const encoder = new TextEncoder();
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode('event: ' + event + '\\ndata: ' + JSON.stringify(payload) + '\\n\\n'));
        } catch {
          closed = true;
        }
      };
      keepalive = setInterval(() => send('heartbeat', { at: Date.now() }), 10000);
      void run(send).then(() => {
        if (!closed) controller.close();
        closed = true;
      }).catch((error) => {
        send('error', { message: error instanceof Error ? error.message : 'Agent execution failed.' });
        if (!closed) controller.close();
        closed = true;
      }).finally(() => {
        if (keepalive) clearInterval(keepalive);
      });
    },
    cancel() {
      closed = true;
      if (keepalive) clearInterval(keepalive);
    },
  });
  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export async function POST(request: NextRequest) {
  const user = await requireUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  try {
    const body = await request.json();
    const projectId = String(body.projectId || '');
    const providerId = String(body.providerId || '');
    const prompt = String(body.message || '').trim().slice(0, 12000);
    if (!projectId || !providerId || !prompt) return NextResponse.json({ error: 'Project, model provider, and message are required.' }, { status: 400 });

    const db = await getUserDb();
    const { data: project, error: projectError } = await db.from('projects').select('id,name').eq('id', projectId).eq('user_id', user.id).maybeSingle();
    if (projectError) throw projectError;
    if (!project) return NextResponse.json({ error: 'Project not found.' }, { status: 404 });

    const { data: provider, error: providerError } = await db.from('ai_providers').select('*').eq('id', providerId).eq('user_id', user.id).single();
    if (providerError || !provider) return NextResponse.json({ error: 'AI provider not found. Add an API key in Model settings.' }, { status: 404 });
    const providerUrl = new URL(provider.base_url);
    if (providerUrl.protocol !== 'https:' || !ALLOWED_HOSTS.has(providerUrl.hostname)) return NextResponse.json({ error: 'This provider endpoint is not allowed.' }, { status: 400 });

    let conversationId = String(body.conversationId || '');
    if (conversationId) {
      const { data: existing, error } = await db.from('conversations').select('id').eq('id', conversationId).eq('project_id', projectId).eq('user_id', user.id).maybeSingle();
      if (error) throw error;
      if (!existing) conversationId = '';
    }
    if (!conversationId) {
      const { data: created, error } = await db.from('conversations').insert({ user_id: user.id, project_id: projectId, title: prompt.slice(0, 72) }).select('id').single();
      if (error) throw error;
      conversationId = created.id;
    }

    const { data: history, error: historyError } = await db.from('messages').select('role,content').eq('conversation_id', conversationId).eq('user_id', user.id).order('created_at', { ascending: true }).limit(24);
    if (historyError) throw historyError;
    const { error: saveUserError } = await db.from('messages').insert({ user_id: user.id, conversation_id: conversationId, role: 'user', content: prompt });
    if (saveUserError) throw saveUserError;

    const apiKey = decryptSecret(provider.api_key_encrypted);
    const baseMessages: Array<Record<string, unknown>> = [
      { role: 'system', content: 'You are NoxCode, an autonomous software engineering agent that MUST make real changes in the workspace. Do not merely explain a plan. For any request to build, create, implement, scaffold, or fix an app, use write_files (preferred for multiple files) or write_file and provide complete source code. You have an isolated Vercel Sandbox runtime with Node.js, npm, Python, pip, Git, and a project workspace. Use install_dependencies whenever a required npm/PyPI module is missing; it saves the package to package.json or requirements.txt. Immediately follow it with debug_project; that step downloads dependencies into the isolated runtime. Read the returned dependencies status before claiming installation completed. New code files and dependency manifests are saved immediately. Dependency installation is deferred until Preview or Debug so file writes do not stall the chat request. Use run_command for scripts and inspection, debug_project for build/type/syntax/test checks, and start_preview to launch the dev server. These commands execute inside an isolated microVM, not on the main application server. Never claim a command, build, test, or preview succeeded without reading its actual tool result. Do not pass API keys, database credentials, or secrets to the sandbox. When the user asks for an unspecified web app, create complete source files; static HTML projects can use Vite and Three.js. For an e-commerce store, implement a polished responsive catalog, search, category filters, working add-to-cart, quantity controls, remove-from-cart, totals, localStorage cart persistence, and validated demo checkout. Do not claim payment is processed. No empty files, TODO placeholders, fake buttons, or dead UI. Inspect existing files when relevant, implement the complete result, run appropriate diagnostics, fix reported issues, then describe exactly what was changed and tested. Never delete files unless asked. Project: ' + project.name + '.' },
      ...((history || []).filter((item) => item.role === 'user' || item.role === 'assistant').map((item) => ({ role: item.role, content: item.content }))),
      { role: 'user', content: prompt },
    ];

    return sseResponse(async (send) => {
      send('start', { conversationId, model: provider.model_id, provider: provider.label });

      const messages = baseMessages.slice();
      let finalText = '';
      let totalToolCalls = 0;
      let filesWritten = 0;
      const executionDeadline = Date.now() + 45000;

      for (let step = 0; step < 8; step++) {
        const remainingMs = executionDeadline - Date.now();
        if (remainingMs < 3500) {
          send('notice', { message: 'Time budget reached. Saved changes are kept; run the next task to continue debugging.' });
          break;
        }
        let response = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: provider.model_id, messages, tools: toolSpecs, tool_choice: 'auto', temperature: 0.15, max_tokens: 5000, stream: true }),
          signal: AbortSignal.timeout(Math.min(26000, Math.max(3000, remainingMs - 1500))),
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 900);
          const unsupportedTools = response.status === 400 || response.status === 422
            ? /tool|function.call|unsupported|not support|not available/i.test(detail)
            : false;
          if (!unsupportedTools) {
            throw new Error('Model provider error (' + response.status + '): ' + detail);
          }
          const remainingForFallback = executionDeadline - Date.now();
          if (remainingForFallback < 7000) {
            throw new Error('This model rejected tool calling and there is not enough time left for a safe text-only retry. Choose a model with tool-calling support or retry the task.');
          }
          send('status', { message: 'Model ini tidak menerima tool calling. Beralih ke format file teks…' });
          response = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
            method: 'POST',
            headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: provider.model_id,
              messages: [
                { role: 'system', content: 'You are NoxCode. Create the requested complete source files. Output each file as a heading exactly like ## FILE: index.html followed by a fenced code block containing the entire file. Use a relative workspace path. Do not use JSON, tools, or extra commentary. Do not omit files or use placeholders.' },
                { role: 'user', content: prompt },
              ],
              temperature: 0.15,
              max_tokens: 5000,
              stream: true,
            }),
            signal: AbortSignal.timeout(Math.min(20000, remainingForFallback - 1500)),
          });
          if (!response.ok) {
            const fallbackDetail = (await response.text()).slice(0, 700);
            throw new Error('Tool calling is unsupported and text fallback also failed (' + response.status + '): ' + fallbackDetail);
          }
        }
        if (!response.body) throw new Error('The model provider returned an empty stream.');

        let stepText = '';
        const calls = new Map<number, { id: string; name: string; arguments: string }>();
        const mergeMessage = (message: any, indexOffset = 0) => {
          const content = extractResponseText(message?.content);
          if (content) {
            stepText += content;
            finalText += content;
            send('delta', { text: content });
          }
          if (Array.isArray(message?.tool_calls)) {
            for (const item of message.tool_calls) {
              const index = Number(item.index ?? indexOffset++);
              const current = calls.get(index) || { id: '', name: '', arguments: '' };
              if (item.id) current.id = item.id;
              const name = item.function?.name;
              if (name) current.name += name;
              const args = item.function?.arguments;
              if (typeof args === 'string') current.arguments += args;
              else if (args && typeof args === 'object') current.arguments = JSON.stringify(args);
              calls.set(index, current);
            }
          }
          if (message?.function_call) {
            const current = calls.get(0) || { id: 'legacy_function_call', name: '', arguments: '' };
            current.name += message.function_call.name || '';
            current.arguments += message.function_call.arguments || '';
            calls.set(0, current);
          }
        };
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const payload = await response.json();
          if (payload?.error) throw new Error('Model provider error: ' + (payload.error.message || JSON.stringify(payload.error)).slice(0, 700));
          mergeMessage(payload?.choices?.[0]?.message);
        } else {
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let streamDone = false;
          const consumeFrame = (frame: string) => {
            const data = frame.split(/\r?\n/)
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice(5).trim())
              .join('\n');
            if (!data || data === '[DONE]') {
              if (data === '[DONE]') streamDone = true;
              return;
            }
            let packet: any;
            try { packet = JSON.parse(data); }
            catch { return; }
            if (packet?.error) throw new Error('Model provider stream error: ' + (packet.error.message || JSON.stringify(packet.error)).slice(0, 700));
            const choice = packet?.choices?.[0];
            mergeMessage(choice?.delta || choice?.message);
          };

          while (!streamDone) {
            const chunk = await reader.read();
            if (chunk.done) break;
            buffer += decoder.decode(chunk.value, { stream: true });
            let boundary = buffer.search(/\r?\n\r?\n/);
            while (boundary >= 0) {
              const frame = buffer.slice(0, boundary);
              const separator = buffer.slice(boundary).match(/^\r?\n\r?\n/)?.[0] || '\n\n';
              buffer = buffer.slice(boundary + separator.length);
              consumeFrame(frame);
              if (streamDone) break;
              boundary = buffer.search(/\r?\n\r?\n/);
            }
          }
          buffer += decoder.decode();
          if (buffer.trim()) consumeFrame(buffer);
          try { await reader.cancel(); } catch { /* Stream already closed. */ }
        }

        const toolCalls = Array.from(calls.entries()).sort((a, b) => a[0] - b[0]).map(([index, call]) => ({
          ...call,
          id: call.id || 'call_' + step + '_' + index,
        }));
        if (!toolCalls.length) {
          if (filesWritten === 0 && looksLikeBuildRequest(prompt)) {
            const bundle = parseFileBundle(stepText) || parseTextFileBundle(stepText);
            if (bundle?.length) {
              send('status', { message: 'Saving ' + bundle.length + ' generated file(s)…' });
              const saved = await runTool('write_files', { files: bundle }, db, user.id, projectId);
              const savedPayload = saved as { files?: unknown };
              const savedFiles = Array.isArray(savedPayload.files)
                ? savedPayload.files as Array<{ path: string; bytes?: number }>
                : [];
              if (!savedFiles.length) throw new Error('The model returned source, but the workspace did not save any files.');
              filesWritten += savedFiles.length;
              const parsed = (() => {
                try {
                  const candidate = stepText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
                  return JSON.parse(candidate);
                } catch { return null; }
              })();
              finalText = typeof parsed?.summary === 'string'
                ? parsed.summary
                : 'Generated and saved ' + savedFiles.length + ' project file(s).';
              send('tool', { name: 'write_files', status: 'done', result: { ok: true, files: savedFiles } });
              send('files', { files: savedFiles });
            } else {
              const remainingMs = executionDeadline - Date.now();
              if (remainingMs < 6000) {
                throw new Error('The model did not create files or call a file tool, and there is not enough time left for a safe retry. No workspace files were changed.');
              }
              send('status', { message: 'Model tidak membuat file lewat tool. Mencoba format file teks…' });
              const fallbackResponse = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  model: provider.model_id,
                  messages: [
                    { role: 'system', content: 'You are NoxCode. Create complete source files for the user request. Return files using this exact format: ## FILE: index.html followed by a fenced code block with the complete file. Use one section for each file and a relative project path. Do not return JSON, prose, plans, or placeholders.' },
                    { role: 'user', content: prompt },
                  ],
                  temperature: 0.15,
                  max_tokens: 5000,
                  stream: false,
                }),
                signal: AbortSignal.timeout(Math.min(15000, remainingMs - 1000)),
              });
              if (!fallbackResponse.ok) {
                const detail = (await fallbackResponse.text()).slice(0, 700);
                throw new Error('Model text-file fallback failed (' + fallbackResponse.status + '): ' + detail);
              }
              const fallbackData = await fallbackResponse.json();
              const fallbackText = extractResponseText(fallbackData?.choices?.[0]?.message?.content);
              const fallbackBundle = parseFileBundle(fallbackText) || parseTextFileBundle(fallbackText);
              if (!fallbackBundle?.length) {
                throw new Error(
                  fallbackText.trim()
                    ? 'The model returned text, but no valid file sections were found. Try one smaller file at a time or use a model with tool-calling support. No workspace files were changed.'
                    : 'The model returned an empty response on the file-generation retry. Check the model ID and provider configuration.',
                );
              }
              send('status', { message: 'Saving ' + fallbackBundle.length + ' generated file(s)…' });
              const saved = await runTool('write_files', { files: fallbackBundle }, db, user.id, projectId);
              const savedPayload = saved as { files?: unknown };
              const savedFiles = Array.isArray(savedPayload.files)
                ? savedPayload.files as Array<{ path: string; bytes?: number }>
                : [];
              if (!savedFiles.length) throw new Error('The model returned source, but the workspace did not save any files.');
              filesWritten += savedFiles.length;
              finalText = 'Generated and saved ' + savedFiles.length + ' project file(s).';
              send('tool', { name: 'write_files', status: 'done', result: { ok: true, files: savedFiles } });
              send('files', { files: savedFiles });
            }
          } else if (stepText.trim()) {
            finalText = stepText.trim();
          }
          break;
        }

        messages.push({ role: 'assistant', content: stepText || null, tool_calls: toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) });
        let stopAgentTurn = false;
        for (const call of toolCalls) {
          totalToolCalls += 1;
          let result: unknown;
          try {
            const args = JSON.parse(call.arguments || '{}') as Record<string, unknown>;
            send('tool', { name: call.name, status: 'running', arguments: args });
            result = await runTool(call.name, args, db, user.id, projectId);
          } catch (error) {
            result = { error: error instanceof Error ? error.message : 'Tool failed.' };
          }
          if (call.name === 'debug_project' && result && typeof result === 'object' && (result as Record<string, unknown>).needsDiagnostics === true) {
            const message = String((result as Record<string, unknown>).message || 'Dependencies are installed and cached. Run Debug again for the full checks.');
            finalText = message;
            stopAgentTurn = true;
          }
          const resultText = JSON.stringify(result);
          messages.push({ role: 'tool', tool_call_id: call.id, content: resultText.slice(0, 30000) });
          send('tool', { name: call.name, status: 'done', result });
          if (Array.isArray((result as Record<string, unknown>).files)) {
            const savedFiles = (result as { files: unknown[] }).files;
            filesWritten += savedFiles.length;
            send('files', { files: savedFiles });
          } else if (typeof (result as Record<string, unknown>).path === 'string' && (result as Record<string, unknown>).ok) {
            send('files', { files: [{ path: (result as { path: string }).path }] });
          }
        }
        if (stopAgentTurn) break;
      }

      if (totalToolCalls >= 48) send('notice', { message: 'The agent reached the tool-call limit for one turn.' });
      if (!finalText.trim()) finalText = filesWritten > 0 ? 'Created ' + filesWritten + ' file operation(s). The workspace has been updated.' : 'The model did not create any files. It returned no write_file/write_files tool calls.';
      await db.from('messages').insert({ user_id: user.id, conversation_id: conversationId, role: 'assistant', content: finalText });
      send('done', { conversationId, text: finalText, filesWritten });
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Agent request failed.' }, { status: 500 });
  }
}
