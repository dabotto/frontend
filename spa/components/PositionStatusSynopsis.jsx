function PositionPairBalances({tokens, amounts, symbol, firstShare, renderToken, approximate}) {
    var shares = firstShare == null ? null : [firstShare, 100 - firstShare];
    return <section className = "pos-pair-balances" aria-label = "Total position balances for this pair">
        <header><h3>Token balances</h3><span>All positions in this pair</span></header>
        <div className = "pos-pair-balance-track" aria-hidden = "true">
            {shares && shares.map((share, index) => share > 0 &&
                <span key = {index} data-asset = {index} style = {{width: share + "%"}} />)}
        </div>
        <div className = "pos-pair-balance-values">
            {tokens.map((asset, index) => <div key = {asset.address || index}>
                {renderToken(asset)}
                <strong>{amounts ? amounts[index] : "—"}{amounts && <small> {symbol}</small>}</strong>
            </div>)}
        </div>
        {!amounts && <p>Reference token balances are unavailable.</p>}
        {amounts && approximate && <p>Estimated from the recorded tick.</p>}
    </section>;
}

var PositionStatusSynopsis = React.createClass({
    getInitialState: function() {
        return { filters: { all: true, unbalanced: false, profit: false, collecting: false }, query: "", sortColumn: "payout", sortDirection: "descending" };
    },
    componentDidUpdate: function(previous) {
        if (previous.items === this.props.items) return;
        var filters = this.normalizeFilters(this.state.filters, this.getCounts(this.props.items));
        if (Object.keys(filters).some(function(key) { return filters[key] !== this.state.filters[key]; }.bind(this))) {
            this.setState({ filters: filters });
        }
    },
    getFundedItems: function(items) {
        return (items || []).filter(item => BigInt(item.poolAmount0 || 0) !== BigInt(0) ||
            BigInt(item.poolAmount1 || 0) !== BigInt(0));
    },
    getCounts: function(items) {
        items = this.getFundedItems(items);
        var counts = { all: items.length, unbalanced: 0, profit: 0, collecting: 0 };
        items.forEach(function(item) {
            var name = this.getStatusFilter(item);
            if (name) counts[name]++;
        }.bind(this));
        return counts;
    },
    normalizeFilters: function(filters, counts) {
        filters = Object.assign({}, filters);
        ["unbalanced", "profit", "collecting"].forEach(function(name) {
            if (counts[name] === 0) filters[name] = false;
        });
        if (!filters.unbalanced && !filters.profit && !filters.collecting) {
            filters.all = true;
        }
        return filters;
    },
    toggleFilter: function(name, checked) {
        this.setState(function(state, props) {
            var filters = Object.assign({}, state.filters);
            filters[name] = checked;
            if (name === "all" && checked) {
                filters.unbalanced = filters.profit = filters.collecting = false;
            } else if (checked) {
                filters.all = false;
            }
            return { filters: this.normalizeFilters(filters, this.getCounts(props.items)) };
        }.bind(this));
    },
    getStatusFilter: function(item) {
        var score = Math.abs(item.statusResult);
        return score === 2 ? "unbalanced" : score === 1 ? "profit" : score === 0 ? "collecting" : null;
    },
    getVisibleItems: function() {
        var filters = this.normalizeFilters(this.state.filters, this.getCounts(this.props.items));
        var query = this.state.query.trim().toLowerCase();
        return this.getFundedItems(this.props.items).filter(function(item) {
            return (filters.all || filters[this.getStatusFilter(item)]) && this.matchesQuery(item, query);
        }.bind(this));
    },
    matchesQuery: function(item, query) {
        var metrics = item.poolMetrics || {};
        return !query || [item.token0, item.token1, item.symbol0, item.symbol1, item.poolAddress, metrics.factoryName, metrics.factory].some(function(value) {
            return value !== undefined && value !== null && String(value).toLowerCase().indexOf(query) !== -1;
        });
    },
    renderSearch: function() {
        return <div className="search-shell position-synopsis-search">
            <i className="fa-solid fa-magnifying-glass"></i>
            <input
                className="text-input"
                type="search"
                placeholder="Search ticker, address or factory"
                aria-label="Search positions by ticker, token, pool or factory"
                autoComplete="off"
                spellCheck="false"
                value={this.state.query}
                onChange={function(event) { this.setState({ query: event.currentTarget.value }); }.bind(this)}
                onKeyDown={function(event) { if (event.key === "Escape") this.setState({ query: "" }); }.bind(this)}
            />
            {this.state.query ? <button type="button" className="position-synopsis-search-clear" aria-label="Clear search" onClick={function() { this.setState({ query: "" }); }.bind(this)}>
                <i className="fa-solid fa-xmark"></i>
            </button> : null}
        </div>;
    },
    renderFilters: function() {
        var counts = this.getCounts(this.props.items);
        var filters = this.normalizeFilters(this.state.filters, counts);
        return <div className="position-synopsis-filters" role="group" aria-label="Position status filters">
            {[
                { name: "all", label: "All", score: 0 },
                { name: "unbalanced", label: "Unbalanced", score: 2 },
                { name: "profit", label: "Profit", score: 1 },
                { name: "collecting", label: "Collecting", score: 0 }
            ].map(function(filter) {
                var disabled = filter.name !== "all" && counts[filter.name] === 0;
                return <label key={filter.name} className={this.getScoreClass(filter.score) + " position-synopsis-filter" + (disabled ? " position-synopsis-filter-disabled" : "")}>
                    <input type="checkbox" role="switch" checked={filters[filter.name]} disabled={disabled} onChange={function(event) {
                        this.toggleFilter(filter.name, event.target.checked);
                    }.bind(this)}/>
                    <span>{filter.label} ({counts[filter.name]})</span>
                </label>;
            }.bind(this))}
        </div>;
    },
    getFixedStopPositions: function() {
        return {
            lowerBound: 8,
            positionPrice: 50,
            upperBound: 92
        };
    },
    getScoreClass: function(score) {
        if (score === 0) {
            return "position-score position-score-blue";
        }
        if (score === 1) {
            return "position-score position-score-green";
        }
        return "position-score position-score-red";
    },
    toNumber: function(value) {
        var n = Number(value);
        if (!isFinite(n)) {
            return 0;
        }
        return n;
    },
    formatValue: function(value) {
        var n = this.toNumber(value);
        if (Math.abs(n) >= 1000000) {
            return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
        }
        if (Math.abs(n) >= 1000) {
            return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
        }
        if (Math.abs(n) >= 1) {
            return n.toLocaleString("en-US", { maximumFractionDigits: 4 });
        }
        return n.toLocaleString("en-US", { maximumFractionDigits: 8 });
    },
    getStops: function(item) {
        return !item.prices ? [] : [
            { key: "lowerBound", label: "Out", value: this.toNumber(item.prices[0]), kind: "edge" },
            { key: "positionPrice", label: "OK", value: this.toNumber(item.positionPrice), kind: "position" },
            { key: "upperBound", label: "Out", value: this.toNumber(item.prices[5]), kind: "edge" }
        ];
    },
    renderStop: function(stop, left) {
        if(left === null) return null;
        return (
            <div key = {stop.key} className = {"position-stop position-stop-" + stop.kind + " position-stop-" + stop.key} style = {{ left: left + "%" }}>
                <div className = "position-stop-line"></div>
                <div className = "position-stop-label">{stop.label}</div>
                <div className = "position-stop-value">{this.formatValue(stop.value)}</div>
            </div>
        );
    },
    getPricePercent: function(value, item) {
        if(!item.prices) return null;
        var positions = this.getFixedStopPositions();
        var price = Number(value);
        var first = Number(item.prices && item.prices[0]);
        var last = Number(item.prices && item.prices[5]);
        var center = Number(item.positionPrice);
        if(value === null || value === undefined || value === '' || !isFinite(price) || !isFinite(first) || !isFinite(last)) return null;
        var lower = Math.min(first, last);
        var upper = Math.max(first, last);
        if(lower === upper) return price === lower ? positions.positionPrice : price < lower ? positions.lowerBound : positions.upperBound;
        var min = lower, max = upper;
        var left = positions.lowerBound, right = positions.upperBound;
        if(center > lower && center < upper) {
            if(price <= center) { max = center; right = positions.positionPrice; }
            else { min = center; left = positions.positionPrice; }
        }
        var ratio = Math.max(0, Math.min(1, (price - min) / (max - min)));
        return left + (right - left) * ratio;
    },
    getCurrentPricePercent: function(item) {
        return this.getPricePercent(item.currentPrice, item);
    },
    renderCurrentPrice: function(item, left, showArrow) {
        var currentPrice = this.toNumber(item.currentPrice);
        if(left === null) return null;
        return (
            <div className = {"position-current-price" + (left < 15 ? " position-current-price-start" : left > 85 ? " position-current-price-end" : "")} style = {{ left: left + "%" }}>
                {showArrow && <div className = "position-current-arrow">
                    <i className = "fa-solid fa-caret-down"></i>
                </div>}
                <div className = "position-current-badge">{this.formatValue(currentPrice)}</div>
            </div>
        );
    },
    getScoreLabel: function(score) {
        if (score === 0) return "Collecting";
        if (Math.abs(score) === 1) return "in profit";
        if (Math.abs(score) === 2) return "unbalanced";
        return "unprofitable";
    },
    formatAmount(amount, decimals, spaces) {
        return formatMoney(fromDecimals(amount, this.props.synopticConverted ? this.props.token.decimals : decimals, true), spaces || 4);
    },
    getPairTokens: function(item) {
        var tokens = [
            {address: item.token0, symbol: item.symbol0},
            {address: item.token1, symbol: item.symbol1}
        ];
        var stablecoins = (getAppNetwork().positionStablecoinAddresses || []).map(address => address.toLowerCase());
        var [first, second] = tokens.map(token => stablecoins.indexOf(token.address.toLowerCase()));
        return first >= 0 && (second < 0 || second > first) ? tokens.reverse() : tokens;
    },
    renderTokenLink: function(token) {
        return <a href = {getEtherscanAddress("token/" + token.address)} target = "_blank" rel = "noopener noreferrer"
            title = {"View " + token.symbol + " on the token explorer"}>{token.symbol}</a>;
    },
    getPairBalances: function(tokens) {
        var {convertedPools, referenceTokenAddress, requestedReferenceTokenAddress} = this.props;
        if (!convertedPools || !referenceTokenAddress || (requestedReferenceTokenAddress &&
            requestedReferenceTokenAddress.toLowerCase() !== referenceTokenAddress.toLowerCase())) return null;
        var [first, second] = tokens.map(token => token.address.toLowerCase());
        var isPair = (token0, token1) => {
            var a = token0.toLowerCase();
            var b = token1.toLowerCase();
            return (a === first && b === second) || (a === second && b === first);
        };
        var pools = convertedPools.filter(pool => isPair(pool.token0Address, pool.token1Address));
        var covered = new Set(pools.map(pool => pool.poolAddress.toLowerCase()));
        var missing = this.getFundedItems(this.props.items).some(pool => isPair(pool.token0, pool.token1) &&
            !covered.has(pool.poolAddress.toLowerCase()));
        if (!pools.length || missing || pools.some(pool => pool.poolAmount0 == null || pool.poolAmount1 == null)) return null;
        return pools.reduce(([amount0, amount1], pool) => {
            var a = BigInt(pool.poolAmount0);
            var b = BigInt(pool.poolAmount1);
            return pool.token0Address.toLowerCase() === first ? [amount0 + a, amount1 + b] : [amount0 + b, amount1 + a];
        }, [BigInt(0), BigInt(0)]);
    },
    renderPairBalances: function(tokens) {
        var token = this.props.token;
        var balances = token && this.getPairBalances(tokens);
        var total = balances ? balances[0] + balances[1] : BigInt(0);
        var firstShare = total > BigInt(0) ? Number(balances[0] * BigInt(10000) / total) / 100 : null;
        var amounts = balances && balances.map(value => formatMoney(fromDecimals(value.toString(), token.decimals, true), 6));
        return <PositionPairBalances tokens={tokens} amounts={amounts} symbol={token && token.symbol}
            firstShare={firstShare} renderToken={asset => this.renderTokenLink(asset)}/>;
    },
    renderSurplusTotal: function(item) {
        if (!this.isConverted(item)) return null;
        var amounts = this.getHarvestAmounts(item);
        var pending = amounts.surplus.isZero();
        var total = amounts.payout.toString();
        return <div className="position-surplus-total">
            <span className="position-surplus-label" title={pending ? "Estimated share of the fees paid at the next 4-hour harvest window" : "Paid in this harvest window"}><i className="fa-solid fa-coins" aria-hidden="true"></i>{pending ? "Next harvest payout (est.)" : "Total surplus"}</span>
            <span className="position-surplus-amount">
                <strong>{this.formatAmount(total, this.props.token.decimals, 6)}</strong>
                <span className="position-surplus-unit">{this.props.token.symbol}</span>
            </span>
        </div>;
    },
    componentDidMount: function() {
        this.onKeyDown = function(event) {
            if (event.key === "Escape" && this.props.sheetOpen && this.props.onCloseSheet) this.props.onCloseSheet();
        }.bind(this);
        document.addEventListener("keydown", this.onKeyDown);
    },
    componentWillUnmount: function() {
        document.removeEventListener("keydown", this.onKeyDown);
    },
    getKey: function(item, index) {
        return item.poolAddress || index;
    },
    isConverted: function(item) {
        return !!(this.props.synopticConverted && item.amountsConverted && this.props.token &&
            item.referenceTokenAddress && item.referenceTokenAddress.toLowerCase() === this.props.referenceTokenAddress.toLowerCase());
    },
    renderPairAmount: function(item, field0, field1, spaces) {
        if (this.isConverted(item)) {
            var total = web3.utils.toBN(item[field0]).add(web3.utils.toBN(item[field1])).toString();
            return <span className = "pos-amount">{this.formatAmount(total, this.props.token.decimals, spaces)}</span>;
        }
        return <span className = "pos-amount pos-amount-split">
            <span>{this.formatAmount(item[field0], item.decimals0, spaces)} <small>{item.symbol0}</small></span>
            <span>{this.formatAmount(item[field1], item.decimals1, spaces)} <small>{item.symbol1}</small></span>
        </span>;
    },
    getHarvestAmounts: function(item) {
        var bn = web3.utils.toBN;
        var surplus = bn(item.surplus0).add(bn(item.surplus1));
        if (!surplus.isZero()) return { surplus, payout: surplus };
        var saved = bn(item.savedAmount0).add(bn(item.savedAmount1));
        var inProfit = bn(item.poolAmount0).add(bn(item.poolAmount1)).gte(saved);
        var payout = bn(item.feeAmount0).add(bn(item.feeAmount1)).muln(inProfit ? 9 : 7).divn(10);
        return { surplus, payout };
    },
    getPayoutAmount: function(item) {
        return this.isConverted(item) ? this.getHarvestAmounts(item).payout : null;
    },
    renderHarvestSummary: function() {
        var token = this.props.token;
        if (!this.props.convertedPools || !token) {
            return <div className="pos-harvest"><div>Next payout unavailable</div></div>;
        }
        var pools = this.getFundedItems(this.props.convertedPools);
        var payout = pools.reduce((total, item) => total.add(this.getHarvestAmounts(item).payout), web3.utils.toBN(0));
        function amount(value) {
            var formatted = formatMoney(fromDecimals(value.toString(), token.decimals, true), 6);
            return <strong>{!value.isZero() && Number(formatted) === 0 ? "<0.000001" : formatted} <small>{token.symbol}</small></strong>;
        }
        return <section className="pos-harvest" aria-label="Harvest across all positions">
            <div>
                <span><i className="fa-regular fa-clock" aria-hidden="true"></i>Next payout (est.)</span>
                {amount(payout)}
            </div>
        </section>;
    },
    getStatusTone: function(score) {
        return score === 0 ? "blue" : Math.abs(score) === 1 ? "green" : "red";
    },
    renderStatusPill: function(item) {
        if(item.poolMetrics && item.poolMetrics.factoryAbsent) return <span className = "status-pill status-pill-red">Exit only</span>;
        return <span className = {"status-pill status-pill-" + this.getStatusTone(item.statusResult)}>
            {this.getScoreLabel(item.statusResult)}
        </span>;
    },
    renderMiniRange: function(item) {
        var left = this.getCurrentPricePercent(item);
        var tone = this.getStatusTone(item.statusResult);
        return <span className = "pos-range" aria-hidden = "true">
            <span className = "pos-range-band"></span>
            {left === null ? null : <span className = {"pos-range-marker pos-range-marker-" + tone} style = {{ left: left + "%" }}></span>}
        </span>;
    },
    renderPositionChart: function(item) {
        var data = item.rebalanceRange;
        var ranges = data ? data.ranges : [];
        var stops = this.getStops(item);
        var buffer = data && data.startTicks || 0;
        var tick = data && data.tick;
        var lower = Math.min(...ranges.map(range => range[0]));
        var upper = Math.max(...ranges.map(range => range[1]));
        var hasRanges = Number.isFinite(tick) && lower < upper;
        var min = Math.min(tick, lower - buffer);
        var max = Math.max(tick, upper + buffer);
        var percent = value => {
            var fraction = (value - min) / (max - min);
            return 8 + 84 * (item.priceReversesTick ? 1 - fraction : fraction);
        };
        var priceStops = stops.map(stop => this.getPricePercent(stop.value, item));
        var bounds = [];
        var lanes = [];
        if(hasRanges && stops.length === 3 && stops[0].value > 0 && stops[2].value > stops[0].value) {
            var startTick = item.priceReversesTick ? upper : lower;
            var endTick = item.priceReversesTick ? lower : upper;
            var centerFraction = Math.log(stops[1].value / stops[0].value) / Math.log(stops[2].value / stops[0].value);
            priceStops = [percent(startTick), percent(startTick + (endTick - startTick) * Math.max(0, Math.min(1, centerFraction))), percent(endTick)];
            // Invert the log-price scale used for the center marker, in the displayed currency.
            var logSpan = Math.log(stops[2].value / stops[0].value);
            var ticks = new Set();
            ranges.forEach(([left, right]) => { ticks.add(left); ticks.add(right); });
            bounds = Array.from(ticks).filter(t => t > lower && t < upper)
                .sort((a, b) => percent(a) - percent(b)).map(t => {
                    var price = stops[0].value * Math.exp(logSpan * (t - startTick) / (endTick - startTick));
                    var left = percent(t);
                    var lane = lanes.findIndex(previous => left - previous >= 36);
                    if(lane === -1) lane = lanes.length;
                    lanes[lane] = left;
                    return {tick: t, left, lane, price: this.formatValue(price)};
                });
        }
        var marker = hasRanges ? percent(tick) : this.getCurrentPricePercent(item);
        var chart = <PositionRangeChart ranges={ranges} percent={percent} marker={marker} buffer={buffer}
            bounds={bounds} laneCount={lanes.length} hasRanges={hasRanges}
            stops={stops.map((stop, index) => this.renderStop(stop, priceStops[index]))}
            current={this.renderCurrentPrice(item, marker, !hasRanges)}/>;
        if(!hasRanges) return <section aria-label="Position price range">
            {chart}
            <p className="pos-rebalance-unavailable">Rebalance timer data unavailable for this pool.</p>
        </section>;

        var inside = ranges.some(range => tick >= range[0] && tick < range[1]);
        var near = ranges.some(range => tick > range[0] - buffer && tick < range[1] + buffer);
        var priceZone = inside ? "In range" : near ? "In tolerance band" : buffer ? "Beyond tolerance" : "Outside range";
        var secondsLeft = Math.max(0, data.outsideSince + data.outsideWaitSeconds - data.observedAt);
        var minutesLeft = Math.ceil(secondsLeft / 60);
        var hoursLeft = Math.floor(minutesLeft / 60);
        var remaining = (hoursLeft ? hoursLeft + "h " : "") + minutesLeft % 60 + "m left";
        var timer = !data.outsideSince ? "Timer off" : inside ? "Timer reset pending" : secondsLeft ? remaining : "Wait elapsed";

        return <section className="pos-rebalance-visual" aria-label="Position price range and rebalance timer">
            {chart}
            <div className="pos-rebalance-summary">
                <h3>Rebalance timer</h3>
                <span>{timer}</span>
            </div>
            <div className="pos-rebalance-legend">
                <span><i className="pos-rebalance-active-key" aria-hidden="true" />Active range</span>
                {buffer ? <span><i className="pos-rebalance-band-key" aria-hidden="true" />Start tolerance · {buffer} ticks</span> : null}
            </div>
            <p className="pos-rebalance-zone">{priceZone}</p>
        </section>;
    },
    sortBy: function(column) {
        this.setState(function(state) {
            return {
                sortColumn: column,
                sortDirection: state.sortColumn === column && state.sortDirection === "ascending" ? "descending" : "ascending"
            };
        });
    },
    getAmountSortValue: function(item, field0, field1) {
        if (this.isConverted(item)) {
            return [web3.utils.toBN(item[field0]).add(web3.utils.toBN(item[field1]))];
        }
        if (this.props.synopticConverted) return null;
        return [Number(fromDecimals(item[field0], item.decimals0, true)), Number(fromDecimals(item[field1], item.decimals1, true))];
    },
    getPoolTvlValue: function(item) {
        var metrics = item.poolMetrics;
        return metrics && metrics.referenceTokenAddress === String(this.props.referenceTokenAddress).toLowerCase() ? metrics.tvl : null;
    },
    getSortValue: function(item) {
        switch (this.state.sortColumn) {
            case "pair": return this.getPairTokens(item).map(token => token.symbol).join(" / ");
            case "status":
                var score = Math.abs(item.statusResult);
                return score === 2 ? 0 : score === 1 ? 1 : score === 0 ? 2 : 3;
            case "range": return this.getCurrentPricePercent(item);
            case "balance": return this.getAmountSortValue(item, "poolAmount0", "poolAmount1");
            case "payout": return this.getPayoutAmount(item);
            case "tvl": {
                var tvl = this.getPoolTvlValue(item);
                return tvl == null ? null : web3.utils.toBN(tvl);
            }
        }
    },
    compareSortValues: function(a, b) {
        if (Array.isArray(a)) {
            return this.compareSortValues(a[0], b[0]) || (a.length > 1 ? this.compareSortValues(a[1], b[1]) : 0);
        }
        if (typeof a === "string") return a.localeCompare(b, undefined, { sensitivity: "base" });
        if (typeof a === "number") return a - b;
        return a.cmp(b);
    },
    getSortedItems: function(items) {
        var direction = this.state.sortDirection === "ascending" ? 1 : -1;
        return items.map(function(item, position) {
            return { item: item, position: position, value: this.getSortValue(item) };
        }.bind(this)).sort(function(a, b) {
            if (a.value === null || b.value === null) {
                if (a.value !== b.value) return a.value === null ? 1 : -1;
                return a.position - b.position;
            }
            return direction * this.compareSortValues(a.value, b.value) || a.position - b.position;
        }.bind(this))
            .map(function(entry) { return entry.item; });
    },
    renderSortHeader: function(column, label, className, title) {
        var active = this.state.sortColumn === column;
        var ascending = this.state.sortDirection === "ascending";
        return <button type = "button" className = {"pos-cell pos-sort-button " + className} data-column = {column}
            title = {title}
            aria-label = {"Sort by " + (column === "index" ? "position number" : label) + (active ? ", currently " + this.state.sortDirection : "")}
            aria-pressed = {active}
            onClick = {function() { this.sortBy(column); }.bind(this)}>
            <span>{label}</span>
            <i className = {"fa-solid " + (active ? ascending ? "fa-sort-up" : "fa-sort-down" : "fa-sort")} aria-hidden = "true"></i>
        </button>;
    },
    renderPoolTvl: function(item) {
        var metrics = item.poolMetrics;
        var token = this.props.token;
        var value = this.getPoolTvlValue(item);
        var pending = metrics === undefined || !!(metrics && metrics.referenceTokenAddress !== String(this.props.referenceTokenAddress).toLowerCase());
        var title = pending ? "Loading pool data" : value == null ? "Pool data unavailable" : metrics.poolId ? "Pool reserves from DEX Screener" : "On-chain pool balances";
        if (value != null && token) title += ", valued in " + token.symbol;
        var scale = token ? Number(token.decimals) : 0;
        var digits = value == null ? "" : value.padStart(scale + 1, "0");
        var amount = scale ? digits.slice(0, -scale) + "." + digits.slice(-scale) : digits;
        return <span className = "pos-cell pos-cell-num pos-cell-pool-metric pos-cell-tvl" title = {title}>
            <span className = "pos-cell-label">Pool TVL</span>
            {value == null ? <span className = "muted-2" aria-label = {title}>{pending ? String.fromCharCode(0x2014) : "Unavailable"}</span> : <span className = "pos-amount">
                {formatMoney(amount, 0)} {token && <small>{token.symbol}</small>}
            </span>}
        </span>;
    },
    renderRow: function(item, selectedKey) {
        var key = this.getKey(item, item.index);
        var selected = key === selectedKey;
        var payout = this.getPayoutAmount(item);
        var [base, quote] = this.getPairTokens(item);
        return <button
            key = {key}
            type = "button"
            className = {"pos-row pos-row-" + this.getStatusTone(item.statusResult) + (selected ? " is-selected" : "")}
            aria-pressed = {selected}
            onClick = {function() { this.props.onSelect(key, !(selected && this.props.sheetOpen)); }.bind(this)}
        >
            <span className = "pos-cell pos-cell-pair">
                <span className = "pos-pair-tickers" title = {base.symbol + " / " + quote.symbol}>
                    <span>{base.symbol}</span> <small>/{quote.symbol}</small>
                </span>
                {item.poolMetrics && item.poolMetrics.factory && <span className = "pos-pool-source" title = {item.poolMetrics.factory}>
                    {item.poolMetrics.factoryName || shortAddress(item.poolMetrics.factory)}
                </span>}
            </span>
            <span className = "pos-cell pos-cell-status">{this.renderStatusPill(item)}{item.syncAvailable ? <span className = "pos-sync" title = "Sync available"><i className = "fa-solid fa-rotate" aria-hidden = "true"></i></span> : null}</span>
            <span className = "pos-cell pos-cell-range">{this.renderMiniRange(item)}</span>
            <span className = "pos-cell pos-cell-num pos-cell-payout"><span className = "pos-cell-label">Next payout</span>{payout === null ? <span className = "muted-2" title = "Enable the conversion to see the payout">{String.fromCharCode(0x2014)}</span> : <span className = "pos-amount">{this.formatAmount(payout.toString(), this.props.token.decimals, 4)}</span>}</span>
            <span className = "pos-cell pos-cell-num pos-cell-balance"><span className = "pos-cell-label">Balance</span>{this.renderPairAmount(item, "poolAmount0", "poolAmount1")}</span>
            {this.renderPoolTvl(item)}
        </button>;
    },
    renderDetail: function(item) {
        var tokens = this.getPairTokens(item);
        var dexScreenerPool = item.poolMetrics && item.poolMetrics.poolId || item.poolAddress;
        return <div className = "pos-detail">
            <div className = "pos-detail-head">
                <div className = "pos-detail-titles">
                    <div className = "pos-detail-eyebrow">
                        Pool #{item.index} · <a href = {"https://dexscreener.com/" + getAppNetwork().dexscreenerNetwork + "/" + dexScreenerPool} target = "_blank" rel = "noreferrer">{shortAddress(item.poolAddress)}<i className = "fa-solid fa-arrow-up-right-from-square" aria-hidden = "true"></i></a>
                        {item.poolMetrics && item.poolMetrics.factory && <span> · <a href = {getEtherscanAddress("address/" + item.poolMetrics.factory)} target = "_blank" rel = "noopener noreferrer" title = {item.poolMetrics.factory}>
                            {item.poolMetrics.factoryName || shortAddress(item.poolMetrics.factory)}
                        </a></span>}
                    </div>
                    <h2 className = "pos-detail-title">
                        {this.renderTokenLink(tokens[0])}
                        <span aria-hidden = "true"> / </span>
                        {this.renderTokenLink(tokens[1])}
                    </h2>
                </div>
                <div className = "pos-detail-status">
                    {this.renderStatusPill(item)}
                    {item.syncAvailable ? <span className = "status-pill status-pill-neutral">Sync available</span> : null}
                </div>
                <button type = "button" className = "pos-detail-close" aria-label = "Close detail" onClick = {this.props.onCloseSheet}><i className = "fa-solid fa-xmark" aria-hidden = "true"></i></button>
            </div>
            {this.renderSurplusTotal(item)}
            {this.renderPositionChart(item)}
            {this.renderPairBalances(tokens)}
            <a className = "button-base button-secondary pos-detail-link" href = {"https://dexscreener.com/" + getAppNetwork().dexscreenerNetwork + "/" + dexScreenerPool} target = "_blank" rel = "noreferrer">
                Open on DEX Screener<i className = "fa-solid fa-arrow-up-right-from-square" aria-hidden = "true"></i>
            </a>
        </div>;
    },
    render() {
        var items = this.props.items;
        var total = this.getCounts(items).all;
        var visibleItems = this.getSortedItems(this.getVisibleItems());
        var selectedKey = this.props.selectedKey;
        var selected = visibleItems.filter(function(item) { return this.getKey(item, item.index) === selectedKey; }.bind(this))[0];
        var sheetOpen = !!(this.props.sheetOpen && selected);
        selected = selected || visibleItems[0];
        selectedKey = selected ? this.getKey(selected, selected.index) : null;
        var detail = selected ? this.renderDetail(selected) : null;
        return (
            <>
                <div className = "page-head pos-head">
                    <div className="pos-intro">
                        <h1 className = "page-title">Positions</h1>
                        <div className = "page-copy">{!items ? "Loading status of the positions" + String.fromCharCode(0x2026) : total === 0 ? "No positions to show." : "Totals across all positions · Pools sync automatically"}</div>
                    </div>
                    {total > 0 && this.renderHarvestSummary()}
                    {total > 0 && this.props.isOwner ? <div className = "page-actions">
                        <button className = "button-base button-primary" title="Collect fees, record an imbalance, or rebalance eligible pools" disabled = {!this.props.rebalance} onClick = {this.props.onRebalance}>
                            <i className = "fa-solid fa-scale-unbalanced"></i>
                            Sync pools
                        </button>
                    </div> : null}
                </div>
                {total > 0 ? <div className = "pos-layout">
                    <section className = "glass-card pos-table-card" aria-label = "Positions list">
                        <div className = "pos-toolbar">
                            {this.renderFilters()}
                            <div className = "pos-toolbar-end">
                                {this.renderSearch()}
                                <label className = "check-chip">
                                    <input type = "checkbox" checked = {!!this.props.synopticConverted} onChange = {this.props.toggleSynopticConverted}/>
                                    <span>In {this.props.token.symbol}</span>
                                </label>
                            </div>
                        </div>
                        <div className = "pos-table">
                            <div className = "pos-row pos-row-head" role = "group" aria-label = "Sort positions">
                                {this.renderSortHeader("pair", "Pair", "")}
                                {this.renderSortHeader("status", "Status", "")}
                                {this.renderSortHeader("range", "Price range", "", "Sort by price position within the range")}
                                {this.renderSortHeader("payout", "Next payout", "pos-cell-num", "Enable conversion to see payout amounts")}
                                {this.renderSortHeader("balance", "Balance", "pos-cell-num", "With conversion off, sort by the first token amount, then the second")}
                                {this.renderSortHeader("tvl", "Pool TVL", "pos-cell-num", "Total value of the entire pool in the reference token")}
                            </div>
                            {visibleItems.map(item => {
                                var key = this.getKey(item, item.index);
                                return <React.Fragment key = {key}>
                                    {this.renderRow(item, selectedKey)}
                                    {sheetOpen && key === selectedKey && <div className = "pos-detail-inline">{detail}</div>}
                                </React.Fragment>;
                            })}
                            {visibleItems.length === 0 ? <div className = "position-synopsis-empty">
                                <i className = "fa-solid fa-magnifying-glass"></i>
                                <span>{this.state.query.trim() ? "No positions match \u201c" + this.state.query.trim() + "\u201d" : "No positions match the selected filters"}</span>
                            </div> : null}
                        </div>
                        <div className = "pos-count" aria-live = "polite">
                            {visibleItems.length === total ? total + (total === 1 ? " position" : " positions") : visibleItems.length + " of " + total + " positions"}
                            {this.state.sortColumn === "status" && this.state.sortDirection === "ascending" ? " (unbalanced first)" : null}
                        </div>
                    </section>
                    {selected && <aside className = "glass-card pos-detail-card" aria-label = "Selected pool">{detail}</aside>}
                </div> : null}
            </>
        );
    }
});
