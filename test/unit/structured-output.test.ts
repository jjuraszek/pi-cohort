import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { it } from "node:test";
import { Compile } from "typebox/compile";
import { validateDynamicCollection } from "../../src/runs/shared/dynamic-fanout.ts";
import * as structuredOutput from "../../src/runs/shared/structured-output.ts";
import type { JsonSchemaObject } from "../../src/shared/types.ts";

const tuple = { type: "array", $defs: { word: { type: "string" } }, items: [{ $ref: "#/$defs/word" }] };
const modernTuple = { type: "array", prefixItems: [{ type: "string" }] };
const dependent = { type: "object", dependentRequired: { a: ["b"] } };
const parity: [string, JsonSchemaObject, unknown, unknown][] = [
	["draft-04", { $schema: "http://json-schema.org/draft-04/schema#", id: "urn:test:old", type: "integer" }, 2, 1.5],
	["draft-07", { $schema: "http://json-schema.org/draft-07/schema#", ...tuple }, ["ok"], [0]],
	["2019-09", { $schema: "https://json-schema.org/draft/2019-09/schema", ...dependent }, { a: 1, b: 2 }, { a: 1 }],
	["2020-12", { $schema: "https://json-schema.org/draft/2020-12/schema", ...modernTuple }, ["ok"], [0]],
	["$defs and tuple items", tuple, ["ok"], [0]],
	["prefixItems", modernTuple, ["ok"], [0]],
	["unevaluatedItems", { type: "array", unevaluatedItems: false }, [], [1]],
	["unevaluatedProperties", { type: "object", unevaluatedProperties: false }, {}, { x: 1 }],
	["dependentRequired", dependent, { a: 1, b: 2 }, { a: 1 }],
	["dependentSchemas", { dependentSchemas: { a: { required: ["b"] } } }, { a: 1, b: 2 }, { a: 1 }],
	["email", { type: "string", format: "email" }, "a@example.org", "no"],
	["date-time", { type: "string", format: "date-time" }, "2026-01-01T00:00:00Z", "2026"],
];
for (const [name, constraint, valid, invalid] of parity) {
	it(`matches typebox validation for ${name}`, () => {
		const nested = !constraint.$schema && !constraint.$defs;
		const schema = nested ? { type: "object", properties: { result: { allOf: [constraint] } } } : constraint;
		const reference = Compile(schema);
		for (const [input, expected] of [[valid, true], [invalid, false]] as const) {
			const value = nested ? { result: input } : input;
			assert.equal(reference.Check(value), expected);
			assert.equal(structuredOutput.validateStructuredOutputValue(schema, value).status, expected ? "valid" : "invalid");
		}
	});
}

it("uses the declared dialect before inferring modern keywords and ignores property names", () => {
	for (const schema of [
		{ $schema: "http://json-schema.org/draft-07/schema#", ...tuple, prefixItems: [false] },
		{ ...tuple, properties: { prefixItems: {} } },
	]) assert.deepEqual(structuredOutput.validateStructuredOutputValue(schema, ["ok"]), { status: "valid" });
	const draft04 = { $schema: "http://json-schema.org/draft-04/schema#", minimum: 0, exclusiveMinimum: true };
	assert.deepEqual(structuredOutput.validateStructuredOutputValue(draft04, 1), { status: "valid" });
	assert.equal(structuredOutput.validateStructuredOutputValue(draft04, 0).status, "invalid");
});

it("enforces nested tuple constraints on collected dynamic fanout output", () => {
	const schema = { items: { properties: { structured: modernTuple } } };
	const reference = Compile(schema);
	for (const structured of [["ok"], [0]]) {
		const collection = [{ key: "a", index: 0, item: {}, agent: "worker", exitCode: 0, text: "", structured }];
		const validate = () => validateDynamicCollection(schema, collection);
		if (reference.Check(collection)) assert.doesNotThrow(validate);
		else assert.throws(validate, /Collected output validation failed: 0.structured.0:/);
	}
});

it("reports compilation errors and at most eight path diagnostics without console warnings", t => {
	const warn = t.mock.method(console, "warn", () => {});
	for (const schema of [{ pattern: "[" }, { $async: true, type: "integer" }]) {
		const malformed = structuredOutput.validateStructuredOutputValue(schema, "");
		assert.equal(malformed.status, "invalid");
		assert.match(malformed.message, /^invalid outputSchema: /);
	}
	const result = structuredOutput.validateStructuredOutputValue({ items: { type: "string", format: "email" } }, Array(10).fill("bad"));
	assert.equal(result.status, "invalid");
	assert.deepEqual(result.message.split("; ").map(line => line.split(":")[0]), Array.from({ length: 8 }, (_, i) => String(i)));
	assert.deepEqual(structuredOutput.validateStructuredOutputValue({ format: "custom-format" }, "ok"), { status: "valid" });
	assert.equal(warn.mock.callCount(), 0);
});

