var MarketSortHeader = function(props) {
    var direction = props.direction;
    var label = "Sort by " + (props.sortLabel || props.label);
    var icon = direction === "ascending" ? "fa-sort-up" : direction === "descending" ? "fa-sort-down" : "fa-sort";
    return <th scope = "col" aria-sort = {direction}>
        <button type = "button" className = "market-sort-button" aria-label = {label} title = {label} onClick = {props.onSort}>
            <span>{props.label}</span><i className = {"fa-solid " + icon} aria-hidden = "true"></i>
        </button>
    </th>;
};
