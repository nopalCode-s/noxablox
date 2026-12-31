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
      if (from === to || to.startsWith(from + '/')) {
        return NextResponse.json({ error: 'A path cannot be moved inside itself.' }, { status: 400 });
      }

      const { data: workspaceRows, error: rowsError } = await db
        .from('project_files')
        .select('id,path,kind,content')
        .eq('project_id', projectId)
        .eq('user_id', user.id);
      if (rowsError) throw rowsError;

      const allRows = workspaceRows || [];
      const matches = allRows.filter((entry) => entry.path === from || entry.path.startsWith(from + '/'));
      if (!matches.length) return NextResponse.json({ error: 'Source path not found.' }, { status: 404 });

      const sourcePaths = new Set(matches.map((entry) => entry.path));
      const destinations = matches.map((entry) => ({
        ...entry,
        nextPath: to + entry.path.slice(from.length),
      }));
      const destinationCollision = destinations.find((entry) =>
        !sourcePaths.has(entry.nextPath) && allRows.some((row) => row.path === entry.nextPath),
      );
      if (destinationCollision) {
        return NextResponse.json({ error: 'Destination already exists: ' + destinationCollision.nextPath }, { status: 409 });
      }

      const now = new Date().toISOString();
      const movedRows = destinations.map((entry) => ({
        user_id: user.id,
        project_id: projectId,
        path: entry.nextPath,
        kind: entry.kind,
        content: entry.content,
        updated_at: now,
      }));
      const { error: writeError } = await db.from('project_files').upsert(movedRows, { onConflict: 'project_id,path' });
      if (writeError) throw writeError;

      const sourceIds = matches.map((entry) => entry.id);
      const { error: deleteError } = await db
        .from('project_files')
        .delete()
        .eq('project_id', projectId)
        .eq('user_id', user.id)
        .in('id', sourceIds);
      if (deleteError) {
        // Keep the destination intact so the caller can recover instead of losing source data.
        throw new Error('Files were copied to the destination, but the old paths could not be removed: ' + deleteError.message);
      }
      return NextResponse.json({ ok: true, from, to, moved: matches.length });
    }

    return NextResponse.json({ error: 'Unknown file action.' }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'File operation failed.' }, { status: 500 });
  }
}
