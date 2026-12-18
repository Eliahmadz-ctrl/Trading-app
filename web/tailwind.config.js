/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: "#080A12",
        surface: "#101422",
        surface2: "#151A2D",
        border: "#1E2637",
        accent: "#4F8CFF",
        accent2: "#00D084",
        danger: "#FF3B5B",
        muted: "#8A94B0",
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "monospace"],
      },
      boxShadow: {
        glow: "0 0 40px rgba(79,140,255,0.25)",
        glowGreen: "0 0 40px rgba(0,208,132,0.25)",
      },
    },
  },
  plugins: [],
}
