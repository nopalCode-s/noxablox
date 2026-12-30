import { createSupabaseServerClient } from '@/lib/supabase/server';

// Use the signed-in user's JWT and Row Level Security instead of a service-role key.
// This keeps the Vercel project from holding a database superuser credential.
export async function getUserDb() {
  return await createSupabaseServerClient();
}
