const test = require("node:test");
const assert = require("node:assert/strict");
const {buildTreasuryDiff, buildTreasuryRosterDiff, readTreasuryRoster} = require("../spa/treasury/controller");
const {attachTreasuryValuation, readPoolEngineRankings} = require("./treasury-scan");

const address = n => "0x" + n.toString(16).padStart(40, "0");
const token = address(1), quote = address(2);
const pool = (n, tvl) => ({market: address(n), token0: token, token1: quote, quote, tvl});
const a = pool(3, "150"), b = pool(4, "80"), c = pool(5, "200");
const report = {
    quote, assets: {}, tokens: {[token]: {pools: [a, b, c]}},
    balancePolicy: {source: "PoolEngine at the scan block", stablecoin: quote,
        minimumTVLInStable: "100", replacementMarginPercentage: "0"},
    filterInputs: {configuredTokens: [token], roster: [{...c, token}]}
};
const keys = changes => Object.fromEntries(Object.entries(changes).map(([key, rows]) =>
    [key, rows.map(row => row.market).sort()]));

test("the roster panel follows configured token order and retains removed pools in their slots", () => {
    const eur = address(90), thirdQuote = address(91);
    const removed = address(20), unchanged = address(21), newcomer = address(22);
    const incumbent = (market, asset, currency) => ({
        market: address(market), token: asset, token0: asset, token1: currency, quote: currency,
        state: 1, shortfallSince: "0", engineTVL: "150"
    });
    const roster = [
        incumbent(30, token, quote), incumbent(31, token, eur), incumbent(32, token, quote),
        incumbent(33, token, quote), incumbent(34, token, quote), incumbent(35, removed, quote),
        incumbent(36, unchanged, quote)
    ];
    const ranking = (asset, currency, markets) => ({token: asset, quote: currency, normalized: true, minimum: "100",
        ranked: markets.map(([n, rank]) => ({market: address(n), balance: "150", rank}))});
    const ranked = [ranking(token, quote, [[32, 1], [30, 2], [33, 3], [37, 4]]),
        ranking(token, eur, []), ranking(token, thirdQuote, [[38, 5]]),
        ranking(removed, quote, []), ranking(removed, eur, []), ranking(removed, thirdQuote, []),
        ranking(unchanged, quote, [[36, 1]]), ranking(unchanged, eur, []), ranking(unchanged, thirdQuote, []),
        ranking(newcomer, quote, [[39, 1]]), ranking(newcomer, eur, []), ranking(newcomer, thirdQuote, [])];
    const snapshot = {quote, referenceStablecoins: [quote, eur, thirdQuote],
        filterInputs: {roster, configuredTokens: [unchanged, newcomer, token]},
        engineRankings: {results: ranked}};
    const groups = buildTreasuryRosterDiff(snapshot);
    assert.deepEqual(groups.map(group => group.token), [unchanged, newcomer, token, removed]);
    assert.equal(groups[1].isNew, true);
    assert.deepEqual(groups[2].pools.map(({kind, pool}) => [kind, pool.market]), [
        ["add", address(38)], ["modify", address(30)], ["exit", address(31)], ["modify", address(32)],
        ["stay", address(33)], ["replace", address(37)]
    ]);
    assert.deepEqual(groups[2].kinds, ["add", "modify", "exit", "stay", "replace"]);
    assert.equal(groups[2].pools.at(-1).outgoing.market, address(34));
    assert.equal(groups[3].pools[0].kind, "exit");
    const legacy = buildTreasuryRosterDiff({...snapshot, filterInputs: {roster}});
    assert.deepEqual(legacy.map(group => group.token), [token, removed, unchanged, newcomer]);
});

test("an incomplete PoolEngine ranking preserves the roster without inventing removals", () => {
    const current = {...a, token};
    const [group] = buildTreasuryRosterDiff({...report, filterInputs: {configuredTokens: [token], roster: [current]},
        engineRankings: {results: [{token, quote, engineCount: null}]}});
    assert.deepEqual(group.kinds, ["unknown"]);
    assert.equal(group.pools[0].pool.market, a.market);
});

test("the published scan reads the PoolEngine ranking without a separate scanner ranking or holding timer", async () => {
    const methods = [];
    const configured = {stables: [quote], tokens: [token], engine: address(10), sharedStableRank: false,
        read: async (target, method, args) => {
            methods.push([target, method, args]);
            return [[{market: a.market, balance: a.tvl}], "100"];
        }};
    const engine = await readPoolEngineRankings(report, configured, [token]);
    assert.deepEqual(methods, [[configured.engine, "marketRanking", [quote, token]]]);
    assert.equal(engine.results[0].ranked[0].balance, a.tvl);
    assert.equal(Object.hasOwn(engine.results[0], "differences"), false);
});

