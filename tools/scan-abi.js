// The scan uses a fixed set of read-only ABI selectors and needs no wallet library.
const selectors = {
    name: "06fdde03", symbol: "95d89b41", decimals: "313ce567", totalSupply: "18160ddd",
    aggregate3: "82ad56cb", latestRoundData: "feaf968c", getOrSet: "8cb84b7b",
    minPoolBalance: "f6bcc11a", minHoldingHours: "99dfc800", replacementBps: "14a1bae0",
    code: "24c12bf6", poolInfo: "5a2f3d09", marketState: "a7a9a62c", source: "da138ce7",
    supportedTokens: "b002249d", poolBalanceValues: "ef3889de", marketRanking: "fef8a88c",
    marketRankingForToken: "26dd865b", quotePortfolio: "1379114e", poolTokens: "a9126169",
    performance: "a5f9392d", observations: "350a0992"
};
const ZeroAddress = "0x" + "0".repeat(40);
const MaxUint256 = (1n << 256n) - 1n;
function getAddress(value) {
    if(typeof value !== "string" || !/^0x[0-9a-f]{40}$/i.test(value)) throw Error("Invalid address");
    return value.toLowerCase();
}

function split(input) {
    let depth = 0, start = 0;
    const parts = [];
    for(let i = 0; i < input.length; i++) {
        if(input[i] === "(") depth++;
        if(input[i] === ")") depth--;
        if(input[i] === "," && depth === 0) { parts.push(input.slice(start, i)); start = i + 1; }
    }
    if(input.trim()) parts.push(input.slice(start));
    return parts.map(parse);
}
function close(input, start) {
    let depth = 1;
    for(let i = start + 1; i < input.length; i++) {
        if(input[i] === "(") depth++;
        if(input[i] === ")" && --depth === 0) return i;
    }
    throw Error("Unbalanced ABI declaration");
}
function parse(input) {
    input = input.trim();
    const end = input.startsWith("tuple(") ? close(input, 5) + 1 : input.match(/^\w+/)[0].length;
    const base = input.slice(0, end);
    const type = base.startsWith("tuple(") ? {tuple: split(base.slice(6, -1))} : {base};
    let rest = input.slice(end);
    let result = type;
    let array;
    while((array = /^\[(\d*)\]/.exec(rest))) {
        result = {array: result, length: array[1] === "" ? null : Number(array[1])};
        rest = rest.slice(array[0].length);
    }
    result.name = rest.trim();
    return result;
}
function size(type) {
    if(type.array) {
        const width = size(type.array);
        return type.length === null || width === null ? null : type.length * width;
    }
    if(type.base === "string" || type.base === "bytes") return null;
    if(!type.tuple) return 32;
    const sizes = type.tuple.map(size);
    return sizes.includes(null) ? null : sizes.reduce((total, width) => total + width, 0);
}
const word = value => BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");
function encodeValue(type, value) {
    if(type.array) {
        if(type.length !== null && value.length !== type.length) throw Error("Invalid fixed ABI array length");
        const items = encodeTuple(Array(value.length).fill(type.array), value);
        return type.length === null ? word(value.length) + items : items;
    }
    if(type.tuple) return encodeTuple(type.tuple, value);
    if(type.base === "address") return getAddress(value).slice(2).padStart(64, "0");
    if(type.base === "bytes" || type.base === "string") {
        const hex = type.base === "string" ? Buffer.from(value).toString("hex") : value.slice(2);
        return word(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");
    }
    if(type.base === "bytes32") return value.slice(2);
    return word(value);
}
function encodeTuple(types, values) {
    let offset = types.reduce((total, type) => total + (size(type) ?? 32), 0);
    let head = "", tail = "";
    types.forEach((type, i) => {
        const value = Array.isArray(values) ? values[i] : values[type.name];
        const encoded = encodeValue(type, value);
        if(size(type) !== null) head += encoded;
        else { head += word(offset); tail += encoded; offset += encoded.length / 2; }
    });
    return head + tail;
}
function readWord(bytes, at) {
    if(!Number.isSafeInteger(at) || at < 0 || at + 32 > bytes.length) throw Error("Truncated ABI response");
    return BigInt("0x" + bytes.subarray(at, at + 32).toString("hex"));
}
function decodeValue(bytes, at, type) {
    if(type.tuple) return decodeTuple(bytes, at, type.tuple);
    if(type.array && type.length !== null) return decodeTuple(bytes, at, Array(type.length).fill(type.array));
    const value = readWord(bytes, at);
    if(type.array) {
        if(value > BigInt(Math.floor(bytes.length / 32))) throw Error("Invalid ABI array length");
        return decodeTuple(bytes, at + 32, Array(Number(value)).fill(type.array));
    }
    if(type.base === "bytes" || type.base === "string") {
        if(value > BigInt(bytes.length - at - 32)) throw Error("Invalid ABI byte length");
        const raw = bytes.subarray(at + 32, at + 32 + Number(value));
        return type.base === "string" ? raw.toString("utf8") : "0x" + raw.toString("hex");
    }
    if(type.base === "address") return "0x" + bytes.subarray(at + 12, at + 32).toString("hex");
    if(type.base === "bytes32") return "0x" + bytes.subarray(at, at + 32).toString("hex");
    if(type.base === "bool") return value !== 0n;
    if(type.base.startsWith("int")) return BigInt.asIntN(Number(type.base.slice(3) || 256), value);
    return value;
}
function decodeTuple(bytes, start, types) {
    let cursor = start;
    const fields = {};
    const result = types.map(type => {
        const width = size(type);
        const value = decodeValue(bytes, width === null ? start + Number(readWord(bytes, cursor)) : cursor, type);
        cursor += width ?? 32;
        if(type.name) fields[type.name] = value;
        return value;
    });
    Object.assign(result, fields);
    Object.defineProperty(result, "toObject", {value: () => fields});
    return result;
}
const bytes = hex => Buffer.from(hex.slice(2), "hex");
const coder = {
    encode: (types, args) => "0x" + encodeTuple(types.map(parse), args),
    decode: (types, data) => decodeTuple(bytes(data), 0, types.map(parse))
};
class Interface {
    constructor(declarations) {
        this.methods = new Map(declarations.map(declaration => {
            const [, name] = /^function (\w+)\(/.exec(declaration);
            const start = declaration.indexOf("("), end = close(declaration, start);
            const offset = declaration.indexOf("returns (", end);
            const inputs = split(declaration.slice(start + 1, end));
            const outputs = offset < 0 ? [] : split(declaration.slice(offset + 9, -1));
            return [name, {inputs, outputs}];
        }));
    }
    getFunction(name) { return this.methods.get(name); }
    encodeFunctionData(name, values = []) {
        if(!Object.hasOwn(selectors, name)) throw Error(`No ABI selector for ${name}`);
        return "0x" + selectors[name] + encodeTuple(this.getFunction(name).inputs, values);
    }
    decodeFunctionResult(name, data) { return decodeTuple(bytes(data), 0, this.getFunction(name).outputs); }
}
function formatUnits(value, decimals) {
    const n = value.toString().padStart(decimals + 1, "0");
    return n.slice(0, -decimals) + "." + (n.slice(-decimals).replace(/0+$/, "") || "0");
}
module.exports = {coder, Interface, MaxUint256, ZeroAddress, getAddress, formatUnits};
