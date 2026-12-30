import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';
import { assertTextSize, normalizeWorkspacePath } from '@/lib/paths';

export const runtime = 'nodejs';

async function ownedProject(db: Awaited<ReturnType<typeof getUserDb>>, projectId: string, userId: string) {
  const { data, error } = await db.from('projects').select('id').eq('id', projectId).eq('user_id', userId).maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    const projectId = String(body.projectId || '');
    if (!projectId) return NextResponse.json({ error: 'Project ID is required.' }, { status: 400 });
    const db = await getUserDb();
    if (!(await ownedProject(db, projectId, user.id))) return NextResponse.json({ error: 'Project not found.' }, { status: 404 });

    if (body.action === 'save_file') {
      const path = normalizeWorkspacePath(body.path);
      const content = String(body.content ?? '');
      assertTextSize(content);
      const { data, error } = await db.from('project_files').upsert({
        user_id: user.id, project_id: projectId, path, content, kind: 'file', updated_at: new Date().toISOString(),
      }, { onConflict: 'project_id,path' }).select('id,path,kind,content,updated_at').single();
      if (error) throw error;
      return NextResponse.json({ file: data });
    }

    if (body.action === 'create_folder') {
      const path = normalizeWorkspacePath(body.path);
      const { data, error } = await db.from('project_files').upsert({
        user_id: user.id, project_id: projectId, path, content: '', kind: 'directory', updated_at: new Date().toISOString(),
      }, { onConflict: 'project_id,path' }).select('id,path,kind,content,updated_at').single();
      if (error) throw error;
      return NextResponse.json({ file: data });
    }

    if (body.action === 'delete_path') {
      const path = normalizeWorkspacePath(body.path);
      const { error } = await db.from('project_files').delete().eq('project_id', projectId).eq('user_id', user.id).or('path.eq.' + path + ',path.like.' + path + '/%');
      if (error) throw error;
      return NextResponse.json({ ok: true });
    }

    if (body.action === 'move_path') {
      const from = normalizeWorkspacePath(body.from);
      const to = normalizeWorkspacePath(body.to);
      if (from === to || to.startsWith(from + '/')) throw new Error('A path cannot be moved inside itself.');
      const { data: source, error: sourceError } = await db.from('project_files').select('kind,content').eq('project_id', projectId).eq('user_id', user.id).eq('path', from).maybeSingle();
      if (sourceError) throw sourceError;
      if (!source) return NextResponse.json({ error: 'Source path not found.' }, { status: 404 });
      const { error: writeError } = await db.from('project_files').insert({ user_id: user.id, project_id: projectId, path: to, kind: source.kind, content: source.content });
      if (writeError) throw writeError;
      const { error: deleteError } = await db.from('project_files').delete().eq('project_id', projectId).eq('user_id', user.id).eq('path', from);
      if (deleteError) throw deleteError;
      return NextResponse.json({ ok: true });
    }

    return NextResponse.json({ error: 'Unknown file action.' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'File operation failed.' }, { status: 500 });
  }
}
