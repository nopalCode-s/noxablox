import { NextRequest, NextResponse } from 'next/server';
import { requireUser } from '@/lib/auth';
import { getUserDb } from '@/lib/supabase/admin';
import { encryptSecret } from '@/lib/crypto';

export const runtime = 'nodejs';

const PROVIDER_HOSTS: Record<string, string> = {
  openrouter: 'openrouter.ai',
  openai: 'api.openai.com',
  deepseek: 'api.deepseek.com',
  groq: 'api.groq.com',
  together: 'api.together.xyz',
  fireworks: 'api.fireworks.ai',
  siliconflow: 'api.siliconflow.cn',
  mistral: 'api.mistral.ai',
  gateway: 'ai-gateway.vercel.sh',
};

export async function GET() {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const db = await getUserDb();
    const { data, error } = await db.from('ai_providers').select('id,label,provider_key,base_url,model_id,is_default,created_at').eq('user_id', user.id).order('created_at');
    if (error) throw error;
    return NextResponse.json({ providers: data || [] });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not load providers.' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    const providerKey = String(body.providerKey || '').toLowerCase();
    const label = String(body.label || '').trim().slice(0, 48);
    const modelId = String(body.modelId || '').trim().slice(0, 160);
    const apiKey = String(body.apiKey || '').trim();
    const expectedHost = PROVIDER_HOSTS[providerKey];
    if (!expectedHost || !label || !modelId || apiKey.length < 8) return NextResponse.json({ error: 'Choose a supported provider and enter its model ID and API key.' }, { status: 400 });
    const baseUrl = 'https://' + expectedHost + (providerKey === 'openrouter' ? '/api/v1' : providerKey === 'gateway' ? '/v1' : providerKey === 'groq' ? '/openai/v1' : '/v1');
    const db = await getUserDb();
    const { error } = await db.from('ai_providers').insert({
      user_id: user.id, label, provider_key: providerKey, base_url: baseUrl, model_id: modelId,
      api_key_encrypted: encryptSecret(apiKey), is_default: false,
    });
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not save provider.' }, { status: 500 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await requireUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const id = request.nextUrl.searchParams.get('id');
    if (!id) return NextResponse.json({ error: 'Provider ID is required.' }, { status: 400 });
    const db = await getUserDb();
    const { error } = await db.from('ai_providers').delete().eq('id', id).eq('user_id', user.id);
    if (error) throw error;
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : 'Could not delete provider.' }, { status: 500 });
  }
}
