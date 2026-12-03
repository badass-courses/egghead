import { describe, expect, it, vi } from "vitest";
import { collectGrantReplay, type ReplayCollectionTestPorts } from "../grants/collect-replay";

const configuredWithoutKey = {
  GRANT_REPLAY_SHADOW_READER_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
  GRANT_REPLAY_CB_READER_URL: "mysql://reader:synthetic@aws.connect.psdb.cloud/egghead",
  GRANT_REPLAY_RAILS_READER_URL: "postgres://reader:synthetic@synthetic.invalid/egghead",
  GRANT_REPLAY_RAILS_CA: "/synthetic/readonly-ca.pem",
  GRANT_REPLAY_STRIPE_KEY: "synthetic",
  GRANT_REPLAY_OUTPUT_PATH: "/synthetic/no-output.json",
};
describe("configured replay collector", () => {
  it("refuses a missing suppression key before allocating readers, transport or output", async () => {
    const connect = vi.fn<ReplayCollectionTestPorts["connect"]>(async () => {
      throw new Error("Must not allocate");
    });
    const request = vi.fn<typeof fetch>(async () => {
      throw new Error("Must not request");
    });
    const readRails = vi.fn<ReplayCollectionTestPorts["readRails"]>(() => []);
    await expect(
      collectGrantReplay(configuredWithoutKey, {
        connect,
        request,
        readRails,
        pauseWaivers: {
          manifestSha256: "synthetic",
          hasSubscription: () => false,
          allows: () => false,
        },
        catalogue: { products: ["prod_synthetic"], prices: ["price_synthetic"] },
      }),
    ).rejects.toThrow("configuration missing");
    expect(connect).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
    expect(readRails).not.toHaveBeenCalled();
  });
  it("normal CLI configuration cannot substitute the transport ports for its required key", async () => {
    await expect(collectGrantReplay(configuredWithoutKey)).rejects.toThrow("configuration missing");
  });
});
