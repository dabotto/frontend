var TreasuryDiscovery = (function() {
    var file = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/data/treasury-scan/";
    var categories = [
        {id: "roster", label: "In roster", match: row => !!row.roster},
        {id: "scan", label: "Scan eligible", match: row => row.scanEligible},
        {id: "engine", label: "PoolEngine eligible", match: row => row.engineEligible},
        {id: "new", label: "New pools", match: row => row.isNew},
        {id: "newToken", label: "New tokens", match: row => row.isNewToken && row.selected},
        {id: "better", label: "Better by TVL", match: row => row.selected && !!(row.better && row.better.length)},
        {id: "exit", label: "Exit review", match: row => row.exit},
        {id: "mismatch", label: "Discrepancies", match: row => row.mismatch},
        {id: "unknown", label: "Check unavailable", match: row => row.unmeasured},
        {id: "alternate", label: "Other quote", match: row => !row.inScope}
    ];
    var pageSize = 20;
    var agreements = {agree: "Agree", selection: "Different pools", order: "Different order", tvl: "Different TVL", unavailable: "Comparison unavailable"};
    var reasons = {"marked-for-exit": "Marked for exit", "below-immediate-floor": "Below immediate exit floor",
        "below-minimum": "Below admission threshold", "available-slot": "Available slot",
        "higher-tvl": "Higher TVL", "rank-review": "Review rank displacement",
        "unregistered-wrapper": "V4 pool without a registered wrapper", "scan-only": "Found only by the scanner",
        "engine-only": "Found only by PoolEngine", "tvl-difference": "TVL differs", "scan-unmeasured": "Scanner TVL unavailable",
        "ranking-order": "Ranking order differs", "engine-call-failed": "PoolEngine call failed"};
    var addressPattern = /^0x[\da-f]{40}$/i;
    var zero = "0x" + "0".repeat(40);
    var number = new Intl.NumberFormat(undefined, {maximumFractionDigits: 2});
    var filterFields = ["minimumTVLInStable", "tolerance", "maxPools"];

    function parseInput(value, decimals) {
        if(value === "") return undefined;
        if(!/^\d+(?:\.\d+)?$/.test(value) || value.length > 58) return null;
        var [whole, fraction = ""] = value.split(".");
        if(fraction.length > decimals) return null;
        return BigInt(whole + fraction.padEnd(decimals, "0"));
    }

    function inputValue(raw, decimals) {
        var digits = String(raw).padStart(decimals + 1, "0");
        var fraction = digits.slice(-decimals).replace(/0+$/, "");
        return digits.slice(0, -decimals) + (fraction ? "." + fraction : "");
    }

    function parsePoolLimits(value, tokenCount) {
        value = value.trim();
        if(!value) return undefined;
        if(!/^\[\s*(?:\d+(?:\s*,\s*\d+)*)?\s*\]$/.test(value)) return null;
        var contents = value.slice(1, -1).trim();
        var entries = contents ? contents.split(",").map(entry => entry.trim()) : [];
        var maxUint256 = (BigInt(1) << BigInt(256)) - BigInt(1);
        if(entries.length > tokenCount || entries.some(entry => entry.length > 78 || BigInt(entry) > maxUint256)) return null;
        return entries.map(entry => BigInt(entry));
    }

    function overridesFrom(filters, tokenCount) {
        var values = {minimumTVLInStable: parseInput(filters.minimumTVLInStable || "", 18),
            tolerance: parseInput(filters.tolerance || "", 16), maxPools: parsePoolLimits(filters.maxPools || "", tokenCount)};
        if(values.tolerance > BigInt("1000000000000000000")) values.tolerance = null;
        return values;
    }

    function value(raw, unit) {
        if(raw == null || !/^\d+$/.test(raw)) return "Unavailable";
        var n = Number(raw) / 1e18;
        return number.format(n) + " " + unit;
    }

    return React.createClass({
        getInitialState: function() {
            var filters = {};
            try {
                var saved = JSON.parse(window.sessionStorage.getItem(this.filterKey()));
                filterFields.forEach(field => { if(saved && typeof saved[field] === "string") filters[field] = saved[field]; });
                if(filters.minimumTVLInStable === undefined && saved && typeof saved.minimumTVL === "string") filters.minimumTVLInStable = saved.minimumTVL;
                if(/^\d+$/.test(filters.maxPools || "")) filters.maxPools = "[" + filters.maxPools + "]";
            } catch(error) { /* Session storage may be blocked. */ }
            return {categories: [], visible: pageSize, query: "", snapshot: null, status: "loading",
                roster: null, rosterStatus: "loading", filters, validFilters: this.validFilters(filters)};
        },
        filterKey: function() { return "dabotto:treasury:filters:" + this.props.network.id; },
        configuredTokens: function(snapshot) {
            var configuration = this.state.roster && this.state.roster.configuration;
            return configuration ? configuration.configuredTokens : snapshot && snapshot.filterInputs && snapshot.filterInputs.configuredTokens;
        },
        validFilters: function(filters) {
            var values = overridesFrom(filters);
            return Object.fromEntries(filterFields.filter(field => values[field] != null).map(field => [field, filters[field]]));
        },
        changeFilter: function(event) {
            var field = event.currentTarget.name;
            var filters = {...this.state.filters, [field]: event.currentTarget.value};
            var tokens = this.configuredTokens(this.state.snapshot);
            var parsed = field === "maxPools" ? parsePoolLimits(filters.maxPools, tokens ? tokens.length : 0) : overridesFrom(filters)[field];
            if(parsed === null) return this.setState({filters});
            var validFilters = {...this.state.validFilters};
            if(parsed === undefined) delete validFilters[field];
            else validFilters[field] = filters[field];
            try {
                if(Object.keys(validFilters).length) window.sessionStorage.setItem(this.filterKey(), JSON.stringify(validFilters));
                else window.sessionStorage.removeItem(this.filterKey());
            } catch(error) { /* The filters still work in memory. */ }
            this.setState({filters, validFilters, visible: pageSize});
        },
        clearFilters: function() {
            try { window.sessionStorage.removeItem(this.filterKey()); } catch(error) { /* Clear in memory as well. */ }
            this.setState({filters: {}, validFilters: {}, query: "", categories: [], visible: pageSize});
        },
        renderFilters: function(snapshot, unit) {
            var policy = snapshot.balancePolicy;
            var filters = this.state.filters;
            var values = overridesFrom(filters);
            var tokens = this.configuredTokens(snapshot);
            var limitsInvalid = parsePoolLimits(filters.maxPools || "", tokens ? tokens.length : 0) === null;
            var fields = [
                ["minimumTVLInStable", "Minimum TVL (" + unit + ")", inputValue(policy.minimumTVLInStable || policy.minimumTVL || policy.minimum, 18), "decimal"],
                ["tolerance", "Admission tolerance (%)", inputValue(policy.admissionTolerancePercentage, 16), "decimal"],
                ["maxPools", "Max pools per token", "[" + this.diff.defaultLimits.join(", ") + "]", "text"]
            ];
            return <div className="market-panel discovery-filter-panel" aria-label="Treasury filters">
                <div className="discovery-filter-grid">
                    {fields.map(([name, label, placeholder, mode]) => <label key={name}>{label}
                        <input name={name} type="text" inputMode={mode} value={filters[name] || ""}
                            placeholder={placeholder} aria-invalid={name === "maxPools" ? limitsInvalid : values[name] === null}
                            aria-describedby={name === "maxPools" ? "treasury-pool-limits-help" : undefined} onChange={this.changeFilter} />
                    </label>)}
                    <button className="market-retry" type="button" onClick={this.clearFilters}>Clear filters</button>
                </div>
                <small id="treasury-pool-limits-help">Enter an array such as [2, 1, 0] in configured token order. The last entry also applies to the remaining tokens.
                    {" "}Zero or [] means unlimited. A blank field uses the configured limits.</small>
                {tokens && tokens.length > 0 && <details>
                    <summary>Configured token order ({tokens.length})</summary>
                    <ol>{tokens.map(address => <li key={address}>{this.label(snapshot, address)} {this.addressLink(address)}</li>)}</ol>
                </details>}
                {(values.minimumTVLInStable === null || values.tolerance === null) &&
                    <p role="status">Enter a nonnegative TVL and a tolerance between 0 and 100%.</p>}
                {limitsInvalid && <p role="status">{tokens ?
                    "Enter an array of up to " + tokens.length + " nonnegative whole numbers." : "The configured token order is unavailable. Try [] for unlimited pools."}</p>}
            </div>;
        },
        componentDidMount: function() { this.refresh(); },
        componentWillUnmount: function() { if(this.request) this.request.abort(); },
        refreshRoster: async function(request) {
            var network = this.props.network;
            var preferred;
            try { preferred = readNetworkPreference("managerReadRpc"); } catch(error) { /* Read with the network default. */ }
            var rpcUrls = [preferred, network.publicReadRpc].filter(Boolean);
            var transports = [...new Set(rpcUrls)].map(url => async function(method, params) {
                var res = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json"},
                    body: JSON.stringify({jsonrpc: "2.0", id: 1, method, params}),
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(10000)])});
                if(!res.ok) throw Error("Roster RPC request failed");
                var result = await res.json();
                if(result.error || result.result == null) throw Error("Roster RPC response unavailable");
                return result.result;
            });
            var provider = window.web3 && window.web3.currentProvider || window.ethereum;
            if(provider && typeof provider.request === "function") transports.push((method, params) => provider.request({method, params}));
            for(var rpc of transports) {
                if(request.signal.aborted) return;
                try {
                    var roster = await readTreasuryRoster(rpc, window.web3util.eth.abi, network, request.signal);
                    if(request.signal.aborted) return;
                    this.setState({roster: {block: roster.block, rows: roster.rows, configuration: null, readingAmms: true}, rosterStatus: "ready"});
                    await Promise.all([
                        roster.readConfiguration().then(async configuration => {
                            if(request.signal.aborted) return;
                            this.setState(({roster}) => ({roster: {...roster, configuration}}));
                            var amms = await roster.readSupportedAmms(configuration.poolEngine);
                            if(!request.signal.aborted) this.setState(({roster}) => ({roster: {...roster, amms}}));
                        }).catch(() => { /* The scan snapshot can supply the AMM list. */ }).finally(() => {
                            if(!request.signal.aborted) this.setState(({roster}) => ({roster: {...roster, readingAmms: false}}));
                        }),
                        roster.readMarketStates().then(rows => {
                            if(!request.signal.aborted) this.setState(({roster}) => ({roster: {...roster, rows}}));
                        })
                    ]);
                    return;
                } catch(error) { /* Try the next read-only provider. */ }
            }
            if(!request.signal.aborted) this.setState({rosterStatus: "error"});
        },
        refresh: async function() {
            if(this.request) this.request.abort();
            var request = this.request = new AbortController();
            this.setState({status: "loading", rosterStatus: "loading"});
            this.refreshRoster(request);
            try {
                var res = await fetch(file + this.props.network.id + "/latest.json", {cache: "no-cache", signal: request.signal});
                if(res.status === 404) {
                    if(!request.signal.aborted) this.setState({status: "missing"});
                    return;
                }
                if(!res.ok) throw Error("Scan request failed");
                var snapshot = await res.json();
                if(snapshot.schemaVersion !== 1 || snapshot.chainId !== this.props.network.id ||
                    !["additions", "upgrades", "exits"].every(id => snapshot.comparison && Array.isArray(snapshot.comparison[id])) ||
                    !/^\d+$/.test(snapshot.block)) throw Error("Invalid Treasury snapshot");
                if(!request.signal.aborted) this.setState({snapshot, status: "ready", visible: pageSize});
            } catch(error) {
                if(!request.signal.aborted) this.setState({status: "error"});
            }
        },
        addressLink: function(address, fullAddress) {
            if(!addressPattern.test(address || "") || address === zero) return null;
            return <a title={address} href={this.props.network.explorerUrl.replace(/\/$/, "") + "/address/" + address}
                target="_blank" rel="noopener noreferrer">{fullAddress ? address : address.slice(0, 8) + "…" + address.slice(-4)}</a>;
        },
        renderSupportedAmms: function(snapshot, roster, rosterStatus) {
            var live = roster && roster.amms;
            var scanned = snapshot && Array.isArray(snapshot.ammSources) && snapshot.ammSources;
            var sources = live || scanned;
            var reading = rosterStatus === "loading" || roster && roster.readingAmms;
            var kinds = {1: "V3 factory", 2: "Slipstream factory", 3: "V4 wrapper", 4: "Algebra Integral factory"};
            return <details className="market-panel discovery-amms">
                <summary>Supported AMMs{sources && " (" + sources.length + ")"}</summary>
                {sources && !live && <p className="discovery-note">From the scan at block {number.format(Number(snapshot.block))}.</p>}
                {sources ? sources.length > 0 ? <ul>
                    {sources.map(source => <li key={source.factory}>
                        <strong>{source.name || kinds[source.kind] || "AMM factory"}</strong>
                        {this.addressLink(source.factory, true)}
                    </li>)}
                </ul> : <p>No AMMs configured.</p> :
                    <p role="status">{reading ? "Reading PoolEngine settings…" : "The supported AMM list is unavailable."}</p>}
            </details>;
        },
        label: function(snapshot, address) {
            return (snapshot.assets[address] || {}).symbol || address && address.slice(0, 10) || "—";
        },
        diffFor: function(snapshot, validFilters) {
            var roster = this.state.roster;
            if(this.diffSnapshot !== snapshot || this.diffFilters !== validFilters || this.diffRoster !== roster) {
                this.diffSnapshot = snapshot;
                this.diffFilters = validFilters;
                this.diffRoster = roster;
                var tokens = this.configuredTokens(snapshot);
                this.diff = buildTreasuryDiff(snapshot, overridesFrom(validFilters, tokens ? tokens.length : 0), roster ? roster.rows : null,
                    roster && roster.configuration, this.props.network.wrappedNativeTokenAddress);
            }
            return this.diff;
        },
        rosterOnlyReport: function() {
            if(!this.emptyReport) {
                var network = this.props.network;
                var quote = (network.positionFallbackTokenAddress || network.referenceTokenAddress).toLowerCase();
                var assets = Object.fromEntries(Object.entries(network.tokenRegistry || {}).map(([address, asset]) => [address.toLowerCase(), asset]));
                this.emptyReport = {assets, quote, balancePolicy: {stablecoin: quote, minimum: "0"},
                    comparison: {additions: [], upgrades: [], exits: []}, tokens: {}};
            }
            return this.emptyReport;
        },
        toggleCategory: function(id) {
            this.setState(({categories}) => ({
                categories: !id ? [] : categories.includes(id) ? categories.filter(value => value !== id) : [...categories, id],
                visible: pageSize
            }));
        },
        metric: function(title, raw, unit, status) {
            return <div className="discovery-pool">
                <small>{title}</small>
                <strong>{raw == null ? "—" : value(raw, unit)}</strong>
                <span>{status}</span>
            </div>;
        },
        renderIssue: function(item, snapshot, index) {
            return <div className="discovery-audit-item" key={index}>
                <strong>{reasons[item.reason] || item.reason}</strong>
                {item.scanTVL != null && <span>Scan {value(item.scanTVL, this.label(snapshot, item.quote))}</span>}
                {item.engineTVL != null && <span>PoolEngine {value(item.engineTVL, this.label(snapshot, item.quote))}</span>}
                {item.error && <span>{item.error} {item.selector}</span>}
                {item.scanOrder && <div className="discovery-audit-order">
                    {[["Scan order", item.scanOrder], ["PoolEngine order", item.engineOrder]].map(([label, order]) =>
                        <div key={label}><small>{label}</small><ol>{order.map(address => <li key={address}>{this.addressLink(address)}</li>)}</ol></div>)}
                </div>}
            </div>;
        },
        renderRow: function(row, snapshot, unit) {
            var scan = row.scan || {}, roster = row.roster || {}, engine = row.engine || {};
            var exits = row.exits || [], better = row.better || [], available = row.available || [];
            var issues = row.issues.filter(item => item.reason !== "ranking-order");
            var pool = row.scan || roster;
            var native = pool.token0 === zero || pool.token1 === zero;
            var rosterState = row.roster ? ({1: "Eligible", 2: "Suspended", 3: "Marked for exit"}[roster.state] || "In roster") :
                this.state.roster ? "Outside roster" : "Roster unavailable";
            var minimum = (row.minimum !== null && row.minimum !== undefined) ? row.minimum : this.diff.minimum;
            var scanStatus = row.scanEligible ? "Selected #" + row.scanRank : !row.comparePair ? "Outside scan" : !this.diff.limitsKnown ? "Pool limit unavailable" :
                !row.scanPrimary ? "Missing from scan" : scan.tvl == null ? "TVL unavailable" :
                    BigInt(scan.tvl) < minimum ? "Below minimum" : "Outside max pools";
            var engineStatus = row.engineEligible ? "Selected #" + row.engineRank : !row.comparePair ? "Outside scan" : !this.diff.limitsKnown ? "Pool limit unavailable" :
                row.engineFailed ? "Call failed" : !row.engineKnown ? "Ranking unavailable" :
                    engine.balance == null ? "TVL unavailable or missing from ranking" :
                        BigInt(engine.balance) < minimum ? "Below minimum" : "Outside max pools";
            var poolUrl = scan.marketUrl;
            if(!/^https:\/\//i.test(poolUrl || "")) poolUrl = "";
            var tags = categories.filter(category => ["roster", "new", "newToken", "better", "exit", "mismatch"].includes(category.id) && category.match(row));
            return <article className="discovery-row" key={row.key}>
                <div className="discovery-pool-heading">
                    <div className="discovery-token">
                        <strong>{this.label(snapshot, row.reference)} · {scan.protocol || "Pool"}{native && " · Native ETH"}</strong>
                        <span>{this.addressLink(row.market)}
                            {row.market === zero && row.poolId && (poolUrl ?
                                <a href={poolUrl} title={row.poolId} target="_blank" rel="noopener noreferrer">{row.poolId.slice(0, 10)}…{row.poolId.slice(-6)}</a> :
                                <code title={row.poolId}>{row.poolId.slice(0, 10)}…{row.poolId.slice(-6)}</code>)}</span>
                    </div>
                    {tags.length > 0 && <div className="discovery-tags">{tags.map(tag =>
                        <span key={tag.id} className={"discovery-tag discovery-tag-" + tag.id}>{tag.label}</span>)}</div>}
                </div>
                <div className="discovery-pools">
                    {this.metric("Last recorded roster TVL", roster.tvl, unit, rosterState)}
                    {this.metric("Scan TVL", scan.tvl, unit, scanStatus)}
                    {this.metric("PoolEngine TVL", engine.balance, engine.quote ? this.label(snapshot, engine.quote) : unit, engineStatus)}
                </div>
                {(exits.length > 0 || better.length > 0 || available.length > 0 || issues.length > 0 || engine.rank) &&
                    <details className="discovery-diff-detail">
                        <summary>Decision details</summary>
                        {engine.rank && <small>PoolEngine rank #{engine.rank} · {this.label(snapshot, engine.quote)}</small>}
                        {available.length > 0 && <small>Available slot · {available.map(source => source === "engine" ? "PoolEngine" : "Scan").join(" and ")}</small>}
                        {exits.map((exit, index) => <small key={index}>At scan block · {reasons[exit.reason] || exit.reason}
                            {exit.replacement && <> · Replacement candidate {this.addressLink(exit.replacement)}</>}</small>)}
                        {better.map(item => <small key={item.source}>{item.source === "engine" ? "PoolEngine" : "Scan"} · Compared with {this.addressLink(item.incumbent.market)}
                            {" · "}{value(item.incumbent.tvl, unit)} · {item.meetsMargin ? "Meets replacement margin" : "Below replacement margin"}</small>)}
                        {issues.map((item, index) => this.renderIssue(item, snapshot, index))}
                    </details>}
            </article>;
        },
        renderSelection: function(title, entries, poolRows, available, unit, report) {
            return <div className="discovery-pair-selection">
                <h4>{title}</h4>
                {entries.length ? <ol>{entries.map(item => {
                    var row = poolRows.get(item.key);
                    var pool = row.scan || {};
                    var native = pool.token0 === zero || pool.token1 === zero;
                    return <li key={item.key}>
                        <span>{this.label(report, row.reference)} · {pool.protocol || "Pool"}{native && " · Native ETH"} {row.market === zero && row.poolId ?
                            <code title={row.poolId}>{row.poolId.slice(0, 10)}…{row.poolId.slice(-6)}</code> : this.addressLink(row.market)}</span>
                        <strong title={inputValue(item.tvl, 18) + " " + unit}>{value(item.tvl, unit)}</strong>
                    </li>;
                })}</ol> : <p>{available ? "No pools pass the filters." : "Selection unavailable."}</p>}
            </div>;
        },
        renderTokenGroup: function(group, report, unit, hasSnapshot) {
            var poolRows = new Map(group.rows.map(row => [row.key, row]));
            var nominal = this.diff.nominal;
            var tolerance = inputValue(this.diff.tolerance, 16);
            return <section className="discovery-pair" key={group.key}>
                <div className="discovery-pool-heading">
                    <h3>{this.label(report, group.token)}</h3>
                    {hasSnapshot && <div className="discovery-tags">
                        {this.diff.limitsKnown && <span className="discovery-tag">{group.limit > 0 ? "Max pools " + group.limit : "Unlimited pools"}</span>}
                        <span className={"discovery-tag discovery-agreement-" + group.agreement}>{agreements[group.agreement]}</span>
                    </div>}
                </div>
                {hasSnapshot && this.diff.limitsKnown && <p className="discovery-note">
                    Minimum balance per pool <strong>{value(group.minimum, unit)}</strong>
                    {" · "}{value(nominal, unit)}{group.limit > 0 && " ÷ " + group.limit + " = " + value(nominal / group.limit, unit)}
                    {" before "}{tolerance}{"% tolerance"}
                </p>}
                {hasSnapshot && <div className="discovery-pair-selections">
                    {group.agreement === "agree" ? this.renderSelection("Scan and PoolEngine", group.scan, poolRows, true, unit, report) : <>
                        {this.renderSelection("Scan", group.scan, poolRows, this.diff.limitsKnown && group.scanKnown, unit, report)}
                        {this.renderSelection("PoolEngine", group.engine, poolRows, this.diff.limitsKnown && group.engineKnown, unit, report)}
                    </>}
                </div>}
                {group.issues.length > 0 && <details className="discovery-pair-issues">
                    <summary>Verification notes ({group.issues.length})</summary>
                    {group.issues.map((issue, index) => this.renderIssue(issue, report, index))}
                </details>}
                <details open={hasSnapshot ? undefined : true} className="discovery-pair-pools">
                    <summary>Matching pools ({group.rows.length})</summary>
                    {group.rows.map(row => this.renderRow(row, report, unit))}
                </details>
            </section>;
        },
        render: function() {
            var {snapshot, status, roster, rosterStatus, query, categories: active, visible} = this.state;
            var report = snapshot || (roster && this.rosterOnlyReport());
            var trimmed = query.trim().toLowerCase();
            var diff = report && this.diffFor(report, this.state.validFilters);
            var unit = report && this.label(report, report.quote) || "USDC";
            var assetTerms = address => {
                var asset = (report.assets || {})[address] || {};
                return [address, asset.symbol, asset.name];
            };
            var matchesRow = row => {
                var scan = row.scan || {}, roster = row.roster || {};
                return [row.market, row.poolId, scan.protocol, scan.factory, ...row.issues.map(issue => reasons[issue.reason]),
                    ...[row.reference, ...row.tokens, ...row.quotes, scan.token0, scan.token1, roster.token0, roster.token1].flatMap(assetTerms)]
                    .some(value => value && value.toLowerCase().includes(trimmed));
            };
            var filters = categories.filter(category => active.includes(category.id));
            var rowMatches = (row, group, category) => category.id === "mismatch" ?
                group.agreement !== "agree" && group.agreement !== "unavailable" && row.mismatch :
                category.id === "unknown" ? group.agreement === "unavailable" : category.match(row);
            var matches = diff ? diff.tokenGroups.flatMap(group => {
                var matchToken = !trimmed || assetTerms(group.token).some(value => value && value.toLowerCase().includes(trimmed));
                var rows = group.rows.filter(row => (!snapshot || row.selected) && (matchToken || matchesRow(row)));
                return rows.length ? [{...group, rows}] : [];
            }) : [];
            var groups = matches.flatMap(group => {
                var rows = filters.length ? group.rows.filter(row => filters.some(category => rowMatches(row, group, category))) : group.rows;
                if(!rows.length) return [];
                var keys = new Set(rows.map(row => row.key));
                var markets = new Set(rows.map(row => row.market));
                var issues = group.issues.flatMap(issue => {
                    if(!issue.scanOrder) return [issue];
                    var scanOrder = issue.scanOrder.filter(address => markets.has(address));
                    var engineOrder = issue.engineOrder.filter(address => markets.has(address));
                    return scanOrder.some((address, index) => address !== engineOrder[index]) ? [{...issue, scanOrder, engineOrder}] : [];
                });
                return [{...group, rows, issues, scan: group.scan.filter(pool => keys.has(pool.key)), engine: group.engine.filter(pool => keys.has(pool.key))}];
            });
            var blocks = this.props.network.explorerUrl.replace(/\/$/, "") + "/block/";
            return <div className="discovery page-stack">
                <header className="discovery-header">
                    <div><h1>Treasury Discovery</h1><p>{this.props.network.name} · Roster, scan and PoolEngine</p></div>
                    <button className="button-base market-retry" type="button" onClick={this.refresh} disabled={status === "loading" && rosterStatus === "loading"}>Refresh</button>
                </header>
                {this.renderSupportedAmms(snapshot, roster, rosterStatus)}
                {status === "loading" && <p role="status">Loading latest Treasury scan…</p>}
                {status === "missing" && <p role="status">A Treasury snapshot has yet to be published for this network.</p>}
                {status === "error" && <p role="status">The latest Treasury scan could not be loaded.</p>}
                {rosterStatus === "loading" && <p role="status">Reading the pool roster from the contracts…</p>}
                {rosterStatus === "error" && <p role="status">{roster ? "Roster refresh failed. Showing the last contract read." : "The pool roster could not be read from the contracts."}</p>}
                {report && <>
                    <div className="discovery-meta">
                        {roster && <span>On-chain roster · <strong>{roster.rows.length}</strong> pools · Block <a href={blocks + roster.block} target="_blank" rel="noopener noreferrer">{number.format(Number(roster.block))}</a></span>}
                        {snapshot && <>
                            <span>Scan block <a href={blocks + snapshot.block} target="_blank" rel="noopener noreferrer">{number.format(Number(snapshot.block))}</a></span>
                            {Number.isFinite(Date.parse(snapshot.generatedAt)) && <time dateTime={snapshot.generatedAt}>{new Date(snapshot.generatedAt).toLocaleString()}</time>}
                            <span>Minimum for unlimited pools <strong>{value(String(diff.minimum), unit)}</strong></span>
                            <span><strong>{snapshot.counts.pools}</strong> pools scanned</span>
                            <a href={file + this.props.network.id + "/latest.json"} target="_blank" rel="noopener noreferrer">Raw scan JSON</a>
                        </>}
                    </div>
                    {snapshot && this.renderFilters(snapshot, unit)}
                    {snapshot && !diff.limitsKnown && <p className="discovery-note" role="status">The configured token order is unavailable. Refresh the contract settings.</p>}
                    <section className="market-panel discovery-panel" aria-label="Pool comparison">
                        <div className="discovery-section-heading"><h2>Tokens</h2>
                            <input type="search" aria-label="Search token, pool or protocol" placeholder="Search token, pool or protocol" value={query}
                                onChange={event => this.setState({query: event.target.value, visible: pageSize})} />
                        </div>
                        <div className="discovery-toggles" role="group" aria-label="Pool comparison filters">
                            <button type="button" aria-pressed={!active.length} onClick={() => this.toggleCategory()}>{snapshot ? "Eligible tokens" : "All tokens"} <strong>{matches.length}</strong></button>
                            {categories.map(category => <button key={category.id} type="button" aria-pressed={active.includes(category.id)}
                                onClick={() => this.toggleCategory(category.id)}>
                                {category.label} <strong>{matches.filter(group => group.rows.some(row => rowMatches(row, group, category))).length}</strong>
                            </button>)}
                        </div>
                        {snapshot && <p className="discovery-note">Both selections use the same TVL and tolerance. Each token has one max pools limit across all quotes.</p>}
                        <p className="discovery-note" role="status">{groups.length ? "Showing " + Math.min(groups.length, visible) + " of " + groups.length + " tokens" : "No pools match the filters."}</p>
                        {groups.slice(0, visible).map(group => this.renderTokenGroup(group, report, unit, !!snapshot))}
                        {groups.length > visible && <button className="market-retry" type="button" onClick={() => this.setState({visible: visible + pageSize})}>Show more tokens</button>}
                    </section>
                </>}
            </div>;
        }
    });
})();
