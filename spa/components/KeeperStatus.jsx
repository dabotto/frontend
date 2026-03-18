var KeeperStatus = React.createClass({
    txLink: function(hash) {
        if(typeof hash !== "string" || !/^0x[0-9a-f]{64}$/i.test(hash)) return "Unavailable";
        var label = hash.slice(0, 10) + "..." + hash.slice(-6);
        var explorer = this.props.network.explorerUrl;
        return /^https:\/\//.test(explorer) ? <a title = {hash} href = {explorer.replace(/\/$/, "") + "/tx/" + hash} target = "_blank" rel = "noopener noreferrer">{label}</a> : label;
    },
    render: function() {
        return <div className = "market-sections keeper-sections">
            <header className = "keeper-page-heading">
                <h1>Keeper</h1>
                <p>{this.props.network.name}</p>
            </header>
            <KeeperTimeline network = {this.props.network} referenceToken = {this.props.referenceToken} txLink = {this.txLink}/>
        </div>;
    }
});
