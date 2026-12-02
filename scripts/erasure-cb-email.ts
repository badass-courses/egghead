// Shared extraction for discovery, mapped-column rewrites and final readback.
export function extractEmails(value: string): string[] {
  const decoded = value
    .replace(/%40/gi, "@")
    .replace(/%2b/gi, "+")
    .replace(/&#(?:0*64|x0*40);|&commat;/gi, "@");
  const edge = /^[\s[\]{}()<>“”‘’"'*|`.,!?;:]+|[\s[\]{}()<>“”‘’"'*|`.,!?;:]+$/gu;
  return [
    ...new Set(
      [decoded, ...(decoded.match(/[^\s<>"'(),;:/?=&]+@[^\s<>"'(),;:/?=&]+/g) ?? [])]
        .map((email) => email.replace(edge, ""))
        .filter((email) => email.includes("@")),
    ),
  ];
}
