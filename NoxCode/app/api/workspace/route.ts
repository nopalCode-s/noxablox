import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const db = await getUserDb();
    const projectId = request.nextUrl.searchParams.get('projectId');

    if (!projectId) {
      const { data, error } = await db.from('projects').select('id,name,updated_at').eq('user_id', user.id).order('updated_at', { ascending: false });
      if (error) throw error;
      return NextResponse.json({ projects: data || [] });
    }

    const { data: project, error: projectError } = await db.from('projects').select('id,name').eq('id', projectId).eq('user_id', user.id).maybeSingle();
    if (projectError) throw projectError;
    if (!project) return NextResponse.json({ error: 'Project not found.' }, { status: 404 });
    const { data: files, error } = await db.from('project_files').select('id,path,kind,content,updated_at').eq('project_id', projectId).eq('user_id', user.id).order('path');
    if (error) throw error;
    return NextResponse.json({ project, files: files || [] });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Workspace request failed.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    const name = String(body.name || '').trim().slice(0, 64);
    if (!name) return NextResponse.json({ error: 'Project name is required.' }, { status: 400 });
    const db = await getUserDb();
    const { data: project, error } = await db.from('projects').insert({ user_id: user.id, name }).select('id,name').single();
    if (error) throw error;
    const { error: readmeError } = await db.from('project_files').insert({
      user_id: user.id,
      project_id: project.id,
      path: 'README.md',
      kind: 'file',
      content: '# ' + name + '\n\nYour AI coding workspace is ready. Ask the agent to create the project structure.',
    });
    if (readmeError) {
      await db.from('projects').delete().eq('id', project.id).eq('user_id', user.id);
      throw readmeError;
    }
    return NextResponse.json({ project });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not create project.' }, { status: 500 });
  }
}
