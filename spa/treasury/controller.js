function chooseTreasuryQuote(token0, token1, accounting, stablecoins, tokens) {
    if(!token0 || !token1 || token0 === token1) return null;
    const first = stablecoins.includes(token0) && tokens.includes(token1);
    const second = stablecoins.includes(token1) && tokens.includes(token0);
    if(first && second) return token0 === accounting || token1 !== accounting && token0 < token1 ? token0 : token1;
    return first ? token0 : second ? token1 : null;
}

function treasuryAdmissionMinimum(nominal, tolerance, limit) {
    const scale = 10n ** 18n;
    return limit === 0n ? nominal - nominal * tolerance / scale : (nominal / limit) * (scale - tolerance) / scale;
}

function compareTreasury(report, configured, roster, overrides = {},
    limitFor = token => treasuryPoolLimit(overrides.maxPools ?? report.filterDefaults?.maxPools ?? [], configured.indexOf(token))) {
    const scale = 10n ** 18n;
    const ZeroAddress = "0x" + "0".repeat(40);
    const policy = report.balancePolicy;
    if(!policy || policy.source !== "PoolEngine at the scan block") throw Error("The scan requires the installed PoolEngine policy");
    const nominal = overrides.minimumTVLInStable ?? BigInt(policy.minimumTVLInStable ?? policy.minimumTVL ?? policy.minimum);
    const tolerance = overrides.tolerance ?? BigInt(policy.admissionTolerancePercentage ?? 0);
    const minimum = treasuryAdmissionMinimum(nominal, tolerance, 0n);
    const margin = BigInt(policy.replacementMarginPercentage);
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
        const minimum = treasuryAdmissionMinimum(nominal, tolerance, limit);
        const ranked = entry.pools
            .filter(pool => (report.sharedStableRank || pool.quote === policy.stablecoin) && pool.tvl != null && BigInt(pool.tvl) >= minimum)
            .sort((a, b) => BigInt(a.tvl) === BigInt(b.tvl) ? a.market.localeCompare(b.market) || (a.poolId ?? "").localeCompare(b.poolId ?? "") :
                BigInt(a.tvl) > BigInt(b.tvl) ? -1 : 1);
        const held = (heldByToken.get(token) ?? []).filter(row => row.state !== 3);
        const shortlist = limit > 0n && limit < BigInt(ranked.length) ? ranked.slice(0, Number(limit)) : ranked;
        const best = shortlist.find(pool => !marketSet.has(pool.market));
        if(!accounted.has(token)) {
            additions.push({token, candidate: best ?? null, eligiblePools: shortlist.length});
            continue;
        }
        if(!best) continue;
        const valued = held.filter(row => row.tvl != null)
            .sort((a, b) => BigInt(a.tvl) < BigInt(b.tvl) ? -1 : BigInt(a.tvl) > BigInt(b.tvl) ? 1 : a.market.localeCompare(b.market));
        const weakest = valued[0];
        const room = limit === 0n || BigInt(held.length) < limit;
        if(room && (limit > 0n || !weakest)) upgrades.push({token, candidate: best, reason: "available-slot"});
        else if(weakest && valued.length === held.length && BigInt(best.tvl) > BigInt(weakest.tvl)) {
            const gain = BigInt(best.tvl) - BigInt(weakest.tvl);
            const meetsMargin = gain * scale >= BigInt(weakest.tvl) * margin;
            upgrades.push({token, candidate: best, incumbent: weakest, reason: "higher-tvl", meetsMargin});
            if(!room && meetsMargin && weakest.state === 1 && BigInt(weakest.tvl) >= minimum && best.market !== ZeroAddress) {
                exits.push({...weakest, replacement: best.market, reason: "rank-review"});
            }
        }
    }
    for(const row of roster) {
        const limit = limitFor(row.token);
        const minimum = treasuryAdmissionMinimum(nominal, tolerance, limit);
        const floor = minimum * (scale - margin) / scale;
        if(row.state === 3) exits.push({...row, reason: "marked-for-exit"});
        else if(row.tvl != null && BigInt(row.tvl) < minimum) {
            exits.push({...row, reason: BigInt(row.tvl) <= floor ? "below-immediate-floor" : "below-minimum"});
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

async function readTreasuryRoster(rpc, abi, network, signal) {
    const [chain, block] = await Promise.all([rpc("eth_chainId", []), rpc("eth_blockNumber", [])]);
    if(Number(chain) !== network.id || !/^0x[\da-f]+$/i.test(block)) throw Error("Unexpected roster network or block");
    const call = (to, signature, args = "") => {
        signal?.throwIfAborted();
        return rpc("eth_call", [{to, data: abi.encodeFunctionSignature(signature) + args}, block]);
    };
    const code = abi.decodeParameter("address", await call(network.managerAddress, "code()"));
    const decoded = abi.decodeParameters(["address[]", "address[]"], await call(code, "poolInfo()"));
    const markets = Array.from(decoded[0]), pairs = decoded[1];
    if(pairs.length !== markets.length * 2) throw Error("Invalid roster response");
    const rows = markets.flatMap((market, i) => /^0x0{40}$/i.test(market) ? [] :
        [{market: market.toLowerCase(), token0: pairs[i * 2].toLowerCase(), token1: pairs[i * 2 + 1].toLowerCase()}]);
    return {block: BigInt(block).toString(), rows, async readConfiguration() {
        const settings = abi.decodeParameters(["string", "address[]", "address[]", "uint256[]", "bytes"], await call(code, "getOrSet()"));
        const stablecoins = Array.from(settings[1], address => address.toLowerCase());
        const configuredTokens = Array.from(settings[2], address => address.toLowerCase());
        const maxPools = Array.from(settings[3], String);
        if(maxPools.length > configuredTokens.length) throw Error("Invalid max pools configuration");
        return {stablecoins, configuredTokens, maxPools, poolEngine: settings[4]};
    }, async readSupportedAmms(engine) {
        if(!/^0x[\da-f]{40}$/i.test(engine) || /^0x0{40}$/i.test(engine)) throw Error("PoolEngine address unavailable");
        const settings = abi.decodeParameters(["string", "tuple(address factory,uint8 kind)[]"], await call(engine, "getOrSet()"));
        const sources = Array.from(settings[1], ([factory, kind]) => ({factory: factory.toLowerCase(), kind: Number(kind)}));
        for(let i = 0; i < sources.length; i += 3) {
            await Promise.all(sources.slice(i, i + 3).map(async source => {
                try {
                    const args = abi.encodeParameter("address", source.factory).slice(2);
                    const metadata = abi.decodeParameter("tuple(address factory,uint8 kind,string name)", await call(engine, "source(address)", args));
                    source.name = metadata[2];
                } catch(error) { /* Older engines can list a factory without exposing its name. */ }
            }));
        }
        return sources;
    }, async readMarketStates() {
        if(!rows.length) return rows;
        const fields = ["address", "uint64", "uint64", "uint64", "uint64", "uint64", "uint160", "uint128", "uint8"];
        async function readState(row) {
            const result = abi.decodeParameters(fields, await call(code, "marketState(address)", abi.encodeParameter("address", row.market).slice(2)));
            const checkedAt = Number(result[1]), state = Number(result[8]);
            return state >= 0 && state <= 3 ? {...row, state, tvl: checkedAt ? String(result[7]) : null, checkedAt} : row;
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
    const tokenIndices = new Map(latestTokens?.map((token, index) => [canonical(token), index]));
    const limitFor = token => treasuryPoolLimit(limits, tokenIndices.get(canonical(token)));
    const roster = inputs?.roster ?? [...(report.comparison?.exits ?? []),
        ...(report.comparison?.upgrades ?? []).flatMap(item => item.incumbent ? [item.incumbent] : [])];
    const scan = inputs ? compareTreasury(report, configured, roster, overrides, limitFor) : report.comparison;
    const policy = report.balancePolicy;
    const nominal = overrides.minimumTVLInStable ?? BigInt(policy.minimumTVLInStable ?? policy.minimumTVL ?? policy.minimum);
    const tolerance = overrides.tolerance ?? BigInt(report.balancePolicy.admissionTolerancePercentage ?? 0);
    const minimumFor = token => treasuryAdmissionMinimum(nominal, tolerance, limitFor(token));
    const minimum = treasuryAdmissionMinimum(nominal, tolerance, 0n);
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
                if((shared || reference === quote) && tvl != null) (engineTokens[token] ??= {pools: []}).pools.push({...pool, quote: reference, tvl, poolId: ""});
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
            if(item.reason === "higher-tvl") (row.better ??= []).push({source, ...item});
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
        const passing = pools.filter(pool => pool.tvl != null && BigInt(pool.tvl) >= minimumFor(token));
        return limit > 0n && limit < BigInt(passing.length) ? passing.slice(0, Number(limit)) : passing;
    };
    const scanEligible = new Set(), engineEligible = new Set(), selected = new Set();
    const rosterMarkets = new Set(roster.map(pool => pool.market));
    const heldByToken = new Map(configured.map(token => [canonical(token), []]));
    for(const pool of roster) {
        if(pool.state !== 3) heldByToken.get(canonical(pool.token))?.push(pool);
    }
    const margin = BigInt(report.balancePolicy.replacementMarginPercentage ?? 0);
    function classifyShortlist(pools, token, source, eligible) {
        const held = heldByToken.get(token);
        const limit = limitFor(token);
        const weakest = held?.every(pool => pool.tvl != null) ?
            held.reduce((lowest, pool) => !lowest || BigInt(pool.tvl) < BigInt(lowest.tvl) ? pool : lowest, null) : null;
        for(const candidate of shortlist(pools, token)) {
            const row = rowFor(candidate, token, quote);
            if(!row) continue;
            eligible.add(row.key);
            if(source === "engine" || !Array.isArray(enginePairs.get(token)?.ranked)) selected.add(row.key);
            if(!held || rosterMarkets.has(candidate.market)) continue;
            if((!held.length || limit > 0n && BigInt(held.length) < limit) && !row.available?.includes(source)) {
                (row.available ??= []).push(source);
            }
            if(weakest && !row.better?.some(item => item.source === source) && BigInt(candidate.tvl) > BigInt(weakest.tvl)) {
                const meetsMargin = (BigInt(candidate.tvl) - BigInt(weakest.tvl)) * 10n ** 18n >= BigInt(weakest.tvl) * margin;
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
        const ordered = pools.slice().sort((a, b) => BigInt(a.tvl) === BigInt(b.tvl) ?
            a.market.localeCompare(b.market) || (a.poolId ?? "").localeCompare(b.poolId ?? "") : BigInt(a.tvl) > BigInt(b.tvl) ? -1 : 1);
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
        row.unmeasured = row.inScope && (row.scanPrimary && row.scan.tvl == null || row.engineFailed);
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
    const tokenGroups = mergeTreasuryTokenGroups(pairs, limitFor, minimumFor, liveRoster !== null);
    return {rows: diff, tokenGroups, minimum, nominal, tolerance, limitsKnown, defaultLimits};
}

function groupTreasuryPairs(report, rows, {canonical, quote, minimumFor, limitsKnown, pairIssues, stablecoins, tokenPosition, liveRosterKnown}) {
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
        return Array.from(entries, ([key, pool]) => ({key, tvl: pool[field], market: pool.market}))
            .filter(pool => pool.tvl != null && BigInt(pool.tvl) >= minimum);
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

function mergeTreasuryTokenGroups(pairs, limitFor, minimumFor, liveRosterKnown) {
    const groups = new Map();
    for (const pair of pairs) {
        const [token, reference] = pair.addresses;
        if (!groups.has(token)) groups.set(token, []);
        groups.get(token).push({...pair, reference});
    }

    return Array.from(groups, ([token, tokenPairs]) => {
        const limit = limitFor(token);
        const rank = (a, b) => BigInt(a.tvl) === BigInt(b.tvl) ?
            a.market.localeCompare(b.market) || a.key.localeCompare(b.key) : BigInt(a.tvl) > BigInt(b.tvl) ? -1 : 1;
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

if(typeof module !== "undefined") {
    module.exports = compareTreasury;
    module.exports.buildTreasuryDiff = buildTreasuryDiff;
    module.exports.readTreasuryRoster = readTreasuryRoster;
    module.exports.chooseTreasuryQuote = chooseTreasuryQuote;
}
