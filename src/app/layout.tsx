import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ShopMate Agent · Claude tool calling + RAG",
  description: "AI customer-support agent demo: Claude tool calling, RAG over store policies, guardrails and an agent trace.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
