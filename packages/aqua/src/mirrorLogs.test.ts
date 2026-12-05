import { describe, expect, it, vi } from "vitest";
import { getAddress, type Address, type Hex, type Log } from "viem";
import { createAquaLogCache, fromMirrorLog, mirrorContractLogs, type MirrorLog } from "./discover.js";

const AQUA = getAddress("0x00000000000000000000000000000000000000aa");
const SHIPPED = "0xdc3622e06fb145651f567d421c9ef261d71d43e3778b761907bc0d70d42e52b0" as Hex;
const DOCKED = "0xd173a1d140c154eb1ce9298d251d5eb8c4089cc2d16e70f1067bdc810c6fe004" as Hex;
const PUSHED = "0x3f18354abbd5306dd1665c2c90f614a4559e39dd620d04fbe5458e613b6588f3" as Hex;

function mlog(block: number, timestamp: string, topic0: Hex = SHIPPED, index = 0): MirrorLog {
  return {
    address: AQUA.toLowerCase(),
    data: "0x1234",
    topics: [topic0, `0x${"00".repeat(31)}01`],
    block_number: block,
    block_hash: `0x${"ab".repeat(48)}`,
    timestamp,
    transaction_hash: `0x${block.toString(16).padStart(64, "0")}`,
    transaction_index: 1,
    index,
  };
}

type Page = { logs: MirrorLog[]; links: { next: string | null } };

/** A mirror whose answers are keyed by the requested path; records every request. */
function fakeMirror(pages: Record<string, Page>) {
  const requests: string[] = [];
  const get = vi.fn(async <T>(path: string): Promise<T> => {
    requests.push(path);
    const page = pages[path];
    if (!page) throw new Error(`mirror node 404 for ${path}`);
    return page as T;
  });
  return { get, requests };
}

const FIRST = `/contracts/${AQUA}/results/logs?order=asc&limit=100`;
const after = (ts: string) => `${FIRST}&timestamp=gt:${ts}`;

/** A relay client that fails the test if it is used. */
const noRelay = {
  getBlockNumber: async () => {
    throw new Error("relay head read");
  },
  getLogs: async () => {
    throw new Error("relay log scan");
  },
};

describe("fromMirrorLog", () => {
  it("maps a mirror log to the viem log shape discovery reads", () => {
    const log = fromMirrorLog(mlog(42_770_105, "1794032387.108229104", SHIPPED, 6));
    expect(log).toMatchObject({
      address: AQUA,
      data: "0x1234",
      topics: [SHIPPED, `0x${"00".repeat(31)}01`],
      blockNumber: 42_770_105n,
      blockHash: `0x${"ab".repeat(32)}`,
      transactionHash: `0x${(42_770_105).toString(16).padStart(64, "0")}`,
      transactionIndex: 1,
      logIndex: 6,
      removed: false,
    });
  });

  it("reads a missing data field as empty bytes", () => {
    expect(fromMirrorLog({ ...mlog(1, "1.0"), data: null }).data).toBe("0x");
  });
});

describe("mirrorContractLogs", () => {
  it("pages through any contract's logs in chain order, keeps those `keep` accepts and returns the last timestamp read", async () => {
    const next = "/api/v1/contracts/x/results/logs?order=asc&limit=100&timestamp=gte:2.0&index=gt:0";
    const mirror = fakeMirror({
      [FIRST]: { logs: [mlog(10, "1.0", PUSHED), mlog(11, "2.0")], links: { next } },
      [next]: { logs: [mlog(12, "3.0", PUSHED)], links: { next: null } },
    });
    const out = await mirrorContractLogs(mirror.get, AQUA, { keep: (l) => l.topics[0] === PUSHED });
    expect(mirror.requests).toEqual([FIRST, next]);
    expect(out.logs.map((l) => l.blockNumber)).toEqual([10n, 12n]);
    expect(out.cursor).toBe("3.0");
  });

  it("asks only for logs after `after` and keeps every log without `keep`", async () => {
    const mirror = fakeMirror({ [after("2.5")]: { logs: [mlog(20, "4.0", DOCKED), mlog(21, "5.0", PUSHED)], links: { next: null } } });
    const out = await mirrorContractLogs(mirror.get, AQUA, { after: "2.5" });
    expect(mirror.requests).toEqual([after("2.5")]);
    expect(out.logs.map((l) => l.topics[0])).toEqual([DOCKED, PUSHED]);
    expect(out.cursor).toBe("5.0");
  });
});

