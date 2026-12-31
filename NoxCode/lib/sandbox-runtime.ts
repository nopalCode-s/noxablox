import { createHash } from 'node:crypto';
import path from 'node:path';
import { Sandbox } from '@vercel/sandbox';
import { getVercelOidcToken } from '@vercel/oidc';
import { normalizeWorkspacePath } from '@/lib/paths';
import { getUserDb } from '@/lib/supabase/admin';

const TEAM_ID = process.env.VERCEL_TEAM_ID || 'team_rmp4w506AE9RPxhOaT8E4wm3';
const VERCEL_PROJECT_ID = process.env.VERCEL_PROJECT_ID || 'prj_baIXe3ktmsy6qKC9oMeAZeJN5ojx';
const WORKSPACE_ROOT = '/vercel/sandbox/workspace';
const COMMAND_ALLOWLIST = new Set([
  'npm', 'npx', 'node', 'python', 'python3', 'pip', 'pip3', 'pytest', 'uv',
  'git', 'ls', 'find', 'grep', 'cat', 'sed', 'head', 'tail', 'pwd', 'which', 'tsc', 'vite',
]);

type WorkspaceRow = { path: string; kind: string; content: string | null };

function sandboxName(userId: string, projectId: string) {
  const digest = createHash('sha256').update(userId + ':' + projectId).digest('hex').slice(0, 28);
  return 'noxcode-' + digest;
}

async function getProjectSandbox(userId: string, projectId: string) {
  return Sandbox.getOrCreate({
    name: sandboxName(userId, projectId),
    teamId: TEAM_ID,
    projectId: VERCEL_PROJECT_ID,
    getAuthHeaders: async () => ({
      Authorization: 'Bearer ' + await getVercelOidcToken(),
    }),
    image: 'vercel/sandbox/universal:latest',
    region: 'sin1',
    resources: { vcpus: 1 },
    ports: [3000],
    timeout: 15 * 60 * 1000,
    persistent: true,
    snapshotExpiration: 7 * 24 * 60 * 60 * 1000,
    keepLastSnapshots: { count: 1 },
    networkPolicy: 'allow-all',
    tags: { app: 'noxcode', workspace: createHash('sha1').update(projectId).digest('hex').slice(0, 12) },
  });
}

function clip(value: string, max = 9000) {
  return value.length > max ? value.slice(0, max) + '\n… output truncated …' : value;
}

async function execute(
  sandbox: Sandbox,
  command: string,
  args: string[],
  cwd = WORKSPACE_ROOT,
  timeoutMs = 120000,
) {
  const result = await sandbox.runCommand({
    cmd: command,
    args,
    cwd,
    timeoutMs,
  });
  const [stdout, stderr] = await Promise.all([result.stdout(), result.stderr()]);
  return {
    exitCode: result.exitCode,
    stdout: clip(stdout),
    stderr: clip(stderr),
  };
}

async function readWorkspace(db: Awaited<ReturnType<typeof getUserDb>>, userId: string, projectId: string) {
  const { data, error } = await db.from('project_files')
    .select('path,kind,content')
    .eq('project_id', projectId)
    .eq('user_id', userId)
    .order('path')
    .limit(500);
  if (error) throw error;

  const rows = (data || []) as WorkspaceRow[];
  const files = rows.filter((row) => row.kind === 'file');
  let bytes = 0;
  for (const file of files) {
    const size = Buffer.byteLength(file.content || '', 'utf8');
    bytes += size;
    if (size > 262144) throw new Error('File too large for runtime: ' + file.path);
    if (bytes > 2_000_000) throw new Error('Workspace runtime upload is limited to 2 MB per project sync.');
  }
  return files;
}

