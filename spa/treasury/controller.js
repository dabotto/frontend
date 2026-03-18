function chooseTreasuryQuote(token0, token1, accounting, stablecoins, tokens) {
    if(!token0 || !token1 || token0 === token1) return null;
    const first = stablecoins.includes(token0) && tokens.includes(token1);
    const second = stablecoins.includes(token1) && tokens.includes(token0);
    if(first && second) return token0 === accounting || token1 !== accounting && token0 < token1 ? token0 : token1;
    return first ? token0 : second ? token1 : null;
}

function treasuryAdmissionMinimum(nominal, tolerance, limit, instantaneous = false) {
    if(instantaneous) return nominal;
    const scale = 10n ** 18n;
    return limit === 0n ? nominal - nominal * tolerance / scale : (nominal / limit) * (scale - tolerance) / scale;
}

function performanceHistoryStatus(report, observation) {
    if(!observation || report.observedAt == null || observation.measuredAt == null) return "unavailable";
    const measuredAt = BigInt(observation.measuredAt);
    const age = BigInt(report.observedAt) - measuredAt;
    if(measuredAt === 0n) return "awaiting-sample";
    if(age < 0n) return "unavailable";
    if(age > 604800n) return "stale";
    return observation.mature ? "ready" : "warming-up";
}

function performanceEligibilityStatus(report, pool, minimum) {
    if(pool.tvl == null) return "TVL unavailable";
    const policy = report.balancePolicy;
    if(!policy.performance) return BigInt(pool.tvl) >= minimum ? "eligible" : "Below minimum";
    const floor = minimum * (10n ** 18n - BigInt(policy.replacementMarginPercentage)) / 10n ** 18n;
    if(BigInt(pool.tvl) <= floor) return "At or below immediate floor";
    const status = performanceHistoryStatus(report, pool.performance);
    if(status !== "ready") return {unavailable: "History unavailable", "awaiting-sample": "Awaiting first sample", stale: "History expired", "warming-up": "Awaiting mature history"}[status];
    return BigInt(pool.performance.averageTVL) >= minimum ? "eligible" : "Average TVL below minimum";
}

function performanceEligible(report, pool, minimum) {
    return performanceEligibilityStatus(report, pool, minimum) === "eligible";
}

function tvlOrder(a, b) {
    const va = BigInt(a.tvl ?? 0), vb = BigInt(b.tvl ?? 0);
    return va === vb ? a.market.localeCompare(b.market) : va > vb ? -1 : 1;
}

function performanceOrder(a, b) {
    const fa = BigInt(a.performance?.feeRate ?? 0), fb = BigInt(b.performance?.feeRate ?? 0);
    if(fa !== fb) return fa > fb ? -1 : 1;
    return tvlOrder(a, b);
}

function meetsReplacementMargin(incumbent, candidate, margin, history) {
    const incumbentRate = BigInt(history ? incumbent.performance?.feeRate ?? 0 : 0);
    const candidateRate = BigInt(history ? candidate.performance?.feeRate ?? 0 : 0);
    const [oldValue, newValue] = incumbentRate === candidateRate ? [BigInt(incumbent.tvl), BigInt(candidate.tvl)] : [incumbentRate, candidateRate];
    return newValue > oldValue && (newValue - oldValue) * 10n ** 18n >= oldValue * margin;
}

function compareTreasury(report, configured, roster, overrides = {},
    limitFor = token => treasuryPoolLimit(overrides.maxPools ?? report.filterDefaults?.maxPools ?? [], configured.indexOf(token))) {
    const scale = 10n ** 18n;
    const ZeroAddress = "0x" + "0".repeat(40);
    const policy = report.balancePolicy;
    const order = policy?.performance ? performanceOrder : tvlOrder;
    if(!policy || policy.source !== "PoolEngine at the scan block") throw Error("The scan requires the installed PoolEngine policy");
    const nominal = overrides.minimumTVLInStable ?? BigInt(policy.minimumTVLInStable ?? policy.minimumTVL ?? policy.minimum);
    const tolerance = policy.performance ? 0n : BigInt(policy.legacyTolerance ?? policy.admissionTolerancePercentage ?? 0);
    const minimum = treasuryAdmissionMinimum(nominal, tolerance, 0n, policy.instantaneous);
    const margin = BigInt(policy.replacementMarginPercentage);
    const observations = new Map(Object.values(report.tokens).flatMap(entry => entry.pools).map(pool => [pool.market, pool.performance]));
    roster = roster.map(pool => ({...pool, performance: pool.performance ?? observations.get(pool.market)}));
    const accounted = new Set(configured);
    const marketSet = new Set(roster.map(row => row.market));
    const heldByToken = new Map();
    for(const row of roster) {
        if(!heldByToken.has(row.token)) heldByToken.set(row.token, []);
        heldByToken.get(row.token).push(row);
    }
    const additions = [], upgrades = [], exits = [];
    for(const [token, entry] of Object.entries(report.tokens)) {
        const limit = limitFor(token);
        const minimum = treasuryAdmissionMinimum(nominal, tolerance, limit, policy.instantaneous);
        const ranked = entry.pools
            .filter(pool => (report.sharedStableRank || pool.quote === policy.stablecoin) && performanceEligible(report, pool, minimum))
            .sort(order);
        const held = (heldByToken.get(token) ?? []).filter(row => row.state !== 3);
        const shortlist = limit > 0n && limit < BigInt(ranked.length) ? ranked.slice(0, Number(limit)) : ranked;
        const best = shortlist.find(pool => !marketSet.has(pool.market));
        if(!accounted.has(token)) {
            additions.push({token, candidate: best ?? null, eligiblePools: shortlist.length});
            continue;
        }
        if(!best) continue;
        const valued = held.filter(row => row.tvl != null)
            .sort((a, b) => -order(a, b));
        const weakest = valued[0];
        const room = limit === 0n || BigInt(held.length) < limit;
        if(room && (limit > 0n || !weakest)) upgrades.push({token, candidate: best, reason: "available-slot"});
        else if(weakest && valued.length === held.length && order(best, weakest) < 0) {
            // The on-chain replacement test uses the last admitted pool as its cutoff.
            const cutoff = policy.performance || policy.instantaneous ? (limit > 0n && BigInt(shortlist.length) === limit ? shortlist[shortlist.length - 1] : null) : best;
            const meetsMargin = !!cutoff && (!(policy.performance || policy.instantaneous) || performanceEligible(report, weakest, minimum)) &&
                meetsReplacementMargin(weakest, cutoff, margin, !!policy.performance);
            upgrades.push({token, candidate: best, incumbent: weakest, reason: policy.performance ? "higher-fee-productivity" : "higher-tvl", meetsMargin});
            if(!room && meetsMargin && weakest.state === 1 && performanceEligible(report, weakest, minimum) && best.market !== ZeroAddress) {
                exits.push({...weakest, replacement: best.market, reason: "rank-review"});
            }
        }
    }
    for(const row of roster) {
        const limit = limitFor(row.token);
        const minimum = treasuryAdmissionMinimum(nominal, tolerance, limit, policy.instantaneous);
        const floor = minimum * (scale - margin) / scale;
        if(row.state === 3) exits.push({...row, reason: "marked-for-exit"});
        else if(row.tvl != null && BigInt(row.tvl) < minimum && BigInt(row.tvl) <= floor) exits.push({...row, reason: "below-immediate-floor"});
        else if(policy.performance ? performanceHistoryStatus(report, row.performance) === "ready" && BigInt(row.performance.averageTVL) < minimum : row.tvl != null && BigInt(row.tvl) < minimum) {
            exits.push({...row, reason: "below-minimum"});
        }
    }
    const withPools = new Set(additions.map(row => row.token));
    for(const token of report.catalogAdditions ?? []) {
        if(!withPools.has(token)) additions.push({token, candidate: null, eligiblePools: 0});
    }
    const tvl = row => BigInt(row.candidate?.tvl ?? 0);
    const byTVL = (a, b) => tvl(a) > tvl(b) ? -1 : tvl(a) < tvl(b) ? 1 : a.token.localeCompare(b.token);
    return {minimum, configuredTokens: configured.length, rosterPools: roster.length, additions: additions.sort(byTVL), upgrades: upgrades.sort(byTVL), exits};
}

