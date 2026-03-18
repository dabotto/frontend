const test = require("node:test");
const assert = require("node:assert/strict");
const {Interface} = require("./scan-abi");

test("Treasury Discovery reads supportedTokens() for delta configurations", () => {
    const abi = new Interface(["function supportedTokens() view returns (address[])"]);
    assert.equal(abi.encodeFunctionData("supportedTokens"), "0xb002249d");

    const token = "0x" + "ab".repeat(20);
    const result = "0x" + ["20", "1", token.slice(2)].map(word => word.padStart(64, "0")).join("");
    const [tokens] = abi.decodeFunctionResult("supportedTokens", result);
    assert.deepEqual(tokens, [token]);
});

test("current engine settings require the MarketPerformance getter and read observations once per market", async () => {
    const {coder} = require("./scan-abi");
    const {readBalancePolicy, performanceReader} = require("./treasury-scan");
    const address = n => "0x" + n.toString(16).padStart(40, "0");
    const engine = address(1), stablecoin = address(2), history = address(3), treasury = address(4), market = address(5);
    const metadata = JSON.stringify({returns: [{name: "minimumHoldingSeconds"}]});
    const settings = coder.encode(["string", "tuple(address factory,uint8 kind)[]", "uint256[]", "uint8", "uint128", "uint32", "uint64"],
        [metadata, [[address(6), 2]], [100], 8, 400000n * 10n ** 18n, 64800, 10n ** 17n]);
    const observation = coder.encode(["uint128", "uint64", "uint40", "bool", "bool", "uint256", "uint256"],
        [500000n * 10n ** 18n, 1234n, 123456n, true, true, 0n, 0n]);
    let reads = 0;
    const call = async (data, target) => {
        if(target === engine && data === "0x8cb84b7b") return settings;
        if(target === engine && data === "0xa5f9392d") return coder.encode(["address"], [history]);
        assert.equal(target, history);
        assert.equal(data, "0x350a0992" + coder.encode(["address", "address"], [treasury, market]).slice(2));
        ++reads;
        return observation;
    };
    const params = {engine, engineSettings: {}, knowledge: {STABLECOIN_TOKEN_ADDRESS: stablecoin}, reportQuote: stablecoin};
    const policy = await readBalancePolicy({...params, call});
    assert.equal(policy.performance, history);
    assert.equal(policy.minimum, String(400000n * 10n ** 18n));
    assert.equal(policy.minimumHoldingSeconds, 64800);
    assert.equal(policy.legacyTolerance, undefined);
    const read = performanceReader(call, treasury, history);
    const [first, second] = await Promise.all([read(market), read(market)]);
    assert.deepEqual(first, {averageTVL: 500000n * 10n ** 18n, feeRate: 1234n, measuredAt: 123456n, mature: true, feeValid: true});
    assert.strictEqual(first, second);
    assert.equal(reads, 1);
    await assert.rejects(readBalancePolicy({...params, call: async (data, target) => {
        if(data === "0xa5f9392d") throw Error("getter unavailable");
        return call(data, target);
    }}), /Cannot verify the current PoolEngine performance policy/);
});

test("ranking includes history for a pool found only by the on-chain engine", async () => {
    const {readPoolEngineRankings} = require("./treasury-scan");
    const address = n => "0x" + n.toString(16).padStart(40, "0");
    const token = address(1), quote = address(2), market = address(3);
    const sampled = {averageTVL: 200n, feeRate: 10n, measuredAt: 100n, mature: true, feeValid: true};
    const report = {quote, observedAt: 100, balancePolicy: {performance: address(4)}, tokens: {[token]: {pools: []}}};
    const configured = {stables: [quote], tokens: [token], sharedStableRank: true, code: address(5), engine: address(6),
        async read(target, method) {
            if(method === "marketRankingForToken") return [[{market, balance: 200n}], 100n];
            if(method === "poolTokens") return [token, quote];
            throw Error("Unexpected engine call " + method);
        }};
    let reads = 0;
    const result = await readPoolEngineRankings(report, configured, [token], async address => {
        assert.equal(address, market); ++reads; return sampled;
    });
    assert.equal(result.failedPairs, 0);
    assert.deepEqual(result.results[0].ranked, [{market, balance: 200n, rank: 1, performance: sampled}]);
    assert.equal(reads, 1);
});

test("instantaneous PoolEngine settings do not read MarketPerformance", async () => {
    const {coder} = require("./scan-abi");
    const {readBalancePolicy} = require("./treasury-scan");
    const engine = "0x" + "11".repeat(20), stablecoin = "0x" + "22".repeat(20);
    const metadata = JSON.stringify({returns: [
        {name: "minimumHoldingSeconds"},
        {name: "minimumTVLInStable", description: "Pool limit does not change the minimum."}
    ]});
    const settings = coder.encode(["string", "tuple(address factory,uint8 kind)[]", "uint256[]", "uint8", "uint128", "uint32", "uint64"],
        [metadata, [], [], 8, 400000n * 10n ** 18n, 64800, 0]);
    const policy = await readBalancePolicy({engine, engineSettings: {}, knowledge: {STABLECOIN_TOKEN_ADDRESS: stablecoin}, reportQuote: stablecoin,
        call: async (data, target) => {
            assert.equal(target, engine);
            assert.equal(data, "0x8cb84b7b");
            return settings;
        }});
    assert.equal(policy.instantaneous, true);
    assert.equal(policy.performance, undefined);
    assert.equal(policy.minimum, String(400000n * 10n ** 18n));
});