describe("createAquaLogCache with a mirror source", () => {
  it("pages through links.next, keeps chain order and drops logs other than Shipped and Docked", async () => {
    const next = "/api/v1/contracts/x/results/logs?order=asc&limit=100&timestamp=gte:2.0&index=gt:0";
    const mirror = fakeMirror({
      [FIRST]: { logs: [mlog(10, "1.0"), mlog(11, "2.0", PUSHED)], links: { next } },
      [next]: { logs: [mlog(12, "3.0", DOCKED)], links: { next: null } },
    });
    const cache = createAquaLogCache({ mirror: mirror.get });
    const logs = await cache.logs(noRelay as never, AQUA, 0n);
    expect(mirror.requests).toEqual([FIRST, next]);
    expect(logs.map((l) => l.blockNumber)).toEqual([10n, 12n]);
    expect(logs.map((l) => l.topics[0])).toEqual([SHIPPED, DOCKED]);
  });

  it("asks only for logs after the last timestamp seen on the next call and returns old and new together", async () => {
    const mirror = fakeMirror({
      [FIRST]: { logs: [mlog(10, "1.0"), mlog(11, "2.5", PUSHED)], links: { next: null } },
      [after("2.5")]: { logs: [mlog(20, "4.0", DOCKED)], links: { next: null } },
      [after("4.0")]: { logs: [], links: { next: null } },
    });
    const cache = createAquaLogCache({ mirror: mirror.get });
    await cache.logs(noRelay as never, AQUA, 0n);
    const logs = await cache.logs(noRelay as never, AQUA, 0n);
    expect(mirror.requests).toEqual([FIRST, after("2.5")]);
    expect(logs.map((l) => l.blockNumber)).toEqual([10n, 20n]);
    expect(await cache.logs(noRelay as never, AQUA, 0n)).toHaveLength(2);
    expect(mirror.requests.at(-1)).toBe(after("4.0"));
  });

  it("returns only logs at or after the start block (and up to an explicit end block)", async () => {
    const mirror = fakeMirror({ [FIRST]: { logs: [mlog(10, "1.0"), mlog(20, "2.0"), mlog(30, "3.0")], links: { next: null } } });
    const cache = createAquaLogCache({ mirror: mirror.get });
    expect((await cache.logs(noRelay as never, AQUA, 15n)).map((l) => l.blockNumber)).toEqual([20n, 30n]);
    expect((await cache.logs(noRelay as never, AQUA, 15n, 25n)).map((l) => l.blockNumber)).toEqual([20n]);
  });

  it("shares one mirror read between concurrent callers and never duplicates logs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const requests: string[] = [];
    const get = async <T>(path: string): Promise<T> => {
      requests.push(path);
      await gate;
      return { logs: [mlog(10, "1.0")], links: { next: null } } as T;
    };
    const cache = createAquaLogCache({ mirror: get });
    const calls = [cache.logs(noRelay as never, AQUA, 0n), cache.logs(noRelay as never, AQUA, 0n), cache.logs(noRelay as never, AQUA, 0n)];
    release();
    const results = await Promise.all(calls);
    expect(requests).toEqual([FIRST]);
    for (const r of results) expect(r).toHaveLength(1);
  });

  it("keeps nothing from a read that failed part-way, so the next read starts from the same cursor", async () => {
    const next = "/api/v1/next";
    const mirror = fakeMirror({ [FIRST]: { logs: [mlog(10, "1.0")], links: { next } } });
    const relay = { getBlockNumber: async () => 10n, getLogs: async () => [] as Log[] };
    const cache = createAquaLogCache({ mirror: mirror.get, warn: () => {} });
    await cache.logs(relay as never, AQUA, 0n);
    mirror.requests.length = 0;
    await cache.logs(relay as never, AQUA, 0n).catch(() => {});
    expect(mirror.requests[0]).toBe(FIRST);
  });

  it("falls back to a relay scan of the blocks after the last mirror log, with a warning, and resumes the mirror after", async () => {
    let fail = false;
    const pages: Record<string, Page> = {
      [FIRST]: { logs: [mlog(100, "1.0")], links: { next: null } },
      [after("1.0")]: { logs: [mlog(2_500, "9.0", DOCKED)], links: { next: null } },
    };
    const get = async <T>(path: string): Promise<T> => {
      if (fail) throw new Error("mirror node 503");
      return pages[path] as T;
    };
    const ranges: [bigint, bigint][] = [];
    const relay = {
      getBlockNumber: async () => 2_600n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => {
        ranges.push([fromBlock, toBlock]);
        return fromBlock === 101n ? [{ blockNumber: 101n, topics: [SHIPPED], data: "0x" } as unknown as Log] : [];
      },
    };
    const warn = vi.fn();
    const cache = createAquaLogCache({ mirror: get, warn });
    await cache.logs(relay as never, AQUA, 0n);

    fail = true;
    const fallback = await cache.logs(relay as never, AQUA, 0n);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]![0])).toMatch(/mirror node 503/);
    expect(ranges).toEqual([[101n, 1_100n], [1_101n, 2_100n], [2_101n, 2_600n]]);
    expect(fallback.map((l) => l.blockNumber)).toEqual([100n, 101n]);

    fail = false;
    ranges.length = 0;
    const resumed = await cache.logs(relay as never, AQUA, 0n);
    expect(ranges).toEqual([]);
    expect(resumed.map((l) => l.blockNumber)).toEqual([100n, 2_500n]);
  });

  it("falls back to a relay scan from the start block when the mirror fails on the first read", async () => {
    const get = async <T>(): Promise<T> => {
      throw new Error("mirror node 500");
    };
    const ranges: [bigint, bigint][] = [];
    const relay = {
      getBlockNumber: async () => 1_500n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([fromBlock, toBlock]), [] as Log[]),
    };
    const warn = vi.fn();
    const cache = createAquaLogCache({ mirror: get, warn });
    await cache.logs(relay as never, AQUA, 700n);
    expect(warn).toHaveBeenCalledOnce();
    expect(ranges).toEqual([[700n, 1_500n]]);
  });
});

describe("createAquaLogCache relay scan in-flight sharing", () => {
  it("shares one relay scan between concurrent callers and never duplicates logs", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ranges: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 500n,
      async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
        ranges.push([fromBlock, toBlock]);
        await gate;
        return [{ blockNumber: fromBlock } as unknown as Log];
      },
    };
    const cache = createAquaLogCache();
    const calls = [cache.logs(client as never, AQUA, 100n, 500n), cache.logs(client as never, AQUA, 100n, 500n)];
    release();
    const results = await Promise.all(calls);
    expect(ranges).toEqual([[100n, 500n]]);
    for (const r of results) expect(r).toHaveLength(1);
  });

  it("reads the relay head itself when no end block is given", async () => {
    const ranges: [bigint, bigint][] = [];
    const client = {
      getBlockNumber: async () => 300n,
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (ranges.push([fromBlock, toBlock]), [] as Log[]),
    };
    await createAquaLogCache().logs(client as never, AQUA as Address, 100n);
    expect(ranges).toEqual([[100n, 300n]]);
  });
});
