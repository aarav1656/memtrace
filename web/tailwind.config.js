/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: "#0a0a0f",
        surface: "#111118",
        "surface-hi": "#18181f",
        fg: "#ededed",
        muted: "#6b7280",
        accent: "#14b8a6",
        "accent-hi": "#2dd4bf",
        success: "#10b981",
        danger: "#ef4444",
        warn: "#f59e0b",
        "kind-decision": "#3b82f6",
        "kind-observation": "#8b5cf6",
        "kind-action": "#10b981",
        "kind-error": "#ef4444",
        "kind-state": "#f59e0b",
        "kind-handoff": "#a855f7",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
};