function treasuryPoolLimit(limits, index) {
    return index == null || index < 0 || !limits.length ? 0n : BigInt(limits[Math.min(index, limits.length - 1)]);
}

function decodeTreasuryConfiguration(abi, raw) {
    const delta = JSON.parse(abi.decodeParameter("string", raw)).returns.some(field => field.name === "tokensToAdd");
    const fields = ["string", "address[]", "address[]", ...(delta ? ["address[]"] : []), "uint256[]", "bytes"];
    const settings = abi.decodeParameters(fields, raw);
    return {delta, stablecoins: settings[1], tokens: settings[2],
        maxPools: Array.from(settings[delta ? 4 : 3], String), poolEngine: settings[delta ? 5 : 4]};
}

async function readTreasuryAmmSources(abi, factories, readSource, signal) {
    const sources = Array.from(factories, ([factory, kind]) => ({factory: factory.toLowerCase(), kind: Number(kind)}));
    for(let i = 0; i < sources.length; i += 3) {
        await Promise.all(sources.slice(i, i + 3).map(async source => {
            try {
                const args = abi.encodeParameter("address", source.factory).slice(2);
                const metadata = abi.decodeParameter("tuple(address factory,uint8 kind,string name)", await readSource(args));
                source.name = metadata[2];
            } catch(error) {
                signal?.throwIfAborted();
                // Older engines can list a factory without exposing its name.
            }
        }));
    }
    return sources;
}

async function readTreasuryRoster(rpc, abi, network, signal, pinnedBlock) {
    const [chain, block] = await Promise.all([rpc("eth_chainId", []), pinnedBlock ?? rpc("eth_blockNumber", [])]);
    if(Number(chain) !== network.id || !/^0x[\da-f]+$/i.test(block)) throw Error("Unexpected roster network or block");
    const call = (to, signature, args = "", from) => {
        signal?.throwIfAborted();
        return rpc("eth_call", [{to, data: abi.encodeFunctionSignature(signature) + args, ...(from ? {from} : {})}, block]);
    };
    const code = abi.decodeParameter("address", await call(network.managerAddress, "code()"));
    const decoded = abi.decodeParameters(["address[]", "address[]"], await call(code, "poolInfo()"));
    const markets = Array.from(decoded[0]), pairs = decoded[1];
    if(pairs.length !== markets.length * 2) throw Error("Invalid roster response");
    const rows = markets.flatMap((market, i) => /^0x0{40}$/i.test(market) ? [] :
        [{market: market.toLowerCase(), token0: pairs[i * 2].toLowerCase(), token1: pairs[i * 2 + 1].toLowerCase()}]);
    return {block: BigInt(block).toString(), blockTag: block, code, call, rows, async readConfiguration() {
        const {delta, stablecoins, tokens, maxPools, poolEngine} = decodeTreasuryConfiguration(abi, await call(code, "getOrSet()"));
        const configuredTokens = Array.from(delta ? abi.decodeParameter("address[]", await call(code, "supportedTokens()")) : tokens, address => address.toLowerCase());
        if(maxPools.length > configuredTokens.length) throw Error("Invalid max pools configuration");
        return {stablecoins: Array.from(stablecoins, address => address.toLowerCase()), configuredTokens, maxPools, poolEngine};
    }, async readSupportedAmms(engine) {
        if(!/^0x[\da-f]{40}$/i.test(engine) || /^0x0{40}$/i.test(engine)) throw Error("PoolEngine address unavailable");
        const settings = abi.decodeParameters(["string", "tuple(address factory,uint8 kind)[]"], await call(engine, "getOrSet()"));
        return readTreasuryAmmSources(abi, settings[1], args => call(engine, "source(address)", args));
    }, async readMarketStates() {
        if(!rows.length) return rows;
        const fields = ["address", "uint64", "uint64", "uint64", "uint64", "uint64", "uint160", "uint128", "uint8"];
        async function readState(row) {
            const result = abi.decodeParameters(fields, await call(code, "marketState(address)", abi.encodeParameter("address", row.market).slice(2)));
            const checkedAt = Number(result[1]), state = Number(result[8]);
            return state >= 0 && state <= 3 ? {...row, state, tvl: checkedAt ? String(result[7]) : null, checkedAt, shortfallSince: String(result[2])} : row;
        }
        const detailed = rows.slice();
        try {
            detailed[0] = await readState(rows[0]);
        } catch(error) {
            return rows; // Older deployments can expose poolInfo without marketState.
        }
        let next = 1;
        await Promise.all(Array.from({length: Math.min(rows.length, 3)}, async () => {
            while(next < rows.length && !signal?.aborted) {
                const index = next++;
                try {
                    detailed[index] = await readState(rows[index]);
                } catch(error) { /* Roster membership is available even when a market reading fails. */ }
            }
        }));
        return detailed;
    }};
}

function parseTreasuryPreviewOverrides(minimum, limits) {
    const numeric = (value, max) => {
        if(!/^\d{1,78}$/.test(value) || BigInt(value) > max) throw Error("Enter a valid whole number for each pool limit.");
        return BigInt(value).toString();
    };
    const threshold = minimum.trim();
    let tvl = null;
    if(threshold) {
        if(!/^\d{1,39}(\.\d{1,18})?$/.test(threshold)) throw Error("Enter a positive TVL with up to 18 decimal places.");
        const [whole, fraction = ""] = threshold.split(".");
        const amount = BigInt(whole + fraction.padEnd(18, "0"));
        if(amount === 0n || amount >= 1n << 128n) throw Error("Enter a positive TVL within the supported range.");
        tvl = amount.toString();
    }
    return {minimum: tvl, maxPools: limits.trim() ? limits.split(",").map(value => numeric(value.trim(), (1n << 256n) - 1n)) : null};
}

const treasuryPageSignature = "previewPoolSelection(uint256,uint256,(bool,uint128,uint256[]))";
const treasuryPagePool = "tuple(address market,uint256 tvlInUSDC,bool measured,address factory,address token0,address token1,string ticker0,string ticker1,string protocol,uint8 kind,bytes32 poolId)";

