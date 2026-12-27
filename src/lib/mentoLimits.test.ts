const mockMulticall: jest.Mock = jest.fn();
jest.mock("./celoClient", () => ({
  getCeloPublicClient: () => ({
    multicall: (args: unknown) => mockMulticall(args),
  }),
}));

import { fitsMentoNetFlow } from "./mentoLimits";

const USDM = "0x765de816845861e75a25fca122bb6898b8b1282a";
const COPM = "0x8a567e2ae79ca692bd748ab832081c45de4041ea";
const E18 = 10n ** 18n;

const config = (limitGlobal: number, flags = 4) => [
  0,
  0,
  0,
  0,
  limitGlobal,
  flags,
];
const state = (netflowGlobal: number) => [0, 0, 0, 0, netflowGlobal];

// Live values read on 2026-12-27.
const COPM_SIDE = [config(91_177_148), state(9_022_086)];
const USDM_SIDE = [config(28_457), state(-2_643)];

const sellCopm = (amountIn: bigint, amountOut: bigint) =>
  fitsMentoNetFlow({ tokenIn: COPM, tokenOut: USDM, amountIn, amountOut });
const buyCopm = (amountIn: bigint, amountOut: bigint) =>
  fitsMentoNetFlow({ tokenIn: USDM, tokenOut: COPM, amountIn, amountOut });

describe("fitsMentoNetFlow", () => {
  beforeEach(() => mockMulticall.mockReset());

  it("reads the limit of each token by its own id", async () => {
    mockMulticall.mockResolvedValue([...COPM_SIDE, ...USDM_SIDE]);
    await sellCopm(E18, E18);
    const ids = mockMulticall.mock.calls[0][0].contracts.map(
      (c: { args: string[] }) => c.args[0],
    );
    const copmId =
      "0x1c9378bd0973ff313a599d3e75902a9092032a5e1b2121d55eeda17c7c52d5d1";
    const usdmId =
      "0x1c9378bd0973ff313a599d3e899bbcacf1c7ed2bfc7057cc4e5ed5a11aa3bc11";
    expect(ids).toEqual([copmId, copmId, usdmId, usdmId]);
  });

  it("selling COPm stops at the COPm inflow limit", async () => {
    mockMulticall.mockResolvedValue([...COPM_SIDE, ...USDM_SIDE]);
    expect(await sellCopm(82_155_062n * E18, 1_000n * E18)).toBe(true);
    expect(await sellCopm(82_155_063n * E18, 1_000n * E18)).toBe(false);
  });

  it("selling COPm stops at the USDm outflow limit", async () => {
    mockMulticall.mockResolvedValue([...COPM_SIDE, ...USDM_SIDE]);
    expect(await sellCopm(1_000n * E18, 25_814n * E18)).toBe(true);
    expect(await sellCopm(1_000n * E18, 25_815n * E18)).toBe(false);
  });

  it("buying COPm has the room the past sells freed", async () => {
    mockMulticall.mockResolvedValue([...USDM_SIDE, ...COPM_SIDE]);
    expect(await buyCopm(31_100n * E18, 100_199_234n * E18)).toBe(true);
    expect(await buyCopm(31_101n * E18, 1_000n * E18)).toBe(false);
    expect(await buyCopm(1_000n * E18, 100_199_235n * E18)).toBe(false);
  });

  it("counts less than one token as one", async () => {
    mockMulticall.mockResolvedValue([
      config(100),
      state(100),
      config(100),
      state(0),
    ]);
    expect(await sellCopm(1n, 1n)).toBe(false);
  });

  it("ignores a limit that is switched off", async () => {
    mockMulticall.mockResolvedValue([
      config(0, 0),
      state(0),
      config(0, 0),
      state(0),
    ]);
    expect(await sellCopm(10n ** 30n, 10n ** 30n)).toBe(true);
  });

  it("lets the quote through when the limit cannot be read", async () => {
    mockMulticall.mockRejectedValue(new Error("rpc down"));
    expect(await sellCopm(10n ** 30n, 10n ** 30n)).toBe(true);
  });
});
