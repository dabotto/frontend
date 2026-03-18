var KeeperStatus = React.createClass({
    getInitialState: function() {
        return {loading: true, unavailable: [], workflow: null, latest: null, recent: null, feeRate: null};
    },
    componentDidMount: function() {
        this.refresh();
        this.poll = setInterval(this.refresh, 60000);
    },
    componentWillUnmount: function() {
        clearInterval(this.poll);
        this.request && this.request.abort();
        this.request = null;
        this.feeRequest && this.feeRequest.abort();
        this.feeRequest = null;
    },
    componentDidUpdate: function(previous) {
        if(this.referenceKey(previous) !== this.referenceKey(this.props)) this.refreshFeeRate();
    },
    referenceKey: function(props) {
        var token = props.referenceToken;
        return token && token.address ? token.address.toLowerCase() + ":" + token.decimals : "";
    },
    refreshFeeRate: async function() {
        if(this.feeRequest) this.feeRequest.abort();
        var request = this.feeRequest = new AbortController();
        var token = this.props.referenceToken, network = this.props.network;
        var key = this.referenceKey(this.props);
        if(!key) return;
        var zero = "0x0000000000000000000000000000000000000000";
        var unit = "1000000000000000000";
        var saveRate = rate => {
            if(this.feeRequest === request && !request.signal.aborted && this.referenceKey(this.props) === key) {
                this.setState({feeRate: {key, rate}});
            }
        };
        if(token.address.toLowerCase() === zero) return saveRate(unit);
        var args = [zero, zero, unit, token.address];
        var preferred;
        try { preferred = readNetworkPreference("managerReadRpc"); } catch(error) {}
        var endpoints = [...new Set([preferred, network.publicReadRpc].filter(Boolean))];
        var quote;
        try {
            quote = window.web3util.eth.abi.encodeFunctionCall({name: "convert", type: "function", inputs: [
                {name: "pool", type: "address"}, {name: "input", type: "address"},
                {name: "amount", type: "uint256"}, {name: "output", type: "address"}
            ]}, args);
        } catch(error) {}
        for(var endpoint of endpoints) {
            if(request.signal.aborted) return;
            if(!quote) break;
            try {
                var response = await fetch(endpoint, {method: "POST", headers: {"Content-Type": "application/json"},
                    body: JSON.stringify({jsonrpc: "2.0", id: 1, method: "eth_call",
                        params: [{from: zero, to: network.managerAddress, data: quote}, "latest"]}),
                    signal: AbortSignal.any([request.signal, AbortSignal.timeout(6000)])});
                if(!response.ok) continue;
                var result = await response.json();
                if(result.error || !/^0x[0-9a-f]{64}$/i.test(result.result)) continue;
                var rate = BigInt(result.result);
                if(rate > BigInt(0)) return saveRate(rate.toString());
            } catch(error) {}
        }
        if(request.signal.aborted) return;
        try {
            var rate = String(await this.props.getManager().methods.convert(...args).call({from: zero}));
            if(/^\d+$/.test(rate) && BigInt(rate) > BigInt(0)) return saveRate(rate);
        } catch(error) {}
        saveRate(null);
    },
    refresh: function() {
        this.refreshFeeRate();
        this.request && this.request.abort();
        var request = this.request = new AbortController();
        var timer = setTimeout(() => request.abort(), 12000);
        var base = "https://raw.githubusercontent.com/dabotto/frontend/ci-cd-output/data/keeper/";
        var chain = this.props.network.id, prefix = chain + "/";
        var files = {workflow: "workflow.json", latest: prefix + "latest.json", recent: prefix + "recent.json"};
        Promise.all(Object.keys(files).map(key => fetch(base + files[key], {cache: "no-cache", credentials: "omit", signal: request.signal})
            .then(response => {
                if(response.status === 404) return null;
                if(!response.ok) throw Error("Keeper data unavailable");
                return response.json();
            }).then(data => {
                if(data && (data.schemaVersion !== 1 || key !== "workflow" && data.chainId !== chain ||
                    key === "recent" && (!Array.isArray(data.runs) || !Array.isArray(data.transactions)))) throw Error("Invalid keeper data");
                return {key, data};
            }).catch(() => ({key, unavailable: true})))).then(results => {
            if(this.request !== request) return;
            var next = {loading: false, unavailable: []};
            for(var result of results) {
                if(result.unavailable) next.unavailable.push(result.key);
                else next[result.key] = result.data;
            }
            this.setState(next);
        }).finally(() => clearTimeout(timer));
    },
    time: function(value) {
        return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : "Unavailable";
    },
    trigger: function(value) {
        return {schedule: "Scheduled", workflow_dispatch: "Manual"}[value] || "Unknown trigger";
    },
    status: function(value) {
        return {success: "Completed", failure: "Failed", cancelled: "Cancelled", skipped: "Skipped",
            checked: "Checked", idle: "Idle", paused: "Paused", waiting: "Awaiting receipt",
            deferred: "Work deferred", error: "Failed", interrupted: "Interrupted",
            confirmed: "Confirmed", reverted: "Reverted"}[value] || "Unknown";
    },
    runLink: function(runId, label) {
        if(typeof runId !== "string" || !/^[1-9]\d*-[1-9]\d*$/.test(runId)) return label;
        return <a href = {"https://github.com/dabotto/frontend/actions/runs/" + runId.split("-")[0]} target = "_blank" rel = "noopener noreferrer">{label}</a>;
    },
    txLink: function(hash) {
        if(typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash)) return "Unavailable";
        var label = hash.slice(0, 10) + "..." + hash.slice(-6);
        var explorer = this.props.network.explorerUrl;
        return /^https:\/\//.test(explorer) ? <a title = {hash} href = {explorer.replace(/\/$/, "") + "/tx/" + hash} target = "_blank" rel = "noopener noreferrer">{label}</a> : label;
    },
    fee: function(wei, precise) {
        if(!/^\d+$/.test(String(wei))) return "Unavailable";
        var token = this.props.referenceToken, quote = this.state.feeRate;
        if(!token || !token.symbol) return "Reference token unavailable";
        var decimals = Number(token.decimals), paid = BigInt(wei);
        if(!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return "Quote unavailable";
        if(paid === BigInt(0)) return "0 " + token.symbol;
        if(!quote || quote.key !== this.referenceKey(this.props)) return "Loading quote…";
        if(!quote.rate) return "Quote unavailable";
        var raw = paid * BigInt(quote.rate) / BigInt("1000000000000000000");
        var digits = Math.min(decimals, precise ? 8 : 4), scale = BigInt("1" + "0".repeat(decimals));
        var formatter = new Intl.NumberFormat();
        var separator = formatter.formatToParts(1.1).find(part => part.type === "decimal").value;
        var fraction = String(raw % scale).padStart(decimals, "0").slice(0, digits).replace(/0+$/, "");
        var whole = raw / scale;
        var value = formatter.format(whole) + (fraction ? separator + fraction : "");
        if(whole === BigInt(0) && !fraction) value = digits ? "<0" + separator + "0".repeat(digits - 1) + "1" : "<1";
        return value + " " + token.symbol;
    },
    feesSince: function(transactions, hours) {
        var cutoff = Date.now() - hours * 3600000;
        var recent = transactions.filter(tx => Date.parse(tx.time) >= cutoff);
        var paid = recent.filter(tx => typeof tx.feeWei === "string" && /^\d+$/.test(tx.feeWei));
        if(!paid.length) return "Unavailable";
        return this.fee(paid.reduce((total, tx) => total + BigInt(tx.feeWei), BigInt(0)).toString()) +
            (paid.length !== recent.length ? " (partial)" : "");
    },
    render: function() {
        var {loading, unavailable, workflow, latest, recent} = this.state;
        var run = latest && latest.run, lastRun = workflow && workflow.latest, scheduled = workflow && workflow.lastScheduled;
        var transactions = recent ? recent.transactions : [], runs = recent ? recent.runs : [];
        var olderSchedule = scheduled && Date.now() - Date.parse(scheduled.startedAt) > 20 * 60000;
        var sameRun = !lastRun || run && run.runId === lastRun.runId;
        var methods = {heritage: "Heritage", discovery: "Roster", pools: "Pools", accounts: "Accounts"};
        var checked = run && run.checked || {};
        var counts = Object.keys(methods).map(method => {
            var value = checked[method];
            if(method === "discovery" && value == null) value = checked.markets;
            return {method, value};
        }).filter(item => item.value != null);
        var reasons = {"keeper-cycle-failed": "Keeper cycle failed", "submission-or-receipt-unconfirmed": "Submission or receipt unconfirmed",
            "gas-cap": "Gas price outside limit", "no-viable-batch": "No viable transaction batch",
            "confirmation-reverted": "Confirmation reverted", "discovery-reverted": "Discovery reverted",
            "timeline-write-failed": "Timeline write failed", unclassified: "Unclassified"};
        return <div className = "market-sections keeper-sections">
            <header className = "keeper-page-heading">
                <h1>Keeper</h1>
                <p>{this.props.network.name}</p>
            </header>
            <KeeperTimeline network = {this.props.network} txLink = {this.txLink} fee = {this.fee}/>
            <details className = "market-panel keeper-workflow" aria-label = "GitHub Actions keeper status">
                <summary><span>GitHub Actions diagnostics</span><small>{run ? this.status(run.status) : loading ? "Loading" : "No chain status"}</small></summary>
                <div className = "keeper-workflow-toolbar">
                    <button className = "market-retry" type = "button" onClick = {this.refresh}>Refresh status</button>
                </div>
                {loading && <p role = "status">Loading Keeper data...</p>}
                {!loading && unavailable.length > 0 && <p role = "status">Some Keeper data could not be refreshed.</p>}
                {!loading && !lastRun && !run && !unavailable.length && <p>No GitHub Actions run status for this chain.</p>}
                {(lastRun || run) && <dl className = "keeper-stats">
                    <div><dt>Latest workflow run</dt><dd>{lastRun ? this.runLink(lastRun.runId, this.time(lastRun.startedAt)) : "Unavailable"}</dd>
                        {lastRun && <small>{this.trigger(lastRun.trigger)} / {this.status(lastRun.outcome)}{typeof lastRun.durationMs === "number" ? " / " + Math.round(lastRun.durationMs / 1000) + " s" : ""}</small>}</div>
                    <div><dt>Latest scheduled run</dt><dd>{scheduled ? this.runLink(scheduled.runId, this.time(scheduled.startedAt)) : "None recorded"}</dd>
                        {olderSchedule && <small>Last recorded start was over 20 min ago</small>}</div>
                    <div><dt>Chain status</dt><dd>{run ? this.status(run.status) : "No data"}</dd>
                        {run && !sameRun && <small>The latest workflow run has no report for this chain</small>}</div>
                    <div><dt>Last successful check</dt><dd>{this.time(latest && latest.lastSuccessfulCheckAt)}</dd>
                        {run && run.nextPollAt && Date.parse(run.nextPollAt) > Date.now() && <small>Paused until {this.time(run.nextPollAt)}</small>}</div>
                    <div><dt>Workflow gas fees, 24h / 7d</dt><dd>{this.feesSince(transactions, 24)} / {this.feesSince(transactions, 168)}</dd></div>
                    {run && run.pendingHash && <div><dt>Pending transaction</dt><dd>{this.txLink(run.pendingHash)}</dd></div>}
                </dl>}
                {!!counts.length && <p>Work found {counts.map(item =>
                    <span className = "keeper-count" key = {item.method}>{methods[item.method]} <strong>{item.value}</strong></span>)}</p>}
                {run && Array.isArray(run.issues) && run.issues.length > 0 && <ul className = "keeper-issues">{run.issues.map((item, i) =>
                    <li key = {i}>{this.time(item.time)} · {item.severity === "error" ? "Failed" : "Deferred"} · {[item.method === "x7" ? "Batch" : methods[item.method], reasons[item.reason], item.rpcMethod, item.httpStatus && "HTTP " + item.httpStatus].filter(Boolean).join(" / ")}</li>)}</ul>}
                {!!runs.length && <div>
                    <h3>Recent chain runs</h3>
                    <div className = "market-table-scroll"><table className = "market-table"><thead><tr>
                    <th>Start</th><th>Trigger</th><th>Chain status</th><th>Run</th>
                </tr></thead><tbody>{runs.slice(0, 15).map(item => <tr key = {item.runId}>
                    <td>{this.time(item.startedAt)}</td><td>{this.trigger(item.trigger)}</td><td>{this.status(item.status)}</td><td>{this.runLink(item.runId, "View run")}</td>
                    </tr>)}</tbody></table></div>
                </div>}
            </details>
        </div>;
    }
});