async function readTreasuryPreviewDefaults(rpc, abi, {code, blockTag}, signal) {
    const data = abi.encodeFunctionSignature("getOrSet()");
    const read = (to, input = data) => {
        signal?.throwIfAborted();
        return rpc("eth_call", [{from: "0x" + "0".repeat(40), to, data: input}, blockTag]);
    };
    const {maxPools, poolEngine} = decodeTreasuryConfiguration(abi, await read(code));
    const limits = maxPools.join(", ") || "0";
    try {
        const fields = ["string", "tuple(address,uint8)[]", "uint256[]", "uint8", "uint128", "uint32", "uint64"];
        const settings = abi.decodeParameters(fields, await read(poolEngine));
        const digits = String(settings[4]).padStart(19, "0");
        const fraction = digits.slice(-18).replace(/0+$/, "");
        const minimum = digits.slice(0, -18) + (fraction ? "." + fraction : "");
        return {minimum, limits, readSupportedAmms() {
            const selector = abi.encodeFunctionSignature("source(address)");
            return readTreasuryAmmSources(abi, settings[1], args => read(poolEngine, selector + args), signal);
        }};
    } catch(error) {
        signal?.throwIfAborted();
        return {limits};
    }
}

async function readTreasuryPreview(rpc, abi, network, signal, initial, overrides = {}, onRoster) {
    const zero = "0x" + "0".repeat(40);
    const blockTag = initial?.blockTag ?? await rpc("eth_blockNumber", []);
    if(!/^0x[\da-f]+$/i.test(blockTag)) throw Error("Invalid Treasury block.");
    const call = (to, data) => {
        signal?.throwIfAborted();
        return rpc("eth_call", [{from: zero, to, data}, blockTag]);
    };
    const code = initial?.code ?? abi.decodeParameter("address",
        await call(network.managerAddress, abi.encodeFunctionSignature("code()")));
    const selector = abi.encodeFunctionSignature(treasuryPageSignature);
    const formats = ["uint256", "string[]", "tuple(uint256 index,address token," + treasuryPagePool + " pool)[]",
        "tuple(uint256 index,address token,bool complete," + treasuryPagePool + "[] pools)[]"];
    const readPage = async (index, offset, options) => {
        const input = abi.encodeParameters(["uint256", "uint256", "tuple(bool,uint128,uint256[])"],
            [index, offset, [options.minimum != null, options.minimum ?? "0", options.maxPools ?? []]]);
        const decoded = abi.decodeParameters(formats, await call(code, selector + input.slice(2)));
        signal?.throwIfAborted();
        const total = Number(decoded[0]);
        if(!Number.isSafeInteger(total) || total < 0) throw Error("Invalid Treasury token count.");
        return {total, stableTickers: Array.from(decoded[1]), current: decoded[2], eligible: decoded[3]};
    };

    const kinds = {1: "Uniswap V3", 2: "Slipstream", 3: "Uniswap V4", 4: "Algebra"};
    const assets = {...initial?.assets};
    const decodePool = (row, token) => {
        const [market, tvl, measured, factory, a, b, ticker0, ticker1, protocol, kind, poolId] = row;
        const token0 = a.toLowerCase(), token1 = b.toLowerCase();
        if(ticker0) assets[token0] = {symbol: ticker0};
        if(ticker1) assets[token1] = {symbol: ticker1};
        return {market: market.toLowerCase(), balance: measured ? String(tvl) : null, factory: factory.toLowerCase(),
            token0, token1, quote: token === token0 ? token1 : token0, protocol: protocol || kinds[kind],
            isV4: Number(kind) === 3, poolId: Number(kind) === 3 ? poolId : undefined};
    };

    let baseline = initial;
    if(!baseline) {
        const {total, stableTickers, current} = await readPage(0, 0, {});
        const currentGroups = new Map();
        for(const [position, address, row] of current) {
            const token = address.toLowerCase();
            const index = Number(position);
            if(!Number.isSafeInteger(index) || index < 0 || index > total) throw Error("Invalid Treasury roster index.");
            if(!currentGroups.has(token)) currentGroups.set(token, {index, token, pools: []});
            currentGroups.get(token).pools.push(decodePool(row, token));
        }
        baseline = {block: BigInt(blockTag).toString(), blockTag, code, total, stableTickers,
            currentGroups: [...currentGroups.values()], assets};
        onRoster?.({...baseline, assets: {...assets}, groups: baseline.currentGroups.slice().sort((a, b) => a.index - b.index)
            .map(({token, pools}) => ({token, kinds: ["current"], pools: pools.map(pool => ({kind: "current", pool}))}))});
    }
    const {total} = baseline;
    if(overrides.maxPools?.length > total) throw Error("Enter at most one pool limit per configured token.");

    const readRange = async (index, count) => {
        const page = await readPage(index, count, overrides);
        if(page.total !== total || page.eligible.some(([position]) => Number(position) < index || Number(position) >= index + count)) {
            throw Error("Inconsistent Treasury preview page.");
        }
        return page.eligible;
    };
    const readChunk = async (index, count) => {
        try {
            return await readRange(index, count);
        } catch(error) {
            signal?.throwIfAborted();
            if(count <= 1) throw error;
            const first = Math.floor(count / 2);
            return [...await readChunk(index, first), ...await readChunk(index + first, count - first)];
        }
    };
    let eligible = [];
    if(total) {
        try {
            eligible = await readRange(0, total);
        } catch(error) {
            signal?.throwIfAborted();
            for(let index = 0; index < total; index += 100) {
                eligible.push(...await readChunk(index, Math.min(100, total - index)));
            }
        }
    }

    const groups = new Map(baseline.currentGroups.map(row => [row.token, {...row, selected: [], complete: true}]));
    const seen = new Set();
    for(const [position, address, complete, rows] of eligible) {
        const token = address.toLowerCase(), index = Number(position);
        if(seen.has(index) || (groups.has(token) && groups.get(token).index !== index)) {
            throw Error("Inconsistent Treasury token order.");
        }
        seen.add(index);
        const current = groups.get(token)?.pools ?? [];
        groups.set(token, {token, index, pools: current, complete, selected: rows.map(row => decodePool(row, token))});
    }
    const diff = [...groups.values()].sort((a, b) => a.index - b.index).flatMap(({token, pools, selected, complete}) =>
        buildTreasuryPreviewGroup(token, pools, selected, complete) ?? []);
    return {...baseline, assets, groups: diff};
}


function buildTreasuryPreviewGroup(token, current, selected, complete) {
    if(!complete) return {token, isNew: false, kinds: ["unknown"], pools: current.map(pool => ({kind: "unknown", pool}))};
    if(!current.length && !selected.length) return null;
    const previous = new Map(current.map(pool => [pool.market, pool]));
    const next = new Map(selected.map(pool => [pool.market, pool]));
    // Older preview deployments return incumbents first. Rank by the simulated
    // TVL and preserve the contract order for equal or unavailable measurements.
    const ordered = selected.slice().sort((a, b) => {
        if(a.balance == null) return b.balance == null ? 0 : 1;
        if(b.balance == null) return -1;
        const x = BigInt(a.balance), y = BigInt(b.balance);
        return x === y ? 0 : x > y ? -1 : 1;
    });
    const exits = current.filter(pool => !next.has(pool.market));
    const replaced = new Set();
    const previousRanks = new Map(current.filter(pool => next.has(pool.market)).map((pool, i) => [pool.market, i + 1]));
    let nextRank = 0;
    const pools = ordered.map(pool => {
        const incumbent = previous.get(pool.market);
        if(incumbent) {
            const previousRank = previousRanks.get(pool.market);
            ++nextRank;
            const changed = incumbent.balance !== pool.balance;
            return {kind: changed || previousRank !== nextRank ? "modify" : "stay",
                pool, previousRank, nextRank, previousBalance: changed ? incumbent.balance : null};
        }
        const outgoing = pool.quote && exits.find(row => row.quote === pool.quote && !replaced.has(row.market));
        if(!outgoing) return {kind: "add", pool};
        replaced.add(outgoing.market);
        return {kind: "replace", pool, outgoing};
    });
    for(const pool of exits) if(!replaced.has(pool.market)) pools.push({kind: "exit", pool});
    return {token, isNew: !current.length, pools, kinds: [...new Set(pools.map(row => row.kind))]};
}

