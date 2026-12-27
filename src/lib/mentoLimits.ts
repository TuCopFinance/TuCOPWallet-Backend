import { parseAbi } from "viem";
import { getCeloPublicClient } from "./celoClient";
import { createLogger } from "./logger";

const log = createLogger("lib:mentoLimits");

// The Broker keeps a net-flow limit per token of the COPm/USDm exchange. The
// Router quote does not look at it, so a swap over the limit is quoted fine
// and then reverts with "LG Exceeded".
const BROKER = "0x777A8255cA72412f0d706dc03C9D1987306B4CaD" as const;
const COPM_EXCHANGE_ID =
  0x1c9378bd0973ff313a599d3effc654ba759f8ccca655ab6d6ce5bd39a212943bn;
const GLOBAL_LIMIT_FLAG = 4;
const TOKEN_UNIT = 10n ** 18n;
const READ_TIMEOUT_MS = 3_000;

const BROKER_ABI = parseAbi([
  "function tradingLimitsConfig(bytes32) view returns (uint32 timestep0, uint32 timestep1, int48 limit0, int48 limit1, int48 limitGlobal, uint8 flags)",
  "function tradingLimitsState(bytes32) view returns (uint32 lastUpdated0, uint32 lastUpdated1, int48 netflow0, int48 netflow1, int48 netflowGlobal)",
]);

function limitId(token: string): `0x${string}` {
  return `0x${(COPM_EXCHANGE_ID ^ BigInt(token)).toString(16).padStart(64, "0")}`;
}

// Whole tokens, never zero, as the Broker counts them.
function units(amount: bigint): bigint {
  const whole = amount / TOKEN_UNIT;
  return whole === 0n ? 1n : whole;
}

async function read(tokenIn: string, tokenOut: string) {
  const config = {
    address: BROKER,
    abi: BROKER_ABI,
    functionName: "tradingLimitsConfig",
  } as const;
  const state = {
    address: BROKER,
    abi: BROKER_ABI,
    functionName: "tradingLimitsState",
  } as const;
  const idIn = [limitId(tokenIn)] as const;
  const idOut = [limitId(tokenOut)] as const;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      getCeloPublicClient().multicall({
        contracts: [
          { ...config, args: idIn },
          { ...state, args: idIn },
          { ...config, args: idOut },
          { ...state, args: idOut },
        ],
        allowFailure: false,
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Whether the COPm/USDm hop fits in what is left of the net-flow limit. True
// when the limit cannot be read: the chain still refuses the swap by itself.
export async function fitsMentoNetFlow(hop: {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  amountOut: bigint;
}): Promise<boolean> {
  try {
    const [configIn, stateIn, configOut, stateOut] = await read(
      hop.tokenIn,
      hop.tokenOut,
    );
    const limited = (config: typeof configIn) =>
      (config[5] & GLOBAL_LIMIT_FLAG) !== 0;
    if (
      limited(configIn) &&
      BigInt(stateIn[4]) + units(hop.amountIn) > BigInt(configIn[4])
    )
      return false;
    if (
      limited(configOut) &&
      BigInt(stateOut[4]) - units(hop.amountOut) < -BigInt(configOut[4])
    )
      return false;
    return true;
  } catch (err) {
    log.warn(
      "mento net-flow limit read failed:",
      err instanceof Error ? err.message.split("\n")[0] : err,
    );
    return true;
  }
}