function runtimePackage(rows: WorkspaceRow[]) {
  const files = new Map(rows.map((row) => [row.path, row.content || '']));
  const htmlEntry = [...files.keys()].find((file) => /(^|\/)index\.html$/i.test(file));
  const htmlRoot = htmlEntry ? path.posix.dirname(htmlEntry) : '.';
  const hasJavaScript = [...files.keys()].some((file) => /\.(?:js|jsx|mjs|cjs|ts|tsx)$/i.test(file));
  const sourceText = [...files.values()].join("\n");
  const importsThree = /(?:from\s*|import\s*\(|require\s*\()\s*['"]three(?:\/[^'"]*)?['"]/m.test(sourceText);
  const packagePath = 'package.json';
  let pkg: Record<string, any> = {};
  try {
    const raw = files.get(packagePath);
    if (raw) pkg = JSON.parse(raw);
  } catch {
    throw new Error('package.json contains invalid JSON. Fix it before running the project.');
  }

  const needsNodeWorkspace = hasJavaScript || files.has(packagePath) || importsThree;
  if (needsNodeWorkspace) {
    pkg.name = typeof pkg.name === 'string' && pkg.name ? pkg.name : 'noxcode-workspace';
    pkg.private = true;
    pkg.scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
    pkg.dependencies = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
    if (importsThree && !pkg.dependencies.three && !pkg.devDependencies?.three) pkg.dependencies.three = '0.188.0';

    const usesNext = Boolean(pkg.dependencies.next || pkg.devDependencies?.next);
    if (usesNext && !pkg.scripts.dev) pkg.scripts.dev = 'next dev --hostname 0.0.0.0 --port 3000';
    if (Boolean(htmlEntry) && !usesNext && !pkg.scripts.dev) {
      pkg.devDependencies = pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {};
      if (!pkg.devDependencies.vite) pkg.devDependencies.vite = '8.4.6';
      pkg.scripts.dev = htmlRoot === '.' ? 'vite --host 0.0.0.0 --port 3000' : 'vite ' + JSON.stringify(htmlRoot) + ' --host 0.0.0.0 --port 3000';
      pkg.scripts.build = pkg.scripts.build || (htmlRoot === '.' ? 'vite build' : 'vite build ' + JSON.stringify(htmlRoot));
    }
    files.set(packagePath, JSON.stringify(pkg, null, 2));
  }
  return { files, hasHtml: Boolean(htmlEntry), htmlRoot, hasJavaScript, packageJson: pkg };
}

async function syncWorkspace(sandbox: Sandbox, db: Awaited<ReturnType<typeof getUserDb>>, userId: string, projectId: string) {
  const rows = await readWorkspace(db, userId, projectId);
  const prepared = runtimePackage(rows);

  const created = await execute(sandbox, 'mkdir', ['-p', WORKSPACE_ROOT], '/vercel', 10000);
  if (created.exitCode !== 0) throw new Error('Could not prepare runtime workspace: ' + created.stderr);

  const removed = await execute(
    sandbox,
    'find',
    [WORKSPACE_ROOT, '-mindepth', '1', '-maxdepth', '1', '!', '-name', 'node_modules', '!', '-name', 'package-lock.json', '!', '-name', '.noxcode-node.sha', '!', '-name', '.noxcode-python.sha', '-exec', 'rm', '-rf', '--', '{}', '+'],
    '/vercel',
    20000,
  );
  if (removed.exitCode !== 0) throw new Error('Could not clear previous runtime files: ' + removed.stderr);

  const directories = new Set<string>([WORKSPACE_ROOT]);
  const upload: Array<{ path: string; content: Buffer }> = [];
  for (const [relative, content] of prepared.files.entries()) {
    const normalized = normalizeWorkspacePath(relative);
    const absolute = path.posix.join(WORKSPACE_ROOT, normalized);
    let parent = path.posix.dirname(absolute);
    while (parent.startsWith(WORKSPACE_ROOT) && parent !== WORKSPACE_ROOT) {
      directories.add(parent);
      parent = path.posix.dirname(parent);
    }
    upload.push({ path: absolute, content: Buffer.from(content, 'utf8') });
  }

  if (directories.size) {
    const mkdir = await execute(sandbox, 'mkdir', ['-p', ...Array.from(directories)], '/vercel', 15000);
    if (mkdir.exitCode !== 0) throw new Error('Could not create project folders: ' + mkdir.stderr);
  }
  if (upload.length) await sandbox.writeFiles(upload);

  let npmInstall: { exitCode: number; stdout: string; stderr: string } | null = null;
  const packageManifest = prepared.files.get('package.json');
  if (packageManifest) {
    const manifestHash = createHash('sha256').update(packageManifest).digest('hex');
    const marker = await execute(sandbox, 'cat', ['.noxcode-node.sha'], WORKSPACE_ROOT, 5000);
    const modules = await execute(sandbox, 'test', ['-d', 'node_modules'], WORKSPACE_ROOT, 5000);
    if (marker.stdout.trim() !== manifestHash || modules.exitCode !== 0) {
      npmInstall = await execute(sandbox, 'npm', ['install', '--no-audit', '--no-fund'], WORKSPACE_ROOT, 18000);
      if (npmInstall.exitCode !== 0) {
        throw new Error('npm install failed or exceeded the 18-second runtime budget.\n' + clip(npmInstall.stderr || npmInstall.stdout, 5000));
      }
      await sandbox.writeFiles([{ path: path.posix.join(WORKSPACE_ROOT, '.noxcode-node.sha'), content: Buffer.from(manifestHash) }]);
    }
  }

  let pipInstall: { exitCode: number; stdout: string; stderr: string } | null = null;
  const requirements = prepared.files.get('requirements.txt');
  if (requirements) {
    const manifestHash = createHash('sha256').update(requirements).digest('hex');
    const marker = await execute(sandbox, 'cat', ['.noxcode-python.sha'], WORKSPACE_ROOT, 5000);
    if (marker.stdout.trim() !== manifestHash) {
      pipInstall = await execute(
        sandbox,
        'python3',
        ['-m', 'pip', 'install', '--break-system-packages', '--disable-pip-version-check', '-r', 'requirements.txt'],
        WORKSPACE_ROOT,
        18000,
      );
      if (pipInstall.exitCode !== 0) {
        throw new Error('Python dependency installation failed or exceeded the 18-second runtime budget.\n' + clip(pipInstall.stderr || pipInstall.stdout, 5000));
      }
      await sandbox.writeFiles([{ path: path.posix.join(WORKSPACE_ROOT, '.noxcode-python.sha'), content: Buffer.from(manifestHash) }]);
    }
  }

  const nodeManifest = prepared.files.get('package.json');
  const pythonManifest = prepared.files.get('requirements.txt');
  const nodeMarker = nodeManifest
    ? await execute(sandbox, 'cat', ['.noxcode-node.sha'], WORKSPACE_ROOT, 3000)
    : null;
  const pythonMarker = pythonManifest
    ? await execute(sandbox, 'cat', ['.noxcode-python.sha'], WORKSPACE_ROOT, 3000)
    : null;
  const nodeModules = nodeManifest
    ? await execute(sandbox, 'test', ['-d', 'node_modules'], WORKSPACE_ROOT, 3000)
    : null;
  const nodeReady = Boolean(nodeManifest && nodeMarker?.stdout.trim() === createHash('sha256').update(nodeManifest).digest('hex') && nodeModules?.exitCode === 0);
  const pythonReady = Boolean(pythonManifest && pythonMarker?.stdout.trim() === createHash('sha256').update(pythonManifest).digest('hex'));

  return {
    rows,
    packageJson: prepared.packageJson,
    hasHtml: prepared.hasHtml,
    hasJavaScript: prepared.hasJavaScript,
    npmInstalled: Boolean(npmInstall),
    pythonInstalled: Boolean(pipInstall),
    dependencies: {
      node: nodeManifest ? (nodeReady ? 'ready' : 'pending') : 'not-needed',
      python: pythonManifest ? (pythonReady ? 'ready' : 'pending') : 'not-needed',
    },
  };
}

export async function installProjectDependencies(userId: string, projectId: string) {
  const db = await getUserDb();
  const rows = await readWorkspace(db, userId, projectId);
  const hasInstallableFiles = rows.some((row) => row.path === 'package.json' || row.path === 'requirements.txt' || /\.(?:html|js|jsx|mjs|cjs|ts|tsx|py)$/i.test(row.path));
  if (!hasInstallableFiles) {
    return { ok: true, installed: [], message: 'No dependency manifest or runnable source files were found.' };
  }

  const sandbox = await getProjectSandbox(userId, projectId);
  const workspace = await syncWorkspace(sandbox, db, userId, projectId);
  const installed = [
    ...(workspace.npmInstalled ? ['Node.js / npm dependencies'] : []),
    ...(workspace.pythonInstalled ? ['Python / pip dependencies'] : []),
  ];
  return {
    ok: true,
    installed,
    npmInstalled: workspace.npmInstalled,
    pythonInstalled: workspace.pythonInstalled,
    message: installed.length ? 'Dependencies downloaded and installed in the isolated project runtime.' : 'Runtime synchronized; no package manager manifest needed installation.',
  };
}

async function checkPreview(url: string) {
  try {
    const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(1200) });
    if (response.ok || (response.status >= 300 && response.status < 500)) return response.status;
  } catch { /* The preview may not be running yet. */ }
  return null;
}

