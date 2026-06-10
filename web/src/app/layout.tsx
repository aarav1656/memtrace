import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "MemTrace Replay",
  description: "Verifiable memory timeline for AI agents, powered by Walrus and Sui",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body className="bg-bg text-fg font-sans antialiased">{children}</body>
    </html>
  );
}
