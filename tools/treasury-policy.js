function readConfiguredBalancePolicy(treasury, engine) {
    return {
        minimumTVLInStable: BigInt(treasury?.minimumTVLInStable ?? treasury?.minimumTVL ?? 0),
        admissionTolerancePercentage: BigInt(treasury?.admissionTolerancePercentage ?? 0),
        minimumHoldingSeconds: Number(treasury?.minimumHoldingSeconds ?? engine?.minimumHoldingSeconds ??
            Number(treasury?.minimumHoldingHours ?? engine?.minimumHoldingHours ?? engine?.minHoldingHours ?? 0) * 3600),
        replacementMarginPercentage: BigInt(treasury?.replacementMarginPercentage ?? engine?.replacementMarginPercentage ?? 0)
    };
}

module.exports = {readConfiguredBalancePolicy};