test("persist the ETH quote and both pool balances in the report currency", () => {
    const valued = {...a, manager: address(0), price: (1n << 96n).toString(), hasBalances: true,
        balance0: "2000000", balance1: "3000000"};
    const snapshot = {quote, assets: {[token]: {decimals: 6, symbol: "TOKEN"}, [quote]: {decimals: 6, symbol: "USD"}},
        tokens: {[token]: {pools: [valued]}}};
    attachTreasuryValuation(snapshot, 1500);
    assert.deepEqual([valued.symbol0, valued.symbol1], ["TOKEN", "USD"]);
    assert.deepEqual(snapshot.valuation, {currency: quote, ethPrice: 1500});
    assert.deepEqual(valued.valuation, {price: "1000000000000000000", balance0: "2000000000000000000", balance1: "3000000000000000000"});
});

test("instantaneous policy uses the nominal TVL threshold for every pool limit", () => {
    const equal = {...pool(10, "100"), performance: {feeRate: "999"}},
        below = {...pool(11, "99"), performance: {feeRate: "1000"}}, above = pool(12, "101");
    const snapshot = {...report, tokens: {[token]: {pools: [below, equal, above]}},
        balancePolicy: {...report.balancePolicy, instantaneous: true},
        filterInputs: {configuredTokens: [token], roster: []}};
    const one = buildTreasuryDiff(snapshot, {maxPools: [1n]}, []);
    const two = buildTreasuryDiff(snapshot, {maxPools: [2n]}, []);
    assert.deepEqual(one.changes.add.map(row => row.market), [above.market]);
    assert.deepEqual(two.changes.add.map(row => row.market).sort(), [equal.market, above.market].sort());
    assert.equal(two.minimum, 100n);
    assert.equal(two.rows.find(row => row.market === below.market).selected, false);
});

test("compare against live addresses, including excluded pools, and recompute after filtering", () => {
    assert.equal(buildTreasuryDiff(report).changes, null);
    assert.deepEqual(keys(buildTreasuryDiff(report, {}, [a, b]).changes), {
        stay: [a.market], replace: [b.market], exit: [], add: [], unknown: []
    });
    assert.deepEqual(keys(buildTreasuryDiff(report, {maxPools: [1n]}, [a, b]).changes), {
        stay: [], replace: [a.market], exit: [b.market], add: [], unknown: []
    });
    assert.deepEqual(keys(buildTreasuryDiff(report, {}, []).changes).add, [a.market, c.market]);
});

test("match the first exit across stablecoins and never reuse an addition", () => {
    const stable = address(8);
    const next = {...c, token0: stable, token1: token, quote: stable};
    const other = {...pool(9, "300"), token0: address(10)};
    const scan = {...report, sharedStableRank: true, referenceStablecoins: [quote, stable],
        tokens: {[token]: {pools: [a, b, next]}, [other.token0]: {pools: [other]}}};
    const {replace, exit, add} = buildTreasuryDiff(scan, {maxPools: [1n]}, [a, b]).changes;
    assert.deepEqual(exit.map(row => row.market), [b.market]);
    assert.deepEqual(add.map(row => row.market), [other.market]);
    assert.equal(replace.length, 1);
    assert.equal(replace[0].market, a.market);
    assert.equal(replace[0].replacement.market, next.market);
});

test("pair multiple additions in display order and leave surplus additions available", () => {
    const first = {...pool(11, "10"), state: 3}, second = {...pool(12, "20"), state: 3};
    const {replace, exit, add} = buildTreasuryDiff(report, {}, [first, second]).changes;
    assert.equal(add.length + exit.length, 0);
    assert.deepEqual(replace.map(row => row.replacement.market), [c.market, a.market]);
    const single = buildTreasuryDiff(report, {}, [first]).changes;
    assert.equal(single.replace[0].replacement.market, c.market);
    assert.deepEqual(single.add.map(row => row.market), [a.market]);
});

test("respect engine ranking, explicit exits and missing measurements", () => {
    const engine = {results: [{token, quote, ranked: [{market: b.market, balance: "180"}]}]};
    assert.deepEqual(keys(buildTreasuryDiff({...report, engineVerification: engine}, {}, [a, b]).changes), {
        stay: [b.market], replace: [], exit: [a.market], add: [], unknown: []
    });
    const missing = pool(7, null);
    assert.deepEqual(keys(buildTreasuryDiff(report, {}, [{...a, state: 3}, missing]).changes), {
        stay: [], replace: [a.market], exit: [], add: [], unknown: [missing.market]
    });
});

