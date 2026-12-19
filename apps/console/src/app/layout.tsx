import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { Providers } from "./providers.tsx";

export const metadata: Metadata = {
  title: "ContinuityOS",
  description: "Business continuity platform",
};

// Every page gets a new content security policy nonce, so nothing is rendered ahead of time.
export const dynamic = "force-dynamic";

/** Server-rendered pages contain no user or tenant data; they load it from the same origin (ADR-0005). */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
