/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  output: "export",
  // Transpile the local workspace SDK so Next.js can process its ESM source
  transpilePackages: ["@memtrace/core"],
  // Suppress build warnings about server-only Node APIs from @mysten/sui in client components
  // We use the SDK's chain.ts hash functions only (browser-compatible via @noble/hashes)
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = {
        ...config.resolve.fallback,
        fs: false,
        path: false,
        os: false,
        net: false,
        tls: false,
        crypto: false,
      };
    }
    return config;
  },
};

export default nextConfig;
