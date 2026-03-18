const test = require("node:test");
const assert = require("node:assert/strict");
const {readTreasuryPreview, readTreasuryPreviewDefaults, parseTreasuryPreviewOverrides, buildTreasuryPreviewGroup} = require("../spa/treasury/controller");

require("../assets/plugins/web3.min.js");
const abi = new global.Web3Browser().eth.abi;
const address = n => "0x" + n.toString(16).padStart(40, "0");
const zero = address(0);
const block = "0x123";
const quote = address(1), kept = address(2), added = address(3), removed = address(4);
const manager = address(5), code = address(6), factory = address(8);
const retainedPool = address(9), newPool = address(10), oldPool = address(11);
const signature = "previewPoolSelection(uint256,uint256,(bool,uint128,uint256[]))";
const overrideType = "tuple(bool,uint128,uint256[])";
const poolType = "tuple(address,uint256,bool,address,address,address,string,string,string,uint8,bytes32)";
const outputTypes = ["uint256", "string[]", "tuple(uint256,address," + poolType + ")[]",
    "tuple(uint256,address,bool," + poolType + "[])[]"];
const network = {id: 8453, managerAddress: manager};
const v4Id = "0x" + "bc".repeat(32);
const pool = (market, token, ticker, kind = 1) => [market, "100000000000000000000", true,
    factory, token, quote, ticker, "USDC", "Fixture DEX", kind, kind === 3 ? v4Id : "0x" + "0".repeat(64)];

function fixture({fallback = false, failFirstChunk = false, unavailable = false, failToken = false} = {}) {
    const calls = [];
    const total = 201;
    const retained = pool(retainedPool, kept, "KEEP");
    const next = pool(newPool, added, "ADD", 3);
    const old = pool(oldPool, removed, "OLD");
    const rpc = async (method, params) => {
        if(method === "eth_blockNumber") {
            assert.equal(params.length, 0);
            return block;
        }
        assert.equal(method, "eth_call");
        const [{to, data, from}, at] = params;
        assert.equal(at, block);
        assert.equal(from, zero);
        if(to === manager) {
            assert.equal(data, abi.encodeFunctionSignature("code()"));
            return abi.encodeParameter("address", code);
        }
        assert.equal(to.toLowerCase(), code);
        assert.equal(data.slice(0, 10), abi.encodeFunctionSignature(signature));
        const values = abi.decodeParameters(["uint256", "uint256", overrideType], "0x" + data.slice(10));
        const index = Number(values[0]), count = Number(values[1]);
        const [useMinimum, minimum, limits] = values[2];
        calls.push({index, count, useMinimum, minimum: String(minimum), limits: Array.from(limits, String)});
        if(unavailable || (fallback && count === total) || (failFirstChunk && index === 0 && count === 100)) throw Error("RPC call failed");
        const current = [[total, removed, old], [97, kept, retained]];
        const eligible = [[97, kept, !failToken, failToken ? [] : [retained]], [100, added, true, [next]]]
            .filter(([position]) => index <= position && position < index + count);
        return abi.encodeParameters(outputTypes, [total, ["USDC", "EURC"], current, eligible]);
    };
    return {rpc, calls};
}

test("Treasury renders the metadata call first and uses one full page when it fits", async () => {
    const {rpc, calls} = fixture();
    let current;
    const result = await readTreasuryPreview(rpc, abi, network, undefined, undefined, undefined, snapshot => {
        assert.deepEqual(calls.map(x => [x.index, x.count]), [[0, 0]]);
        current = snapshot;
    });
    assert.equal(current.blockTag, block);
    assert.deepEqual(current.stableTickers, ["USDC", "EURC"]);
    assert.deepEqual(current.groups.map(group => [group.token, group.kinds]), [
        [kept, ["current"]], [removed, ["current"]]
    ]);
    assert.deepEqual(calls.map(x => [x.index, x.count]), [[0, 0], [0, 201]]);
    assert.deepEqual(result.groups.map(group => [group.token, group.kinds]), [
        [kept, ["stay"]], [added, ["add"]], [removed, ["exit"]]
    ]);
    const row = result.groups[1].pools[0].pool;
    assert.equal(row.protocol, "Fixture DEX");
    assert.equal(row.factory, factory);
    assert.equal(row.poolId, v4Id);
    assert.equal(result.assets[added].symbol, "ADD");
});