function buildTreasuryDiff(report, overrides = {}, liveRoster = null, liveConfiguration = null, wrappedNative = report.wrappedNative) {
    const zero = "0x" + "0".repeat(40);
    const canonical = token => token === zero && wrappedNative ? wrappedNative.toLowerCase() : token;
    const quote = report.balancePolicy.stablecoin;
    const shared = report.sharedStableRank === true;
    const stables = liveConfiguration?.stablecoins ?? report.referenceStablecoins ?? [quote];
    const inputs = report.filterInputs;
    const configured = inputs?.configuredTokens ?? [];
    const latestTokens = liveConfiguration?.configuredTokens ?? inputs?.configuredTokens;
    const defaultLimits = liveConfiguration?.maxPools ?? report.filterDefaults?.maxPools ?? [];
    const limits = overrides.maxPools ?? defaultLimits;
    const limitsKnown = !!latestTokens || !limits.length;
    const engineChanged = !!(report.engine && liveConfiguration?.poolEngine &&
        report.engine.toLowerCase() !== liveConfiguration.poolEngine.toLowerCase());
    const tokenIndices = new Map(latestTokens?.map((token, index) => [canonical(token), index]));
    const limitFor = token => treasuryPoolLimit(limits, tokenIndices.get(canonical(token)));
    const roster = inputs?.roster ?? [...(report.comparison?.exits ?? []),
        ...(report.comparison?.upgrades ?? []).flatMap(item => item.incumbent ? [item.incumbent] : [])];
    const scan = inputs ? compareTreasury(report, configured, roster, overrides, limitFor) : report.comparison;
    const policy = report.balancePolicy;
    const order = policy.performance ? performanceOrder : tvlOrder;
    const nominal = overrides.minimumTVLInStable ?? BigInt(policy.minimumTVLInStable ?? policy.minimumTVL ?? policy.minimum);
    const tolerance = policy.performance ? 0n : BigInt(policy.legacyTolerance ?? policy.admissionTolerancePercentage ?? 0);
    const minimumFor = token => treasuryAdmissionMinimum(nominal, tolerance, limitFor(token), policy.instantaneous);
    const minimum = treasuryAdmissionMinimum(nominal, tolerance, 0n, policy.instantaneous);
    const rows = new Map(), poolIds = new Map(), registeredIds = new Map(), enginePairs = new Map();
    const pairIssues = [];

    function identity(pool) {
        const id = pool.poolId?.toLowerCase();
        return /^0x[\da-f]{64}$/.test(id ?? "") && BigInt(id) !== 0n ? id : null;
    }

    for(const entry of Object.values(report.tokens ?? {})) {
        for(const pool of entry.pools) {
            const id = identity(pool);
            if(id && pool.market && pool.market !== zero) registeredIds.set((pool.manager ?? "") + ":" + id, pool.market);
        }
    }

    function rowFor(pool, token, reference) {
        token = canonical(token);
        const market = pool.market?.toLowerCase();
        const poolId = identity(pool);
        const id = poolId ? (pool.manager ?? "") + ":" + poolId : null;
        const alias = poolId ? [reference, token, poolId].join(":") : null;
        const wrapper = market && market !== zero ? market : registeredIds.get(id);
        const key = wrapper ?? (id && (poolIds.get(alias) ?? id));
        if(!key) return null;
        if(alias) poolIds.set(alias, key);
        if(!rows.has(key)) rows.set(key, {key, market: wrapper ?? zero, tokens: new Set(), quotes: new Set(), issues: []});
        const row = rows.get(key);
        if(token) row.tokens.add(token);
        if(token && (shared ? !row.primaryToken : reference === quote)) row.primaryToken = token;
        if(reference) row.quotes.add(reference);
        if(poolId) row.poolId = poolId;
        return row;
    }

    for(const [token, entry] of Object.entries(report.tokens ?? {})) {
        for(const pool of entry.pools) {
            const row = rowFor(pool, token, pool.quote);
            if(!row) continue;
            if(!row.scan || pool.quote === quote) row.scan = pool;
            if(pool.quote === quote || shared) row.scanPrimary = true;
        }
    }
    for(const pool of roster) {
        const row = rowFor(pool, pool.token, pool.quote ?? (pool.token ? quote : null));
        if(row) row.snapshotRoster = pool;
    }
    for(const pool of liveRoster ?? []) {
        const reference = shared ? chooseTreasuryQuote(pool.token0, pool.token1, quote, stables, latestTokens ?? configured) : quote;
        const token = pool.token0 === reference ? pool.token1 : pool.token1 === reference ? pool.token0 : null;
        const row = rowFor(pool, token, token ? reference : null);
        if(row) row.roster = pool;
    }
    const performanceByMarket = new Map(Object.values(report.tokens).flatMap(entry => entry.pools).map(pool => [pool.market, pool.performance]));
    const engineTokens = {};
    for(const result of report.engineVerification?.results ?? []) {
        const {quote: reference, ranked} = result;
        const token = canonical(result.token);
        if(shared) {
            const previous = enginePairs.get(token);
            enginePairs.set(token, {ranked: previous?.ranked || ranked,
                engineCount: previous?.engineCount === null || result.engineCount === null ? null : result.engineCount});
        } else if(reference === quote && (Array.isArray(ranked) || !Array.isArray(enginePairs.get(token)?.ranked))) {
            enginePairs.set(token, result);
        }
        if(Array.isArray(ranked)) {
            for(const [index, pool] of ranked.entries()) {
                const row = rowFor(pool, token, reference);
                if(!row) continue;
                const rate = report.quoteRates?.[reference];
                const tvl = result.normalized || reference === quote ? pool.balance :
                    rate?.denominator && BigInt(rate.denominator) > 0n ? BigInt(pool.balance) * BigInt(rate.numerator) / BigInt(rate.denominator) : null;
                if(!row.engine || reference === quote) row.engine = {...pool, quote: result.normalized ? quote : reference, rank: index + 1};
                if((shared || reference === quote) && tvl != null) (engineTokens[token] ??= {pools: []}).pools.push({...pool, performance: pool.performance ?? performanceByMarket.get(pool.market), quote: reference, tvl, poolId: ""});
            }
        }
        for(const issue of result.differences ?? []) {
            const detail = {...issue, token, quote: reference};
            if(issue.reason === "ranking-order") {
                pairIssues.push(detail);
                for(const market of issue.scanOrder) {
                    if(issue.scanOrder.indexOf(market) !== issue.engineOrder.indexOf(market)) rows.get(market)?.issues.push(detail);
                }
            } else if(issue.market || issue.poolId) {
                const row = rowFor(issue, token, reference);
                if(!row) continue;
                row.issues.push(detail);
                if(!row.engine && issue.engineTVL != null) row.engine = {balance: issue.engineTVL, quote: result.normalized ? quote : reference};
            } else {
                pairIssues.push(detail);
            }
        }
    }

    function applyCandidates(comparison, source) {
        for(const item of comparison.upgrades) {
            const row = rowFor(item.candidate, item.token, quote);
            if(!row) continue;
            if(item.reason === "higher-tvl" || item.reason === "higher-fee-productivity") (row.better ??= []).push({source, ...item});
            else (row.available ??= []).push(source);
        }
        for(const exit of comparison.exits) {
            const row = rowFor(exit, exit.token, quote);
            if(row) {
                const alerts = row.exits ??= [];
                const existing = alerts.find(item => item.reason === exit.reason && item.replacement === exit.replacement);
                if(existing) existing.sources.push(source);
                else alerts.push({...exit, sources: [source]});
            }
        }
    }

    applyCandidates(scan, "scan");
    // Engine exit suggestions need a successful ranking. Contract status and TVL alerts are already in the scan comparison.
    const engine = inputs ? compareTreasury({...report, tokens: engineTokens}, configured, roster, overrides, limitFor) : null;
    if(engine) applyCandidates({...engine, exits: engine.exits.filter(item => item.reason === "rank-review")}, "engine");

    const shortlist = (pools, token) => {
        if(!limitsKnown) return [];
        const limit = limitFor(token);
        const passing = pools.filter(pool => performanceEligible(report, pool, minimumFor(token)));
        return limit > 0n && limit < BigInt(passing.length) ? passing.slice(0, Number(limit)) : passing;
    };
    const scanEligible = new Set(), engineEligible = new Set(), selected = new Set();
    const rosterMarkets = new Set(roster.map(pool => pool.market));
    const heldByToken = new Map(configured.map(token => [canonical(token), []]));
    for(const pool of roster) {
        if(pool.state !== 3) heldByToken.get(canonical(pool.token))?.push({...pool, performance: pool.performance ?? performanceByMarket.get(pool.market)});
    }
    const margin = BigInt(report.balancePolicy.replacementMarginPercentage ?? 0);
    function classifyShortlist(pools, token, source, eligible) {
        const held = heldByToken.get(token);
        const limit = limitFor(token);
        const weakest = held?.every(pool => pool.tvl != null) ?
            held.reduce((lowest, pool) => !lowest || order(pool, lowest) > 0 ? pool : lowest, null) : null;
        const admitted = shortlist(pools, token);
        for(const candidate of admitted) {
            const row = rowFor(candidate, token, quote);
            if(!row) continue;
            eligible.add(row.key);
            if(source === "engine" || !Array.isArray(enginePairs.get(token)?.ranked)) selected.add(row.key);
            if(!held || rosterMarkets.has(candidate.market)) continue;
            if((!held.length || limit > 0n && BigInt(held.length) < limit) && !row.available?.includes(source)) {
                (row.available ??= []).push(source);
            }
            if(weakest && !row.better?.some(item => item.source === source) && order(candidate, weakest) < 0) {
                const cutoff = policy.performance || policy.instantaneous ? (limit > 0n && BigInt(admitted.length) === limit ? admitted[admitted.length - 1] : null) : candidate;
                const meetsMargin = !!cutoff && (!(policy.performance || policy.instantaneous) || performanceEligible(report, weakest, minimumFor(token))) &&
                    meetsReplacementMargin(weakest, cutoff, margin, !!policy.performance);
                (row.better ??= []).push({source, candidate, incumbent: weakest, meetsMargin});
            }
        }
    }
    const scanPools = new Map();
    for(const [asset, entry] of Object.entries(report.tokens)) {
        const token = canonical(asset);
        if(!scanPools.has(token)) scanPools.set(token, []);
        scanPools.get(token).push(...entry.pools.filter(pool => (shared || pool.quote === quote) && pool.tvl != null));
    }
    function rankUnique(pools, token) {
        const ordered = pools.slice().sort(order);
        const seen = new Set();
        return ordered.filter(pool => {
            const row = rowFor(pool, token, pool.quote ?? quote);
            if(!row || seen.has(row.key)) return false;
            seen.add(row.key);
            return true;
        });
    }
    for(const [token, pools] of scanPools) classifyShortlist(rankUnique(pools, token), token, "scan", scanEligible);
    for(const [token, entry] of Object.entries(engineTokens)) {
        classifyShortlist(rankUnique(entry.pools, token), token, "engine", engineEligible);
    }

    const newTokens = new Set([...scan.additions.map(item => item.token), ...(report.catalogAdditions ?? [])].map(canonical));
    const diff = Array.from(rows.values(), row => {
        const enginePair = enginePairs.get(row.primaryToken);
        row.scanEligible = scanEligible.has(row.key);
        row.engineEligible = engineEligible.has(row.key);
        row.selected = selected.has(row.key);
        row.better = row.better?.filter(item => item.source === "scan" ? row.scanEligible : row.engineEligible);
        row.available = row.available?.filter(source => source === "scan" ? row.scanEligible : row.engineEligible);
        row.inScope = shared ? stables.some(stable => row.quotes.has(stable)) : row.quotes.has(quote);
        row.engineKnown = row.inScope && Array.isArray(enginePair?.ranked);
        row.engineFailed = row.inScope && enginePair?.engineCount === null;
        row.isNew = liveRoster !== null && !row.roster && row.selected;
        row.isNewToken = Array.from(row.tokens).some(token => newTokens.has(token));
        row.exit = row.roster?.state === 3 || !!row.exits?.some(exit => exit.reason !== "marked-for-exit" &&
            (liveRoster === null || !!row.roster));
        row.historyPending = !!policy.performance && performanceHistoryStatus(report,
            row.engine?.performance ?? row.scan?.performance ?? row.roster?.performance ?? row.snapshotRoster?.performance) !== "ready";
        row.unmeasured = row.inScope && (row.scanPrimary && row.scan.tvl == null || row.engineFailed || row.historyPending);
        row.rejected = limitsKnown && row.inScope && (row.engineKnown || row.scanPrimary && row.scan.tvl != null) &&
            !row.scanEligible && !row.engineEligible && !row.unmeasured;
        row.mismatch = !!row.issues.length || row.engineFailed || row.engineKnown && row.scanEligible !== row.engineEligible;
        row.tokens = Array.from(row.tokens);
        row.quotes = Array.from(row.quotes);
        return row;
    });
    const priority = row => row.exit ? 0 : row.better?.length ? 1 : row.isNew ? 2 : row.roster ? 3 : row.mismatch ? 4 : 5;
    const tvl = row => BigInt(row.scan?.tvl ?? row.roster?.tvl ?? (row.engine?.quote === quote ? row.engine.balance : null) ?? 0);
    diff.sort((a, b) => priority(a) - priority(b) ||
        (tvl(a) === tvl(b) ? a.key.localeCompare(b.key) : tvl(a) > tvl(b) ? -1 : 1));
    const stablecoins = liveConfiguration?.stablecoins ?? report.referenceStablecoins ?? [quote];
    const stablecoinIndices = new Map(stablecoins.map((address, index) => [address, index]));
    const last = Number.MAX_SAFE_INTEGER;
    const tokenLabel = address => report.assets[address]?.symbol ?? address;
    const tokenPosition = address => tokenIndices.get(address) ?? last;
    const pairs = groupTreasuryPairs(report, diff,
        {canonical, quote, minimumFor, limitsKnown, pairIssues, stablecoins, tokenPosition, liveRosterKnown: liveRoster !== null});
    pairs.sort((a, b) => {
        const [tokenA, quoteA] = a.addresses, [tokenB, quoteB] = b.addresses;
        return tokenPosition(tokenA) - tokenPosition(tokenB) ||
            tokenLabel(tokenA).localeCompare(tokenLabel(tokenB)) || tokenA.localeCompare(tokenB) ||
            (stablecoinIndices.get(quoteA) ?? last) - (stablecoinIndices.get(quoteB) ?? last) ||
            tokenLabel(quoteA).localeCompare(tokenLabel(quoteB)) || quoteA.localeCompare(quoteB);
    });
    const tokenGroups = mergeTreasuryTokenGroups(pairs, limitFor, minimumFor, liveRoster !== null, order);
    const changes = liveRoster === null ? null : treasuryPoolChanges(diff, limitsKnown && !engineChanged, !!(policy.performance || policy.instantaneous));
    return {rows: diff, tokenGroups, minimum, nominal, tolerance, limitsKnown, engineChanged, defaultLimits, changes};
}

