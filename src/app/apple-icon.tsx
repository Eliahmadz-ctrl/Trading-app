import { ImageResponse } from "next/og";

// iOS home-screen icon. Next generates `apple-icon.png` from this at build time,
// which is the format Safari actually honours — an SVG apple-icon is ignored.
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "#0a0f0d",
        }}
      >
        <svg width="180" height="180" viewBox="0 0 180 180" fill="none">
          <path
            d="M24 112h24l16-44 22 68 18-50 13 26h39"
            stroke="#c9f75c"
            strokeWidth="13"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    ),
    size,
  );
}
