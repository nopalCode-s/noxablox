import PreviewClient from './preview-client';

export default async function PreviewPage({
  searchParams,
}: {
  searchParams: Promise<{ projectId?: string }>;
}) {
  const params = await searchParams;
  return <PreviewClient projectId={String(params.projectId || '')} />;
}
