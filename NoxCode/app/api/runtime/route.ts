import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';
import { debugProject, runProjectCommand, startProjectPreview } from '@/lib/sandbox-runtime';

export const runtime = 'nodejs';
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await request.json();
    const projectId = String(body.projectId || '');
    const action = String(body.action || '');
    if (!projectId) return NextResponse.json({ error: 'Project ID is required.' }, { status: 400 });

    const db = await getUserDb();
    const { data: project, error } = await db.from('projects')
      .select('id')
      .eq('id', projectId)
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) throw error;
    if (!project) return NextResponse.json({ error: 'Project not found.' }, { status: 404 });

    if (action === 'start') {
      return NextResponse.json(await startProjectPreview(user.id, projectId));
    }
    if (action === 'debug') {
      return NextResponse.json(await debugProject(user.id, projectId));
    }
    if (action === 'command') {
      const command = String(body.command || '');
      const args = Array.isArray(body.args) ? body.args.map(String) : [];
      const cwd = String(body.cwd || '.');
      return NextResponse.json(await runProjectCommand(user.id, projectId, command, args, cwd));
    }

    return NextResponse.json({ error: 'Unknown runtime action.' }, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : 'Runtime request failed.' },
      { status: 500 },
    );
  }
}