test("each read resolves Manager.code and poolInfo at the same fresh block", async () => {
    const network = {id: 8453, managerAddress: address(9)};
    const abi = {encodeFunctionSignature: name => name, decodeParameter: (_, data) => data,
        decodeParameters: (_, data) => data};
    let height = 0;
    const rpc = async (method, params) => {
        if(method === "eth_chainId") return "0x2105";
        if(method === "eth_blockNumber") return "0x" + ++height;
        const [{to, data}, block] = params;
        assert.equal(block, "0x" + height);
        if(data === "code()") {
            assert.equal(to, network.managerAddress);
            return address(10 + height);
        }
        assert.equal(data, "poolInfo()");
        assert.equal(to, address(10 + height));
        return [[address(0), address(20 + height)], [address(0), address(0), token, quote]];
    };
    for(const n of [1, 2]) {
        const {rows} = await readTreasuryRoster(rpc, abi, network);
        assert.deepEqual(rows, [{market: address(20 + n), token0: token, token1: quote}]);
    }
});

test("on-chain observations gate admission and order eligible pools by fee productivity", () => {
    const compareTreasury = require("../spa/treasury/controller");
    const observed = (market, tvl, averageTVL, feeRate, measuredAt = "999000") =>
        ({...market, tvl, performance: {averageTVL, feeRate, measuredAt, mature: true, feeValid: true}});
    const first = observed(a, "95", "120", "100");
    const temporary = observed(b, "500", "90", "1000");
    const second = observed(c, "200", "150", "10");
    const scan = {...report, observedAt: 1000000, balancePolicy: {...report.balancePolicy,
        performance: address(9), replacementMarginPercentage: "100000000000000000"},
        tokens: {[token]: {pools: [temporary, second, first]}}};
    const select = snapshot => compareTreasury(snapshot, [token], [], {}, () => 1n).upgrades[0]?.candidate.market;
    assert.equal(select(scan), a.market);
    first.performance.measuredAt = "1000";
    assert.equal(select(scan), c.market);
});

test("warmup and stale history cannot turn an installed pool into a definite exit recommendation", () => {
    const {performanceHistoryStatus, performanceEligibilityStatus} = require("../spa/treasury/controller");
    const policy = {...report.balancePolicy, performance: address(9), replacementMarginPercentage: "100000000000000000", legacyTolerance: "150000000000000000"};
    const waiting = {...a, performance: {averageTVL: "200", measuredAt: "999000", feeRate: "0", mature: false, feeValid: true}};
    const stale = {...b, tvl: "150", performance: {averageTVL: "200", measuredAt: "1000", feeRate: "100", mature: true, feeValid: true}};
    const snapshot = {...report, observedAt: 1000000, balancePolicy: policy, engine: address(10),
        tokens: {[token]: {pools: [waiting, stale]}}, filterInputs: {configuredTokens: [token], roster: [waiting, stale].map(row => ({...row, token}))}};
    assert.equal(performanceHistoryStatus(snapshot, waiting.performance), "warming-up");
    assert.equal(performanceHistoryStatus(snapshot, stale.performance), "stale");
    assert.equal(performanceEligibilityStatus(snapshot, waiting, 100n), "Awaiting mature history");
    assert.equal(performanceEligibilityStatus(snapshot, stale, 100n), "History expired");
    const diff = buildTreasuryDiff(snapshot, {}, [waiting, stale]);
    assert.equal(diff.minimum, 100n);
    assert.deepEqual(diff.changes.exit, []);
    assert.deepEqual(diff.changes.unknown.map(row => row.market).sort(), [waiting.market, stale.market]);
    assert.ok(diff.rows.every(row => row.historyPending));
    const upgraded = buildTreasuryDiff(snapshot, {}, [waiting, stale], {poolEngine: address(11), configuredTokens: [token], maxPools: []});
    assert.equal(upgraded.engineChanged, true);
    assert.deepEqual(upgraded.changes.exit, []);
});

test("rank replacement compares the last admitted pool's fee rate with the incumbent", () => {
    const compareTreasury = require("../spa/treasury/controller");
    const observed = (market, rate) => ({...market, tvl: "200", token, state: 1,
        performance: {averageTVL: "200", feeRate: String(rate), measuredAt: "999000", mature: true, feeValid: true}});
    const incumbent = observed(a, 100), cutoff = observed(c, 105), candidate = observed(b, 200);
    const snapshot = {...report, observedAt: 1000000, balancePolicy: {...report.balancePolicy,
        performance: address(9), replacementMarginPercentage: "100000000000000000"}, tokens: {[token]: {pools: [candidate, cutoff, incumbent]}}};
    const compared = compareTreasury(snapshot, [token], [incumbent, cutoff], {}, () => 2n);
    assert.equal(compared.upgrades[0].candidate.market, candidate.market);
    assert.equal(compared.upgrades[0].meetsMargin, false);
    assert.equal(compared.exits.some(row => row.reason === "rank-review"), false);
});
