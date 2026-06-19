"use client";

/**
 * Providers.tsx
 * Client-side dapp-kit stack for the connect-wallet judge loop.
 *
 * Wraps the app in QueryClientProvider + SuiClientProvider (testnet) + WalletProvider
 * so any client component can call useCurrentAccount / useSignAndExecuteTransaction.
 *
 * The read-only replay pages (ReplayPage, AgentsPage) do not need these providers,
 * but mounting them at the root layout is harmless and keeps a single wallet context
 * across "all agents" -> "create" navigation.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SuiClientProvider, WalletProvider, createNetworkConfig } from "@mysten/dapp-kit";
import "@mysten/dapp-kit/dist/index.css";

// sui v2 dropped getFullnodeUrl; SuiJsonRpcClientOptions takes { url, network }.
const { networkConfig } = createNetworkConfig({
  testnet: { url: "https://fullnode.testnet.sui.io:443", network: "testnet" },
});

// One client for the whole app. Wallet reconnect is automatic so the judge stays
// connected across route changes.
const queryClient = new QueryClient();

export default function Providers({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SuiClientProvider networks={networkConfig} defaultNetwork="testnet">
        <WalletProvider autoConnect>{children}</WalletProvider>
      </SuiClientProvider>
    </QueryClientProvider>
  );
}
