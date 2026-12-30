import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'NoxCode — AI Coding Workspace',
  description: 'A lightweight web coding agent with multi-provider AI and a persistent project workspace.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