test("Treasury reads defaults and supported AMMs together at the snapshot block", async () => {
    const engine = address(12);
    const unnamedFactory = address(13);
    const getSettings = abi.encodeFunctionSignature("getOrSet()");
    const getSource = abi.encodeFunctionSignature("source(address)");
    for (const [limits, expected] of [[[2, 0, 3], "2, 0, 3"], [[], "0"]]) {
        const calls = [];
        const factories = limits.length ? [[factory, 1], [unnamedFactory, 3]] : [];
        const rpc = async (method, params) => {
            assert.equal(method, "eth_call");
            const [{to, data, from}, at] = params;
            calls.push([to, data, from, at]);
            if(to === code) return abi.encodeParameters(["string", "address[]", "address[]", "address[]", "uint256[]", "bytes"],
                [JSON.stringify({returns: [{name: "tokensToAdd"}]}), [quote], [], [], limits, engine]);
            if(data === getSettings) return abi.encodeParameters(["string", "tuple(address,uint8)[]", "uint256[]", "uint8", "uint128", "uint32", "uint64"],
                ["PoolEngine", factories, [500], 8, "125500000000000000001", 0, 0]);
            if(data === getSource + abi.encodeParameter("address", factory).slice(2)) {
                return abi.encodeParameter("tuple(address factory,uint8 kind,string name)", [factory, 1, "Fixture DEX"]);
            }
            throw Error("Source metadata unavailable");
        };
        const {readSupportedAmms, ...defaults} = await readTreasuryPreviewDefaults(rpc, abi, {code, blockTag: block});
        assert.deepEqual(defaults, {minimum: "125.500000000000000001", limits: expected});
        assert.deepEqual(calls, [[code, getSettings, zero, block], [engine, getSettings, zero, block]]);
        assert.deepEqual(await readSupportedAmms(), limits.length
            ? [{factory, kind: 1, name: "Fixture DEX"}, {factory: unnamedFactory, kind: 3}] : []);
        assert.deepEqual(calls.slice(2), factories.map(([address]) =>
            [engine, getSource + abi.encodeParameter("address", address).slice(2), zero, block]));
    }
});

test("Treasury falls back to 100-token pages and keeps what-if pinned to the original roster", async () => {
    const original = fixture();
    const baseline = await readTreasuryPreview(original.rpc, abi, network);
    const {rpc, calls} = fixture({fallback: true, failToken: true});
    const overrides = parseTreasuryPreviewOverrides("125.5", "0, 2");
    const result = await readTreasuryPreview(rpc, abi, network, undefined, baseline, overrides);
    assert.deepEqual(calls.map(x => [x.index, x.count]), [[0, 201], [0, 100], [100, 100], [200, 1]]);
    for(const entry of calls) {
        assert.equal(entry.minimum, String(1255n * 10n ** 17n));
        assert.deepEqual(entry.limits, ["0", "2"]);
    }
    assert.deepEqual(result.groups[0].kinds, ["unknown"]);
    assert.equal(result.groups[0].pools[0].pool.market, retainedPool);
    assert.deepEqual(baseline.groups[0].kinds, ["stay"]);
    assert.throws(() => parseTreasuryPreviewOverrides("0", "0"), /positive TVL/);
    assert.throws(() => parseTreasuryPreviewOverrides("1", "3, "), /whole number/);
});

test("Treasury subdivides only a failing 100-token range", async () => {
    const {rpc, calls} = fixture({fallback: true, failFirstChunk: true});
    const result = await readTreasuryPreview(rpc, abi, network);
    assert.deepEqual(calls.map(x => [x.index, x.count]), [[0, 0], [0, 201], [0, 100], [0, 50], [50, 50], [100, 100], [200, 1]]);
    assert.deepEqual(result.groups.map(group => group.token), [kept, added, removed]);
    await assert.rejects(readTreasuryPreview(fixture({unavailable: true}).rpc, abi, network), /RPC call failed/);
});

test("projected diff pairs a replacement with its outgoing pool at the incoming rank", () => {
    const current = [{market: oldPool, quote, balance: "8"}, {market: retainedPool, quote, balance: "40"}];
    const projected = [{market: retainedPool, quote, balance: "40"}, {market: newPool, quote, balance: "60"}];
    const group = buildTreasuryPreviewGroup(kept, current, projected, true);
    assert.deepEqual(group.pools.map(row => [row.kind, row.pool.market]), [["replace", newPool], ["stay", retainedPool]]);
    assert.equal(group.pools[0].outgoing.market, oldPool);
});

test("projected diff ranks legacy preview rows by exact simulated balance", () => {
    const currentFirst = address(20), currentSecond = address(21);
    const midAddition = address(22), lowAddition = address(23);
    const unavailable = address(24), tiedAddition = address(25);
    const unmatchedExit = address(26), replacementQuote = address(27);
    const current = [
        {market: currentFirst, quote, balance: "999999999999999999"},
        {market: currentSecond, quote, balance: "2"},
        {market: oldPool, quote: replacementQuote, balance: "1"},
        {market: unmatchedExit, quote: address(28), balance: "1000000000000000000"}
    ];
    const projected = [
        {market: currentFirst, quote, balance: "9007199254740992"},
        {market: currentSecond, quote, balance: "9007199254740994"},
        {market: unavailable, quote, balance: null},
        {market: midAddition, quote, balance: "9007199254740993"},
        {market: newPool, quote: replacementQuote, balance: "9007199254740992"},
        {market: tiedAddition, quote, balance: "9007199254740992"},
        {market: lowAddition, quote, balance: "0"}
    ];
    const {pools} = buildTreasuryPreviewGroup(kept, current, projected, true);
    assert.deepEqual(pools.map(row => [row.kind, row.pool.market]), [
        ["modify", currentSecond],
        ["add", midAddition],
        ["modify", currentFirst],
        ["replace", newPool],
        ["add", tiedAddition],
        ["add", lowAddition],
        ["add", unavailable],
        ["exit", unmatchedExit]
    ]);
    assert.equal(pools[3].outgoing.market, oldPool);
});