async function waitForPreview(url: string) {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(1200) });
      if (response.ok || (response.status >= 300 && response.status < 500)) return response.status;
    } catch {
      // A newly launched server may need a short time to bind its exposed port.
    }
    await new Promise((resolve) => setTimeout(resolve, 350));
  }
  return null;
}

export async function startProjectPreview(userId: string, projectId: string) {
  const db = await getUserDb();
  const sandbox = await getProjectSandbox(userId, projectId);
  const workspace = await syncWorkspace(sandbox, db, userId, projectId);
  const pkg = workspace.packageJson;
  const requirements = workspace.rows.find((row) => row.path === 'requirements.txt')?.content || '';
  const paths = new Set(workspace.rows.map((row) => row.path));
  const usesNext = Boolean(pkg.dependencies?.next || pkg.devDependencies?.next);
  const usesVite = Boolean(pkg.dependencies?.vite || pkg.devDependencies?.vite);
  const usesFastApi = /(^|\s)(fastapi|uvicorn)([=<>~\s]|$)/im.test(requirements);
  const usesFlask = /(^|\s)flask([=<>~\s]|$)/im.test(requirements);
  const hasPythonEntry = paths.has('main.py') || paths.has('app.py');

  let command = 'python3';
  let args = ['-m', 'http.server', '3000', '--bind', '0.0.0.0'];
  let framework = 'Python static server';

  if (pkg.scripts?.dev) {
    command = 'npm';
    args = usesNext
      ? ['run', 'dev', '--', '--hostname', '0.0.0.0', '--port', '3000']
      : usesVite
        ? ['run', 'dev', '--', '--host', '0.0.0.0', '--port', '3000']
        : ['run', 'dev'];
    framework = usesNext ? 'Next.js' : usesVite ? 'Vite' : 'Node.js application';
  } else if (pkg.scripts?.start) {
    command = 'npm';
    args = ['start'];
    framework = 'Node.js application';
  } else if (usesFastApi && hasPythonEntry) {
    command = 'python3';
    args = ['-m', 'uvicorn', paths.has('main.py') ? 'main:app' : 'app:app', '--host', '0.0.0.0', '--port', '3000'];
    framework = 'FastAPI';
  } else if (usesFlask && hasPythonEntry) {
    command = 'python3';
    args = ['-m', 'flask', '--app', paths.has('app.py') ? 'app:app' : 'main:app', 'run', '--host', '0.0.0.0', '--port', '3000'];
    framework = 'Flask';
  } else if (workspace.hasHtml) {
    command = 'python3';
    args = ['-m', 'http.server', '3000', '--bind', '0.0.0.0'];
    framework = 'Static HTML';
  } else if (paths.has('manage.py')) {
    command = 'python3';
    args = ['manage.py', 'runserver', '0.0.0.0:3000'];
    framework = 'Django';
  } else {
    throw new Error('This project has no detected web entry point. Python and Node debugging are available from the agent, but a live preview needs a web server (for example FastAPI, Flask, Django, Next.js, or an HTML entry page).');
  }

  const previewUrl = sandbox.domain(3000);
  const current = await checkPreview(previewUrl);
  if (current === null) {
    const runtimeEnv = command === 'npm'
      ? {
          PORT: '3000',
          HOST: '0.0.0.0',
          ...(usesNext ? {} : { __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS: new URL(previewUrl).hostname }),
        }
      : undefined;
    await sandbox.runCommand({
      cmd: command,
      args,
      cwd: WORKSPACE_ROOT,
      ...(runtimeEnv ? { env: runtimeEnv } : {}),
      detached: true,
      timeoutMs: 15 * 60 * 1000,
    });
  }

  const status = await waitForPreview(previewUrl);
  if (status === null) throw new Error('Preview server did not become ready on port 3000. Run Debug Project to inspect the startup error.');
  return {
    url: previewUrl,
    framework,
    httpStatus: status,
    sandboxName: sandbox.name,
    note: 'This preview URL is public to anyone who has the link. Do not place secrets in previewed code.',
    runtime: {
      node: '24',
      python: '3.14',
      ...(pkg.dependencies?.three || pkg.devDependencies?.three ? { three: pkg.dependencies?.three || pkg.devDependencies?.three } : {}),
      dependencies: workspace.dependencies,
    },
  };
}

