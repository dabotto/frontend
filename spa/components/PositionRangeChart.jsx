var PositionRangeChart = function({ranges, percent, marker, buffer, bounds, laneCount, stops, current, hasRanges, compact}) {
    var span = (lower, upper) => {
        var start = percent(lower), end = percent(upper);
        return {left: Math.min(start, end) + "%", width: Math.abs(end - start) + "%"};
    };
    return <div className="position-chart-wrap position-chart-combined"
        style={bounds.length ? {minHeight: "calc(var(--position-chart-baseline) + " + ((compact ? 82 : 110) + laneCount * 22) + "px)"} : undefined}>
        <div className="position-chart-line" />
        {hasRanges && buffer > 0 && ranges.map(([left, right], index) => <span key={"tolerance-" + index} className="pos-rebalance-band" style={span(left - buffer, right + buffer)} />)}
        {hasRanges && ranges.map(([left, right], index) => <span key={"active-" + index} className="pos-rebalance-active" style={span(left, right)} />)}
        {bounds.map(bound => <span key={"bound-" + bound.tick} className="pos-rebalance-bound"
            style={{left: bound.left + "%", height: 23 + bound.lane * 22 + "px"}}>
            <span style={compact ? {transform: "translateX(-" + bound.left + "%)"} : undefined} className={bound.left < 20 ? "bound-start" : bound.left > 80 ? "bound-end" : ""}>{bound.price}</span>
        </span>)}
        {stops}
        {hasRanges && marker != null && <span className="pos-rebalance-price" style={{left: marker + "%"}} aria-hidden="true" />}
        {current}
    </div>;
};
