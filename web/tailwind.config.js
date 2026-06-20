/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        // Deep navy memory-timeline surface (NOT flat black)
        bg: "#070b14",
        surface: "#0d1320",
        "surface-hi": "#131b2c",
        // High-contrast foreground for readability
        fg: "#eef2f8",
        "fg-soft": "#c5cedd",
        muted: "#8b98ad",
        "muted-hi": "#a9b6c9",
        // Emerald / teal identity
        accent: "#10b981",
        "accent-hi": "#34e3b0",
        "accent-deep": "#0c7a5e",
        teal: "#2dd4bf",
        "teal-hi": "#5eead4",
        success: "#10b981",
        danger: "#f4607a",
        warn: "#f5b042",
        "kind-decision": "#5b9bff",
        "kind-observation": "#a78bfa",
        "kind-action": "#34e3b0",
        "kind-error": "#f4607a",
        "kind-state": "#f5b042",
        "kind-handoff": "#c084fc",
      },
      fontFamily: {
        sans: ["var(--font-sans)", "system-ui", "sans-serif"],
        mono: ["var(--font-mono)", "ui-monospace", "monospace"],
      },
      boxShadow: {
        glass: "0 1px 0 0 rgba(255,255,255,0.04) inset, 0 16px 40px -24px rgba(0,0,0,0.8)",
        glow: "0 0 0 1px rgba(45,212,191,0.18), 0 12px 50px -12px rgba(16,185,129,0.35)",
      },
      keyframes: {
        "timeline-flow": {
          "0%": { backgroundPosition: "0% 0%" },
          "100%": { backgroundPosition: "0% -200%" },
        },
        "aurora-drift": {
          "0%, 100%": { transform: "translate3d(0,0,0) scale(1)" },
          "50%": { transform: "translate3d(2%,-2%,0) scale(1.08)" },
        },
        "border-spin": {
          to: { transform: "rotate(360deg)" },
        },
        "pulse-ring": {
          "0%": { transform: "scale(0.9)", opacity: "0.7" },
          "70%": { transform: "scale(2.4)", opacity: "0" },
          "100%": { transform: "scale(2.4)", opacity: "0" },
        },
      },
      animation: {
        "timeline-flow": "timeline-flow 4s linear infinite",
        "aurora-drift": "aurora-drift 18s ease-in-out infinite",
        "border-spin": "border-spin 6s linear infinite",
        "pulse-ring": "pulse-ring 2.4s cubic-bezier(0.4,0,0.6,1) infinite",
      },
    },
  },
  plugins: [],
};
