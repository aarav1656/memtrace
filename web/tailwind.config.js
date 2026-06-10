/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: "#0a0a14",
        surface: "#111120",
        "surface-hi": "#18182a",
        fg: "#ededed",
        muted: "#6b7280",
        accent: "#6366f1",
        "accent-hi": "#818cf8",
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
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "monospace"],
      },
    },
  },
  plugins: [],
};

