import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2019 from "ajv/dist/2019.js";
import Ajv2020 from "ajv/dist/2020.js";
import AjvDraft04 from "ajv-draft-04";
import addFormats from "ajv-formats";
import type { JsonSchemaObject } from "../../shared/types.ts";

export const STRUCTURED_OUTPUT_SCHEMA_ENV = "PI_SUBAGENT_STRUCTURED_OUTPUT_SCHEMA";
export const STRUCTURED_OUTPUT_CAPTURE_ENV = "PI_SUBAGENT_STRUCTURED_OUTPUT_CAPTURE";
// Registered by subagent-prompt-runtime.ts whenever the capture env is set; child
// `--tools` allowlists must keep this name or the tool is filtered out of the toolbelt.
export const STRUCTURED_OUTPUT_TOOL_NAME = "structured_output";

export interface StructuredOutputRuntime {
	schema: JsonSchemaObject;
	schemaPath: string;
	outputPath: string;
}

const modernKeywords = new Set(["prefixItems", "unevaluatedProperties", "unevaluatedItems", "dependentRequired", "dependentSchemas"]);
const schemaMaps = new Set(["$defs", "definitions", "properties", "patternProperties", "dependencies"]);
const subschemas = new Set([
	"items", "additionalItems", "contains", "additionalProperties", "propertyNames",
	"allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema",
]);

// Only descend into schemas: property names and literal values can also look like keywords.
function hasModernKeyword(schema: unknown): boolean {
	if (!schema || typeof schema !== "object") return false;
	if (Array.isArray(schema)) return schema.some(hasModernKeyword);
	return Object.entries(schema).some(([key, value]) => {
		if (modernKeywords.has(key)) return true;
		if (schemaMaps.has(key) && value && typeof value === "object") return Object.values(value).some(hasModernKeyword);
		return subschemas.has(key) && hasModernKeyword(value);
	});
}

function schemaDialect(schema: JsonSchemaObject) {
	if (schema.$schema === undefined) return hasModernKeyword(schema) ? Ajv2020 : Ajv;
	switch (String(schema.$schema).replace(/#$/, "")) {
		case "https://json-schema.org/draft/2020-12/schema": return Ajv2020;
		case "https://json-schema.org/draft/2019-09/schema": return Ajv2019;
		case "http://json-schema.org/draft-04/schema": return AjvDraft04;
		default: return Ajv;
	}
}

export function assertJsonSchemaObject(schema: unknown, label = "outputSchema"): asserts schema is JsonSchemaObject {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		throw new Error(`${label} must be a JSON Schema object.`);
	}
}

export function createStructuredOutputRuntime(schema: JsonSchemaObject, baseDir?: string): StructuredOutputRuntime {
	assertJsonSchemaObject(schema);
	const rootDir = baseDir ?? os.tmpdir();
	fs.mkdirSync(rootDir, { recursive: true });
	const dir = fs.mkdtempSync(path.join(rootDir, "pi-subagent-structured-"));
	const schemaPath = path.join(dir, "schema.json");
	const outputPath = path.join(dir, "output.json");
	fs.writeFileSync(schemaPath, JSON.stringify(schema), { mode: 0o600 });
	return { schema, schemaPath, outputPath };
}

export function validateStructuredOutputValue(schema: JsonSchemaObject, value: unknown): { status: "valid" } | { status: "invalid"; message: string } {
	let validator: ValidateFunction;
	try {
		if (schema.$async) throw new Error("asynchronous schemas are not supported");
		const Dialect = schemaDialect(schema);
		const ajv = new Dialect({ allErrors: true, strict: false, logger: false });
		addFormats(ajv);
		validator = ajv.compile(schema);
	} catch (error) {
		return { status: "invalid", message: `invalid outputSchema: ${error instanceof Error ? error.message : String(error)}` };
	}
	if (validator(value)) return { status: "valid" };
	const errors = (validator.errors ?? [])
		.slice(0, 8)
		.map((error) => {
			const pathText = error.instancePath ? error.instancePath.replace(/^\//, "").replace(/\//g, ".") : "root";
			return `${pathText}: ${error.message}`;
		});
	return { status: "invalid", message: errors.join("; ") || "schema validation failed" };
}

const VALIDATION_PREFIX = "Structured output validation failed:";
const PARAMETER_VALIDATION_PREFIX = 'Validation failed for tool "structured_output":';
const PARSE_VALIDATION_PREFIX = 'Invalid arguments for tool "structured_output":';
const INVALID_ARGUMENTS = "Invalid structured_output arguments";

function normalizeValidationDiagnostic(content: string): string {
	let diagnostic = content.split("Received arguments:", 1)[0].trim();
	for (;;) {
		if (diagnostic.startsWith(PARSE_VALIDATION_PREFIX)) return INVALID_ARGUMENTS;
		const prefix = [VALIDATION_PREFIX, PARAMETER_VALIDATION_PREFIX].find((prefix) => diagnostic.startsWith(prefix));
		if (!prefix) break;
		diagnostic = diagnostic.slice(prefix.length).trim();
	}
	return diagnostic || INVALID_ARGUMENTS;
}

export function getStructuredOutputValidationDiagnostic(content: unknown): string | undefined {
	if (typeof content !== "string") return undefined;
	if (![VALIDATION_PREFIX, PARAMETER_VALIDATION_PREFIX, PARSE_VALIDATION_PREFIX].some((prefix) => content.startsWith(prefix))) return undefined;
	return normalizeValidationDiagnostic(content);
}

export function readStructuredOutput(runtime: StructuredOutputRuntime): { value?: unknown; error?: string } {
	if (!fs.existsSync(runtime.outputPath)) {
		return { error: "Missing structured_output call; this step has outputSchema and must finish by calling structured_output." };
	}
	let value: unknown;
	try {
		const envelope: unknown = JSON.parse(fs.readFileSync(runtime.outputPath, "utf-8"));
		if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
			throw new Error("Expected a capture envelope object.");
		}
		const capture = envelope as Record<string, unknown>;
		if (capture.status === "error") {
			if (typeof capture.message !== "string" || !capture.message.trim()) {
				throw new Error("Error capture requires a nonempty message.");
			}
			return { error: `${VALIDATION_PREFIX} ${normalizeValidationDiagnostic(capture.message)}` };
		}
		if (capture.status !== "success") throw new Error("Unknown capture status.");
		if (!Object.hasOwn(capture, "value")) throw new Error("Success capture requires a value.");
		value = capture.value;
	} catch (error) {
		return { error: `Failed to read structured output: ${error instanceof Error ? error.message : String(error)}` };
	}
	const validation = validateStructuredOutputValue(runtime.schema, value);
	if (validation.status === "invalid") return { error: `Structured output validation failed: ${validation.message}` };
	return { value };
}

export function cleanupStructuredOutputRuntime(runtime: StructuredOutputRuntime | undefined): void {
	if (!runtime) return;
	try {
		fs.rmSync(path.dirname(runtime.schemaPath), { recursive: true, force: true });
	} catch {
		// Best-effort temp cleanup.
	}
}