// Use the full address/PoolId join, including incumbents omitted by the eligible-token view.
function treasuryPoolChanges(rows, limitsKnown, performancePolicy) {
    const changes = {stay: [], exit: [], add: [], unknown: []};
    for(const row of rows) {
        if(!row.roster && !row.selected) continue;
        if(row.roster?.state === 3) {
            changes.exit.push(row);
        } else if(!limitsKnown || !row.inScope || row.engineFailed ||
            (!row.engineKnown && (!row.scanPrimary || row.scan.tvl == null))) {
            changes.unknown.push(row);
        } else if(row.selected) {
            changes[row.roster ? "stay" : "add"].push(row);
        } else if(performancePolicy && !row.exits?.some(exit => exit.reason === "below-immediate-floor")) {
            // A shortlist is not an exit authorization; the contract applies the holding/shortfall timer.
            changes.unknown.push(row);
        } else {
            changes.exit.push(row);
        }
    }
    // Pop in display order. Each incoming pool can replace only one outgoing pool.
    const incoming = new Map();
    for(let i = changes.add.length - 1; i >= 0; i--) {
        const row = changes.add[i];
        if(!row.primaryToken) continue;
        if(!incoming.has(row.primaryToken)) incoming.set(row.primaryToken, []);
        incoming.get(row.primaryToken).push(row);
    }
    const replace = [], exit = [], matched = new Set();
    for(const row of changes.exit) {
        const replacement = incoming.get(row.primaryToken)?.pop();
        if(replacement) {
            replace.push({...row, replacement});
            matched.add(replacement.key);
        } else exit.push(row);
    }
    return {replace, exit, add: changes.add.filter(row => !matched.has(row.key)),
        stay: changes.stay, unknown: changes.unknown};
}

