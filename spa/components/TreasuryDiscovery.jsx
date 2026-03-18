var TreasuryDiscovery = (function() {
    var labels = {add: "Added", modify: "Modified", replace: "Replacement", stay: "Unchanged", exit: "Removed", unknown: "Needs review", current: "Current"};
    var icons = {add: "+", modify: "~", replace: "⇄", stay: "=", exit: "−", unknown: "?", current: "•"};
    var legendOrder = ["add", "stay", "replace", "exit", "modify", "unknown"];
    var number = new Intl.NumberFormat(undefined, {maximumFractionDigits: 2});
    var balanceNumber = new Intl.NumberFormat("en-US", {maximumFractionDigits: 0, useGrouping: "always"});
    var pageSize = 25;

    return React.createClass({
        getInitialState: function() {
            return {status: "loading", snapshot: null, groups: null, activeToken: undefined, visible: pageSize,
                query: "", minimum: "", limits: "", defaults: {}, checkedMinimum: "", checkedLimits: "", pending: false, scenarioError: ""};
        },
        componentDidMount: function() { this.refresh(); },
        componentWillUnmount: function() {
            if (this.request) this.request.abort();
            if(this.defaultsRequest) this.defaultsRequest.abort();
        },
        refresh: function() {
            this.defaultPreview = null;
            if(this.defaultsRequest) this.defaultsRequest.abort();
            return this.loadPreview();
        },
        simulate: function(event) {
            event.preventDefault();
            if(!this.defaultPreview || this.state.pending) return;
            try {
                var {minimum, limits} = this.state;
                var overrides = parseTreasuryPreviewOverrides(minimum, limits);
                if(overrides.minimum == null && !overrides.maxPools) return this.clear();
                return this.loadPreview(this.defaultPreview, overrides, {checkedMinimum: minimum, checkedLimits: limits});
            } catch(error) {
                this.setState({scenarioError: error.message});
            }
        },
        clear: function() {
            var snapshot = this.defaultPreview;
            if(!snapshot) return;
            if(this.request) this.request.abort();
            this.setState({snapshot, groups: snapshot.groups, minimum: "", limits: "",
                checkedMinimum: "", checkedLimits: "", pending: false, scenarioError: ""});
        },
        loadPreview: async function(initial, overrides, checked) {
            if (this.request) this.request.abort();
            var request = this.request = new AbortController();
            var network = this.props.network;
            var rpcId = 0;
            var rpc = async (method, params, signal = request.signal) => {
                var id = ++rpcId;
                var send = () => fetch(network.publicReadRpc, {
                    method: "POST", credentials: "omit", headers: {"Content-Type": "application/json"},
                    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
                    body: JSON.stringify({jsonrpc: "2.0", id, method, params})
                });
                var response = await send();
                if(response.status === 429) {
                    var retryAfter = Number(response.headers.get("Retry-After")) || 1;
                    await new Promise(resolve => setTimeout(resolve, Math.min(10, Math.max(1, retryAfter)) * 1000));
                    signal.throwIfAborted();
                    response = await send();
                }
                if(!response.ok) throw Error("Treasury RPC request failed.");
                var reply = await response.json();
                if(reply.id !== id || reply.error || reply.result == null) throw Error("Treasury RPC response unavailable.");
                return reply.result;
            };
            this.setState(initial ? {pending: true, scenarioError: ""} :
                {status: "loading", snapshot: null, groups: null, pending: true, scenarioError: "", minimum: "", limits: "", defaults: {},
                    factories: undefined, checkedMinimum: "", checkedLimits: "", activeToken: undefined, visible: pageSize});
            try {
                var showRoster = initial ? undefined : roster => {
                    if(request.signal.aborted) return;
                    this.setState({snapshot: roster, groups: roster.groups});
                    var defaultsRequest = this.defaultsRequest = new AbortController();
                    var defaultsRpc = (method, params) => rpc(method, params, defaultsRequest.signal);
                    readTreasuryPreviewDefaults(defaultsRpc, window.web3util.eth.abi, roster, defaultsRequest.signal)
                        .then(async ({readSupportedAmms, ...defaults}) => {
                            if(defaultsRequest.signal.aborted) return;
                            this.setState({defaults});
                            var factories = readSupportedAmms ? await readSupportedAmms() : null;
                            if(!defaultsRequest.signal.aborted) this.setState({factories});
                        })
                        .catch(() => {
                            if(!defaultsRequest.signal.aborted) this.setState({factories: null});
                        });
                };
                var snapshot = await readTreasuryPreview(rpc, window.web3util.eth.abi, network, request.signal, initial, overrides, showRoster);
                if (request.signal.aborted) return;
                if(!initial) this.defaultPreview = snapshot;
                this.setState({snapshot, groups: snapshot.groups, status: "ready", pending: false, ...checked});
            } catch (error) {
                if (!request.signal.aborted) this.setState(initial
                    ? {pending: false, scenarioError: error.message}
                    : {status: "error", pending: false, ...(!this.defaultsRequest || this.defaultsRequest.signal.aborted ? {factories: null} : {})});
            }
        },
        label: function(address) {
            if (!address) return "Unknown token";
            var assets = this.state.snapshot.assets || {};
            var registry = this.props.network.tokenRegistry || {};
            var asset = assets[address.toLowerCase()] || registry[address.toLowerCase()];
            return asset && asset.symbol || address.slice(0, 7) + "…" + address.slice(-4);
        },
        balance: function(raw) {
            if (raw == null) return "Unavailable";
            var amount = Number(raw) / 1e18;
            return Number.isFinite(amount) ? balanceNumber.format(amount) + " USDC" : "Unavailable";
        },
        market: function(pool) {
            var identifier = pool.market || pool.poolId;
            var label = identifier ? identifier.slice(0, 8) + "…" + identifier.slice(-4) : "Unknown pool";
            if (!/^0x[\da-f]{40}$/i.test(pool.market || "")) return <span>{label}</span>;
            return <a href={this.props.network.explorerUrl.replace(/\/$/, "") + "/address/" + pool.market}
                target="_blank" rel="noopener noreferrer" title={pool.market}>{label}</a>;
        },
        badge: function(kind, decorative) {
            return <span key={kind} className={"treasury-change-icon discovery-diff-" + kind}
                role={decorative ? undefined : "img"} aria-label={decorative ? undefined : labels[kind]}
                aria-hidden={decorative || undefined} title={decorative ? undefined : labels[kind]}>{icons[kind]}</span>;
        },
        groupBadges: function(group) {
            return <span className="treasury-token-icons">
                {Object.keys(labels).filter(kind => group.kinds.includes(kind)).map(kind => this.badge(kind))}
            </span>;
        },
        tokenLink: function(address) {
            var label = this.label(address);
            if (!/^0x[\da-f]{40}$/i.test(address || "") || /^0x0{40}$/i.test(address)) return <span>{label}</span>;
            return <a href={this.props.network.explorerUrl.replace(/\/$/, "") + "/token/" + address}
                target="_blank" rel="noopener noreferrer" title={"View " + label + " on the token explorer"}>{label}</a>;
        },
        dexScreenerLink: function(pool) {
            var network = this.props.network.dexscreenerNetwork;
            var market = /^0x[\da-f]{40}$/i.test(pool.market || "") && !/^0x0{40}$/i.test(pool.market) ? pool.market : "";
            var poolId = pool.poolId || "";
            // The scan lens stores ordinary pool addresses as left-padded bytes32 values.
            if(pool.isV4 && !/^0x[\da-f]{64}$/i.test(poolId)) return null;
            var paddedAddress = !pool.isV4 && /^0x0{24}[\da-f]{40}$/i.test(poolId) &&
                (!pool.manager || /^0x0{40}$/i.test(pool.manager));
            var identifier = paddedAddress ? market || "0x" + poolId.slice(-40) :
                /^0x[\da-f]{64}$/i.test(poolId) && !/^0x0{64}$/i.test(poolId) ? poolId : market;
            if (!network || !/^0x(?:[\da-f]{40}|[\da-f]{64})$/i.test(identifier || "") || /^0x0+$/i.test(identifier)) return null;
            return <a className="button-base button-secondary treasury-dexscreener"
                href={"https://dexscreener.com/" + encodeURIComponent(network) + "/" + identifier}
                target="_blank" rel="noopener noreferrer">DEX Screener <i className="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>;
        },
        poolLine: function(pool) {
            var reversed = pool.token0 && pool.quote && pool.token0.toLowerCase() === pool.quote.toLowerCase();
            var base = reversed ? pool.token1 : pool.token0;
            var quote = reversed ? pool.token0 : pool.token1;
            return <div className="treasury-pool-line">
                <div>
                    <div className="treasury-pair">
                        <strong>{this.tokenLink(base)}</strong>
                        <small><span aria-hidden="true">/</span>{this.tokenLink(quote)}</small>
                    </div>
                    <small>{pool.protocol && <span title={pool.factory}>{pool.protocol} · </span>}{this.market(pool)}</small>
                </div>
                <div className="treasury-pool-end">
                    <strong className="treasury-balance">{this.balance(pool.balance)}</strong>
                    {this.dexScreenerLink(pool)}
                </div>
            </div>;
        },
        renderGroup: function(group) {
            return <ul className="treasury-pool-list" aria-label={"Pools for " + this.label(group.token)}>
                {group.pools.map(row => <li key={row.pool.market || row.pool.poolId} className={"discovery-diff-" + row.kind}>
                    {this.badge(row.kind, true)}
                    <div className="treasury-pool-content">
                        <small className="treasury-change-label">{labels[row.kind]}</small>
                        {this.poolLine(row.pool)}
                        {row.kind === "modify" && row.previousRank !== row.nextRank && <small className="treasury-pool-note">
                            Order among retained pools: {row.previousRank} → {row.nextRank}
                        </small>}
                        {row.previousBalance != null && <small className="treasury-pool-note">
                            Roster balance: {this.balance(row.previousBalance)}
                        </small>}
                        {row.outgoing && <div className="treasury-outgoing">
                            <small>Replaces</small>
                            {this.poolLine(row.outgoing)}
                        </div>}
                    </div>
                </li>)}
            </ul>;
        },
        loadingWatermark: function() {
            return <div className="treasury-loading-watermark" aria-hidden="true"><span>Loading</span></div>;
        },
        renderSupportedAmms: function(factories) {
            var kinds = {1: "V3 factory", 2: "Slipstream factory", 3: "V4 wrapper", 4: "Algebra Integral factory"};
            var explorer = this.props.network.explorerUrl.replace(/\/$/, "");
            return <details className="market-panel discovery-amms">
                <summary>
                    <i className="fa-solid fa-layer-group discovery-amms-icon" aria-hidden="true"></i>
                    <span>Supported AMMs</span>
                    {factories && <span className="discovery-amms-count">{factories.length}</span>}
                    <span className="discovery-amms-chevron" aria-hidden="true"></span>
                </summary>
                {factories ? factories.length ? <ul>
                    {factories.map(({factory, kind, name}) => <li key={factory}>
                        <a className="discovery-amm-card" href={explorer + "/address/" + factory} target="_blank" rel="noopener noreferrer">
                            <span className="discovery-amm-card-heading">
                                <strong>{name || kinds[kind] || "AMM factory"}</strong>
                                <i className="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i>
                            </span>
                            <code>{factory}</code>
                        </a>
                    </li>)}
                </ul> : <p>No AMMs configured.</p> :
                    <p role="status">{factories === undefined ? "Reading PoolEngine settings…" : "The supported AMM list is unavailable."}</p>}
            </details>;
        },
        render: function() {
            var {status, groups, snapshot, activeToken, visible, query, minimum, limits, defaults, checkedMinimum, checkedLimits, pending, scenarioError} = this.state;
            var changed = minimum !== checkedMinimum || limits !== checkedLimits;
            var search = query.trim().toLowerCase();
            var listed = (groups || []).filter(group => {
                if (!search) return true;
                var terms = [group.token, this.label(group.token)];
                group.pools.forEach(({pool, outgoing}) => [pool, outgoing].filter(Boolean).forEach(item => {
                    terms.push(item.market, item.poolId, item.factory, item.protocol, this.label(item.token0), this.label(item.token1));
                }));
                return terms.some(term => term && term.toLowerCase().includes(search));
            });
            var shown = listed.slice(0, visible);
            var active = activeToken === undefined ? shown[0] : shown.find(group => group.token === activeToken);
            var ready = status === "ready";
            var enabled = !!snapshot && !!groups;
            var busy = status === "loading" || pending;
            var needsReview = ready && groups.some(group => group.kinds.includes("unknown"));
            var lock = element => { if(element) element.inert = busy; };
            return <div className="discovery page-stack treasury-scan">
                <header className="discovery-header">
                    <div>
                        <h1>Treasury Scan</h1>
                        <p>Compare the current Treasury pools with a simulation of the market cycle at the selected block.</p>
                    </div>
                    <button className="button-base market-retry treasury-refresh" type="button"
                        onClick={this.refresh}>Refresh</button>
                </header>
                {this.renderSupportedAmms(this.state.factories)}
                {busy && <p role="status">{ready ? "Checking pool selection…" : "Reading the Treasury roster and simulating pool selection…"}</p>}
                {status === "error" && <p role="status">The live Treasury preview is unavailable on this network or RPC. Try Refresh.</p>}
                {(enabled || busy) && <section className="treasury-review" aria-label="Treasury pool changes">
                    {ready && <ul className="treasury-legend" aria-label="Pool change legend">
                        {legendOrder.filter(kind => kind !== "unknown" || needsReview).map(kind =>
                            <li key={kind}>{this.badge(kind, true)}
                                {kind === "modify"
                                    ? <abbr title="Retained pool with a changed balance or rank">Modified</abbr>
                                    : <span>{labels[kind]}</span>}
                            </li>)}
                    </ul>}
                    {enabled && <div className="treasury-review-head">
                        <div className="discovery-meta">
                            <span>{this.props.network.name} · Block <a href={this.props.network.explorerUrl.replace(/\/$/, "") + "/block/" + snapshot.block}
                                target="_blank" rel="noopener noreferrer">{number.format(Number(snapshot.block))}</a></span>
                            {!!snapshot.stableTickers.length && <span>Stablecoins <strong>{snapshot.stableTickers.filter(Boolean).join(", ")}</strong></span>}
                        </div>
                        <input type="search" aria-label="Search token, pool or protocol" placeholder="Search Treasury Scan" value={query} disabled={busy}
                            onChange={event => this.setState({query: event.target.value, activeToken: undefined, visible: pageSize})} />
                    </div>}
                    {ready && <form className="treasury-scenario" onSubmit={this.simulate}>
                        <label>Minimum TVL
                            <input type="text" inputMode="decimal" value={minimum} disabled={pending} placeholder={defaults.minimum || "On-chain default"}
                                onChange={event => this.setState({minimum: event.target.value})} />
                        </label>
                        <label>Max pools per token
                            <input type="text" value={limits} disabled={pending} placeholder={defaults.limits || "On-chain default"}
                                onChange={event => this.setState({limits: event.target.value})} />
                        </label>
                        <div className="treasury-scenario-actions">
                            <button className="button-base button-secondary" disabled={!changed || pending} type="submit">{pending ? "Checking…" : "Check"}</button>
                            <button className="button-base button-secondary" type="button" onClick={this.clear}
                                disabled={!minimum && !limits && !checkedMinimum && !checkedLimits && !scenarioError}>Clear</button>
                        </div>
                    </form>}
                    {ready && <p className="treasury-scenario-note">Use one pool limit for all tokens or a comma-separated list in token order. Zero means no limit.</p>}
                    {scenarioError && <p role="alert">{scenarioError}</p>}
                    {(busy || !!shown.length) && <div className={"treasury-review-layout" + (busy ? " treasury-review-layout--busy" : "")}>
                        <div className="treasury-token-list" aria-label="Tokens" aria-busy={busy}>
                            <div ref={lock}>{shown.map(group => {
                                var open = group === active;
                                var description = group.isNew ? "New token" :
                                    group.kinds.length === 1 ? labels[group.kinds[0]] : "";
                                return <div className="treasury-token" key={group.token}>
                                    <button type="button" aria-expanded={open} className="treasury-token-button"
                                        onClick={() => this.setState({activeToken: open ? null : group.token})}>
                                        {this.groupBadges(group)}
                                        <span className="treasury-token-name"><strong>{this.label(group.token)}</strong>
                                            <small>{description && description + " · "}{group.pools.length} {group.pools.length === 1 ? "pool" : "pools"}</small></span>
                                        <span aria-hidden="true" className="treasury-chevron">›</span>
                                    </button>
                                    {open && !busy && <div className="treasury-inline-detail">{this.renderGroup(group)}</div>}
                                </div>;
                            })}</div>
                            {busy && this.loadingWatermark()}
                        </div>
                        <aside className="treasury-side-detail" aria-label="Selected token pools" aria-live="polite" aria-busy={busy}>
                            <div ref={lock}>{active ? <div><div className="treasury-detail-heading">
                                {this.groupBadges(active)}<h2>{this.label(active.token)} pools</h2>
                            </div>{this.renderGroup(active)}</div> :
                                !busy && <p>Select a token to view its pools.</p>}</div>
                            {busy && this.loadingWatermark()}
                        </aside>
                    </div>}
                    {!busy && !shown.length && <p role="status">{query.trim() ? "No pools match your search." : "No pools in the comparison."}</p>}
                    {!busy && listed.length > visible && <button className="market-retry" type="button"
                        onClick={() => this.setState(state => ({visible: state.visible + pageSize}))}>Show more tokens</button>}
                </section>}
            </div>;
        }
    });
})();
