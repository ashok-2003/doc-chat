import type { Metadata, Viewport } from "next";
import { EB_Garamond, Figtree, IBM_Plex_Mono } from "next/font/google";
import type { ReactNode } from "react";
import { APP_NAME } from "@doc-chat/shared";
import { Providers } from "./providers";
import "./globals.css";

const garamond = EB_Garamond({ subsets: ["latin"], variable: "--font-garamond", weight: ["400", "500"] });
const figtree = Figtree({ subsets: ["latin"], variable: "--font-figtree" });
const plexMono = IBM_Plex_Mono({ subsets: ["latin"], variable: "--font-plex-mono", weight: ["400", "500"] });

export const metadata: Metadata = {
  title: APP_NAME,
  description: "Ask questions about your documents and see the exact sentence every answer came from.",
};

export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#fffdf9" };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={`${garamond.variable} ${figtree.variable} ${plexMono.variable}`}>
      <body>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
