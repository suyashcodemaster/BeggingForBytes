import type { Metadata } from 'next';
import Link from 'next/link';
import { IBM_Plex_Mono, IBM_Plex_Sans } from 'next/font/google';
import './globals.css';
import { NavBar } from '@/components/NavBar';

const ibmPlexSans = IBM_Plex_Sans({
  subsets: ['latin'],
  weight: ['400', '500', '600', '700'],
  variable: '--font-ibm-plex-sans',
  display: 'swap',
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ['latin'],
  weight: ['400', '500', '600'],
  variable: '--font-ibm-plex-mono',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'BeggingForBytes (BFB) — Temporary Resumable File Sharing',
  description:
    'Send files up to 500 MiB with resumable multipart uploads, SHA-256 verification, short-lived sharing codes, and sender-controlled revocation.',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${ibmPlexSans.variable} ${ibmPlexMono.variable}`}>
      <body className="min-h-screen flex flex-col bg-canvas text-ink-primary font-sans">
        <NavBar />
        <main id="main" tabIndex={-1} className="flex-1">
          {children}
        </main>
        <footer className="border-t border-border-muted py-6 px-4 sm:px-6">
          <div className="max-w-4xl mx-auto flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-ink-secondary font-mono tabular-nums">
            <span>BeggingForBytes · Temporary file sharing</span>
            <div className="flex items-center gap-4">
              <Link
                href="/privacy"
                className="inline-flex items-center min-h-11 hover:text-ink-primary underline-offset-2 hover:underline"
              >
                Privacy
              </Link>
              <Link
                href="/terms"
                className="inline-flex items-center min-h-11 hover:text-ink-primary underline-offset-2 hover:underline"
              >
                Terms
              </Link>
            </div>
          </div>
        </footer>
      </body>
    </html>
  );
}