export async function runProjectCommand(
  userId: string,
  projectId: string,
  command: string,
  args: string[],
  cwd = '.',
) {
  if (!COMMAND_ALLOWLIST.has(command)) throw new Error('Command is not allowed in the NoxCode runtime.');
  if (!Array.isArray(args) || args.length > 30 || args.some((arg) => typeof arg !== 'string' || arg.length > 4000)) {
    throw new Error('Invalid command arguments.');
  }
  const relativeCwd = cwd === '.' ? '' : normalizeWorkspacePath(cwd);
  const workingDirectory = relativeCwd ? path.posix.join(WORKSPACE_ROOT, relativeCwd) : WORKSPACE_ROOT;

  const db = await getUserDb();
  const sandbox = await getProjectSandbox(userId, projectId);
  await syncWorkspace(sandbox, db, userId, projectId);
  const result = await execute(sandbox, command, args, workingDirectory, 15000);
  return { command, args, cwd: relativeCwd || '.', ...result };
}

export async function debugProject(userId: string, projectId: string) {
  const db = await getUserDb();
  const sandbox = await getProjectSandbox(userId, projectId);
  const workspace = await syncWorkspace(sandbox, db, userId, projectId);

  // Dependency installation is intentionally a separate phase. A cold install can
  // take most of the serverless request budget; don't start a full build in that turn.
  if (workspace.npmInstalled || workspace.pythonInstalled) {
    const installed = [
      workspace.npmInstalled ? 'Node.js packages' : '',
      workspace.pythonInstalled ? 'Python packages' : '',
    ].filter(Boolean).join(' and ');
    return {
      checks: [{
        name: 'Dependency installation',
        exitCode: 0,
        stdout: installed + ' installed and cached successfully.',
        stderr: '',
      }],
      dependencies: workspace.dependencies,
      passed: 1,
      failed: 0,
      success: true,
      needsDiagnostics: true,
      message: installed + ' are installed and cached. Run Debug again to execute build, type, and syntax checks.',
    };
  }

  const checks: Array<{ name: string; exitCode: number; stdout: string; stderr: string }> = [];
  const pkg = workspace.packageJson;
  const diagnosticsDeadline = Date.now() + 18000;
  const run = async (name: string, command: string, args: string[], timeout = 12000) => {
    const remaining = diagnosticsDeadline - Date.now();
    if (remaining < 1000) {
      checks.push({
        name,
        exitCode: 124,
        stdout: 'Skipped because the diagnostic time budget was reached. Run Debug again to continue.',
        stderr: '',
      });
      return;
    }
    try {
      const result = await execute(sandbox, command, args, WORKSPACE_ROOT, Math.min(timeout, remaining));
      checks.push({ name, ...result });
    } catch (error) {
      checks.push({
        name,
        exitCode: 124,
        stdout: '',
        stderr: error instanceof Error ? error.message : 'Diagnostic command timed out or failed to start.',
      });
    }
  };

  if (pkg.scripts?.build) await run('Production build', 'npm', ['run', 'build'], 11000);
  if (workspace.rows.some((row) => row.path === 'tsconfig.json')) await run('TypeScript check', 'npx', ['tsc', '--noEmit'], 9000);
  if (workspace.rows.some((row) => /\.py$/i.test(row.path))) {
    await run('Python syntax check', 'python3', ['-m', 'compileall', '-q', '.'], 7000);
  }
  const hasTests = workspace.rows.some((row) => /(^|\/)test[^/]*\.py$|(^|\/)tests\//i.test(row.path));
  if (hasTests && workspace.rows.some((row) => row.path === 'requirements.txt' && /pytest/i.test(row.content || ''))) {
    await run('Python tests', 'python3', ['-m', 'pytest', '-q'], 7000);
  }
  if (checks.length === 0) {
    const jsFiles = workspace.rows.filter((row) => /\.(?:js|mjs|cjs)$/i.test(row.path)).slice(0, 8);
    for (const file of jsFiles) {
      await run('Syntax: ' + file.path, 'node', ['--check', file.path], 7000);
      if (Date.now() >= diagnosticsDeadline) break;
    }
  }

  const passed = checks.filter((check) => check.exitCode === 0).length;
  return {
    checks,
    dependencies: workspace.dependencies,
    passed,
    failed: checks.length - passed,
    success: checks.length > 0 && passed === checks.length && Object.values(workspace.dependencies).every((value) => value === 'ready' || value === 'not-needed'),
    needsDiagnostics: false,
  };
}
