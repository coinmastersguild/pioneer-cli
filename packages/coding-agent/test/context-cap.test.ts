import { describe, expect, it } from "vitest";
import { lowerCapAfterOverflow, parseContextCapArg, parseOverflowLimit } from "../src/core/context-cap.ts";

describe("parseContextCapArg", () => {
	it("parses sizes and keywords", () => {
		expect(parseContextCapArg("")).toEqual({ kind: "show" });
		expect(parseContextCapArg("128k")).toEqual({ kind: "set", tokens: 131072 });
		expect(parseContextCapArg("131072")).toEqual({ kind: "set", tokens: 131072 });
		expect(parseContextCapArg("max")).toEqual({ kind: "max" });
		expect(parseContextCapArg("reset")).toEqual({ kind: "reset" });
	});
	it("rejects junk and tiny caps", () => {
		expect(parseContextCapArg("lots").kind).toBe("error");
		expect(parseContextCapArg("100").kind).toBe("error");
	});
});

describe("parseOverflowLimit", () => {
	it("extracts the stated limit", () => {
		expect(parseOverflowLimit("Requested token count exceeds the model's maximum context length of 131072 tokens")).toBe(131072);
		expect(parseOverflowLimit("Input length (265330) exceeds model's maximum context length (262144).")).toBe(262144);
		expect(parseOverflowLimit("something else")).toBeUndefined();
	});
});

describe("lowerCapAfterOverflow", () => {
	it("uses 90% of a stated limit, else 75% of the smaller of cap and failure", () => {
		expect(lowerCapAfterOverflow(262144, 250000, 131072)).toBe(117964);
		expect(lowerCapAfterOverflow(131072, 100000)).toBe(75000);
	});
	it("returns undefined when it cannot go lower", () => {
		expect(lowerCapAfterOverflow(4096, 4096)).toBeUndefined();
		expect(lowerCapAfterOverflow(100000, 0, 200000)).toBeUndefined();
	});
});
