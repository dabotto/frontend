var KeeperTimeline = (function() {
    var base = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/data/keeper/";
    var sources = {"github": "GitHub Actions", "self-hosted": "Self-hosted"};
    var dates = new Intl.DateTimeFormat("en-CA", {timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit"});
    var times = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", dateStyle: "medium", timeStyle: "medium"});
    var days = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", weekday: "long", day: "numeric", month: "long", year: "numeric"});
    var clock = new Intl.DateTimeFormat(undefined, {timeZone: "Europe/Rome", timeStyle: "short"});
    var eventNames = {
        MarketRegistered: "Pool registered", MarketStateChanged: "Pool eligibility changed",
        PoolRotation: "Pool rotation", PoolSynced: "Position updated", PoolWorkDeferred: "Pool work deferred",
        PoolSwap: "Protected swap", InventoryBalanceChanged: "Inventory changed", FeesConverted: "Fees converted",
        RewardClaimed: "Reward paid", SeasonStarted: "Season started", SeasonAccountsSynced: "Season accounts updated",
        TreasuryConfigurationChanged: "Treasury configuration changed", LiquidityAllocated: "Liquidity allocated",
        MarketMeasured: "Pool measured", MarketsScanned: "Markets scanned", TokenDiscovered: "Token discovered",
        TokenMarketMarkedForExit: "Pool marked for exit", MarketRefreshFailed: "Pool refresh failed",
        PoolPlacementDeferred: "Pool placement deferred"
    };
    var positionActions = {
        harvest: "Fees collected",
        rebalance: "Position rebalanced",
        narrow: "Position range narrowed",
        exit: "Position closed",
        park: "Capital moved to inventory",
        allocate: "Liquidity allocated"
    };
    var guardLabels = {
        "reference-unavailable": "No reliable reference price",
        "outside-price-band": "Price outside the allowed range",
        "partial-input": "Swap could not use the full amount",
        "below-minimum-output": "Swap output below the minimum",
        unknown: "Reason not recorded"
    };
    var operationLabels = {deposit: "Funding deferred", rebalance: "Rebalance deferred", refresh: "Market check deferred"};
    var datePattern = /^\d{4}-\d{2}-\d{2}$/;
    var hashPattern = /^0x[\da-f]{64}$/i;
    var addressPattern = /^0x[\da-f]{40}$/i;
    var number = new Intl.NumberFormat();
    var pageSize = 8; // Seven Rome days can span eight UTC files.

    function localDay(time) {
        var parts = Object.fromEntries(dates.formatToParts(new Date(time)).map(part => [part.type, part.value]));
        return [parts.year, parts.month, parts.day].join("-");
    }

    function utcOffset(day, days) {
        return new Date(Date.parse(day + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
    }

    function dayMatches(day, bounds, weekends) {
        return day >= bounds.from && day <= bounds.to && (!weekends || [0, 6].includes(new Date(day + "T00:00:00Z").getUTCDay()));
    }

    function compare(a, b) {
        return Number(b.blockNumber) - Number(a.blockNumber) || b.transactionIndex - a.transactionIndex || Date.parse(b.time) - Date.parse(a.time);
    }

    function integer(value) {
        return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : BigInt(0);
    }

    function text(value) {
        return String(value).replace(/([a-z])([A-Z])/g, "$1 $2").replace(/-/g, " ").replace(/^./, char => char.toUpperCase());
    }

    function marketReason(reason) {
        return String(reason) === "6" ? "factory-absent" : reason;
    }

    function eventCount(data, name) {
        return integer(data.events && data.events[name]);
    }

    function deferrals(data) {
        return eventCount(data, "PoolWorkDeferred") + eventCount(data, "PoolPlacementDeferred") + eventCount(data, "MarketRefreshFailed");
    }

    function positionChanges(data) {
        return eventCount(data, "PoolSynced") + eventCount(data, "LiquidityAllocated");
    }

    function outcome(tx) {
        var data = tx.diagnostics || {};
        if(tx.status === "reverted") return {label: "Reverted", tone: "danger", attention: true};
        if(tx.status !== "confirmed") return {label: "Status unavailable", tone: "muted", attention: false};
        if(deferrals(data)) {
            var otherWork = Object.values(data.events || {}).reduce((sum, value) => sum + integer(value), BigInt(0)) > deferrals(data);
            return {label: otherWork ? "Confirmed with deferrals" : "Work deferred", tone: "warning", attention: true};
        }
        return {label: "Confirmed", tone: "success", attention: false};
    }

    function pageRows(pages, bounds, weekends) {
        var grouped = new Map();
        for(var page of pages) {
            for(var item of page.items) {
                if(!item || !hashPattern.test(item.hash) || !Number.isFinite(Date.parse(item.time))) continue;
                if(!dayMatches(localDay(item.time), bounds, weekends)) continue;
                var hash = item.hash.toLowerCase(), existing = grouped.get(hash);
                var transaction = Object.assign({}, item, {hash, source: page.source, root: page.root, origins: [page.source]});
                if(!existing) grouped.set(hash, transaction);
                else {
                    var preferred = compare(existing, transaction) > 0 ||
                        (compare(existing, transaction) === 0 && ((!existing.diagnostics && transaction.diagnostics) ||
                            (existing.eventStatus === "partial" && transaction.eventStatus === "available"))) ? transaction : existing;
                    grouped.set(hash, Object.assign({}, preferred, {origins: Array.from(new Set(existing.origins.concat(page.source)))}));
                }
            }
        }
        return Array.from(grouped.values()).sort(compare);
    }

    function eventText(event) {
        var label = eventNames[event.name] || text(event.name);
        if(event.name === "MarketStateChanged") return label + " · " + text(event.state) + (event.reason ? " · " + text(marketReason(event.reason)) : "");
        if(event.name === "PoolRotation") return label + " · " + text(event.outcome);
        if(event.name === "PoolSynced") return Object.hasOwn(positionActions, event.action) ? positionActions[event.action] : label;
        if(event.name === "PoolWorkDeferred") return operationLabels[event.operation] || label;
        if(event.name === "SeasonAccountsSynced") return label + " · " + event.processed + " of " + event.requested;
        return label;
    }

    function diagnosticBreakdown(data) {
        var reasons = {};
        for(var [reason, count] of Object.entries(data.marketReasons || {})) {
            var key = marketReason(reason);
            reasons[key] = (integer(reasons[key]) + integer(String(count))).toString();
        }
        var groups = {"Market decisions": reasons, "Rotation outcomes": data.rotations, "Deferrals and guards": data.deferred};
        return Object.keys(groups).flatMap(group => Object.entries(groups[group] || {}).map(([key, count]) => {
            var [operation, guard] = key.split("/");
            var label = group === "Deferrals and guards" ? [
                operationLabels[operation] || text(operation),
                guardLabels[guard] || (guard ? text(guard) : "")
            ].filter(Boolean).join(" · ") : text(key);
            return {id: group + ":" + key, group, label, count};
        }));
    }

    function activityReadout(data) {
        return [
            {label: "position updates", count: positionChanges(data)},
            {label: "swaps", count: eventCount(data, "PoolSwap")},
            {label: "pool rotations", count: eventCount(data, "PoolRotation")},
            {label: "market changes", count: eventCount(data, "MarketStateChanged") + eventCount(data, "MarketRegistered")},
            {label: "inventory changes", count: eventCount(data, "InventoryBalanceChanged")},
            {label: "account updates", count: eventCount(data, "SeasonAccountsSynced")}
        ].filter(item => item.count > BigInt(0));
    }

    return React.createClass({
        getInitialState: function() {
            var today = localDay(Date.now());
            return {source: "all", period: "latest", from: today, to: today, weekends: false, event: "", diagnosis: "", search: "", activity: "",
                loading: true, pages: [], remaining: [], bounds: null, failed: [], published: false, open: null, detail: null,
                detailLoading: false, detailError: false};
        },
        componentDidMount: function() {
            this.refresh();
        },
        componentWillUnmount: function() {
            if(this.request) this.request.abort();
            if(this.detailRequest) this.detailRequest.abort();
            this.request = this.detailRequest = null;
        },
        fetchJson: async function(url, request, missingAllowed) {
            var response = await fetch(url, {cache: "no-cache", credentials: "omit", signal: request.signal});
            if(response.status === 404 && missingAllowed) return null;
            if(!response.ok) throw Error("Timeline response " + response.status);
            var data = await response.json();
            if(!data || data.schemaVersion !== 1 || data.chainId !== Number(this.props.network.id)) throw Error("Invalid timeline schema");
            return data;
        },
        refresh: async function() {
            if(this.request) this.request.abort();
            if(this.detailRequest) this.detailRequest.abort();
            this.detailRequest = null;
            var request = this.request = new AbortController();
            this.setState({loading: true, pages: [], remaining: [], failed: [], bounds: null, published: false, open: null, detail: null,
                detailLoading: false, detailError: false});
            var {source, period, from, to, weekends} = this.state;
            var today = localDay(Date.now());
            var bounds = period === "range" ? {from, to} : period === "week" ?
                {from: utcOffset(today, -6), to: today} : {from: today, to: today};
            if(period === "range" && (!datePattern.test(from) || !datePattern.test(to) || from > to)) {
                this.setState({loading: false, dateError: true});
                return;
            }
            this.setState({dateError: false});
            var timer = setTimeout(() => request.abort(), 18000);
            var failed = new Set(), months = new Map(), pages = new Map();
            var safeFetch = async (item, path, optional) => {
                try { return await this.fetchJson(item.root + path, request, optional); }
                catch(error) { failed.add(item.source); return null; }
            };
            var monthDays = (item, month) => {
                var key = item.root + month.path;
                if(!months.has(key)) months.set(key, safeFetch(item, month.path).then(data => {
                    if(!data || !Array.isArray(data.days)) {
                        failed.add(item.source);
                        return [];
                    }
                    return data.days.filter(day => day && datePattern.test(day.day) && day.day.slice(0, 7) === month.month &&
                        day.path === month.month + "/" + day.day + ".json").map(day => Object.assign({}, item, day));
                }));
                return months.get(key);
            };
            var read = item => {
                var key = item.root + item.path;
                if(!pages.has(key)) pages.set(key, safeFetch(item, item.path).then(data => {
                    if(data && !Array.isArray(data.transactions)) failed.add(item.source);
                    return data && Array.isArray(data.transactions) ? Object.assign({}, item, {items: data.transactions}) : null;
                }));
                return pages.get(key);
            };
            try {
                var catalogs = await Promise.all(Object.keys(sources).filter(key => source === "all" || source === key).map(async key => {
                    var item = {source: key, root: base + this.props.network.id + "/" + (key === "self-hosted" ? key + "/" : "") + "timeline/"};
                    var index = await safeFetch(item, "index.json", true);
                    if(index && !Array.isArray(index.months)) failed.add(key);
                    var entries = index && Array.isArray(index.months) ? index.months.filter(month =>
                        month && /^\d{4}-\d{2}$/.test(month.month) && month.path === month.month + "/index.json") : [];
                    return Object.assign(item, {months: entries.sort((a, b) => b.month.localeCompare(a.month))});
                }));
                if(period === "latest") {
                    var newest = await Promise.all(catalogs.filter(item => item.months.length).map(async item => {
                        var days = await monthDays(item, item.months[0]);
                        var day = days.sort((a, b) => b.day.localeCompare(a.day))[0];
                        return day ? read(day) : null;
                    }));
                    var stamps = newest.filter(Boolean).flatMap(page => page.items.map(item => Date.parse(item && item.time))).filter(Number.isFinite);
                    if(stamps.length) {
                        var latestDay = localDay(stamps.reduce((latest, stamp) => Math.max(latest, stamp)));
                        bounds = {from: latestDay, to: latestDay};
                    }
                }
                var start = utcOffset(bounds.from, -1), last = bounds.to;
                var candidates = (await Promise.all(catalogs.flatMap(item => item.months.filter(month =>
                    month.month >= start.slice(0, 7) && month.month <= last.slice(0, 7)).map(month => monthDays(item, month))))).flat()
                    .filter(item => item.day >= start && item.day <= last && (!weekends ||
                        dayMatches(item.day, bounds, true) || dayMatches(utcOffset(item.day, 1), bounds, true)))
                    .sort((a, b) => b.day.localeCompare(a.day));
                var slice = this.takeDays(candidates);
                var first = (await Promise.all(slice.batch.map(read))).filter(Boolean);
                if(this.request === request) this.setState({pages: first, remaining: slice.remaining, bounds, failed: Array.from(failed),
                    published: catalogs.some(item => item.months.length), loading: false});
            } catch(error) {
                if(this.request === request) this.setState({failed: source === "all" ? Object.keys(sources) : [source], loading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        takeDays: function(items) {
            var days = new Set(Array.from(new Set(items.map(item => item.day))).slice(0, pageSize));
            return {batch: items.filter(item => days.has(item.day)), remaining: items.filter(item => !days.has(item.day))};
        },
        loadEarlier: async function() {
            var request = this.request = new AbortController();
            var {batch, remaining} = this.takeDays(this.state.remaining);
            this.setState({loading: true});
            var timer = setTimeout(() => request.abort(), 18000);
            try {
                var failed = new Set(this.state.failed);
                var results = await Promise.all(batch.map(async item => {
                    try {
                        var data = await this.fetchJson(item.root + item.path, request);
                        if(!Array.isArray(data.transactions)) throw Error("Invalid transactions");
                        return Object.assign({}, item, {items: data.transactions});
                    } catch(error) { failed.add(item.source); return null; }
                }));
                if(this.request === request) this.setState({pages: [...this.state.pages, ...results.filter(Boolean)],
                    remaining, failed: Array.from(failed), loading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        setFilter: function(event) {
            var {name, value, checked} = event.target;
            var change = {[name]: name === "weekends" ? checked : value};
            if(name === "weekends" && checked && this.state.period === "latest") change.period = "week";
            if(name === "period" && value === "latest") change.weekends = false;
            this.setState(change, this.refresh);
        },
        openDetail: async function(tx, retry) {
            if(this.detailRequest) this.detailRequest.abort();
            this.detailRequest = null;
            if(this.state.open === tx.hash && !retry) {
                this.setState({open: null, detail: null, detailLoading: false, detailError: false});
                return;
            }
            this.setState({open: tx.hash, detail: null, detailLoading: true, detailError: false});
            var request = this.detailRequest = new AbortController();
            var timer = setTimeout(() => request.abort(), 12000);
            try {
                var path = "transactions/" + tx.hash.slice(2, 4) + "/" + tx.hash + ".json";
                if(tx.detail !== path) throw Error("Invalid detail path");
                var detail = await this.fetchJson(tx.root + path, request);
                if(!detail.transaction || detail.transaction.hash !== tx.hash || detail.transaction.blockHash !== tx.blockHash) throw Error("Invalid detail");
                if(this.detailRequest === request) this.setState({detail, detailLoading: false});
            } catch(error) {
                if(this.detailRequest === request) this.setState({detailError: true, detailLoading: false});
            } finally {
                clearTimeout(timer);
            }
        },
        address: function(value) {
            if(!addressPattern.test(value)) return value || "—";
            var url = this.props.network.explorerUrl || "";
            var short = value.slice(0, 8) + "…" + value.slice(-5);
            return /^https:\/\//.test(url) ? <a href = {url.replace(/\/$/, "") + "/address/" + value} target = "_blank" rel = "noopener noreferrer" title = {value}>{short}</a> : <span title = {value}>{short}</span>;
        },
        value: function(value) {
            if(value == null) return "—";
            if(addressPattern.test(value)) return this.address(value);
            if(Array.isArray(value)) return value.map(item => Object(item) === item ? JSON.stringify(item) : String(item)).join(", ");
            if(Object(value) === value) return Object.keys(value).map(key => <div key = {key}>{text(key)} {this.value(value[key])}</div>);
            return typeof value === "boolean" ? value ? "Yes" : "No" : String(value);
        },
        tokenAmount: function(value, token) {
            var meta;
            try { if(addressPattern.test(token)) meta = getTokenMetaByAddress(token); } catch(error) {}
            var decimals = Number(meta && meta.decimals);
            if(!meta || !meta.symbol || !Number.isInteger(decimals) || decimals < 0 || decimals > 255 || !/^\d+$/.test(String(value))) {
                return <span>{this.value(value)} raw units · {this.address(token)}</span>;
            }
            var scale = BigInt("1" + "0".repeat(decimals)), raw = BigInt(value);
            var fraction = String(raw % scale).padStart(decimals, "0").slice(0, 8).replace(/0+$/, "");
            var display = number.format(raw / scale);
            if(fraction) display += number.formatToParts(1.1).find(part => part.type === "decimal").value + fraction;
            else if(raw > BigInt(0) && raw < scale) display = "<0.00000001";
            return <span title = {value + " raw units"}>{display} {meta.symbol}</span>;
        },
        eventSummary: function(event) {
            if(event.name === "PoolSwap") return <p>{this.tokenAmount(event.amountIn, event.tokenIn)} <span aria-label="to">→</span> {this.tokenAmount(event.amountOut, event.tokenOut)}</p>;
            if(event.name === "PoolSynced" && ["allocate", "rebalance", "narrow"].includes(event.action)) {
                return <p>{this.tokenAmount(event.amount0, event.token0)} + {this.tokenAmount(event.amount1, event.token1)}</p>;
            }
            if(event.name === "PoolWorkDeferred") return <p>{guardLabels[event.guard] || (event.guard ? text(event.guard) : guardLabels.unknown)}</p>;
            return null;
        },
        changes: function(label, section, balances) {
            if(!section) return null;
            var items = section.changes || [];
            if(!items.length && (!section.status || section.status === "available")) return null;
            return <details className = "keeper-detail-group">
                <summary>{label}{items.length ? " (" + items.length + ")" : ""}</summary>
                {section.status && section.status !== "available" && <p>Some readings are unavailable.</p>}
                {items.length > 0 && <div className = "market-table-scroll"><table className = "market-table">
                    <thead><tr><th>Pool or token</th><th>Before</th><th>After</th></tr></thead>
                    <tbody>{items.map(item => <tr key = {item.key}>
                        <td>{item.key.split("/").map(value => <div key = {value}>{this.address(value)}</div>)}</td>
                        <td>{balances && item.before != null ? this.tokenAmount(item.before, item.key.split("/")[0]) : this.value(item.before)}</td>
                        <td>{balances && item.after != null ? this.tokenAmount(item.after, item.key.split("/")[0]) : this.value(item.after)}</td>
                    </tr>)}</tbody>
                </table></div>}
            </details>;
        },
        renderDetail: function(tx) {
            var {detail, detailLoading, detailError} = this.state;
            if(detailLoading) return <p className = "keeper-detail" role = "status">Loading transaction detail…</p>;
            if(detailError) return <p className = "keeper-detail" role = "status">Transaction detail is unavailable. <button className = "market-retry" type = "button" onClick = {() => this.openDetail(tx, true)}>Retry</button></p>;
            if(!detail) return null;
            var events = detail.events || [], transfers = detail.tokenTransfers || [], state = detail.state || {};
            return <div className = "keeper-detail">
                <div className = "keeper-detail-heading"><h3>What happened</h3><span>{this.props.txLink(tx.hash)} · Block {number.format(Number(tx.blockNumber))}</span></div>
                {detail.eventStatus === "partial" && <p>Some contract events could not be decoded.</p>}
                {!events.length && <p>{tx.status === "reverted" ? "The transaction reverted before any changes were recorded." : "The receipt contains no recorded keeper actions."}</p>}
                {!!events.length && <ol className = "keeper-event-list">{events.map((event, i) => <li key = {i}>
                    <div className="keeper-event-heading"><strong>{eventText(event)}</strong>
                        {event.market && <span>{this.address(event.market)}
                            {event.replacement && !/^0x0{40}$/i.test(event.replacement) && <span> → {this.address(event.replacement)}</span>}</span>}
                    </div>
                    {this.eventSummary(event)}
                    <details>
                        <summary>Event fields</summary>
                        <dl>{Object.keys(event).filter(key => !["name", "market", "replacement", "address"].includes(key)).map(key =>
                            <div key = {key}><dt>{text(key)}</dt><dd>{key === "reason" && event.name === "MarketStateChanged" ? text(marketReason(event[key])) : this.value(event[key])}</dd></div>)}</dl>
                    </details>
                </li>)}</ol>}
                {this.changes("Treasury inventory changes", detail.inventory, true)}
                <details className = "keeper-detail-group"><summary>Receipt, transfers and block state</summary>
                    {detail.receipt && <p>From {this.address(detail.receipt.from)} to {this.address(detail.receipt.to)} · L1 fee {detail.receipt.l1Fee == null ? "—" : this.props.fee(detail.receipt.l1Fee)}</p>}
                    {detail.work && <p>{detail.work.submitted} work items submitted{detail.work.deferred == null ? "" : " · " + detail.work.deferred + " omitted from this batch"}</p>}
                    {!!transfers.length && <details className = "keeper-detail-group"><summary>ERC-20 transfers ({transfers.length})</summary>
                        <ul>{transfers.map((transfer, i) => <li key = {i}>{this.tokenAmount(transfer.amount, transfer.token)} · {this.address(transfer.from)} → {this.address(transfer.to)}</li>)}</ul>
                    </details>}
                    {state.before && state.after && <p>Blocks {state.before.blockNumber} → {state.after.blockNumber}. Other transactions in the block can affect these changes.</p>}
                    {this.changes("Pool roster", state.pools)}
                    {this.changes("Position ranges", state.positions)}
                    {this.changes("Market state and measured TVL", state.markets)}
                    {this.changes("ERC-20 balances", state.tokenBalances, true)}
                </details>
            </div>;
        },
        renderTransaction: function(tx) {
            var data = tx.diagnostics || {};
            var result = outcome(tx);
            var activity = activityReadout(data);
            var otherEvents = Object.keys(data.events || {}).filter(key => key !== "PoolWorkDeferred");
            var reasons = Object.keys(data.deferred || {}).map(key => {
                var [operation, guard] = key.split("/");
                return (operationLabels[operation] || text(operation)) + " · " + (guardLabels[guard] || (guard ? text(guard) : guardLabels.unknown));
            });
            var open = this.state.open === tx.hash;
            return <li key = {tx.hash} className = {"keeper-transaction keeper-transaction-" + result.tone}>
                <div className = "keeper-transaction-row">
                    <div className = "keeper-transaction-main">
                        <div className = "keeper-transaction-title">
                            <span className = {"keeper-result keeper-result-" + result.tone}>{result.label}</span>
                            <time dateTime = {tx.time} title = {times.format(new Date(tx.time))}>{clock.format(new Date(tx.time))}</time>
                        </div>
                        {!!reasons.length && <p className = "keeper-reason">{reasons.slice(0, 2).join(" / ")}
                            {reasons.length > 2 && <span> · +{reasons.length - 2} more</span>}</p>}
                        {!!activity.length ? <div className = "keeper-activity-tags">{activity.map(item =>
                            <span key = {item.label}>{text(item.label)} <strong>{number.format(item.count)}</strong></span>)}</div> :
                            !reasons.length && <p className = "keeper-transaction-note">{tx.status === "reverted" ? "No changes recorded" :
                                otherEvents.length ? otherEvents.slice(0, 2).map(key => eventNames[key] || text(key)).join(" · ") :
                                data.events && tx.eventStatus !== "partial" && !tx.eventCount ? "No recorded keeper actions" : "Action data unavailable"}</p>}
                    </div>
                    <div className = "keeper-transaction-meta">
                        <span>{tx.origins.map(key => sources[key]).join(" / ")}</span>
                        <span>{this.props.txLink(tx.hash)}</span>
                    </div>
                    <div className = "keeper-transaction-cost">
                        <strong title = {tx.feeWei == null ? undefined : this.props.fee(tx.feeWei, true)}>{tx.feeWei == null ? "—" : this.props.fee(tx.feeWei)}</strong>
                        {tx.gasUsed != null && <small>{number.format(integer(tx.gasUsed))} gas</small>}
                    </div>
                    <button className = "market-retry keeper-detail-toggle" type = "button" aria-expanded = {open}
                        aria-label = {(open ? "Hide" : "Show") + " details for " + tx.hash.slice(0, 10)} onClick = {() => this.openDetail(tx)}>
                        {open ? "Close" : "Details"}
                    </button>
                </div>
                {open && this.renderDetail(tx)}
            </li>;
        },
        render: function() {
            var {source, period, from, to, weekends, event, diagnosis, search, activity, loading, pages, remaining, bounds, failed, dateError} = this.state;
            var published = this.state.published;
            var rows = bounds ? pageRows(pages, bounds, weekends) : [];
            var query = search.trim().toLowerCase();
            var choices = new Map(rows.flatMap(tx => diagnosticBreakdown(tx.diagnostics || {})).map(item => [item.id, item]));
            var matches = rows.filter(tx => {
                var data = tx.diagnostics || {};
                return (!event || data.events && data.events[event]) &&
                    (!diagnosis || diagnosticBreakdown(data).some(item => item.id === diagnosis)) &&
                    (!query || [tx.hash, ...(data.markets || []), ...(data.tokens || [])].some(value =>
                        typeof value === "string" && value.toLowerCase().includes(query)));
            });
            var categories = [
                {key: "", label: "All transactions", match: () => true},
                {key: "attention", label: "Needs attention", match: tx => outcome(tx).attention},
                {key: "positions", label: "Position changes", match: tx => positionChanges(tx.diagnostics || {}) > BigInt(0)},
                {key: "swaps", label: "Swaps", match: tx => eventCount(tx.diagnostics || {}, "PoolSwap") > BigInt(0)}
            ];
            var filtered = matches.filter((categories.find(category => category.key === activity) || categories[0]).match);
            var totals = {gas: BigInt(0), fee: BigInt(0), positions: BigInt(0), swaps: BigInt(0), deferred: 0, reverted: 0, feesRecorded: 0};
            var fees = new Map(), breakdown = new Map();
            var grouped = new Map();
            var filtersActive = search || event || diagnosis || activity || weekends || source !== "all" || period !== "latest";
            for(var item of filtered) {
                totals.gas += integer(item.gasUsed);
                if(typeof item.feeWei === "string" && /^\d+$/.test(item.feeWei)) {
                    totals.fee += integer(item.feeWei);
                    totals.feesRecorded++;
                }
                var data = item.diagnostics || {};
                totals.positions += positionChanges(data);
                totals.swaps += eventCount(data, "PoolSwap");
                if(item.status === "reverted") totals.reverted++;
                else if(deferrals(data)) totals.deferred++;
                for(var [key, paid] of Object.entries(data.fees || {})) fees.set(key, (fees.get(key) || BigInt(0)) + integer(paid));
                for(var entry of diagnosticBreakdown(data)) breakdown.set(entry.id, (breakdown.get(entry.id) || BigInt(0)) + integer(entry.count));
                var day = localDay(item.time);
                if(!grouped.has(day)) grouped.set(day, []);
                grouped.get(day).push(item);
            }
            return <section className = "market-panel keeper-timeline" aria-label = "Keeper timeline">
                <div className = "keeper-heading">
                    <div><h2>Activity</h2>
                        {bounds && <p>{bounds.from}{bounds.from !== bounds.to ? " → " + bounds.to : ""} · Rome time</p>}</div>
                    <button className = "market-retry" type = "button" onClick = {this.refresh} disabled = {loading}>
                        <i className = "fa-solid fa-rotate" aria-hidden = "true"/> Refresh
                    </button>
                </div>
                <div className = "keeper-filters">
                    <label>Source<select name = "source" value = {source} onChange = {this.setFilter}>
                        <option value = "all">All sources</option><option value = "github">GitHub Actions</option><option value = "self-hosted">Self-hosted</option>
                    </select></label>
                    <label>Period<select name = "period" value = {period} onChange = {this.setFilter}>
                        <option value = "latest">Latest day</option><option value = "week">Last 7 days</option><option value = "range">Custom dates</option>
                    </select></label>
                    {period === "range" && <label>From<input type = "date" name = "from" value = {from} onChange = {this.setFilter}/></label>}
                    {period === "range" && <label>To<input type = "date" name = "to" value = {to} onChange = {this.setFilter}/></label>}
                    <label className = "keeper-search">Search<input type = "search" placeholder = "Pool address, token address or transaction hash"
                        value = {search} onChange = {e => this.setState({search: e.target.value})}/></label>
                </div>
                <details className = "keeper-advanced">
                    <summary>More filters{[event, diagnosis, weekends].filter(Boolean).length ? " (" + [event, diagnosis, weekends].filter(Boolean).length + ")" : ""}</summary>
                    <div className = "keeper-filters">
                        <label>Event<select value = {event} onChange = {e => this.setState({event: e.target.value})}>
                            <option value = "">All events</option>{Object.keys(eventNames).map(key => <option key = {key} value = {key}>{eventNames[key]}</option>)}
                        </select></label>
                        <label>Reason<select value = {diagnosis} onChange = {e => this.setState({diagnosis: e.target.value})}>
                            <option value = "">All reasons</option>
                            {diagnosis && !choices.has(diagnosis) && <option value = {diagnosis}>{text(diagnosis.split(":").pop())}</option>}
                            {Array.from(choices.values()).map(item => <option key = {item.id} value = {item.id}>{item.label}</option>)}
                        </select></label>
                        <label className = "keeper-weekends"><input type = "checkbox" name = "weekends" checked = {weekends} onChange = {this.setFilter}/> Weekends only</label>
                    </div>
                </details>
                {dateError && <p role = "status">Choose an end date on or after the start date.</p>}
                {!!failed.length && <p role = "status">Some data could not be loaded from {failed.map(key => sources[key]).join(", ")}.</p>}
                {loading && <p role = "status">Loading transaction summaries…</p>}
                {(!!rows.length || filtersActive) && <div className = "keeper-category-filters" role = "group" aria-label = "Filter transaction activity">
                    {!!rows.length && categories.map(category => <button key = {category.key} type = "button" className = "market-retry"
                        aria-pressed = {activity === category.key} onClick = {() => this.setState({activity: category.key})}>
                        {category.label} <span>{number.format(matches.filter(category.match).length)}</span>
                    </button>)}
                    {filtersActive &&
                        <button className = "market-retry keeper-clear" type = "button" onClick = {() => this.setState({
                            search: "", event: "", diagnosis: "", activity: "", weekends: false, source: "all", period: "latest"
                        }, this.refresh)}>Clear filters</button>}
                </div>}
                {!loading && bounds && !filtered.length && (published ? <p>No transactions match the selected filters.</p> :
                    !failed.length && <p>No timeline has been published for the selected source.</p>)}
                {!!filtered.length && <div>
                    <dl className = "keeper-stats keeper-timeline-stats">
                        <div><dt>Transactions shown</dt><dd>{number.format(filtered.length)}</dd><small>{number.format(filtered.filter(tx => tx.status === "confirmed").length)} confirmed</small></div>
                        <div className = "keeper-stat-attention"><dt>Needs attention</dt><dd>{number.format(totals.reverted + totals.deferred)}</dd>
                            <small>{number.format(totals.reverted)} reverted · {number.format(totals.deferred)} deferred</small></div>
                        <div><dt>Position changes</dt><dd>{number.format(totals.positions)}</dd><small>{number.format(totals.swaps)} protected {totals.swaps === BigInt(1) ? "swap" : "swaps"}</small></div>
                        <div><dt>Network fees</dt><dd title = {totals.feesRecorded ? this.props.fee(totals.fee, true) : undefined}>{totals.feesRecorded ? this.props.fee(totals.fee) : "Unavailable"}</dd>
                            <small>{number.format(totals.gas)} gas{totals.feesRecorded ? " · current quote" : ""}{totals.feesRecorded > 0 && totals.feesRecorded < filtered.length ? " · partial fees" : ""}</small></div>
                    </dl>
                    {filtered.some(item => !item.diagnostics || item.eventStatus === "partial") && <p className = "keeper-timeline-caption">Some transactions have partial diagnostic data.</p>}
                    {!!breakdown.size && <details className = "keeper-fees"><summary>Recorded reasons and outcomes</summary>
                        <div className = "market-table-scroll"><table className = "market-table"><thead><tr><th>Category</th><th>Outcome or reason</th><th>Events</th></tr></thead>
                            <tbody>{Array.from(breakdown).sort().map(([key, count]) => {
                                var item = choices.get(key);
                                return <tr key = {key}><td>{item.group}</td><td>{item.label}</td><td>{number.format(count)}</td></tr>;
                            })}</tbody></table></div>
                    </details>}
                    {!!fees.size && <details className = "keeper-fees"><summary>Liquidity fees collected by pool</summary>
                        <div className = "market-table-scroll"><table className = "market-table"><thead><tr><th>Pool</th><th>Token</th><th>Amount (raw units)</th></tr></thead>
                            <tbody>{Array.from(fees).sort().map(([key, paid]) => {
                                var [pool, token] = key.split("/");
                                return <tr key = {key}><td>{this.address(pool)}</td><td>{this.address(token)}</td><td>{number.format(paid)}</td></tr>;
                            })}</tbody></table></div>
                    </details>}
                    {Array.from(grouped, ([day, transactions]) => <section key = {day} className = "keeper-day">
                        <h3>{days.format(new Date(transactions[0].time))} <small>{number.format(transactions.length)}</small></h3>
                        <ol className = "keeper-transactions">{transactions.map(tx => this.renderTransaction(tx))}</ol>
                    </section>)}
                </div>}
                {!!remaining.length && <button className = "market-retry keeper-earlier" type = "button" disabled = {loading} onClick = {this.loadEarlier}>Load earlier days</button>}
            </section>;
        }
    });
})();
