import { describe, expect, it } from "vitest";

import {
  formatSearchDuration,
  instructorInitials,
} from "../../src/app/q/[[...all]]/search-result-card";

describe("search result card formatting", () => {
  it("formats lesson durations compactly", () => {
    expect(formatSearchDuration(59)).toBe("59s");
    expect(formatSearchDuration(229)).toBe("3m 49s");
    expect(formatSearchDuration(120)).toBe("2m");
    expect(formatSearchDuration(3720)).toBe("1h 2m");
    expect(formatSearchDuration(3600)).toBe("1h");
  });

  it("derives initials from the first and last name", () => {
    expect(instructorInitials("Matías Hernández")).toBe("MH");
    expect(instructorInitials("Kent C. Dodds")).toBe("KD");
    expect(instructorInitials("Prince")).toBe("P");
  });
});