const prefix = "Structured output validation failed: ";
const sentinel = "sensitive-rejected-argument";
const invalidString = structuredOutput.validateStructuredOutputValue({ type: "string" }, null);
assert.equal(invalidString.status, "invalid");
const cases: { name: string; capture?: string; schema: JsonSchemaObject; value?: unknown; error?: string; readError?: boolean }[] = [
	{ name: "null success", capture: '{"status":"success","value":null}', schema: { type: "null" }, value: null },
	{ name: "status user object", capture: '{"status":"success","value":{"status":"DONE"}}', schema: { type: "object" }, value: { status: "DONE" } },
	{ name: "nested envelope", capture: '{"status":"success","value":{"status":"success","value":null}}', schema: { type: "object" }, value: { status: "success", value: null } },
	{ name: "error under null schema", capture: '{"status":"error","message":"validation diagnostic"}', schema: { type: "null" }, error: prefix + "validation diagnostic" },
	{ name: "error under permissive schema", capture: '{"status":"error","message":"validation diagnostic"}', schema: { type: "object" }, error: prefix + "validation diagnostic" },
	{ name: "normalized error", capture: JSON.stringify({ status: "error", message: `${prefix}${prefix}bad\nReceived arguments:\n${sentinel}` }), schema: {}, error: prefix + "bad" },
	{ name: "fallback error", capture: JSON.stringify({ status: "error", message: `${prefix}Received arguments:\n${sentinel}` }), schema: {}, error: prefix + "Invalid structured_output arguments" },
	{ name: "schema-invalid success", capture: '{"status":"success","value":null}', schema: { type: "string" }, error: prefix + invalidString.message },
	{ name: "missing capture", schema: {}, error: "Missing structured_output call; this step has outputSchema and must finish by calling structured_output." },
	...["{", "null", "[]", '"text"', '{"status":"unknown"}', '{"status":"success"}', '{"status":"error"}', '{"status":"error","message":1}', '{"status":"error","message":""}', '{"status":"error","message":"   "}', '{"ok":true}'].map((capture) => ({ name: `invalid envelope ${capture}`, capture, schema: {}, readError: true })),
	{ name: "legacy null under null schema", capture: "null", schema: { type: "null" }, readError: true },
];

for (const row of cases) {
	it(`reads capture: ${row.name}`, () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "structured-reader-"));
		try {
			const schemaPath = path.join(dir, "schema.json");
			const outputPath = path.join(dir, "capture.json");
			fs.writeFileSync(schemaPath, JSON.stringify(row.schema));
			if (row.capture !== undefined) fs.writeFileSync(outputPath, row.capture);
			const result = structuredOutput.readStructuredOutput({ schema: row.schema, schemaPath, outputPath });
			if (row.readError) {
				assert.match(result.error ?? "", /^Failed to read structured output:/);
				assert.equal(Object.hasOwn(result, "value"), false);
			} else if (row.error) {
				assert.deepEqual(result, { error: row.error });
			} else {
				assert.deepEqual(result, { value: row.value });
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
}

const diagnostics: { name: string; content: unknown; expected?: string }[] = [
	{ name: "execute rejection", content: prefix + "root: invalid", expected: "root: invalid" },
	{ name: "parameter rejection", content: `Validation failed for tool "structured_output":\n  - value: Required\n\nReceived arguments:\n${sentinel}`, expected: "- value: Required" },
	{ name: "parse rejection", content: `Invalid arguments for tool "structured_output": Unexpected token ${sentinel}`, expected: "Invalid structured_output arguments" },
	{ name: "repeated prefix", content: prefix + prefix + " bad ", expected: "bad" },
	{ name: "empty diagnostic", content: prefix, expected: "Invalid structured_output arguments" },
	{ name: "only argument dump", content: prefix + `Received arguments: ${sentinel}`, expected: "Invalid structured_output arguments" },
	...["Aborted", "Output token limit reached", "ENOENT: capture", 'Validation failed for tool "bash": invalid', `dump: ${prefix}bad`].map((content) => ({ name: content, content })),
	{ name: "non-text", content: null },
];
for (const row of diagnostics) {
	it(`classifies diagnostic: ${row.name}`, () => {
		assert.equal(structuredOutput.getStructuredOutputValidationDiagnostic(row.content), row.expected);
	});
}
