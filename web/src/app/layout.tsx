import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "MemTrace",
  description: "Verifiable memory replay for AI agents",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
