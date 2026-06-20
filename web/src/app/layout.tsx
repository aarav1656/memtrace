import type { Metadata } from "next";
import { Space_Grotesk, Space_Mono } from "next/font/google";
import "./globals.css";
import Providers from "../components/Providers";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

const spaceMono = Space_Mono({
  subsets: ["latin"],
  weight: ["400", "700"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "MemTrace · Verifiable agent memory",
  description: "Hash-chained agent decision logs anchored on Sui, stored on Walrus. A tamper-evident memory timeline you can replay and verify.",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={`${spaceGrotesk.variable} ${spaceMono.variable}`}>
      <body className="bg-bg text-fg font-sans antialiased">
        <div className="aurora-bg" aria-hidden />
        <div className="grid-overlay" aria-hidden />
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
