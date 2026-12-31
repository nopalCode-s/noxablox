import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';
import { decryptSecret } from '@/lib/crypto';
import { assertTextSize, normalizeWorkspacePath } from '@/lib/paths';
import { debugProject, installProjectDependencies, runProjectCommand, startProjectPreview } from '@/lib/sandbox-runtime';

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
  { type: 'function', function: { name: 'run_command', description: 'Run a safe, direct command in the isolated project runtime for scripts, tests, and inspecting runtime errors. For adding missing npm or Python libraries, use install_dependencies so the dependency is saved in the project manifest and persists across runtime syncs. Do not use shell commands or secrets.', parameters: { type: 'object', properties: { command: { type: 'string', enum: ['npm','npx','node','python','python3','pip','pip3','pytest','uv','git','ls','find','grep','cat','sed','head','tail','pwd','which','tsc','vite'] }, args: { type: 'array', items: { type: 'string' }, maxItems: 30 }, cwd: { type: 'string', description: 'Optional project-relative folder.' } }, required: ['command','args'], additionalProperties: false } } },
  { type: 'function', function: { name: 'install_dependencies', description: 'Install missing third-party libraries and persist them in the project manifest. Use runtime=node for npm packages and runtime=python for PyPI packages. Use this whenever imports or build errors show a missing module; the isolated sandbox downloads and installs the selected packages automatically.', parameters: { type: 'object', properties: { runtime: { type: 'string', enum: ['node','python'] }, packages: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' } }, development: { type: 'boolean' } }, required: ['runtime','packages'], additionalProperties: false } } },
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
    let dependencies = null;
    if (needsRuntimeSync) {
      try { dependencies = await installProjectDependencies(userId, projectId); }
      catch (installError) { dependencies = { ok: false, error: installError instanceof Error ? installError.message : 'Dependency installation failed.' }; }
    }
    return { ok: true, files: [{ path, bytes: new TextEncoder().encode(content).byteLength }], ...(dependencies ? { dependencies } : {}) };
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
    let dependencies = null;
    if (needsRuntimeSync) {
      try { dependencies = await installProjectDependencies(userId, projectId); }
      catch (installError) { dependencies = { ok: false, error: installError instanceof Error ? installError.message : 'Dependency installation failed.' }; }
    }
    return { ok: true, files: files.map((file) => ({
      path: file.path, bytes: new TextEncoder().encode(file.content).byteLength,
    })), ...(dependencies ? { dependencies } : {}) };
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
    return installProjectDependencies(userId, projectId);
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
  const candidates = [raw.trim()];
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.push(fenced[1].trim());
  const first = raw.indexOf('{');
  const last = raw.lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (!Array.isArray(parsed?.files)) continue;
      const files = parsed.files
        .filter((item: any) => item && typeof item.path === 'string' && typeof item.content === 'string')
        .map((item: any) => ({ path: item.path, content: item.content }));
      if (files.length) return files.slice(0, 24);
    } catch {
      // Try the next possible JSON envelope.
    }
  }
  return null;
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
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, payload: unknown) => controller.enqueue(encoder.encode('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n'));
      run(send).then(() => controller.close()).catch((error) => {
        send('error', { message: error instanceof Error ? error.message : 'Agent execution failed.' });
        controller.close();
      });
    },
  });
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } });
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
      { role: 'system', content: 'You are NoxCode, an autonomous software engineering agent that MUST make real changes in the workspace. Do not merely explain a plan. For any request to build, create, implement, scaffold, or fix an app, use write_files (preferred for multiple files) or write_file and provide complete source code. You have an isolated Vercel Sandbox runtime with Node.js, npm, Python, pip, Git, and a project workspace. Use install_dependencies whenever a required npm/PyPI module is missing; it saves the package to package.json or requirements.txt and downloads it into the isolated runtime. New code files and dependency manifests are also synced and dependency-installed automatically after writes. Use run_command for scripts and inspection, debug_project for build/type/syntax/test checks, and start_preview to launch the dev server. These commands execute inside an isolated microVM, not on the main application server. Never claim a command, build, test, or preview succeeded without reading its actual tool result. Do not pass API keys, database credentials, or secrets to the sandbox. When the user asks for an unspecified web app, create complete source files; static HTML projects can use Vite and Three.js. For an e-commerce store, implement a polished responsive catalog, search, category filters, working add-to-cart, quantity controls, remove-from-cart, totals, localStorage cart persistence, and validated demo checkout. Do not claim payment is processed. No empty files, TODO placeholders, fake buttons, or dead UI. Inspect existing files when relevant, implement the complete result, run appropriate diagnostics, fix reported issues, then describe exactly what was changed and tested. Never delete files unless asked. Project: ' + project.name + '.' },
      ...((history || []).filter((item) => item.role === 'user' || item.role === 'assistant').map((item) => ({ role: item.role, content: item.content }))),
      { role: 'user', content: prompt },
    ];

    return sseResponse(async (send) => {
      send('start', { conversationId, model: provider.model_id, provider: provider.label });

      // Build requests use one structured generation call instead of a slow multi-turn
      // tool loop. This prevents free models that only narrate/list files from timing out.
      if (looksLikeBuildRequest(prompt)) {
        send('status', { message: 'Generating complete project files…' });
        const { data: existingFiles, error: filesError } = await db.from('project_files')
          .select('path,kind,content')
          .eq('project_id', projectId)
          .eq('user_id', user.id)
          .order('path')
          .limit(16);
        if (filesError) throw filesError;

        let contextBudget = 42000;
        const projectContext = (existingFiles || []).map((file) => {
          const raw = String(file.content || '');
          const content = raw.slice(0, Math.min(raw.length, contextBudget, 7000));
          contextBudget -= content.length;
          return { path: file.path, kind: file.kind, content };
        }).filter((file) => file.kind === 'directory' || file.content.length > 0);

        const generationPrompt = [
          'Build or modify the requested software project now. Return ONLY a valid JSON object with this exact shape:',
          '{"files":[{"path":"index.html","content":"complete source code"}],"summary":"short description"}',
          'Each file must contain real, complete, functional source code. Never return empty files, TODO placeholders, or fake buttons.',
          'Whenever source imports third-party npm or Python libraries, include the correct package.json dependencies or requirements.txt entries. Do not assume external modules are already installed.',
          'When the user requests a web app but does not choose a framework, create a complete standalone index.html with inline CSS and JavaScript; do not require npm packages or a build step.',
          'For e-commerce, implement a polished responsive storefront with product cards, search, category filters, product details, add/remove cart, quantity controls, subtotal and total, persistent cart via localStorage, validated demo checkout, and order confirmation. Every visible control must work.',
          'If there is existing project code, preserve its design and functionality while modifying the relevant files. Only include files that should be created or replaced.',
          'Use relative local paths. Limit output to 12 files. No markdown fences and no commentary outside JSON.',
          '',
          'Project name: ' + project.name,
          'Existing workspace files (content is truncated where needed):',
          JSON.stringify(projectContext),
          '',
          'User request:',
          prompt,
        ].join('\n');

        const generationResponse = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: provider.model_id,
            messages: [
              { role: 'system', content: 'You are NoxCode, a full-stack software engineer. Produce complete source files as strict JSON. Output JSON only.' },
              { role: 'user', content: generationPrompt },
            ],
            temperature: 0.2,
            max_tokens: 6000,
            stream: false,
          }),
          signal: AbortSignal.timeout(48000),
        });

        if (!generationResponse.ok) {
          const detail = (await generationResponse.text()).slice(0, 700);
          throw new Error('Model generation failed (' + generationResponse.status + '): ' + detail);
        }

        const generationData = await generationResponse.json();
        const messageContent = generationData?.choices?.[0]?.message?.content;
        const generatedText = typeof messageContent === 'string'
          ? messageContent
          : Array.isArray(messageContent)
            ? messageContent.map((part: any) => typeof part?.text === 'string' ? part.text : '').join('')
            : '';
        let bundle = parseFileBundle(generatedText);
        let toolFallbackDiagnostic = '';
        if (!bundle?.length || bundle.some((file) => !file.content.trim())) {
          send('status', { message: 'Model did not return a file bundle; retrying with the write_files tool…' });
          try {
            const writeFilesTool = toolSpecs.find((item) => item.function.name === 'write_files');
            const fallbackResponse = await fetch(provider.base_url.replace(/\\/+$/, '') + '/chat/completions', {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: provider.model_id,
                messages: [
                  { role: 'system', content: 'You are NoxCode. You MUST create the requested complete project files by calling the write_files function. Do not answer with prose. Include package.json and requirements.txt entries for any third-party libraries used by the source.' },
                  { role: 'user', content: generationPrompt },
                ],
                tools: [writeFilesTool],
                tool_choice: { type: 'function', function: { name: 'write_files' } },
                temperature: 0.1,
                max_tokens: 8000,
                stream: false,
              }),
              signal: AbortSignal.timeout(45000),
            });
            if (!fallbackResponse.ok) {
              toolFallbackDiagnostic = ' Tool-call retry returned HTTP ' + fallbackResponse.status + ': ' + (await fallbackResponse.text()).slice(0, 350);
            } else {
              const fallbackData = await fallbackResponse.json();
              bundle = parseWriteFilesToolBundle(fallbackData);
              if (!bundle?.length) {
                const fallbackContent = fallbackData?.choices?.[0]?.message?.content;
                if (typeof fallbackContent === 'string') bundle = parseFileBundle(fallbackContent);
              }
              if (!bundle?.length) toolFallbackDiagnostic = ' Tool-call retry returned no write_files call.';
            }
          } catch (fallbackError) {
            toolFallbackDiagnostic = ' Tool-call retry failed: ' + (fallbackError instanceof Error ? fallbackError.message : 'unknown error');
          }
        }
        if (!bundle?.length || bundle.some((file) => !file.content.trim())) {
          const finishReason = String(generationData?.choices?.[0]?.finish_reason || 'unknown');
          throw new Error('Could not extract project files from model ' + provider.model_id + ' (finish_reason: ' + finishReason + '). JSON mode is no longer required; the model must return a {"files":[...]} bundle or support the write_files tool. ' + toolFallbackDiagnostic);
        }

        send('status', { message: 'Saving ' + bundle.length + ' project file(s)…' });
        const saved = await runTool('write_files', { files: bundle }, db, user.id, projectId);
        const savedPayload = saved as { files?: unknown };
        const savedFiles = Array.isArray(savedPayload.files)
          ? savedPayload.files as Array<{ path: string; bytes?: number }>
          : [];
        if (!savedFiles.length) throw new Error('The model returned files, but none were saved to the workspace.');

        const savedPaths = savedFiles.map((file) => file.path);
        const { data: verification, error: verifyError } = await db.from('project_files')
          .select('path,kind,content')
          .eq('project_id', projectId)
          .eq('user_id', user.id)
          .in('path', savedPaths);
        if (verifyError) throw verifyError;
        const verifiedPaths = new Set((verification || []).filter((row) => row.kind === 'file' && String(row.content || '').length > 0).map((row) => row.path));
        const missing = savedPaths.filter((path) => !verifiedPaths.has(path));
        if (missing.length) throw new Error('Some generated files did not persist: ' + missing.join(', '));

        const parsedOutput = (() => {
          try { return JSON.parse(generatedText); } catch { return null; }
        })();
        const summary = typeof parsedOutput?.summary === 'string' ? parsedOutput.summary : 'Generated and saved ' + savedFiles.length + ' file(s).';
        await db.from('messages').insert({
          user_id: user.id,
          conversation_id: conversationId,
          role: 'assistant',
          content: summary + '\\n\\nFiles saved:\\n' + savedFiles.map((file) => '- ' + file.path).join('\\n'),
        });
        send('tool', { name: 'write_files', status: 'done', result: { ok: true, files: savedFiles } });
        send('files', { files: savedFiles });
        send('done', { conversationId, text: summary, filesWritten: savedFiles.length });
        return;
      }

      const messages = baseMessages.slice();
      let finalText = '';
      let totalToolCalls = 0;
      let filesWritten = 0;

      for (let step = 0; step < 8; step++) {
        const response = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: provider.model_id, messages, tools: toolSpecs, tool_choice: looksLikeBuildRequest(prompt) && filesWritten === 0 ? 'required' : 'auto', temperature: 0.15, max_tokens: 6000, stream: true }),
          signal: AbortSignal.timeout(45000),
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 700);
          throw new Error('Model provider error (' + response.status + '): ' + detail);
        }
        if (!response.body) throw new Error('The model provider returned an empty stream.');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let stepText = '';
        const calls = new Map<number, { id: string; name: string; arguments: string }>();
        let finished = false;

        while (!finished) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';
          for (const line of lines) {
            if (!line.startsWith('data:')) continue;
            const raw = line.slice(5).trim();
            if (!raw || raw === '[DONE]') { if (raw === '[DONE]') finished = true; continue; }
            let packet: any;
            try { packet = JSON.parse(raw); } catch { continue; }
            const delta = packet?.choices?.[0]?.delta;
            if (typeof delta?.content === 'string') {
              stepText += delta.content;
              finalText += delta.content;
              send('delta', { text: delta.content });
            }
            if (Array.isArray(delta?.tool_calls)) {
              for (const item of delta.tool_calls) {
                const index = Number(item.index || 0);
                const current = calls.get(index) || { id: '', name: '', arguments: '' };
                if (item.id) current.id = item.id;
                if (item.function?.name) current.name += item.function.name;
                if (item.function?.arguments) current.arguments += item.function.arguments;
                calls.set(index, current);
              }
            }
          }
        }
        buffer += decoder.decode();
        if (buffer.trim().startsWith('data:')) {
          const raw = buffer.trim().slice(5).trim();
          if (raw && raw !== '[DONE]') {
            try {
              const packet = JSON.parse(raw);
              const delta = packet?.choices?.[0]?.delta;
              if (typeof delta?.content === 'string') {
                stepText += delta.content;
                finalText += delta.content;
                send('delta', { text: delta.content });
              }
              if (Array.isArray(delta?.tool_calls)) {
                for (const item of delta.tool_calls) {
                  const index = Number(item.index || 0);
                  const current = calls.get(index) || { id: '', name: '', arguments: '' };
                  if (item.id) current.id = item.id;
                  if (item.function?.name) current.name += item.function.name;
                  if (item.function?.arguments) current.arguments += item.function.arguments;
                  calls.set(index, current);
                }
              }
            } catch { /* Ignore an incomplete terminal frame. */ }
          }
        }
        buffer += decoder.decode();
        const trailingLine = buffer.trim();
        if (trailingLine.startsWith('data:')) {
          const raw = trailingLine.slice(5).trim();
          if (raw && raw !== '[DONE]') {
            try {
              const packet = JSON.parse(raw);
              const delta = packet?.choices?.[0]?.delta;
              if (typeof delta?.content === 'string') {
                stepText += delta.content;
                finalText += delta.content;
                send('delta', { text: delta.content });
              }
              if (Array.isArray(delta?.tool_calls)) {
                for (const item of delta.tool_calls) {
                  const index = Number(item.index ?? 0);
                  const current = calls.get(index) || { id: '', name: '', arguments: '' };
                  if (item.id) current.id = item.id;
                  if (item.function?.name) current.name += item.function.name;
                  if (item.function?.arguments) current.arguments += item.function.arguments;
                  calls.set(index, current);
                }
              }
            } catch {
              // Ignore a partial or malformed final frame.
            }
          }
        }
        const toolCalls = Array.from(calls.entries()).sort((a, b) => a[0] - b[0]).map(([, call]) => call);
        if (!toolCalls.length) {
          if (filesWritten === 0 && looksLikeBuildRequest(prompt)) {
            send('status', { message: 'No file action came back; trying structured file generation…' });
            let bundle = parseFileBundle(finalText);
            if (!bundle) {
              try {
                const fallbackResponse = await fetch(provider.base_url.replace(/\/+$/, '') + '/chat/completions', {
                  method: 'POST',
                  headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    model: provider.model_id,
                    messages: [
                      {
                        role: 'system',
                        content: 'Generate complete application files for the request. Return ONLY JSON: {"files":[{"path":"index.html","content":"..."}]}. No markdown, no commentary. The files must be complete, useful, and functional. For unspecified web apps, use a self-contained index.html with inline CSS and JavaScript. For e-commerce, implement search, category filters, cart add/remove/quantity, totals, localStorage persistence, and validated demo checkout. No TODOs or fake buttons. Do not claim payment is processed.',
                      },
                      { role: 'user', content: prompt },
                    ],
                    temperature: 0.2,
                    max_tokens: 5000,
                            stream: false,
                  }),
                  signal: AbortSignal.timeout(18000),
                });
                if (fallbackResponse.ok) {
                  const fallbackJson = await fallbackResponse.json();
                  const fallbackContent = String(fallbackJson?.choices?.[0]?.message?.content || '');
                  bundle = parseFileBundle(fallbackContent);
                } else {
                  const detail = (await fallbackResponse.text()).slice(0, 500);
                  send('error', { message: 'Structured generation failed (' + fallbackResponse.status + '): ' + detail });
                }
              } catch (fallbackError) {
                send('error', { message: fallbackError instanceof Error ? fallbackError.message : 'Structured generation failed.' });
              }
            }
            if (bundle?.length) {
              try {
                const saved = await runTool('write_files', { files: bundle }, db, user.id, projectId);
                const savedPayload = saved as { files?: unknown };
                const savedFiles = Array.isArray(savedPayload.files)
                  ? savedPayload.files as Array<{ path: string; bytes?: number }>
                  : [];
                filesWritten += savedFiles.length;
                send('tool', { name: 'write_files', status: 'done', result: saved });
                send('files', { files: savedFiles });
                if (!finalText.trim()) finalText = 'Created ' + savedFiles.length + ' project file(s) from the generated source.';
              } catch (saveError) {
                send('error', { message: saveError instanceof Error ? saveError.message : 'Could not save generated files.' });
              }
            } else {
              send('error', { message: 'The model did not return valid project files. The workspace was not changed. Try again with a tool-capable model or a simpler request.' });
            }
          }
          break;
        }

        messages.push({ role: 'assistant', content: stepText || null, tool_calls: toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments } })) });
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
