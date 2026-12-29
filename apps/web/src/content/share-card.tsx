import { EggoMark } from "@egghead/ui/eggo-mark";
import { cacheLife } from "next/cache";
import { ImageResponse } from "next/og";

import { CARD_SIZE } from "./share-picture";

const ink = "#192637";
const cream = "#fff9ea";
const gold = "#ffce49";

// Budget more room for wide letters and keep emoji and accents together.
function fit(text: string, limit: number) {
  let label = "";
  let width = 0;
  const words = text.trim().replace(/\s+/g, " ");
  const characters = new Intl.Segmenter("en", { granularity: "grapheme" });
  for (const { segment } of characters.segment(words)) {
    width += /[MW@]/u.test(segment) || segment.charCodeAt(0) > 255 ? 2 : 1;
    if (width > limit) return { label: label.trimEnd() + "…", width };
    label += segment;
  }
  return { label, width };
}

/** Only the visible titles and the kind of page reach the drawing. */
export async function drawCard(title: string, kind: string, parent?: string) {
  "use cache";
  cacheLife("hours");
  const { label, width } = fit(title, 105);
  const fontSize = width > 75 ? 52 : width > 42 ? 64 : 78;
  const image = new ImageResponse(
    <div
      style={{
        display: "flex",
        width: "100%",
        height: "100%",
        background: ink,
        color: cream,
        flexDirection: "column",
        padding: "56px 68px",
        position: "relative",
        overflow: "hidden",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
        <EggoMark size={58} />
        <span style={{ fontSize: 40, letterSpacing: -1.5, fontWeight: 700 }}>egghead</span>
      </div>
      <div
        style={{
          position: "absolute",
          display: "flex",
          top: -160,
          right: -88,
          width: 360,
          height: 360,
          borderRadius: 360,
          background: gold,
        }}
      />
      <div
        style={{
          position: "absolute",
          display: "flex",
          top: -201,
          right: -128,
          width: 440,
          height: 440,
          borderRadius: 440,
          border: "3px solid #46566b",
        }}
      />
      <div style={{ display: "flex", flexDirection: "column", justifyContent: "center", flex: 1 }}>
        <div
          style={{
            display: "flex",
            color: gold,
            fontSize: 24,
            letterSpacing: 4,
            fontWeight: 700,
            marginBottom: 19,
          }}
        >
          {kind.replaceAll("-", " ").toUpperCase()}
        </div>
        <div
          style={{
            fontSize,
            lineHeight: 1.1,
            fontWeight: 700,
            letterSpacing: -1.8,
            wordBreak: "break-word",
            maxWidth: 1000,
            overflow: "hidden",
          }}
        >
          {label}
        </div>
      </div>
      <div
        style={{
          display: "flex",
          borderTop: "2px solid #46566b",
          paddingTop: 22,
          fontSize: 26,
          color: "#d0dbea",
          alignItems: "center",
          gap: 18,
        }}
      >
        <div style={{ display: "flex", width: 42, height: 6, borderRadius: 3, background: gold }} />
        <span style={{ overflow: "hidden", maxWidth: 970 }}>
          {parent ? fit(parent, 59).label : "egghead.io"}
        </span>
      </div>
    </div>,
    CARD_SIZE,
  );
  // Finish the stream here so a font or renderer failure can still fall back to the logo.
  return image.arrayBuffer();
}
