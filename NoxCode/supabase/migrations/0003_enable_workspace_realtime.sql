-- Enable authenticated workspace file events for NoxCode's live editor.
-- Row Level Security continues to restrict visible events to the owning account.
ALTER TABLE public.project_files REPLICA IDENTITY FULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_publication_tables
    WHERE pubname = 'supabase_realtime'
      AND schemaname = 'public'
      AND tablename = 'project_files'
  ) THEN
    EXECUTE 'ALTER PUBLICATION supabase_realtime ADD TABLE public.project_files';
  END IF;
END
$$;
