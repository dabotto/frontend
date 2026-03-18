var PoolHealth = React.createClass({
    getInitialState: function() {
        return {health: null, loading: true, error: false, sortColumn: "health", sortDirection: "ascending"};
    },
    componentDidMount: function() {
        this.loadHealth();
    },
    componentWillUnmount: function() {
        this.request && this.request.abort();
        this.request = null;
    },
    loadHealth: function() {
        this.request && this.request.abort();
        var request = this.request = new AbortController();
        var base = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/";
        var timer = setTimeout(() => request.abort("timeout"), 12000);
        this.setState({loading: true, error: false});
        fetch(base + "data/pool-market/" + this.props.chainId + "/health.json", {cache: "no-cache", credentials: "omit", signal: request.signal})
            .then(response => {
                if(response.status === 404) return null;
                if(!response.ok) throw Error("Health snapshot unavailable");
                return response.json();
            }).then(health => {
                if(this.request !== request || request.signal.aborted) return;
                if(health !== null && !this.validHealth(health)) throw Error("Invalid health snapshot");
                this.setState({health, loading: false});
            }).catch(() => {
                if(this.request === request && (!request.signal.aborted || request.signal.reason === "timeout")) this.setState({loading: false, error: true});
            }).finally(() => clearTimeout(timer));
    },
    validHealth: function(data) {
        var numeric = value => value === null || Number.isFinite(value);
        var status = ["healthy", "watch", "critical", "insufficient"];
        if(!data || data.schemaVersion !== 1 || data.chainId !== this.props.chainId || data.source !== "chain" ||
            !["complete", "unavailable"].includes(data.status) || !Number.isFinite(Date.parse(data.asOf)) ||
            !Array.isArray(data.pools) || !data.limits || !Number.isFinite(data.limits.dustUsd) ||
            !Number.isFinite(data.limits.nearRangeFraction) || !Number.isFinite(data.limits.reserveDropFraction)) return false;
        if(data.status === "unavailable") return !data.pools.length;
        if(!Number.isSafeInteger(data.blockNumber) || data.blockNumber < 0 || !/^0x[0-9a-f]{64}$/i.test(data.blockHash)) return false;
        return data.pools.every(row => row && /^0x[0-9a-f]{40}$/i.test(row.pool) && typeof row.pair === "string" && Number.isSafeInteger(row.managerIndex) &&
            status.includes(row.status) && Array.isArray(row.reasons) && numeric(row.managerBalanceUsd) && numeric(row.tvlUsd) && numeric(row.pendingUsd) &&
            (row.range === null || row.range && ["inside", "near", "outside"].includes(row.range.state) &&
                [row.range.low, row.range.price, row.range.high].every(Number.isFinite)) &&
            row.windows && ["h3", "h24", "d7"].every(key => {
                var window = row.windows[key];
                return window === null || window && Number.isFinite(window.hours) &&
                    ["swaps", "volumeUsd", "paidUsd", "accruedUsd", "tvlChange", "reservesChange"].every(field => numeric(window[field]));
            }));
    },
    sortBy: function(column) {
        this.setState(state => ({
            sortColumn: column,
            sortDirection: state.sortColumn === column && state.sortDirection === "ascending" ? "descending" : "ascending"
        }));
    },
    sortValue: function(row) {
        switch(this.state.sortColumn) {
            case "pool": return row.pair;
            case "health": return {critical: 0, watch: 1, healthy: 2}[row.status];
            case "balance": return row.managerBalanceUsd;
            case "price": return row.range && row.range.price;
            case "tvl": return row.tvlUsd;
            case "reserves": return row.windows.h3 && row.windows.h3.reservesChange;
            case "volume": return row.windows.h24 && row.windows.h24.volumeUsd;
            case "fees": return row.windows.h24 && row.windows.h24.accruedUsd;
        }
    },
    sortedPools: function(pools) {
        var direction = this.state.sortDirection === "ascending" ? 1 : -1;
        return pools.map(row => ({row, value: this.sortValue(row)})).sort((a, b) => {
            if((a.value == null) !== (b.value == null)) return a.value == null ? 1 : -1;
            var comparison = a.value == null ? 0 : typeof a.value === "string" ? a.value.localeCompare(b.value) : a.value - b.value;
            return direction * comparison || a.row.managerIndex - b.row.managerIndex;
        }).map(entry => entry.row);
    },
    renderSortHeader: function(column, label, sortLabel = label) {
        var direction = this.state.sortColumn === column ? this.state.sortDirection : undefined;
        return <MarketSortHeader label = {label} sortLabel = {sortLabel} direction = {direction} onSort = {() => this.sortBy(column)}/>;
    },
    renderRow: function(row) {
        var status = {healthy: "Healthy", watch: "Watch", critical: "Critical", insufficient: "Insufficient data"};
        var tone = {healthy: "success", watch: "warning", critical: "danger", insufficient: "status-pill-neutral"};
        var reasons = {dust: "Negligible balance", "outside-range": "Outside reported range", "near-range": "Near range limit", rebalance: "Rebalance flagged", "reserves-drop": "Reserves dropped", "no-swaps": "No swaps in 24h", "no-fees": "No fees in 24h", "missing-data": "Coverage incomplete"};
        var h3 = row.windows.h3 || {}, h24 = row.windows.h24 || {}, d7 = row.windows.d7 || {};
        var dash = String.fromCharCode(0x2014);
        var usd = value => Number.isFinite(value) ? this.props.formatUsd(value) : dash;
        var percent = value => Number.isFinite(value) ? new Intl.NumberFormat("en-US", {style: "percent", maximumFractionDigits: 1, signDisplay: "exceptZero"}).format(value) : dash;
        var price = value => new Intl.NumberFormat("en-US", {maximumSignificantDigits: 6}).format(value);
        var age = value => Number.isFinite(value) ? "Observed window " + value.toFixed(1) + "h" : undefined;
        var balances = row.managerBalanceUsd === null && Array.isArray(row.balanceTokens) &&
            row.balanceTokens.every(value => typeof value === "string" && /^\d+(\.\d+)?$/.test(value)) ? row.balanceTokens.join(" / ") : usd(row.managerBalanceUsd);
        return <tr key = {row.pool + ":" + row.managerIndex}>
            <th scope = "row">{row.pair}<small>Manager #{row.managerIndex}</small></th>
            <td><strong className = {"status-pill pool-health-status " + tone[row.status]}>{status[row.status]}</strong><small>{row.reasons.map(reason => reasons[reason]).filter(Boolean).join(", ")}</small></td>
            <td>{balances}</td>
            <td>{row.range ? <span>{price(row.range.price)}<small>{price(row.range.low)} to {price(row.range.high)}</small></span> : dash}</td>
            <td>{usd(row.tvlUsd)}<small>TVL 3h / 24h {percent(h3.tvlChange)} / {percent(h24.tvlChange)}</small></td>
            <td><span title = {age(h3.hours)}>{percent(h3.reservesChange)}</span> / <span title = {age(h24.hours)}>{percent(h24.reservesChange)}</span></td>
            <td><span title = {age(h24.hours)}>{usd(h24.volumeUsd)}</span> / <span title = {age(d7.hours)}>{usd(d7.volumeUsd)}</span>
                {Number.isFinite(h24.swaps) && <small>{h24.swaps.toLocaleString("en-US")} swaps in 24h</small>}</td>
            <td><span title = {age(h24.hours)}>{usd(h24.accruedUsd)}</span> / <span title = {age(d7.hours)}>{usd(d7.accruedUsd)}</span>
                <small>Paid {usd(h24.paidUsd)} / {usd(d7.paidUsd)}</small><small>Pending {usd(row.pendingUsd)}</small></td>
        </tr>;
    },
    render: function() {
        var data = this.state.health;
        var stale = data && Date.now() - Date.parse(data.asOf) > 6 * 3600000;
        var rows = data && this.sortedPools(data.pools);
        var reference = data && typeof data.referenceToken === "string" && data.referenceToken.length <= 12 ? " (" + data.referenceToken + ")" : "";
        return <section className = "market-panel pool-health" aria-label = "Pool Health">
            <header className = "market-heading"><h2>Pool Health</h2></header>
            {data && <p className = "market-meta" role = "status">{stale ? "Stale snapshot" : "On-chain snapshot"} {" | " + new Date(data.asOf).toLocaleString()}</p>}
            {this.state.loading ? <p role = "status">Loading pool health...</p> : this.state.error ?
                <p role = "alert">Pool health could not be loaded. <button type = "button" className = "market-retry" onClick = {this.loadHealth}>Retry</button></p> :
                !data || data.status === "unavailable" ? <p role = "status">No health snapshot is available for this chain.</p> :
                !rows.length ? <p role = "status">No Manager pools in this snapshot.</p> : <div>
                    <p className = "market-meta">Reserve changes use the same token prices for both snapshots. USD volumes and fees use snapshot prices.</p>
                    <div className = "market-table-scroll" tabIndex = "0" role = "region" aria-label = "Manager pool health table"><table className = "market-table market-table-sortable pool-health-table"><thead><tr>
                        {this.renderSortHeader("pool", "Pool")}
                        {this.renderSortHeader("health", "Health")}
                        {this.renderSortHeader("balance", "Manager balance", "Manager balance in USD")}
                        {this.renderSortHeader("price", "Price and range" + reference, "current price")}
                        {this.renderSortHeader("tvl", "Pool TVL")}
                        {this.renderSortHeader("reserves", "Reserves 3h / 24h", "3h reserve change")}
                        {this.renderSortHeader("volume", "Volume 24h / 7d", "24h swap volume")}
                        {this.renderSortHeader("fees", "Fees 24h / 7d", "24h accrued fees")}
                    </tr></thead><tbody>{rows.map(this.renderRow)}</tbody></table></div>
                </div>}
        </section>;
    }
});
