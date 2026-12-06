import { loadFont } from "@remotion/google-fonts/Geist";
import { loadFont as loadMono } from "@remotion/google-fonts/GeistMono";
import { Easing } from "remotion";

export const { fontFamily: SANS } = loadFont("normal", { weights: ["300", "400", "500", "600", "700"], subsets: ["latin"] });
export const { fontFamily: MONO } = loadMono("normal", { weights: ["400", "500"], subsets: ["latin"] });

// The website's tokens (frontend/src/app/globals.css).
export const C = {
  bg: "#060505",
  ink: "#f5f0ea",
  ink2: "#d8d0c8",
  muted: "rgba(245,240,234,0.58)",
  faint: "rgba(245,240,234,0.36)",
  line: "rgba(245,240,234,0.10)",
  line2: "rgba(245,240,234,0.16)",
  card: "rgba(18,14,12,0.82)",
  accent: "#ff7a2e",
  accent2: "#ff9c5c",
  lender: "#5fd3a5",
  buyer: "#e9c46a",
  worker: "#8fb0ea",
  red: "#ff6b5b",
};

export const FPS = 30;
export const W = 1920;
export const H = 1080;

export const EASE_OUT = Easing.bezier(0.16, 1, 0.3, 1);
export const EASE_IN_OUT = Easing.bezier(0.65, 0, 0.35, 1);
