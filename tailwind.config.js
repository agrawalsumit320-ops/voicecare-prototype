/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      colors: {
        HealNav AI: {
          ink: "#202d28",
          green: "#245c4b",
          mint: "#e8f2ed"
        }
      }
    }
  },
  plugins: []
};
