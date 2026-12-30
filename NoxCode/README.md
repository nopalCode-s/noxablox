# NoxCode

NoxCode is a lightweight browser-based coding-agent workspace. It is deployed as a separate Next.js app from the NoxBlox repository by setting the Vercel Root Directory to `NoxCode`.

## Included in v0.1

- Supabase Auth email/password sign-in and sign-up.
- Multiple private workspaces and a tree of files/folders stored in Supabase Postgres.
- Browser editor with save and delete actions.
- OpenAI-compatible model connections through OpenRouter, Vercel AI Gateway, OpenAI, DeepSeek, Groq, Together, Fireworks, SiliconFlow, and Mistral.
- Server-side provider-key encryption using AES-256-GCM.
- A multi-step agent loop with tools to list, read, create, edit, rename/move, and delete workspace files.
- Streaming model text and visible tool activity in the chat panel.
- Row Level Security policies and ownership checks on server routes.

The first version stores project file contents in Supabase, not on the Vercel application server's filesystem. This keeps the app stateless and light across serverless instances. It does not yet provide a persistent terminal, package installation, preview runtime, or Git operations inside each workspace. Those require an isolated project runtime such as Vercel Sandbox and a separate execution budget.

## Supabase setup

1. Create a Supabase project in the Singapore region if possible, or use an existing active project dedicated to NoxCode.
2. Open the SQL Editor and run `supabase/migrations/0001_noxcode_schema.sql`.
3. Copy the project URL, publishable/anon key, and server-only service role key.
4. Enable email/password authentication in Supabase Auth. Email confirmation can remain enabled.

## Environment variables

Set these in Vercel for Production, Preview, and Development:

- `NEXT_PUBLIC_SUPABASE_URL`: Supabase project URL.
- `NEXT_PUBLIC_SUPABASE_ANON_KEY`: Supabase anon key, or use `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` for the new key format.
- `SUPABASE_SERVICE_ROLE_KEY`: server-only Supabase service role key. Never use a `NEXT_PUBLIC_` prefix for this key.
- `APP_ENCRYPTION_KEY`: exactly 64 hexadecimal characters (32 random bytes). Generate with `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` and save it in Vercel as an encrypted environment variable. Do not put it in Git.

## Add a model

Open Model settings, choose a provider, enter its API key and exact model ID from that provider's current model list, then save it. API keys are encrypted before storage and are never returned to the browser. A provider may be added more than once to keep separate model presets.

For Anthropic or Google models, use a gateway such as OpenRouter or Vercel AI Gateway and enter the gateway's model ID. The first version intentionally accepts a fixed list of HTTPS hosts to avoid turning custom endpoints into a server-side request forgery (SSRF) path.

## Deploy on Vercel

Connect the GitHub repository `nopalCode-s/noxablox` and set Root Directory to `NoxCode`. Framework preset: Next.js. Install command: `npm install`. Build command: `npm run build`.

After adding the environment variables and applying the SQL migration, redeploy the project.
