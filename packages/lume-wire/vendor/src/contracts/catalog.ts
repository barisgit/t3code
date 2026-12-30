import {
	fromJsonSchema,
	type Json,
	type JsonSchema,
	type Schema,
	type SchemaIssue,
} from "@repo/data";
import { requestKeys } from "./keys";
import type { OperationName, RequestId, WireOperations } from "./operations";
import { wireSchema } from "./schema.generated";

export { wireSchema } from "./schema.generated";

type Contract<N extends OperationName> = {
	readonly answer: WireOperations[N]["answer"];
	readonly request: JsonSchema;
	readonly response: JsonSchema;
	readonly minimumArguments: number;
};
type Catalog = { readonly [N in OperationName]: Contract<N> };
type Generated = {
	readonly definitions: Readonly<Record<string, JsonSchema>> & {
		readonly WireOperations: {
			readonly properties: {
				readonly [N in OperationName]: {
					readonly properties: {
						readonly answer: { readonly const: WireOperations[N]["answer"] };
						readonly request: JsonSchema;
						readonly response: JsonSchema;
					};
				};
			};
		};
	};
};

// The generator and drift check own this cast. No runtime schema or metadata is hand-restated.
const generated = wireSchema as Generated;

/** Self-contained schema data for every operation: all references are local to each schema. */
export const wireContracts = Object.freeze(
	Object.fromEntries(
		Object.entries(generated.definitions.WireOperations.properties).map(([name, definition]) => {
			const { answer, request, response } = definition.properties;
			const args = (request.properties as Record<string, JsonSchema>).args;
			return [
				name,
				{
					answer: answer.const,
					request: standalone(request),
					response: standalone(response),
					minimumArguments: typeof args?.minItems === "number" ? args.minItems : 0,
				},
			];
		}),
	),
) as Catalog;

const validators = new Map<OperationName, Schema<unknown>>();
const keyChecks = new Map<OperationName, ReturnType<typeof requestKeys>>();

/** Why the actual request fails its named contract, without transforming its bytes or data. */
export function invalidRequest(request: {
	readonly id: RequestId;
	readonly op: string;
	readonly method?: string;
}): SchemaIssue | undefined {
	const name =
		request.op === "session" || request.op === "submission"
			? `${request.op}.${request.method}`
			: request.op;
	if (!Object.hasOwn(wireContracts, name)) return { message: `No operation ${name}.` };
	const operation = name as OperationName;
	let keys = keyChecks.get(operation);
	if (keys === undefined) {
		keys = requestKeys(wireContracts[operation].request);
		keyChecks.set(operation, keys);
	}
	const unknown = keys(request);
	if (unknown !== undefined) return safeIntake(operation, unknown) ?? unknown;
	let validator = validators.get(operation);
	if (validator === undefined) {
		const schema = wireContracts[operation].request;
		// Plain JSON is already checked iteratively by fromJsonSchema. Rechecking its Json
		// definition is redundant, expensive and imposes the interpreter's recursion depth.
		validator = fromJsonSchema(
			{
				...schema,
				definitions: {
					...(schema.definitions as Record<string, JsonSchema>),
					Json: {},
				},
			},
			{ firstError: true },
		);
		validators.set(operation, validator);
	}
	const result = validator["~standard"].validate(request);
	if (result instanceof Promise) throw new TypeError("Wire data validation must be synchronous.");
	// The leaf issue includes its path; cap it because property names come from the peer.
	const issue = result.issues?.[0];
	if (issue === undefined) return undefined;
	return (
		safeIntake(operation, issue) ?? {
			...issue,
			message: `Invalid ${operation}: ${issue.message.slice(0, 256)}`,
		}
	);
}

const settingsOps = new Set([
	"settings.view",
	"settings.set",
	"settings.reset",
	"settings.repair",
	"clientSettings.write",
	"models.favorite",
]);

/** Secret-bearing intake never exposes caller-supplied data. */
export function safeIntake(op: string, issue: SchemaIssue): SchemaIssue | undefined {
	if (op === "accounts.answer") return { message: "Invalid account answer request." };
	if (op === "extension.signInAnswer") return { message: "Invalid sign-in answer request." };
	if (op === "sessions.environment") return { message: "Invalid environment request." };
	if (!settingsOps.has(op)) return undefined;
	const reason = issue.detail?.reason ?? "invalid";
	const fields = (issue.detail?.path ?? "#").split("/");
	// A key from the payload is never a trustworthy segment, even if it is all digits.
	if (reason === "unknown-field") fields.pop();
	const field = fields[3] ?? "";
	let path = "#";
	if (fields[1] === "args") {
		path = fields[2] === "0" ? "#/args/0" : "#/args";
		if (fields[2] === "0" && /^(owner|session|path|value|name|changes|ref|on)$/u.test(field))
			path = `#/args/0/${field}`;
	}

	return {
		message: "Invalid settings request.",
		detail: { reason, path },
	};
}

/** Compile only reachable definitions, never unrelated event/result schemas for a request. */
function standalone(body: JsonSchema): JsonSchema {
	const definitions: Record<string, JsonSchema> = {};
	const pending: Json[] = [body];
	while (pending.length > 0) {
		const node = pending.pop();
		if (typeof node !== "object" || node === null) continue;
		if (!Array.isArray(node)) {
			const ref = (node as JsonSchema).$ref;
			if (typeof ref === "string" && ref.startsWith("#/definitions/")) {
				const name = decodeURIComponent(ref.slice("#/definitions/".length));
				if (!Object.hasOwn(definitions, name)) {
					const definition = generated.definitions[name];
					if (definition === undefined) throw new TypeError(`Missing schema definition ${name}.`);
					definitions[name] = definition;
					pending.push(definition);
				}
			}
		}
		pending.push(...Object.values(node));
	}
	return { $schema: "https://json-schema.org/draft/2020-12/schema", ...body, definitions };
}
