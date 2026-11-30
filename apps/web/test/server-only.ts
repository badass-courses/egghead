// Vitest runs server modules without Next's react-server resolver condition.
// Next itself must keep the real server-only marker so client imports fail.
export const serverOnlyTestMarker = true;