function groupTreasuryPairs(report, rows, {canonical, quote, minimumFor, limitsKnown, pairIssues, stablecoins, tokenPosition, liveRosterKnown}) {
    const order = report.balancePolicy.performance ? performanceOrder : tvlOrder;
    const zero = "0x" + "0".repeat(40);
    const pairs = new Map(), byMarket = new Map(), byPoolId = new Map();
    for(const row of rows) {
        if(row.market !== zero) byMarket.set(row.market, row);
        if(row.poolId) byPoolId.set((row.scan?.manager ?? "") + ":" + row.poolId, row);
    }

    function pairFor(token0, token1) {
        const addresses = [canonical(token0), canonical(token1)].sort();
        if(!addresses[0] || !addresses[1] || addresses[0] === addresses[1]) return null;
        const key = addresses.join(":");
        if(!pairs.has(key)) pairs.set(key, {key, addresses, variants: new Map(), rows: new Map(), issues: []});
        return pairs.get(key);
    }

    function variantFor(token, reference) {
        token = canonical(token);
        const pair = pairFor(token, reference);
        if(!pair) return null;
        if(!pair.variants.has(reference)) pair.variants.set(reference, {token, reference, scans: [], scanRows: new Map(), engineRows: new Map()});
        return {pair, variant: pair.variants.get(reference)};
    }

    function addRow(pair, row) {
        if(row) pair.rows.set(row.key, row);
    }

    for(const [token, entry] of Object.entries(report.tokens)) {
        for(const pool of entry.pools) {
            const context = variantFor(token, pool.quote);
            if(!context) continue;
            const row = byMarket.get(pool.market) ?? byPoolId.get((pool.manager ?? "") + ":" + pool.poolId);
            context.variant.scans.push(pool);
            if(row) context.variant.scanRows.set(row.key, pool);
            addRow(context.pair, row);
        }
    }
    for(const row of rows) {
        const pool = row.roster ?? row.snapshotRoster;
        if(!pool) continue;
        const pair = pairFor(pool.token0 ?? pool.token, pool.token1 ?? quote);
        if(pair) addRow(pair, row);
    }
    for(const issue of pairIssues) {
        const key = [canonical(issue.token), canonical(issue.quote)].sort().join(":");
        pairs.get(key)?.issues.push(issue);
    }

    function convertTVL(value, reference) {
        if(value == null) return null;
        if(reference === report.quote) return BigInt(value);
        const rate = report.quoteRates?.[reference];
        return rate?.denominator && BigInt(rate.denominator) > 0n ? BigInt(value) * BigInt(rate.numerator) / BigInt(rate.denominator) : null;
    }

    for(const result of report.engineVerification?.results ?? []) {
        const key = [canonical(result.token), canonical(result.quote)].sort().join(":");
        if(!pairs.has(key) && !result.scanCount && !result.engineCount && !result.differences?.length) continue;
        const context = variantFor(result.token, result.quote);
        if(!context) continue;
        const {pair, variant} = context;
        variant.scanChecked = variant.scans.length === result.scanCount;
        variant.engineFailed = result.engineCount === null;
        let ranked = result.ranked?.map((pool, index) => ({...pool, tvl: convertTVL(pool.balance, result.normalized ? report.quote : result.quote), rank: index + 1}));
        if(!ranked && result.engineCount != null && variant.scanChecked && Array.isArray(result.differences)) {
            // Older snapshots record every pool missing from either source and every changed TVL.
            const reconstructed = new Map(variant.scans.filter(pool => pool.market !== zero)
                .map(pool => [pool.market, {market: pool.market, tvl: pool.tvl == null ? null : BigInt(pool.tvl)}]));
            for(const item of result.differences) {
                if(item.reason === "scan-only") reconstructed.delete(item.market);
                else if(item.engineTVL != null) reconstructed.set(item.market,
                    {market: item.market, tvl: convertTVL(item.engineTVL, result.normalized ? report.quote : result.quote)});
            }
            if(reconstructed.size === result.engineCount) {
                const recordedOrder = result.differences.find(item => item.reason === "ranking-order")?.engineOrder ?? [];
                ranked = Array.from(reconstructed.values(), pool => ({...pool, rank: recordedOrder.indexOf(pool.market) + 1 || undefined}));
            }
        }
        for(const pool of ranked ?? []) {
            const row = byMarket.get(pool.market);
            if(!row) continue;
            addRow(pair, row);
            variant.engineRows.set(row.key, {...pool, balance: pool.tvl?.toString(), quote: report.quote});
        }
        variant.engineKnown = !!ranked && variant.engineRows.size === new Set(ranked.map(pool => pool.market)).size;
        for(const issue of result.differences ?? []) {
            const row = byMarket.get(issue.market);
            if(!row) continue;
            addRow(pair, row);
            if(!variant.engineRows.has(row.key) && issue.engineTVL != null) {
                variant.engineRows.set(row.key, {market: issue.market,
                    balance: convertTVL(issue.engineTVL, result.normalized ? report.quote : result.quote)?.toString(), quote: report.quote});
            }
        }
    }

    function selection(entries, field, minimum) {
        if(!limitsKnown) return [];
        return Array.from(entries, ([key, pool]) => ({key, tvl: pool[field], market: pool.market, performance: pool.performance}))
            .filter(pool => performanceEligible(report, pool, minimum)).sort(order);
    }

    return [...pairs.values()].filter(pair => pair.rows.size > 0).map(pair => {
        const variant = pair.variants.get(quote) ?? [...pair.variants.values()].sort((a, b) => a.reference.localeCompare(b.reference))[0];
        const minimum = minimumFor(variant?.token);
        const scan = selection(variant?.scanRows ?? [], "tvl", minimum);
        const engine = variant?.engineKnown ? selection(variant.engineRows, "balance", minimum) : [];
        const scanByKey = new Map(scan.map((pool, index) => [pool.key, index + 1]));
        const engineByKey = new Map(engine.map((pool, index) => [pool.key, index + 1]));
        const comparable = !!variant && limitsKnown && variant.engineKnown &&
            (variant.scans.length > 0 || variant.scanChecked) &&
            variant.scans.every(pool => pool.tvl != null) && [...variant.engineRows.values()].every(pool => pool.balance != null);
        const poolRows = Array.from(pair.rows.values(), row => {
            const scanPool = variant?.scanRows.get(row.key), enginePool = variant?.engineRows.get(row.key);
            const scanRank = scanByKey.get(row.key), engineRank = engineByKey.get(row.key);
            return {...row, minimum, scan: scanPool, engine: enginePool, scanRank, engineRank,
                scanPrimary: !!scanPool, comparePair: !!variant, engineKnown: !!variant?.engineKnown, engineFailed: !!variant?.engineFailed,
                scanEligible: !!scanRank, engineEligible: !!engineRank, selected: !!(scanRank || engineRank),
                isNew: liveRosterKnown && !row.roster && !!(scanRank || engineRank),
                mismatch: !!row.issues.length || comparable && (scanRank !== engineRank ||
                    scanPool?.tvl != null && enginePool?.balance != null && BigInt(scanPool.tvl) !== BigInt(enginePool.balance)),
                rejected: comparable && !scanRank && !engineRank,
                unmeasured: !!variant && (!comparable || row.unmeasured)};
        }).sort((a, b) => Math.min(a.scanRank ?? Infinity, a.engineRank ?? Infinity) -
            Math.min(b.scanRank ?? Infinity, b.engineRank ?? Infinity) || a.key.localeCompare(b.key));
        const reference = [quote, ...stablecoins].find(address => pair.addresses.includes(address));
        const addresses = variant ? [variant.token, variant.reference] : reference ?
            [pair.addresses.find(address => address !== reference), reference] :
            pair.addresses.slice().sort((a, b) => tokenPosition(a) - tokenPosition(b));
        return {key: pair.key, addresses, rows: poolRows, scan, engine, comparable, issues: pair.issues,
            scanKnown: !!variant && (variant.scans.some(pool => pool.tvl != null) || variant.scanChecked && !variant.scans.length),
            engineKnown: !!variant?.engineKnown && (!variant.engineRows.size || [...variant.engineRows.values()].some(pool => pool.balance != null)),
            engineFailed: !!variant?.engineFailed};
    });
}

