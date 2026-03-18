var PoolMarket = React.createClass({
    getInitialState: function() {
        return {snapshot: null, loading: true, error: false, query: "", filter: "all", sortColumn: null, sortDirection: "ascending"};
    },
    componentDidMount: function() {
        this.loadSnapshot();
    },
    componentWillUnmount: function() {
        this.request && this.request.abort();
        this.request = null;
    },
    loadSnapshot: function() {
        this.request && this.request.abort();
        var request = this.request = new AbortController();
        var chainId = this.props.chainId;
        var base = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/";
        var timer = setTimeout(() => request.abort("timeout"), 12000);
        this.setState({snapshot: null, loading: true, error: false});
        fetch(base + "data/pool-market/" + chainId + "/latest.json", {cache: "no-cache", credentials: "omit", signal: request.signal}).then(response => {
            if(response.status === 404) return null;
            if(!response.ok) throw Error("Snapshot unavailable");
            return response.json();
        }).then(snapshot => {
            if(this.request !== request || request.signal.aborted) return;
            if(snapshot !== null && !this.validSnapshot(snapshot, chainId)) throw Error("Invalid snapshot");
            this.setState({snapshot: snapshot, loading: false});
        }).catch(() => {
            if(this.request === request && (!request.signal.aborted || request.signal.reason === "timeout")) this.setState({loading: false, error: true});
        }).finally(() => clearTimeout(timer));
    },
    validSnapshot: function(snapshot, id) {
        var amount = x => x === null || Number.isFinite(x) && x >= 0;
        var address = x => typeof x === "string" && /^0x[0-9a-f]{40}$/i.test(x);
        if(!snapshot || snapshot.schemaVersion !== 1 || snapshot.chainId !== id || snapshot.source !== "chain" ||
            snapshot.quoteCurrency !== "USD" || ["complete", "unavailable"].indexOf(snapshot.status) === -1 || !Number.isFinite(Date.parse(snapshot.asOf)) || !Array.isArray(snapshot.pools)) return false;
        if(snapshot.status === "unavailable") return snapshot.pools.length === 0;
        if(!Number.isSafeInteger(snapshot.blockNumber) || snapshot.blockNumber < 0 || !/^0x[0-9a-f]{64}$/i.test(snapshot.blockHash)) return false;
        if(!snapshot.screening || !Number.isFinite(snapshot.screening.minTvlUsd) || !Number.isFinite(snapshot.screening.maxTokenShare)) return false;
        var ids = new Set();
        return snapshot.pools.every(pool => {
            if(!pool || typeof pool.id !== "string" || ids.has(pool.id) || !address(pool.token0) || !address(pool.token1) ||
                typeof pool.pair !== "string" || typeof pool.venue !== "string" || typeof pool.type !== "string" ||
                !(pool.managerIndex === null || Number.isSafeInteger(pool.managerIndex) && pool.managerIndex >= 0) ||
                !amount(pool.managerBalanceUsd) || !amount(pool.tvlUsd) || !amount(pool.token0ValueUsd) || !amount(pool.token1ValueUsd) ||
                ["passed", "failed", "unavailable"].indexOf(pool.screeningStatus) === -1) return false;
            ids.add(pool.id);
            return true;
        });
    },
    formatUsd: function(value) {
        if(value === null) return String.fromCharCode(0x2014);
        if(value > 0 && value < 0.000001) return "<$0.000001";
        return new Intl.NumberFormat("en-US", {style: "currency", currency: "USD", maximumFractionDigits: value < 1 ? 6 : 2}).format(value);
    },
    pairKey: function(pool) {
        return [pool.token0.toLowerCase(), pool.token1.toLowerCase()].sort().join(":");
    },
    coverageRank: function(pool, managedPairs) {
        return pool.managerIndex !== null ? 0 : managedPairs.has(this.pairKey(pool)) ? 1 : 2;
    },
    sortValue: function(pool, managedPairs) {
        switch(this.state.sortColumn) {
            case "pair": return pool.pair + " " + pool.venue;
            case "coverage": return this.coverageRank(pool, managedPairs);
            case "balance": return pool.managerBalanceUsd;
            case "tvl": return pool.tvlUsd;
            case "tokens": return pool.token0ValueUsd;
            case "screen": return {passed: 0, failed: 1}[pool.screeningStatus];
        }
    },
    sortedPools: function(pools, managedPairs) {
        if(this.state.sortColumn === null) return pools.sort((first, second) => Number(first.managerIndex === null) - Number(second.managerIndex === null) ||
            (second.tvlUsd === null ? -1 : second.tvlUsd) - (first.tvlUsd === null ? -1 : first.tvlUsd) || first.id.localeCompare(second.id));
        var direction = this.state.sortDirection === "ascending" ? 1 : -1;
        return pools.map(pool => ({pool, value: this.sortValue(pool, managedPairs)})).sort((a, b) => {
            if((a.value == null) !== (b.value == null)) return a.value == null ? 1 : -1;
            var comparison = a.value == null ? 0 : typeof a.value === "string" ? a.value.localeCompare(b.value) : a.value - b.value;
            return direction * comparison || a.pool.id.localeCompare(b.pool.id);
        }).map(entry => entry.pool);
    },
    renderSortHeader: function(column, label, sortLabel) {
        var direction = this.state.sortColumn === column ? this.state.sortDirection : undefined;
        return <MarketSortHeader label = {label} sortLabel = {sortLabel} direction = {direction} onSort = {() => this.setState(state => ({
            sortColumn: column,
            sortDirection: state.sortColumn === column && state.sortDirection === "ascending" ? "descending" : "ascending"
        }))}/>;
    },
    renderRow: function(pool, managedPairs) {
        var coverage = this.coverageRank(pool, managedPairs);
        var reason = {"low-tvl": "Below minimum TVL", imbalanced: "Token share exceeds limit", "missing-quote": "USD quote unavailable", "market-unavailable": "Market data unavailable", "unsupported-pool": "Pool valuation unsupported", "no-liquidity": "No active liquidity"};
        return <tr key = {pool.id}>
            <th scope = "row">{pool.pair}<small>{pool.venue}</small></th>
            <td>{coverage === 0 ? "Manager #" + pool.managerIndex : coverage === 1 ? "Same-pair alternative" : "Market only"}</td>
            <td>{this.formatUsd(pool.managerBalanceUsd)}</td>
            <td>{this.formatUsd(pool.tvlUsd)}</td>
            <td>{this.formatUsd(pool.token0ValueUsd)} / {this.formatUsd(pool.token1ValueUsd)}</td>
            <td><span className = {"market-screen market-screen-" + pool.screeningStatus}>{pool.screeningStatus === "passed" ? "Passes screen" : reason[pool.reason] || (pool.screeningStatus === "failed" ? "Outside thresholds" : "Data unavailable")}</span></td>
        </tr>;
    },
    render: function() {
        var snapshot = this.state.snapshot;
        var pools = snapshot ? snapshot.pools : [];
        var managed = pools.filter(pool => pool.managerIndex !== null);
        var managedPairs = new Set(managed.map(this.pairKey));
        var query = this.state.query.trim().toLowerCase();
        var visible = this.sortedPools(pools.filter(pool => {
            var matches = [pool.pair, pool.venue, pool.id, pool.token0, pool.token1].some(value => value.toLowerCase().includes(query));
            return matches && (this.state.filter === "all" || (this.state.filter === "managed" ? pool.managerIndex !== null : pool.managerIndex === null));
        }), managedPairs);
        var stale = snapshot && Date.now() - Date.parse(snapshot.asOf) > 6 * 3600000;
        var separator = " " + String.fromCharCode(0x00b7) + " ";
        return <div className = "market-sections"><PoolHealth chainId = {this.props.chainId} formatUsd = {this.formatUsd}/><section className = "market-panel" aria-label = "Pool Market">
            <header className = "market-heading">
                <h2>Pool comparison</h2>
                <p>{managed.length} Manager pools{separator}{pools.length - managed.length} market pools</p>
            </header>
            {snapshot && <p className = "market-meta" role = "status">
                {stale ? "Stale snapshot" : "On-chain snapshot"}
                {snapshot.blockNumber === null ? "" : separator + "Block " + snapshot.blockNumber.toLocaleString("en-US")}
                {separator + new Date(snapshot.asOf).toLocaleString()}
                {snapshot.coverage === "manager-only" ? separator + "Manager pools only. Market sources and USD quotes are unavailable." : snapshot.screening ? separator + "Minimum TVL " + this.formatUsd(snapshot.screening.minTvlUsd) + separator + "Max token share " + (snapshot.screening.maxTokenShare * 100).toFixed(0) + "%" : ""}
            </p>}
            {snapshot && Array.isArray(snapshot.unavailableSources) && snapshot.unavailableSources.length > 0 &&
                <p className = "market-meta">Uncovered sources: {snapshot.unavailableSources.join(", ")}.</p>}
            {this.state.loading ? <p role = "status">Loading pool data...</p> : this.state.error ? <p role = "alert">Pool data could not be loaded. <button type = "button" className = "market-retry" onClick = {this.loadSnapshot}>Retry</button></p> :
                !snapshot || snapshot.status === "unavailable" ? <p role = "status">No snapshot is available for this chain.</p> : <div>
                    <div className = "market-filters">
                        <label>Search<input type = "search" placeholder = "Pair, venue or address" value = {this.state.query} onChange = {event => this.setState({query: event.target.value})}/></label>
                        <label>Pool type<select value = {this.state.filter} onChange = {event => this.setState({filter: event.target.value})}>
                            <option value = "all">All pools</option><option value = "managed">Manager pools</option><option value = "market">Market pools</option>
                        </select></label>
                    </div>
                    {visible.length ? <div className = "market-table-scroll" tabIndex = "0" role = "region" aria-label = "Pool comparison table"><table className = "market-table market-table-sortable"><thead><tr>
                        {this.renderSortHeader("pair", "Pair and venue")}
                        {this.renderSortHeader("coverage", "Coverage")}
                        {this.renderSortHeader("balance", "Manager balance")}
                        {this.renderSortHeader("tvl", "Pool TVL")}
                        {this.renderSortHeader("tokens", "Token 0 / Token 1", "Token 0 value")}
                        {this.renderSortHeader("screen", "Liquidity screen")}
                    </tr></thead><tbody>{visible.map(pool => this.renderRow(pool, managedPairs))}</tbody></table></div> : <p role = "status">{pools.length ? "No pools match the filters." : "No pools in this snapshot."}</p>}
                </div>}
        </section></div>;
    }
});