function mergeTreasuryTokenGroups(pairs, limitFor, minimumFor, liveRosterKnown, order) {
    const groups = new Map();
    for (const pair of pairs) {
        const [token, reference] = pair.addresses;
        if (!groups.has(token)) groups.set(token, []);
        groups.get(token).push({...pair, reference});
    }

    return Array.from(groups, ([token, tokenPairs]) => {
        const limit = limitFor(token);
        const rank = (a, b) => order(a, b) || a.key.localeCompare(b.key);
        function selection(source) {
            const pools = tokenPairs.flatMap(pair => pair[source]).sort(rank);
            const seen = new Set();
            const unique = [];
            for (const pool of pools) {
                if (seen.has(pool.key)) continue;
                seen.add(pool.key);
                unique.push(pool);
            }
            return limit > 0n && limit < BigInt(unique.length) ? unique.slice(0, Number(limit)) : unique;
        }
        const scan = selection("scan"), engine = selection("engine");
        const scanRanks = new Map(scan.map((pool, index) => [pool.key, index + 1]));
        const engineRanks = new Map(engine.map((pool, index) => [pool.key, index + 1]));
        const comparable = tokenPairs.every(pair => pair.comparable);
        let agreement = "unavailable";
        if (comparable) {
            if (scan.length !== engine.length || scan.some(pool => !engineRanks.has(pool.key))) agreement = "selection";
            else if (scan.some((pool, index) => pool.key !== engine[index].key)) agreement = "order";
            else if (scan.some((pool, index) => BigInt(pool.tvl) !== BigInt(engine[index].tvl))) agreement = "tvl";
            else agreement = "agree";
        }
        const rows = new Map();
        for (const pair of tokenPairs) {
            for (const row of pair.rows) {
                if (rows.has(row.key)) continue;
                const scanRank = scanRanks.get(row.key), engineRank = engineRanks.get(row.key);
                const selected = !!(scanRank || engineRank);
                rows.set(row.key, {...row, reference: pair.reference, scanRank, engineRank, selected,
                    scanEligible: !!scanRank, engineEligible: !!engineRank, isNew: liveRosterKnown && !row.roster && selected,
                    mismatch: row.mismatch || comparable && scanRank !== engineRank});
            }
        }
        const firstRank = row => Math.min(row.scanRank ?? Infinity, row.engineRank ?? Infinity);
        return {key: token, token, scan, engine, agreement, limit, minimum: minimumFor(token),
            scanKnown: tokenPairs.some(pair => pair.scanKnown), engineKnown: tokenPairs.some(pair => pair.engineKnown),
            issues: tokenPairs.flatMap(pair => pair.issues), rows: [...rows.values()].sort((a, b) => firstRank(a) - firstRank(b) || a.key.localeCompare(b.key))};
    });
}

// Both inputs are read at the scan block. Keep each incumbent pool in roster order.
function buildTreasuryRosterDiff(report) {
    const roster = report.filterInputs?.roster;
    const results = report.engineRankings?.results ?? report.engineVerification?.results;
    if(!Array.isArray(roster) || !Array.isArray(results)) return null;
    const quote = report.quote;
    const normalize = address => address?.toLowerCase();
    const stables = (report.referenceStablecoins ?? [quote]).map(normalize);
    const configured = report.filterInputs.configuredTokens?.map(normalize) ?? [];
    const limits = report.filterDefaults?.maxPools ?? [];
    const groups = new Map(), metadata = new Map(), incumbentAddresses = new Set(roster.map(pool => normalize(pool.market)));
    const groupFor = token => {
        if(!groups.has(token)) groups.set(token, {token, roster: [], rankings: [], failed: false, results: []});
        return groups.get(token);
    };
    for(const entry of Object.values(report.tokens ?? {})) {
        for(const pool of entry.pools) {
            const market = normalize(pool.market);
            if(market && !metadata.has(market)) metadata.set(market, pool);
        }
    }
    for(const pool of roster) {
        const [token0, token1] = [pool.token0, pool.token1].map(normalize);
        const token = normalize(pool.token) ?? (stables.includes(token0) ? token1 : token0) ?? normalize(pool.market);
        const market = normalize(pool.market);
        const balance = Object.hasOwn(pool, "engineTVL") ? pool.engineTVL : pool.tvl;
        const reference = normalize(pool.quote) ?? (token0 === token ? token1 : token0);
        groupFor(token).roster.push({...metadata.get(market), ...pool, market, quote: reference, balance});
    }
    for(const result of results) {
        const token = normalize(result.token);
        const group = groupFor(token);
        group.results.push(normalize(result.quote));
        if(result.engineCount === null || !Array.isArray(result.ranked) ||
            result.minimum == null || result.ranked.some(pool => pool.balance == null)) {
            group.failed = true;
            continue;
        }
        for(const pool of result.ranked) {
            if(BigInt(pool.balance) < BigInt(result.minimum)) continue;
            const market = normalize(pool.market);
            const reference = normalize(result.quote);
            const rate = report.quoteRates?.[reference];
            const normalized = result.normalized || reference === quote;
            const balance = normalized ? String(pool.balance) : rate?.denominator && BigInt(rate.denominator) > 0n ?
                String(BigInt(pool.balance) * BigInt(rate.numerator) / BigInt(rate.denominator)) : null;
            group.rankings.push({token0: token, token1: reference, ...metadata.get(market), ...pool, market, quote: reference, balance});
        }
    }
    // Reserve the configured token positions. Roster-only tokens follow in roster order.
    const batches = new Map(configured.map(token => [token, null]));
    for(const group of groups.values()) {
        const tokenIndex = configured.indexOf(group.token);
        const expected = stables.filter(stable => stable !== group.token && (!report.sharedStableRank ||
            chooseTreasuryQuote(group.token, stable, quote, stables, tokenIndex >= 0 ? configured : [group.token]) === stable));
        const checked = group.results.length > 0 && expected.every(stable => group.results.includes(stable));
        if(group.failed || !checked || group.rankings.some(pool => pool.balance == null)) {
            if(group.roster.length || group.rankings.length || tokenIndex >= 0) batches.set(group.token, {
                token: group.token, isNew: false, kinds: ["unknown"],
                pools: group.roster.map(pool => ({kind: "unknown", pool}))
            });
            continue;
        }
        const rank = (a, b) => a.rank != null && b.rank != null ? a.rank - b.rank :
            tvlOrder({tvl: a.balance, market: a.market}, {tvl: b.balance, market: b.market});
        const ranked = new Map();
        const ownMarkets = new Set(group.roster.map(pool => pool.market));
        for(const pool of group.rankings.sort(rank)) {
            if(!ranked.has(pool.market) && (!incumbentAddresses.has(pool.market) || ownMarkets.has(pool.market))) ranked.set(pool.market, pool);
        }
        const limit = treasuryPoolLimit(limits, tokenIndex);
        const selected = limit > 0n && limit < BigInt(ranked.size) ? [...ranked.values()].slice(0, Number(limit)) : [...ranked.values()];
        const selectedByMarket = new Map(selected.map(pool => [pool.market, pool]));
        const keptBefore = group.roster.filter(pool => selectedByMarket.has(pool.market));
        const keptAfter = new Map(selected.filter(pool => ownMarkets.has(pool.market)).map((pool, index) => [pool.market, index]));
        const previousRanks = new Map(keptBefore.map((pool, index) => [pool.market, index]));
        const added = selected.filter(pool => !ownMarkets.has(pool.market));
        const availableByQuote = new Map();
        const replacedMarkets = new Set();
        for(const candidate of added) {
            if(!availableByQuote.has(candidate.quote)) availableByQuote.set(candidate.quote, []);
            availableByQuote.get(candidate.quote).push(candidate);
        }
        const priorSlots = group.roster.map(pool => {
            const retained = selectedByMarket.get(pool.market);
            if(retained) {
                const previousRank = previousRanks.get(pool.market) + 1;
                const nextRank = keptAfter.get(pool.market) + 1;
                const previousBalance = pool.engineTVL;
                const balanceChanged = previousBalance != null && BigInt(previousBalance) !== BigInt(retained.balance);
                return {kind: previousRank !== nextRank || balanceChanged ? "modify" : "stay",
                    pool: {...retained, ...pool, balance: retained.balance}, previousRank, nextRank,
                    previousBalance: balanceChanged ? previousBalance : null};
            }
            // Treat a change of pair as its own addition and removal, not as an implied replacement.
            const replacement = availableByQuote.get(pool.quote)?.shift();
            if(replacement) {
                replacedMarkets.add(replacement.market);
                return {kind: "replace", pool: replacement, outgoing: pool};
            }
            return {kind: "exit", pool};
        });
        const pools = [...added.filter(pool => !replacedMarkets.has(pool.market)).map(pool => ({kind: "add", pool})), ...priorSlots];
        if(pools.length) batches.set(group.token, {token: group.token, isNew: !group.roster.length,
            kinds: Array.from(new Set(pools.map(row => row.kind))), pools});
    }
    return Array.from(batches.values()).filter(Boolean);
}

if(typeof module !== "undefined") {
    module.exports = compareTreasury;
    module.exports.buildTreasuryDiff = buildTreasuryDiff;
    module.exports.buildTreasuryRosterDiff = buildTreasuryRosterDiff;
    module.exports.readTreasuryRoster = readTreasuryRoster;
    module.exports.readTreasuryPreview = readTreasuryPreview;
    module.exports.readTreasuryPreviewDefaults = readTreasuryPreviewDefaults;
    module.exports.parseTreasuryPreviewOverrides = parseTreasuryPreviewOverrides;
    module.exports.buildTreasuryPreviewGroup = buildTreasuryPreviewGroup;
    module.exports.chooseTreasuryQuote = chooseTreasuryQuote;
    module.exports.performanceEligible = performanceEligible;
    module.exports.performanceHistoryStatus = performanceHistoryStatus;
    module.exports.performanceEligibilityStatus = performanceEligibilityStatus;
    module.exports.performanceOrder = performanceOrder;
}
