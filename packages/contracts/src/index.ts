import * as v from "valibot";

/** Explicit permissions offered by console key and member pickers. API tests enforce domain parity. */
export const AUTHORIZATION_SCOPE_CATALOG = [
  ["agent:read", "Read agents and immutable versions."],
  ["agent:write", "Create agents and publish versions."],
  ["skill:read", "Read Skills, versions, and package contents."],
  ["skill:write", "Create Skill drafts and publish versions."],
  [
    "skill:bind",
    "Bind exact Skill versions to agent versions. Also requires agent:write.",
  ],
  ["skill:revoke", "Deprecate or revoke Skill versions."],
  ["delegation:read", "Read delegations and their messages."],
  [
    "delegation:message",
    "Send messages to delegations. Also requires run:create.",
  ],
  [
    "delegation:cancel",
    "Request delegation cancellation. Also requires run:cancel.",
  ],
  [
    "completion:create",
    "Call project model presets and list available models.",
  ],
  ["session:read", "Read sessions, public transcripts and stored completions."],
  ["session:write", "Create sessions."],
  ["run:create", "Start initial and follow-up runs."],
  ["run:read", "Read runs and connect to project events."],
  ["run:cancel", "Request run cancellation."],
  ["tool_call:claim", "Claim and renew caller-owned tool work."],
  ["tool_call:submit", "Submit caller-owned tool results."],
  ["approval:resolve", "Approve or deny pending approvals."],
  ["mcp:read", "Read MCP server and toolset metadata."],
  ["mcp:write", "Create MCP servers and toolsets."],
  ["mcp:discover", "Connect to a server and snapshot its tools."],
  ["mcp:bind", "Bind exact MCP resources to agent versions."],
  ["mcp:execute", "Execute an agent's bound remote MCP tools."],
  ["credential:read_metadata", "Read redacted credential metadata."],
  ["credential:write", "Store new write-only MCP credentials."],
  ["credential:rotate", "Rotate encrypted MCP credentials."],
  ["credential:revoke", "Revoke MCP credentials."],
  ["audit:read", "Read and export the project audit log."],
  ["project:admin", "Manage members, providers, presets, and API keys."],
] as const;

const IdSchema = v.pipe(v.string(), v.uuid());
const TimestampSchema = v.pipe(v.string(), v.isoTimestamp());
const JsonObjectSchema = v.record(v.string(), v.unknown());

export const MembershipRoleSchema = v.picklist([
  "owner",
  "admin",
  "member",
  "viewer",
]);

export const PublicPrincipalSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  kind: v.picklist(["human", "api_key", "service"]),
  subject: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  displayName: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  scopes: v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(120))),
  organizationRole: v.optional(v.nullable(MembershipRoleSchema)),
  projectRole: v.optional(v.nullable(MembershipRoleSchema)),
});

export const AuthLogoutResultSchema = v.object({
  redirectUrl: v.optional(v.pipe(v.string(), v.url())),
});

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOnlyKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

export const TOOL_SCHEMA_LIMITS = Object.freeze({
  maximumBytes: 65_536,
  maximumDepth: 12,
  maximumNodes: 512,
  maximumProperties: 256,
  maximumDescriptionLength: 2_000,
  maximumTitleLength: 200,
  maximumExamples: 8,
} as const);

export const TOOL_RETRY_POLICY = Object.freeze({
  maximumRetries: 2,
  maximumAttempts: 3,
} as const);

export const RETRYABLE_TOOL_FAILURE_CODES = Object.freeze([
  "tool_expired",
  "tool_failed",
  "platform_tool_failed",
  "invalid_tool_arguments",
  "invalid_tool_result",
] as const);

const TOOL_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "null",
  "array",
  "object",
]);
const TOOL_SCHEMA_FORMATS = new Set([
  "date",
  "date-time",
  "email",
  "time",
  "uri",
  "uuid",
]);
const PROHIBITED_PROPERTY_NAMES = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const ANNOTATION_KEYS = ["title", "description", "examples"] as const;
const ENUM_KEYS = ["enum", "const"] as const;

export interface ToolSchemaIssue {
  readonly path: string;
  readonly message: string;
}

export interface ToolSchemaValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ToolSchemaIssue[];
}

function toolSchemaType(value: Record<string, unknown>): string | undefined {
  if (typeof value.type === "string") return value.type;
  if (
    Array.isArray(value.type) &&
    value.type.length === 2 &&
    value.type.includes("null")
  ) {
    const nonNull = value.type.find((entry) => entry !== "null");
    return typeof nonNull === "string" ? nonNull : undefined;
  }
  return undefined;
}

function isJsonPrimitive(
  value: unknown,
): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > TOOL_SCHEMA_LIMITS.maximumDepth) return false;
  if (isJsonPrimitive(value)) return true;
  if (Array.isArray(value))
    return value.every((entry) => isJsonValue(entry, depth + 1));
  return (
    isPlainRecord(value) &&
    Object.entries(value).every(
      ([key, nested]) =>
        !PROHIBITED_PROPERTY_NAMES.has(key) && isJsonValue(nested, depth + 1),
    )
  );
}

function primitiveMatchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export function validateToolJsonSchema(
  input: unknown,
  options: { readonly requireObjectRoot?: boolean } = {},
): ToolSchemaValidationResult {
  const issues: ToolSchemaIssue[] = [];
  let nodes = 0;
  let properties = 0;
  const issue = (path: string, message: string): void => {
    if (issues.length < 32) issues.push({ path, message });
  };

  let bytes = Number.POSITIVE_INFINITY;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(input)).byteLength;
  } catch {
    // The structural validation below reports the actionable error.
  }
  if (bytes > TOOL_SCHEMA_LIMITS.maximumBytes)
    issue("$", `schema exceeds ${TOOL_SCHEMA_LIMITS.maximumBytes} UTF-8 bytes`);

  const visit = (schema: unknown, path: string, depth: number): void => {
    nodes += 1;
    if (nodes > TOOL_SCHEMA_LIMITS.maximumNodes) {
      issue("$", `schema exceeds ${TOOL_SCHEMA_LIMITS.maximumNodes} nodes`);
      return;
    }
    if (depth > TOOL_SCHEMA_LIMITS.maximumDepth) {
      issue(path, `schema exceeds depth ${TOOL_SCHEMA_LIMITS.maximumDepth}`);
      return;
    }
    if (!isPlainRecord(schema)) {
      issue(path, "schema must be a JSON object");
      return;
    }

    const typeValue = schema.type;
    const nullable = Array.isArray(typeValue);
    const type = toolSchemaType(schema);
    if (nullable) {
      if (
        typeValue.length !== 2 ||
        new Set(typeValue).size !== 2 ||
        !typeValue.includes("null") ||
        !type ||
        type === "null" ||
        !TOOL_SCHEMA_TYPES.has(type)
      )
        issue(
          `${path}.type`,
          'nullable type must contain exactly one supported type and "null"',
        );
    } else if (
      schema.type !== undefined &&
      (typeof schema.type !== "string" || !TOOL_SCHEMA_TYPES.has(schema.type))
    ) {
      issue(`${path}.type`, "type is not supported");
    }
    if (!type && schema.enum === undefined && schema.const === undefined)
      issue(path, "schema requires type, enum, or const");

    if (
      schema.title !== undefined &&
      (typeof schema.title !== "string" ||
        schema.title.length === 0 ||
        schema.title.length > TOOL_SCHEMA_LIMITS.maximumTitleLength)
    )
      issue(
        `${path}.title`,
        `title must contain 1-${TOOL_SCHEMA_LIMITS.maximumTitleLength} characters`,
      );
    if (
      schema.description !== undefined &&
      (typeof schema.description !== "string" ||
        schema.description.length === 0 ||
        schema.description.length > TOOL_SCHEMA_LIMITS.maximumDescriptionLength)
    )
      issue(
        `${path}.description`,
        `description must contain 1-${TOOL_SCHEMA_LIMITS.maximumDescriptionLength} characters`,
      );
    if (
      schema.examples !== undefined &&
      (!Array.isArray(schema.examples) ||
        schema.examples.length > TOOL_SCHEMA_LIMITS.maximumExamples ||
        !schema.examples.every((example) => isJsonValue(example)))
    )
      issue(
        `${path}.examples`,
        `examples must be an array of at most ${TOOL_SCHEMA_LIMITS.maximumExamples} JSON values`,
      );

    if (schema.enum !== undefined) {
      if (
        !Array.isArray(schema.enum) ||
        schema.enum.length === 0 ||
        schema.enum.length > 100 ||
        !schema.enum.every(isJsonPrimitive)
      ) {
        issue(
          `${path}.enum`,
          "enum must contain 1-100 finite primitive JSON values",
        );
      } else {
        if (
          new Set(schema.enum.map((entry) => JSON.stringify(entry))).size !==
          schema.enum.length
        )
          issue(`${path}.enum`, "enum values must be unique");
        if (
          type &&
          schema.enum.some(
            (entry) =>
              !(nullable && entry === null) &&
              !primitiveMatchesType(entry, type),
          )
        )
          issue(`${path}.enum`, "enum values must match the declared type");
      }
    }
    if (schema.const !== undefined) {
      if (!isJsonPrimitive(schema.const))
        issue(`${path}.const`, "const must be a finite primitive JSON value");
      else if (
        type &&
        !(nullable && schema.const === null) &&
        !primitiveMatchesType(schema.const, type)
      )
        issue(`${path}.const`, "const must match the declared type");
    }
    if (schema.enum !== undefined && schema.const !== undefined)
      issue(path, "enum and const cannot be combined");

    const common = ["type", ...ANNOTATION_KEYS, ...ENUM_KEYS];
    if (
      (schema.enum !== undefined || schema.const !== undefined) &&
      Object.keys(schema).some((key) => !common.includes(key))
    )
      issue(path, "enum and const cannot be combined with other constraints");
    let allowed = common;
    switch (type) {
      case "string": {
        allowed = [...common, "minLength", "maxLength", "format"];
        if (
          schema.minLength !== undefined &&
          !isNonNegativeInteger(schema.minLength)
        )
          issue(
            `${path}.minLength`,
            "minLength must be a non-negative integer",
          );
        if (
          schema.maxLength !== undefined &&
          !isNonNegativeInteger(schema.maxLength)
        )
          issue(
            `${path}.maxLength`,
            "maxLength must be a non-negative integer",
          );
        if (
          typeof schema.minLength === "number" &&
          typeof schema.maxLength === "number" &&
          schema.minLength > schema.maxLength
        )
          issue(path, "minLength cannot exceed maxLength");
        if (
          schema.format !== undefined &&
          (typeof schema.format !== "string" ||
            !TOOL_SCHEMA_FORMATS.has(schema.format))
        )
          issue(`${path}.format`, "format is not supported");
        break;
      }
      case "number":
      case "integer": {
        allowed = [
          ...common,
          "minimum",
          "maximum",
          "exclusiveMinimum",
          "exclusiveMaximum",
          "multipleOf",
        ];
        for (const key of [
          "minimum",
          "maximum",
          "exclusiveMinimum",
          "exclusiveMaximum",
          "multipleOf",
        ] as const) {
          if (
            schema[key] !== undefined &&
            (typeof schema[key] !== "number" || !Number.isFinite(schema[key]))
          )
            issue(`${path}.${key}`, `${key} must be a finite number`);
        }
        if (typeof schema.multipleOf === "number" && schema.multipleOf <= 0)
          issue(`${path}.multipleOf`, "multipleOf must be greater than zero");
        if (
          schema.minimum !== undefined &&
          schema.exclusiveMinimum !== undefined
        )
          issue(path, "minimum and exclusiveMinimum cannot be combined");
        if (
          schema.maximum !== undefined &&
          schema.exclusiveMaximum !== undefined
        )
          issue(path, "maximum and exclusiveMaximum cannot be combined");
        const lower =
          typeof schema.minimum === "number"
            ? schema.minimum
            : schema.exclusiveMinimum;
        const upper =
          typeof schema.maximum === "number"
            ? schema.maximum
            : schema.exclusiveMaximum;
        if (
          typeof lower === "number" &&
          typeof upper === "number" &&
          lower > upper
        )
          issue(path, "numeric lower bound cannot exceed upper bound");
        break;
      }
      case "array":
        allowed = [...common, "items", "minItems", "maxItems"];
        if (schema.items === undefined)
          issue(`${path}.items`, "array schemas require items");
        else visit(schema.items, `${path}.items`, depth + 1);
        if (
          schema.minItems !== undefined &&
          !isNonNegativeInteger(schema.minItems)
        )
          issue(`${path}.minItems`, "minItems must be a non-negative integer");
        if (
          schema.maxItems !== undefined &&
          !isNonNegativeInteger(schema.maxItems)
        )
          issue(`${path}.maxItems`, "maxItems must be a non-negative integer");
        if (
          typeof schema.minItems === "number" &&
          typeof schema.maxItems === "number" &&
          schema.minItems > schema.maxItems
        )
          issue(path, "minItems cannot exceed maxItems");
        break;
      case "object": {
        allowed = [...common, "properties", "required", "additionalProperties"];
        const entries = schema.properties ?? {};
        if (!isPlainRecord(entries))
          issue(`${path}.properties`, "properties must be an object");
        else {
          properties += Object.keys(entries).length;
          if (properties > TOOL_SCHEMA_LIMITS.maximumProperties)
            issue(
              "$",
              `schema exceeds ${TOOL_SCHEMA_LIMITS.maximumProperties} properties`,
            );
          for (const [key, nested] of Object.entries(entries)) {
            if (PROHIBITED_PROPERTY_NAMES.has(key))
              issue(`${path}.properties.${key}`, "property name is prohibited");
            else if (key.length === 0 || key.length > 200)
              issue(
                `${path}.properties.${key}`,
                "property name must contain 1-200 characters",
              );
            visit(nested, `${path}.properties.${key}`, depth + 1);
          }
        }
        const required = schema.required ?? [];
        if (
          !Array.isArray(required) ||
          required.some((key) => typeof key !== "string")
        )
          issue(
            `${path}.required`,
            "required must be an array of property names",
          );
        else {
          if (new Set(required).size !== required.length)
            issue(`${path}.required`, "required property names must be unique");
          if (
            isPlainRecord(entries) &&
            required.some((key) => !(key in entries))
          )
            issue(
              `${path}.required`,
              "required names must exist in properties",
            );
        }
        const additional = schema.additionalProperties ?? true;
        if (typeof additional !== "boolean" && !isPlainRecord(additional))
          issue(
            `${path}.additionalProperties`,
            "additionalProperties must be boolean or a supported schema",
          );
        else if (isPlainRecord(additional))
          visit(additional, `${path}.additionalProperties`, depth + 1);
        break;
      }
      default:
        break;
    }
    if (!hasOnlyKeys(schema, allowed)) {
      const unknown = Object.keys(schema).filter(
        (key) => !allowed.includes(key),
      );
      issue(
        path,
        `unsupported keyword${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`,
      );
    }
  };

  visit(input, "$", 0);
  if (
    options.requireObjectRoot &&
    (!isPlainRecord(input) || toolSchemaType(input) !== "object")
  )
    issue("$.type", "tool root schema must have type object");
  return { valid: issues.length === 0, issues };
}

export function isSupportedToolJsonSchema(value: unknown): boolean {
  return validateToolJsonSchema(value).valid;
}

function appendValuePath(path: string, key: string | number): string {
  if (typeof key === "number") return `${path}[${key}]`;
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function jsonPrimitiveEqual(left: unknown, right: unknown): boolean {
  return left === right || (left === 0 && right === 0);
}

function matchesStringFormat(value: string, format: unknown): boolean {
  switch (format) {
    case "date":
      return v.safeParse(v.pipe(v.string(), v.isoDate()), value).success;
    case "date-time":
      return v.safeParse(v.pipe(v.string(), v.isoTimestamp()), value).success;
    case "email":
      return v.safeParse(v.pipe(v.string(), v.email()), value).success;
    case "time":
      return v.safeParse(v.pipe(v.string(), v.isoTime()), value).success;
    case "uri":
      return v.safeParse(v.pipe(v.string(), v.url()), value).success;
    case "uuid":
      return v.safeParse(v.pipe(v.string(), v.uuid()), value).success;
    default:
      return true;
  }
}

function isMultipleOf(value: number, divisor: number): boolean {
  const quotient = value / divisor;
  const tolerance = Number.EPSILON * Math.max(1, Math.abs(quotient)) * 4;
  return Math.abs(quotient - Math.round(quotient)) <= tolerance;
}

/**
 * Validates one JSON value against OAO's published provider-neutral tool-schema
 * subset. This is deliberately validation-only: values are never coerced and
 * defaults are never applied.
 */
export function validateToolJsonValue(
  schemaInput: unknown,
  value: unknown,
): ToolSchemaValidationResult {
  const schemaValidation = validateToolJsonSchema(schemaInput);
  if (!schemaValidation.valid)
    return {
      valid: false,
      issues: [
        {
          path: "$",
          message: "published tool schema is invalid",
        },
      ],
    };

  const issues: ToolSchemaIssue[] = [];
  const issue = (path: string, message: string): void => {
    if (issues.length < 32) issues.push({ path, message });
  };
  if (!isJsonValue(value)) {
    issue("$", "value must be finite JSON without prohibited object keys");
    return { valid: false, issues };
  }

  const visit = (
    schema: Record<string, unknown>,
    nested: unknown,
    path: string,
  ): void => {
    const type = toolSchemaType(schema);
    const nullable = Array.isArray(schema.type) && schema.type.includes("null");

    if (
      Array.isArray(schema.enum) &&
      !schema.enum.some((entry) => jsonPrimitiveEqual(entry, nested))
    ) {
      issue(
        path,
        `value must be one of: ${schema.enum.map(String).join(", ")}`,
      );
      return;
    }
    if (
      schema.const !== undefined &&
      !jsonPrimitiveEqual(schema.const, nested)
    ) {
      issue(path, `value must equal ${JSON.stringify(schema.const)}`);
      return;
    }
    if (nested === null && nullable) return;
    if (!type) return;

    if (type === "string") {
      if (typeof nested !== "string") {
        issue(path, "value must be a string");
        return;
      }
      if (
        typeof schema.minLength === "number" &&
        nested.length < schema.minLength
      )
        issue(
          path,
          `string must contain at least ${schema.minLength} characters`,
        );
      if (
        typeof schema.maxLength === "number" &&
        nested.length > schema.maxLength
      )
        issue(
          path,
          `string must contain at most ${schema.maxLength} characters`,
        );
      if (!matchesStringFormat(nested, schema.format))
        issue(path, `string must match format ${String(schema.format)}`);
      return;
    }

    if (type === "number" || type === "integer") {
      if (
        typeof nested !== "number" ||
        !Number.isFinite(nested) ||
        (type === "integer" && !Number.isSafeInteger(nested))
      ) {
        issue(path, `value must be a finite ${type}`);
        return;
      }
      if (typeof schema.minimum === "number" && nested < schema.minimum)
        issue(path, `number must be at least ${schema.minimum}`);
      if (typeof schema.maximum === "number" && nested > schema.maximum)
        issue(path, `number must be at most ${schema.maximum}`);
      if (
        typeof schema.exclusiveMinimum === "number" &&
        nested <= schema.exclusiveMinimum
      )
        issue(path, `number must be greater than ${schema.exclusiveMinimum}`);
      if (
        typeof schema.exclusiveMaximum === "number" &&
        nested >= schema.exclusiveMaximum
      )
        issue(path, `number must be less than ${schema.exclusiveMaximum}`);
      if (
        typeof schema.multipleOf === "number" &&
        !isMultipleOf(nested, schema.multipleOf)
      )
        issue(path, `number must be a multiple of ${schema.multipleOf}`);
      return;
    }

    if (type === "boolean") {
      if (typeof nested !== "boolean") issue(path, "value must be a boolean");
      return;
    }
    if (type === "null") {
      if (nested !== null) issue(path, "value must be null");
      return;
    }
    if (type === "array") {
      if (!Array.isArray(nested)) {
        issue(path, "value must be an array");
        return;
      }
      if (
        typeof schema.minItems === "number" &&
        nested.length < schema.minItems
      )
        issue(path, `array must contain at least ${schema.minItems} items`);
      if (
        typeof schema.maxItems === "number" &&
        nested.length > schema.maxItems
      )
        issue(path, `array must contain at most ${schema.maxItems} items`);
      if (isPlainRecord(schema.items))
        nested.forEach((entry, index) =>
          visit(
            schema.items as Record<string, unknown>,
            entry,
            appendValuePath(path, index),
          ),
        );
      return;
    }

    if (!isPlainRecord(nested)) {
      issue(path, "value must be an object");
      return;
    }
    const properties = isPlainRecord(schema.properties)
      ? schema.properties
      : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
      if (typeof key === "string" && !Object.hasOwn(nested, key))
        issue(appendValuePath(path, key), "required property is missing");
    }
    for (const [key, propertyValue] of Object.entries(nested)) {
      const propertySchema = properties[key];
      if (isPlainRecord(propertySchema)) {
        visit(propertySchema, propertyValue, appendValuePath(path, key));
        continue;
      }
      const additional = schema.additionalProperties ?? true;
      if (additional === false)
        issue(appendValuePath(path, key), "additional property is not allowed");
      else if (isPlainRecord(additional))
        visit(additional, propertyValue, appendValuePath(path, key));
    }
  };

  visit(schemaInput as Record<string, unknown>, value, "$");
  return { valid: issues.length === 0, issues };
}

function canonicalizeToolSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  for (const key of Object.keys(schema).sort()) {
    const value = schema[key];
    if (key === "required" && Array.isArray(value)) {
      canonical[key] = [...value].sort();
    } else if (key === "properties" && isPlainRecord(value)) {
      canonical[key] = Object.fromEntries(
        Object.entries(value)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([name, nested]) => [
            name,
            canonicalizeToolSchema(nested as Record<string, unknown>),
          ]),
      );
    } else if (key === "items" && isPlainRecord(value)) {
      canonical[key] = canonicalizeToolSchema(value);
    } else if (key === "additionalProperties" && isPlainRecord(value)) {
      canonical[key] = canonicalizeToolSchema(value);
    } else {
      canonical[key] = value;
    }
  }
  return canonical;
}

const PublishedPropertySchema = v.pipe(
  JsonObjectSchema,
  v.check(
    (value: Record<string, unknown>) => isSupportedToolJsonSchema(value),
    "Tool JSON schema uses unsupported or ignored keywords",
  ),
);

const PublishedObjectSchema = v.pipe(
  v.strictObject({
    type: v.literal("object"),
    title: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    description: v.optional(
      v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
    ),
    examples: v.optional(v.pipe(v.array(v.unknown()), v.maxLength(8))),
    properties: v.optional(v.record(v.string(), PublishedPropertySchema), {}),
    required: v.optional(v.array(v.string()), []),
    additionalProperties: v.optional(
      v.union([v.boolean(), PublishedPropertySchema]),
      true,
    ),
  }),
  v.check(
    (value) => validateToolJsonSchema(value, { requireObjectRoot: true }).valid,
    "Tool JSON schema must be a supported object schema",
  ),
  v.transform((value) => canonicalizeToolSchema(value) as typeof value),
);

export const OrganizationSchema = v.object({
  id: IdSchema,
  slug: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  createdAt: TimestampSchema,
});

export const ProjectSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  slug: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  createdAt: TimestampSchema,
});

const ProjectSlugSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(80),
  v.regex(
    /^[a-z0-9][a-z0-9-]*$/u,
    "slug must use lowercase letters, digits, and hyphens, starting with a letter or digit",
  ),
);

export const CreateProjectInputSchema = v.strictObject({
  slug: ProjectSlugSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
});

export const ProjectMemberRoleSchema = v.picklist([
  "owner",
  "admin",
  "member",
  "viewer",
]);

export const ProjectMemberSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  principalId: IdSchema,
  kind: v.picklist(["human", "api_key", "service"]),
  subject: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  displayName: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  email: v.optional(v.pipe(v.string(), v.email(), v.maxLength(320))),
  scopes: v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(120))),
  role: ProjectMemberRoleSchema,
  organizationRole: v.optional(v.nullable(MembershipRoleSchema)),
  createdAt: TimestampSchema,
});

export const CreateExplicitProjectMemberInputSchema = v.strictObject({
  subject: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
  role: ProjectMemberRoleSchema,
  scopes: v.pipe(v.array(v.string()), v.minLength(1)),
});

export const CreateIapProjectMemberInputSchema = v.strictObject({
  email: v.pipe(v.string(), v.email(), v.maxLength(320)),
});

export const CreateProjectMemberInputSchema = v.union([
  CreateExplicitProjectMemberInputSchema,
  CreateIapProjectMemberInputSchema,
]);

/** In IAP mode, role updates organization membership and effective
 * scopes across existing project memberships. Only owners may grant or change Owner access. */
export const UpdateProjectMemberInputSchema = v.strictObject({
  role: ProjectMemberRoleSchema,
});

export const AgentDefinitionSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  description: v.optional(v.pipe(v.string(), v.maxLength(2_000))),
  latestVersionId: v.nullable(IdSchema),
  createdAt: TimestampSchema,
});

export const AgentVersionSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  agentDefinitionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  config: JsonObjectSchema,
  contentHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
});

export const SkillLifecycleStatusSchema = v.picklist([
  "active",
  "deprecated",
  "revoked",
]);

export const SkillSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  latestVersionId: v.nullable(IdSchema),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
  /** Set while the Skill is disabled; null (or absent) when it is enabled. */
  disabledAt: v.optional(v.nullable(TimestampSchema), null),
});

export const SkillVersionFileManifestSchema = v.object({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(240)),
  contentType: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
});

export const SkillDraftEntrySchema = v.object({
  path: v.pipe(v.string(), v.minLength(1), v.maxLength(240)),
  kind: v.picklist(["directory", "file"]),
  contentType: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  sizeBytes: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))),
  sha256: v.nullable(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u))),
  dataBase64: v.optional(v.string()),
});

export const SkillDraftSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  skillId: v.nullable(IdSchema),
  sourceSkillVersionId: v.nullable(IdSchema),
  key: v.string(),
  displayName: v.string(),
  name: v.string(),
  description: v.string(),
  instructions: v.string(),
  revision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  status: v.picklist(["editing", "published", "discarded"]),
  publishedSkillVersionId: v.nullable(IdSchema),
  entries: v.array(SkillDraftEntrySchema),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const SkillVersionSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  skillId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(64),
    v.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
  ),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
  instructions: v.pipe(v.string(), v.minLength(1), v.maxLength(200_000)),
  license: v.nullable(v.pipe(v.string(), v.maxLength(500))),
  compatibility: v.nullable(v.pipe(v.string(), v.maxLength(500))),
  metadata: v.record(v.string(), v.string()),
  allowedTools: v.nullable(v.pipe(v.string(), v.maxLength(2_000))),
  contentHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  totalBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  status: SkillLifecycleStatusSchema,
  files: v.optional(v.array(SkillVersionFileManifestSchema), []),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
});

export const ManagedSkillBindingSnapshotSchema = v.strictObject({
  skillId: IdSchema,
  skillVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
  contentHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
});

export const ThreadSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  title: v.optional(v.pipe(v.string(), v.maxLength(500))),
  createdAt: TimestampSchema,
});

export const SessionStatusSchema = v.picklist([
  "active",
  "idle",
  "closed",
  "errored",
]);
export const SessionSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  threadId: IdSchema,
  agentVersionId: IdSchema,
  status: SessionStatusSchema,
  inputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  outputTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  cacheReadTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  cacheWriteTokens: v.pipe(v.number(), v.integer(), v.minValue(0)),
  createdAt: TimestampSchema,
  lastActivityAt: TimestampSchema,
});

/**
 * Optional parts of `GET /sessions/{id}`. Without `include` the response has
 * all of them; `include=none` returns only the session header.
 */
export const SESSION_DETAIL_SECTIONS = [
  "runs",
  "transcript",
  "timeline",
  "pendingWork",
  "delegations",
  "skills",
  "debug",
] as const;
export const SessionDetailSectionSchema = v.picklist(SESSION_DETAIL_SECTIONS);
export type SessionDetailSection = v.InferOutput<
  typeof SessionDetailSectionSchema
>;

/**
 * Parses an `include` query value: undefined for every section, an empty set
 * for `none`. Throws a TypeError for an empty list or an unknown section.
 */
export function parseSessionDetailInclude(
  value: string | undefined,
): ReadonlySet<SessionDetailSection> | undefined {
  if (value === undefined) return undefined;
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 1 && names[0] === "none") return new Set();
  if (names.length === 0)
    throw new TypeError("include must name sections or be none");
  const sections = new Set<SessionDetailSection>();
  for (const name of names) {
    const parsed = v.safeParse(SessionDetailSectionSchema, name);
    if (!parsed.success)
      throw new TypeError(
        `include must be none or a comma-separated list of ${SESSION_DETAIL_SECTIONS.join(", ")}`,
      );
    sections.add(parsed.output);
  }
  return sections;
}

export const RunStateSchema = v.picklist([
  "queued",
  "running",
  "waiting_for_tool",
  "waiting_for_approval",
  "retry_scheduled",
  "completed",
  "failed",
  "cancelled",
  "timed_out",
]);

/** The longest prompt suggestion OAO stores, in characters. */
export const RUN_SUGGESTION_MAX_CHARACTERS = 500;

/** The message a run's agent predicts the user will send next. */
export const RunSuggestionTextSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(RUN_SUGGESTION_MAX_CHARACTERS),
);

export const RunSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  threadId: IdSchema,
  sessionId: IdSchema,
  agentVersionId: IdSchema,
  createdByPrincipalId: IdSchema,
  state: RunStateSchema,
  cancellationRequestedAt: v.nullable(TimestampSchema),
  admittedAt: v.nullable(TimestampSchema),
  /**
   * The predicted next user message, for agent versions with
   * `promptSuggestions`. Null when the run has none and once the session has
   * a newer run. Absent only from responses stored before OAO had the field,
   * which an idempotent retry can replay.
   */
  suggestion: v.optional(v.nullable(RunSuggestionTextSchema)),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const MessageRoleSchema = v.picklist([
  "system",
  "user",
  "assistant",
  "tool",
]);

/**
 * Binary document formats that are extracted to bounded Markdown when a run is
 * admitted. Text and native image inputs are accepted separately by media type.
 */
export const RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION = Object.freeze({
  pdf: "application/pdf",
  rtf: "application/rtf",
  doc: "application/msword",
  dot: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  docm: "application/vnd.ms-word.document.macroenabled.12",
  dotx: "application/vnd.openxmlformats-officedocument.wordprocessingml.template",
  dotm: "application/vnd.ms-word.template.macroenabled.12",
  xls: "application/vnd.ms-excel",
  xlt: "application/vnd.ms-excel",
  xla: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroenabled.12",
  xlsb: "application/vnd.ms-excel.sheet.binary.macroenabled.12",
  xlam: "application/vnd.ms-excel.addin.macroenabled.12",
  xltx: "application/vnd.openxmlformats-officedocument.spreadsheetml.template",
  xltm: "application/vnd.ms-excel.template.macroenabled.12",
  ppt: "application/vnd.ms-powerpoint",
  pot: "application/vnd.ms-powerpoint",
  pps: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  pptm: "application/vnd.ms-powerpoint.presentation.macroenabled.12",
  ppsx: "application/vnd.openxmlformats-officedocument.presentationml.slideshow",
  ppsm: "application/vnd.ms-powerpoint.presentation.macroenabled.12",
  potx: "application/vnd.openxmlformats-officedocument.presentationml.template",
  potm: "application/vnd.ms-powerpoint.template.macroenabled.12",
  odt: "application/vnd.oasis.opendocument.text",
  ott: "application/vnd.oasis.opendocument.text-template",
  fodt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  ots: "application/vnd.oasis.opendocument.spreadsheet-template",
  fods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  otp: "application/vnd.oasis.opendocument.presentation-template",
  fodp: "application/vnd.oasis.opendocument.presentation",
  odg: "application/vnd.oasis.opendocument.graphics",
  otg: "application/vnd.oasis.opendocument.graphics-template",
  fodg: "application/vnd.oasis.opendocument.graphics",
  odf: "application/vnd.oasis.opendocument.formula",
  pages: "application/x-iwork-pages-sffpages",
  numbers: "application/x-iwork-numbers-sffnumbers",
  key: "application/x-iwork-keynote-sffkey",
  eml: "message/rfc822",
  msg: "application/vnd.ms-outlook",
} as const);

export const RUN_DOCUMENT_EXTENSIONS = Object.freeze(
  Object.keys(RUN_DOCUMENT_CONTENT_TYPE_BY_EXTENSION),
);

export const RunFileSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  runId: IdSchema,
  messageId: IdSchema,
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  contentType: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  createdAt: TimestampSchema,
});
export const SessionWorkspaceFileSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  path: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(1_024),
    v.check(
      (value) =>
        !value.startsWith("/") &&
        value
          .split("/")
          .every((segment) => segment && segment !== "." && segment !== ".."),
      "path must be a safe relative workspace path",
    ),
  ),
  sizeBytes: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(2 * 1024 * 1024 * 1024),
  ),
});
export const SessionWorkspaceFileListSchema = v.object({
  data: v.array(SessionWorkspaceFileSchema),
  generation: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))),
  backedUpAt: v.nullable(TimestampSchema),
  lastRunId: v.nullable(IdSchema),
});
export const RunSubmissionModeSchema = v.picklist([
  "reject",
  "queue",
  "steer",
  "interrupt",
]);
export const RunMessageModeSchema = v.picklist(["steer", "interrupt"]);
export const RunMessageOnSettledSchema = v.picklist(["reject", "create_run"]);
export const RunSteeringStateSchema = v.picklist([
  "queued",
  "dispatched",
  "applied",
  "promoted",
  "cancelled",
]);
export const RunSteeringWaitingOnSchema = v.picklist([
  "approval",
  "tool_call",
  "delegation",
]);
export const MessageDeliveryKindSchema = v.picklist(["initial", "steer"]);

export const RunSteeringMessageSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  runId: IdSchema,
  threadId: IdSchema,
  sessionId: IdSchema,
  messageId: IdSchema,
  createdByPrincipalId: IdSchema,
  mode: RunMessageModeSchema,
  onSettled: RunMessageOnSettledSchema,
  cancelPendingApprovals: v.boolean(),
  state: RunSteeringStateSchema,
  waitingOn: v.nullable(RunSteeringWaitingOnSchema),
  promotedRunId: v.nullable(IdSchema),
  redactedContent: v.string(),
  files: v.optional(v.array(RunFileSchema)),
  createdAt: TimestampSchema,
  dispatchedAt: v.nullable(TimestampSchema),
  appliedAt: v.nullable(TimestampSchema),
  updatedAt: TimestampSchema,
});

export const MessageSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  threadId: IdSchema,
  runId: IdSchema,
  role: MessageRoleSchema,
  redactedContent: v.string(),
  deliveryKind: v.optional(MessageDeliveryKindSchema),
  steeringMessageId: v.optional(v.nullable(IdSchema)),
  files: v.optional(v.array(RunFileSchema)),
  createdAt: TimestampSchema,
});

export const ToolOwnerSchema = v.picklist(["caller", "platform"]);
export const ToolStageSchema = v.picklist([
  "caller_pending",
  "caller_claimed",
  "platform_ready",
  "platform_executing",
  "result_submitted",
  "result_committed",
  "approval_denied",
  "approval_expired",
  "cancelled",
  "expired",
  "failed",
]);
export const ToolCallSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  runId: IdSchema,
  toolName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  owner: ToolOwnerSchema,
  stage: ToolStageSchema,
  safeArguments: JsonObjectSchema,
  claimFence: v.pipe(v.string(), v.regex(/^(?:0|[1-9]\d*)$/u)),
  createdAt: TimestampSchema,
});

export const ApprovalStatusSchema = v.picklist([
  "pending",
  "approved",
  "denied",
  "expired",
]);
export const ApprovalSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  runId: IdSchema,
  toolCallId: v.nullable(IdSchema),
  status: ApprovalStatusSchema,
  summary: v.pipe(v.string(), v.maxLength(2_000)),
  expiresAt: v.nullable(TimestampSchema),
  resolvedByPrincipalId: v.nullable(IdSchema),
  resolvedAt: v.nullable(TimestampSchema),
});

export const ProductEventKindSchema = v.picklist([
  "delegation.created",
  "delegation.follow_up_created",
  "delegation.completed",
  "delegation.failed",
  "delegation.cancelled",
  "skill.draft_created",
  "skill.draft_discarded",
  "skill.created",
  "skill.version_published",
  "skill.version_deprecated",
  "skill.version_revoked",
  "skill.disabled",
  "skill.enabled",
  "skill.deleted",
  "skill.activated",
  "skill.resource_read",
  "mcp.server_created",
  "mcp.server_version_published",
  "mcp.discovery_completed",
  "mcp.discovery_failed",
  "mcp.toolset_published",
  "mcp.credential_created",
  "mcp.credential_rotated",
  "mcp.credential_revoked",
  "mcp.call_started",
  "mcp.call_completed",
  "mcp.call_failed",
  "mcp.call_cancelled",
  "harness.operation_started",
  "harness.operation_completed",
  "harness.operation_failed",
  "harness.operation_cancelled",
  "harness.operation_timed_out",
  "harness.operation_step",
  "run.created",
  "run.state_changed",
  "run.cancellation_requested",
  "run.suggestion_created",
  "run.steering_queued",
  "run.steering_applied",
  "run.steering_promoted",
  "run.steering_cancelled",
  "message.created",
  "tool_call.requested",
  "tool_call.claimed",
  "tool_call.result_submitted",
  "tool_call.result_committed",
  "approval.requested",
  "approval.resolved",
  "sandbox.created",
  "sandbox.started",
  "sandbox.stopped",
  "sandbox.failed",
  "model.invocation_completed",
  "model.invocation_started",
  "model.retry_scheduled",
  "model.invocation_failed",
  "sandbox.command_started",
  "sandbox.command_completed",
  "sandbox.command_failed",
  "runtime.dispatch_reserved",
  "runtime.dispatch_admitted",
  "runtime.dispatch_reconciled",
  "runtime.recovery_started",
  "runtime.recovery_completed",
  "runtime.cancellation_draining",
  "session.summary_changed",
]);

export const RuntimeToolSnapshotSchema = v.strictObject({
  schemaVersion: v.optional(v.literal(1), 1),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
  owner: v.picklist(["platform", "caller"]),
  approval: v.picklist(["never", "always"]),
  inputSchema: PublishedObjectSchema,
  outputSchema: PublishedObjectSchema,
});

export const ManagedMcpBindingSchema = v.strictObject({
  toolsetVersionId: IdSchema,
  credentialPolicyVersionId: IdSchema,
  namespace: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(64),
    v.regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/u),
  ),
});

export const ManagedMcpToolSnapshotSchema = v.strictObject({
  serverVersionId: IdSchema,
  toolsetVersionId: IdSchema,
  credentialPolicyVersionId: IdSchema,
  namespace: ManagedMcpBindingSchema.entries.namespace,
  remoteToolName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  name: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(200),
    v.regex(/^[a-zA-Z0-9_:-]+$/u),
  ),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
  approval: v.picklist(["never", "always"]),
  inputSchema: PublishedObjectSchema,
  outputSchema: v.nullable(PublishedObjectSchema),
  timeoutMs: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1_000),
    v.maxValue(120_000),
  ),
  maximumResponseBytes: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1_024),
    v.maxValue(10_485_760),
  ),
});

/** Default for newly created agents; existing versions keep their stored value. */
export const PLATFORM_MAX_TURNS = 32;
export const MAX_AGENT_MODEL_TURNS = 256;

/**
 * Names installed by Flue, OAO orchestration, Skills, or the shared sandbox.
 * Agent-authored tools and Harness Operations may not shadow them.
 */
export const MANAGED_AGENT_RESERVED_TOOL_NAMES = Object.freeze([
  "task",
  "finish",
  "give_up",
  "activate_skill",
  "read_skill_resource",
  "read",
  "write",
  "edit",
  "bash",
  "grep",
  "glob",
  "delegate_agent",
  "message_agent",
] as const);

const ManagedHarnessOperationKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
  v.regex(/^[a-z][a-z0-9_-]*$/u),
);

export const ManagedHarnessOperationSchema = v.strictObject({
  key: ManagedHarnessOperationKeySchema,
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
  instructions: v.pipe(v.string(), v.minLength(1), v.maxLength(100_000)),
  resultSchema: PublishedObjectSchema,
  timeoutMs: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1_000),
    v.maxValue(300_000),
  ),
});

const ManagedHarnessOperationsSchema = v.pipe(
  v.array(ManagedHarnessOperationSchema),
  v.maxLength(32),
  v.check(
    (operations) =>
      new Set(operations.map((operation) => operation.key)).size ===
      operations.length,
    "Harness Operation keys must be unique",
  ),
);

export const SandboxCapabilitySchema = v.picklist([
  "filesystem_read",
  "filesystem_write",
  "shell",
  "browser",
]);

export const DEFAULT_SANDBOX_CAPABILITIES = Object.freeze([
  "filesystem_read",
  "filesystem_write",
  "shell",
] as const);

const LegacySandboxProviderKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(120),
  v.regex(
    /^(?:local-fake|[a-z][a-z0-9]*(-[a-z0-9]+)*)$/u,
    "provider must be local-fake or a lowercase project provider key",
  ),
);

const ProjectSandboxProviderKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(120),
  v.regex(
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u,
    "provider key must be lowercase and hyphen separated",
  ),
  v.check((value) => value !== "local-fake", "local-fake is reserved"),
);

const SandboxCapabilitiesSchema = v.pipe(
  v.array(SandboxCapabilitySchema),
  v.check(
    (value) => new Set(value).size === value.length,
    "sandbox capabilities must be unique",
  ),
);

export const ManagedAgentDelegateKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
  v.regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u),
);
const ManagedAgentDelegateDescriptionSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1_024),
);
const ManagedAgentDelegateMaxParallelSchema = v.optional(
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(8)),
  1,
);

/** A delegate pinned to one exact, immutable agent version. */
export const ManagedAgentPinnedDelegateSchema = v.strictObject({
  key: ManagedAgentDelegateKeySchema,
  description: ManagedAgentDelegateDescriptionSchema,
  agentVersionId: v.pipe(
    IdSchema,
    v.description("Pins this exact agent version."),
  ),
  maxParallel: ManagedAgentDelegateMaxParallelSchema,
});

/**
 * A delegate that follows an agent: each new session uses the agent's latest
 * published version, resolved when the session starts and fixed for it.
 */
export const ManagedAgentFollowingDelegateSchema = v.strictObject({
  key: ManagedAgentDelegateKeySchema,
  description: ManagedAgentDelegateDescriptionSchema,
  agentId: v.pipe(
    IdSchema,
    v.description(
      "Follows this agent's latest published version, resolved when a session starts.",
    ),
  ),
  maxParallel: ManagedAgentDelegateMaxParallelSchema,
});

/** A delegate names exactly one of agentVersionId (pinned) or agentId (latest). */
export const ManagedAgentDelegateSchema = v.union([
  ManagedAgentPinnedDelegateSchema,
  ManagedAgentFollowingDelegateSchema,
]);

/**
 * The tools of OAO's own MCP server: what each does, the scopes a caller
 * needs for it to be offered, and whether it changes OAO. `@oao/mcp-server`
 * implements each entry; the console shows them.
 */
export interface OaoMcpToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  /** Every scope a caller must hold for the tool to be offered. */
  readonly scopes: readonly AuthorizationScopeName[];
  /** Read-only tools change nothing in OAO. */
  readonly readOnly: boolean;
  /** Changes a resource the whole organization shares. */
  readonly organizationShared?: true;
}

type AuthorizationScopeName = (typeof AUTHORIZATION_SCOPE_CATALOG)[number][0];

export const OAO_MCP_TOOL_CATALOG: readonly OaoMcpToolDescriptor[] = [
  {
    name: "get_context",
    title: "Get context",
    description:
      "Shows who is calling, the project these tools act in, and the scopes the caller holds.",
    scopes: [],
    readOnly: true,
  },
  {
    name: "list_agents",
    title: "List agents",
    description: "Lists the project's agents, newest first.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "get_agent",
    title: "Get agent",
    description: "Reads an agent and its most recent versions.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "get_agent_version",
    title: "Get agent version",
    description:
      "Reads one immutable agent version with its full configuration.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "create_agent",
    title: "Create agent",
    description:
      "Creates an agent, optionally publishing its first version from config. Binding Skills or MCP toolsets also needs skill:bind or mcp:bind.",
    scopes: ["agent:write"],
    readOnly: false,
  },
  {
    name: "publish_agent_version",
    title: "Publish agent version",
    description:
      "Publishes a new immutable version of an agent. New sessions use it; existing sessions keep their version.",
    scopes: ["agent:write"],
    readOnly: false,
  },
  {
    name: "delete_agent",
    title: "Delete agent",
    description:
      "Archives an agent so no new session can start on it. History stays.",
    scopes: ["agent:write"],
    readOnly: false,
  },
  {
    name: "list_sessions",
    title: "List sessions",
    description:
      "Lists sessions newest first, with each session's agent, title, and latest run state. agentId keeps only that agent's sessions from the page.",
    scopes: ["session:read"],
    readOnly: true,
  },
  {
    name: "get_session",
    title: "Get session",
    description:
      "Reads a session: its agent, runs, full transcript, timeline, delegations, pending work, and resolvedVersions, the exact agent, delegate, and Skill versions its tree runs. includeDebug adds model invocations, tool calls, and sandbox detail. To wait for a run to finish, read get_run instead of this.",
    scopes: ["session:read"],
    readOnly: true,
  },
  {
    name: "get_session_usage",
    title: "Get session usage",
    description:
      "Reads what a session and its delegates used and cost, per agent and model, with cached tokens and where the time went.",
    scopes: ["session:read"],
    readOnly: true,
  },
  {
    name: "get_project_usage",
    title: "Get project usage",
    description:
      "Reads the project's model usage and cost over a period, per hour, day, agent, or model.",
    scopes: ["session:read"],
    readOnly: true,
  },
  {
    name: "get_project_usage_dashboard",
    title: "Get project usage dashboard",
    description:
      "Reads pre-aggregated project cost and prompt cache metrics over a period, including hourly or daily time series, cache lifetime breakdown, and top agents and models.",
    scopes: ["session:read"],
    readOnly: true,
  },
  {
    name: "start_session",
    title: "Start session",
    description:
      "Starts a new session on an agent with a first message and, by default, waits for the agent's answer.",
    scopes: ["session:write", "run:create", "run:read"],
    readOnly: false,
  },
  {
    name: "send_message",
    title: "Send message",
    description:
      "Sends a message to an existing session as a new run, for example a question about an earlier run. The agent answers with the whole session in context. The session's latest run must have settled. By default waits for the answer.",
    scopes: ["run:create", "run:read"],
    readOnly: false,
  },
  {
    name: "list_runs",
    title: "List runs",
    description: "Lists the project's runs, newest first.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "get_run",
    title: "Get run",
    description: "Reads a run's state.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "get_run_messages",
    title: "Get run messages",
    description:
      "Reads the messages of a run: the input, the agent's answers, and tool messages.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "get_run_timeline",
    title: "Get run timeline",
    description:
      "Reads what happened during a run: model turns, tool calls, approvals, and errors.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "wait_for_run",
    title: "Wait for run",
    description:
      "Waits for a run to settle and returns its state and the agent's answer.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "cancel_run",
    title: "Cancel run",
    description: "Requests cancellation of an unsettled run.",
    scopes: ["run:cancel"],
    readOnly: false,
  },
  {
    name: "list_approvals",
    title: "List approvals",
    description:
      "Lists tool approvals, newest first, optionally only those of one run.",
    scopes: ["run:read"],
    readOnly: true,
  },
  {
    name: "decide_approval",
    title: "Decide approval",
    description: "Approves or denies a pending tool approval.",
    scopes: ["approval:resolve"],
    readOnly: false,
  },
  {
    name: "get_delegation",
    title: "Get delegation",
    description:
      "Reads a delegation between a coordinator and a child agent, with its child runs.",
    scopes: ["delegation:read"],
    readOnly: true,
  },
  {
    name: "message_delegation",
    title: "Message delegation",
    description:
      "Sends a follow-up to a delegated child agent's session and, by default, waits for its answer.",
    scopes: ["delegation:message", "run:create", "run:read"],
    readOnly: false,
  },
  {
    name: "list_skills",
    title: "List Skills",
    description: "Lists the project's Skills.",
    scopes: ["skill:read"],
    readOnly: true,
  },
  {
    name: "get_skill",
    title: "Get Skill",
    description: "Reads a Skill and its versions.",
    scopes: ["skill:read"],
    readOnly: true,
  },
  {
    name: "create_skill",
    title: "Create Skill",
    description:
      "Creates a Skill and publishes its first version from SKILL.md fields and text files.",
    scopes: ["skill:write"],
    readOnly: false,
  },
  {
    name: "publish_skill_version",
    title: "Publish Skill version",
    description:
      "Publishes a new immutable version of a Skill. Agents keep the version they pin until republished.",
    scopes: ["skill:write"],
    readOnly: false,
  },
  {
    name: "list_model_presets",
    title: "List model presets",
    description: "Lists the model presets an agent version may name.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "create_model_preset",
    title: "Create model preset",
    description:
      "Creates a project model preset on an existing model provider connection, optionally with its price per one million tokens in USD.",
    scopes: ["project:admin"],
    readOnly: false,
  },
  {
    name: "list_model_preset_prices",
    title: "List model preset prices",
    description: "Lists a model preset's price history, newest first.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "set_model_preset_price",
    title: "Set model preset price",
    description:
      "Sets a model preset's price per one million tokens in USD, from now or a later time. Past runs keep the cost they were given.",
    scopes: ["project:admin"],
    readOnly: false,
  },
  {
    name: "list_model_preset_limits",
    title: "List model preset limits",
    description:
      "Lists a model preset's context window, output limit, prompt cache prefix limit, and prompt cache lifetime history, newest first. The newest applies.",
    scopes: ["agent:read"],
    readOnly: true,
  },
  {
    name: "set_model_preset_limits",
    title: "Set model preset limits",
    description:
      "Sets a model preset's context window and output limit in tokens, prompt cache lifetime (from its next run on), and prompt cache prefix limit in characters (for new sessions), without a new agent version. A null limit uses the model's catalog value or provider default.",
    scopes: ["project:admin"],
    readOnly: false,
  },
  {
    name: "list_mcp_servers",
    title: "List MCP servers",
    description:
      "Lists the organization's remote MCP servers and their discovered tools.",
    scopes: ["mcp:read"],
    readOnly: true,
  },
  {
    name: "list_mcp_credentials",
    title: "List MCP credentials",
    description: "Lists MCP credential metadata. Secrets are never returned.",
    scopes: ["credential:read_metadata"],
    readOnly: true,
  },
  {
    name: "list_mcp_credential_policies",
    title: "List MCP credential policies",
    description: "Lists the policies that let an MCP server use a credential.",
    scopes: ["mcp:read"],
    readOnly: true,
  },
  {
    name: "list_mcp_toolsets",
    title: "List MCP toolsets",
    description:
      "Lists the project's MCP toolsets, the tool selections agents bind.",
    scopes: ["mcp:read"],
    readOnly: true,
  },
  {
    name: "create_mcp_server",
    title: "Create MCP server",
    description:
      "Adds a remote MCP server to the organization. Credentials are added in the console or API, never through this tool.",
    scopes: ["mcp:write"],
    readOnly: false,
    organizationShared: true,
  },
  {
    name: "discover_mcp_server",
    title: "Discover MCP server tools",
    description:
      "Connects to an MCP server through a credential policy and records the tools it offers.",
    scopes: ["mcp:discover"],
    readOnly: false,
    organizationShared: true,
  },
  {
    name: "create_mcp_credential_policy",
    title: "Create MCP credential policy",
    description:
      "Lets an MCP server use an existing credential, within the credential's destination.",
    scopes: ["mcp:write"],
    readOnly: false,
    organizationShared: true,
  },
  {
    name: "create_mcp_toolset",
    title: "Create MCP toolset",
    description:
      "Selects discovered tools of an MCP server, with their approvals, for agents of this project to bind.",
    scopes: ["mcp:write"],
    readOnly: false,
  },
  {
    name: "list_audit_entries",
    title: "List audit entries",
    description: "Lists the project's audit trail, newest first.",
    scopes: ["audit:read"],
    readOnly: true,
  },
];

/** The tools a caller with these scopes is offered. */
export function availableOaoMcpTools(
  scopes: ReadonlySet<string>,
  options: { readonly projectRestricted?: boolean } = {},
): readonly OaoMcpToolDescriptor[] {
  return OAO_MCP_TOOL_CATALOG.filter(
    (tool) =>
      (scopes.has("*") || tool.scopes.every((scope) => scopes.has(scope))) &&
      !(options.projectRestricted === true && tool.organizationShared === true),
  );
}

/**
 * Scopes an agent version may grant its built-in OAO tools. Deciding
 * approvals and project administration stay with people and API keys, so an
 * agent can never approve its own or another agent's tool calls.
 */
export const OAO_AGENT_TOOL_SCOPES = [
  "agent:read",
  "agent:write",
  "skill:read",
  "skill:write",
  "skill:bind",
  "mcp:read",
  "mcp:write",
  "mcp:discover",
  "mcp:bind",
  "credential:read_metadata",
  "session:read",
  "session:write",
  "run:create",
  "run:read",
  "run:cancel",
  "delegation:read",
  "delegation:message",
  "audit:read",
] as const;
export type OaoAgentToolScope = (typeof OAO_AGENT_TOOL_SCOPES)[number];

/** Model-visible names of built-in OAO tools start with this prefix. */
export const OAO_AGENT_TOOL_PREFIX = "oao__";

/**
 * Lets an agent use the OAO MCP tools inside its runs. A run acts as the
 * person or key that started it, narrowed to these scopes. Read-only tools
 * never ask for approval; `approval` applies to the tools that change OAO.
 */
export const ManagedAgentOaoToolsSchema = v.strictObject({
  scopes: v.pipe(
    v.array(v.picklist(OAO_AGENT_TOOL_SCOPES)),
    v.minLength(1),
    v.maxLength(OAO_AGENT_TOOL_SCOPES.length),
    v.check(
      (scopes) => new Set(scopes).size === scopes.length,
      "OAO tool scopes must be unique",
    ),
  ),
  approval: v.optional(v.picklist(["never", "always"]), "always"),
});

/**
 * When true, the text the model writes in a turn is committed as its own
 * assistant message (and `message.created` event) before that turn's tool
 * calls run, instead of only in the reply when the run settles.
 */
export const ManagedAgentPublishTextSchema = v.pipe(
  v.boolean(),
  v.description(
    "Publish the assistant text of each model turn as its own message before the turn's tool calls run. Off when omitted.",
  ),
);

/**
 * When true, the agent is instructed to end each final reply with a marked
 * line predicting the user's next message. OAO cuts the line out of the
 * reply, stores it on the run when the run completes, and publishes a
 * `run.suggestion_created` event.
 */
export const ManagedAgentPromptSuggestionsSchema = v.pipe(
  v.boolean(),
  v.description(
    "Instruct the agent to predict the user's next message with each final reply; OAO stores it on the completed run and publishes a run.suggestion_created event. Off when omitted.",
  ),
);

function delegateTarget(
  delegate: v.InferOutput<typeof ManagedAgentDelegateSchema>,
): string {
  return "agentId" in delegate
    ? `agent:${delegate.agentId}`
    : `version:${delegate.agentVersionId}`;
}

const ManagedAgentDelegatesSchema = v.pipe(
  v.array(ManagedAgentDelegateSchema),
  v.maxLength(32),
  v.check(
    (delegates) =>
      new Set(delegates.map((delegate) => delegate.key)).size ===
        delegates.length &&
      new Set(delegates.map(delegateTarget)).size === delegates.length,
    "delegate keys, agent versions, and followed agents must be unique",
  ),
);

/** A session's snapshot carries each delegate resolved to an exact version. */
const ManagedAgentResolvedDelegatesSchema = v.pipe(
  v.array(ManagedAgentPinnedDelegateSchema),
  v.maxLength(32),
  v.check(
    (delegates) =>
      new Set(delegates.map((delegate) => delegate.key)).size ===
      delegates.length,
    "delegate keys must be unique",
  ),
);

const ManagedAgentSkillIdsSchema = v.pipe(
  v.array(IdSchema),
  v.maxLength(64),
  v.check(
    (ids) => new Set(ids).size === ids.length,
    "followed Skills must be unique",
  ),
  v.description(
    "Skills to follow at their latest published version, resolved when a session starts. skillVersionIds pins exact versions instead.",
  ),
);

export const MAX_SANDBOX_RETENTION_MINUTES = 43_200;
export const SandboxRetentionMinutesSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(MAX_SANDBOX_RETENTION_MINUTES),
);

export const ManagedAgentPublicationConfigSchema = v.pipe(
  v.strictObject({
    systemPrompt: v.pipe(v.string(), v.minLength(1), v.maxLength(100_000)),
    modelPreset: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
    tools: v.pipe(
      v.array(RuntimeToolSnapshotSchema),
      v.maxLength(64),
      v.check(
        (tools) =>
          new Set(tools.map((tool) => tool.name)).size === tools.length &&
          tools.every(
            (tool) =>
              tool.name !== "delegate_agent" && tool.name !== "message_agent",
          ),
        "tool names must be unique; delegate_agent and message_agent are reserved platform tools",
      ),
    ),
    skillVersionIds: v.optional(v.array(IdSchema), []),
    // Optional without a default, so a config that pins every Skill keeps
    // the exact shape, and content hash, it had before Skills could follow.
    skillIds: v.optional(ManagedAgentSkillIdsSchema),
    harnessOperations: v.optional(ManagedHarnessOperationsSchema, []),
    mcpBindings: v.optional(
      v.pipe(
        v.array(ManagedMcpBindingSchema),
        v.maxLength(16),
        v.check(
          (bindings) =>
            new Set(bindings.map((binding) => binding.namespace)).size ===
              bindings.length &&
            new Set(
              bindings.map(
                (binding) =>
                  `${binding.toolsetVersionId}:${binding.credentialPolicyVersionId}`,
              ),
            ).size === bindings.length,
          "MCP namespaces and toolset-policy bindings must be unique",
        ),
      ),
      [],
    ),
    delegates: v.optional(ManagedAgentDelegatesSchema, []),
    oaoTools: v.optional(ManagedAgentOaoToolsSchema),
    // Optional without a default, so existing configs keep their shape.
    publishTextBeforeToolCalls: v.optional(ManagedAgentPublishTextSchema),
    promptSuggestions: v.optional(ManagedAgentPromptSuggestionsSchema),
    sandbox: v.strictObject({
      enabled: v.boolean(),
      provider: ProjectSandboxProviderKeySchema,
      snapshotId: v.optional(IdSchema),
      retentionMinutes: v.optional(SandboxRetentionMinutesSchema),
      network: v.picklist(["none", "restricted"]),
      capabilities: v.optional(SandboxCapabilitiesSchema, [
        ...DEFAULT_SANDBOX_CAPABILITIES,
      ]),
    }),
    limits: v.strictObject({
      maxTurns: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(MAX_AGENT_MODEL_TURNS),
      ),
      timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1_000)),
    }),
  }),
  v.check(
    (config) =>
      !config.sandbox.enabled || config.sandbox.snapshotId !== undefined,
    "sandbox.snapshotId is required when the sandbox is enabled",
  ),
  v.check(
    (config) =>
      config.skillVersionIds.length + (config.skillIds?.length ?? 0) <= 64,
    "an agent version binds at most 64 Skills",
  ),
  v.check((config) => {
    const names = [
      ...MANAGED_AGENT_RESERVED_TOOL_NAMES,
      ...config.tools.map((tool) => tool.name),
      ...config.harnessOperations.map((operation) => operation.key),
    ];
    return (
      new Set(names).size === names.length &&
      names.every((name) => !name.startsWith(OAO_AGENT_TOOL_PREFIX))
    );
  }, `Agent tools and Harness Operations must not collide with another mounted tool name or start with ${OAO_AGENT_TOOL_PREFIX}`),
);

export function parseManagedAgentSnapshotForPublication(
  input: unknown,
): ManagedAgentPublicationConfig {
  return v.parse(ManagedAgentPublicationConfigSchema, input);
}

export const ManagedAgentSnapshotSchema = v.strictObject({
  agentVersionId: IdSchema,
  contentHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  systemPrompt: ManagedAgentPublicationConfigSchema.entries.systemPrompt,
  modelPreset: ManagedAgentPublicationConfigSchema.entries.modelPreset,
  tools: ManagedAgentPublicationConfigSchema.entries.tools,
  harnessOperations: v.optional(ManagedHarnessOperationsSchema, []),
  skills: v.optional(v.array(ManagedSkillBindingSnapshotSchema), []),
  mcpTools: v.optional(v.array(ManagedMcpToolSnapshotSchema), []),
  delegates: v.optional(ManagedAgentResolvedDelegatesSchema, []),
  oaoTools: v.optional(ManagedAgentOaoToolsSchema),
  publishTextBeforeToolCalls: v.optional(ManagedAgentPublishTextSchema),
  promptSuggestions: v.optional(ManagedAgentPromptSuggestionsSchema),
  sandbox: v.strictObject({
    enabled: v.boolean(),
    provider: v.optional(LegacySandboxProviderKeySchema, "local-fake"),
    snapshotId: v.optional(IdSchema),
    retentionMinutes: v.optional(SandboxRetentionMinutesSchema),
    network: v.picklist(["none", "restricted"]),
    capabilities: v.optional(SandboxCapabilitiesSchema, [
      ...DEFAULT_SANDBOX_CAPABILITIES,
    ]),
  }),
  limits: ManagedAgentPublicationConfigSchema.entries.limits,
});

/** The longest prompt cache key: OpenAI's `prompt_cache_key` limit. */
export const PROMPT_CACHE_KEY_MAX_LENGTH = 64;

/**
 * A caller's prompt cache key: 1 to 64 printable ASCII characters without
 * spaces. Model calls send it to the provider as cache and routing key.
 */
export const PromptCacheKeySchema = v.pipe(
  v.string(),
  v.regex(/^[!-~]{1,64}$/u),
);

/**
 * The longest message of a run, in JavaScript string length (UTF-16 code
 * units). A session's first message with a cached start may be longer: this
 * limit then applies to the part after that start.
 */
export const RUN_MESSAGE_MAX_LENGTH = 100_000;

/**
 * The default longest cached start of a session's first message
 * (`promptCache.prefixChars`) when the agent's model preset does not set
 * `maxPromptCachePrefixChars`.
 */
export const PROMPT_CACHE_PREFIX_MAX_LENGTH = 400_000;

/**
 * The largest cached start (`promptCache.prefixChars`), in JavaScript string
 * length (UTF-16 code units), a model preset can allow.
 */
export const MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX = 2_000_000;

/**
 * The longest message a run can store: a session's first message with the
 * largest configurable cached start and the longest part after it.
 */
export const RUN_INPUT_MESSAGE_MAX_LENGTH =
  MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX + RUN_MESSAGE_MAX_LENGTH;

/**
 * How the model calls of a session share the provider's prompt cache with
 * other sessions. The first `prefixChars` characters of the initial message
 * are the same for every session that sends the same key. The API also
 * checks `prefixChars` against the message and against the target model
 * preset's `maxPromptCachePrefixChars` (default
 * {@link PROMPT_CACHE_PREFIX_MAX_LENGTH}).
 */
export const SessionPromptCacheSchema = v.object({
  key: PromptCacheKeySchema,
  prefixChars: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});

export const ManagedAgentInstanceDataSchema = v.object({
  organizationId: IdSchema,
  projectId: IdSchema,
  threadId: IdSchema,
  sessionId: IdSchema,
  workspace: v.optional(
    v.strictObject({
      id: IdSchema,
      ownerThreadId: IdSchema,
      ownerSessionId: IdSchema,
      ownerRunId: IdSchema,
    }),
  ),
  snapshot: ManagedAgentSnapshotSchema,
  /** The session's prompt cache key, when its creator gave one. */
  promptCacheKey: v.optional(PromptCacheKeySchema),
});

/** One Skill binding of an agent version as a session tree resolved it. */
export const SessionResolvedSkillSchema = v.strictObject({
  skillId: IdSchema,
  skillVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  /** True when the binding follows the Skill's latest published version. */
  followsLatest: v.boolean(),
});

/** One delegate of an agent version as a session tree resolved it. */
export const SessionResolvedDelegateSchema = v.strictObject({
  key: ManagedAgentDelegateKeySchema,
  agentId: IdSchema,
  agentVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** True when the delegate follows the agent's latest published version. */
  followsLatest: v.boolean(),
});

export const SessionResolvedAgentVersionSchema = v.strictObject({
  agentId: IdSchema,
  agentVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  skills: v.array(SessionResolvedSkillSchema),
  delegates: v.array(SessionResolvedDelegateSchema),
});

/**
 * The exact agent and Skill versions a session tree runs. It is resolved
 * once, when the root session starts, for the root agent version and every
 * delegate it can reach; delegated child sessions carry the same record, so
 * a publication during the session never changes what it runs.
 */
export const SessionVersionResolutionSchema = v.strictObject({
  schemaVersion: v.literal(1),
  /** The session whose start fixed this resolution. */
  rootSessionId: IdSchema,
  rootAgentVersionId: IdSchema,
  resolvedAt: TimestampSchema,
  agentVersions: v.pipe(
    v.array(SessionResolvedAgentVersionSchema),
    v.minLength(1),
    v.check(
      (entries) =>
        new Set(entries.map((entry) => entry.agentVersionId)).size ===
        entries.length,
      "each agent version is resolved once",
    ),
  ),
});

export function parseSessionVersionResolution(
  input: unknown,
): SessionVersionResolution {
  return v.parse(SessionVersionResolutionSchema, input);
}

export const AgentDelegationStateSchema = v.picklist(["active", "cancelled"]);

export const AgentDelegationSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  parentRunId: IdSchema,
  parentThreadId: IdSchema,
  parentSessionId: IdSchema,
  parentAgentVersionId: IdSchema,
  delegateKey: ManagedAgentDelegateKeySchema,
  childAgentVersionId: IdSchema,
  childThreadId: IdSchema,
  childSessionId: IdSchema,
  workspaceId: IdSchema,
  state: AgentDelegationStateSchema,
  latestChildRunId: IdSchema,
  latestChildRunState: RunStateSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const ManagedRunDeliverySchema = v.object({
  version: v.literal("1"),
  runId: IdSchema,
  sessionId: IdSchema,
  snapshotHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
  steeringMessageId: v.optional(IdSchema),
});

export const ManagedRunInputV1Schema = v.object({
  message: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(RUN_INPUT_MESSAGE_MAX_LENGTH),
  ),
  files: v.optional(
    v.pipe(
      v.array(
        v.object({
          id: IdSchema,
          name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
          contentType: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
          sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
          sha256: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
          storageProviderId: IdSchema,
          objectKey: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
        }),
      ),
      v.maxLength(8),
    ),
  ),
});

export const ToolResultFailureCodeSchema = v.picklist([
  "approval_denied",
  "approval_expired",
  "run_cancelled",
  "tool_expired",
  "tool_failed",
  "platform_tool_failed",
  "invalid_tool_arguments",
  "invalid_tool_result",
  "tool_retry_exhausted",
]);

export const ToolResultEnvelopeSchema = v.variant("status", [
  v.object({
    version: v.literal(1),
    status: v.literal("success"),
    value: JsonObjectSchema,
  }),
  v.object({
    version: v.literal(1),
    status: v.literal("failure"),
    error: v.object({
      code: ToolResultFailureCodeSchema,
      message: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
    }),
  }),
]);

export function parseToolResultEnvelope(input: unknown): ToolResultEnvelope {
  return v.parse(ToolResultEnvelopeSchema, input);
}
export const ProductEventSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  aggregateType: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
  aggregateId: IdSchema,
  aggregateSequence: v.pipe(v.number(), v.integer(), v.minValue(1)),
  projectPosition: v.pipe(v.string(), v.regex(/^\d+$/u)),
  kind: ProductEventKindSchema,
  publicPayload: JsonObjectSchema,
  occurredAt: TimestampSchema,
});

export const EventStreamFromSchema = v.picklist(["beginning", "now"]);

export const CursorSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(256),
);
export const PaginationRequestSchema = v.object({
  limit: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(200)),
    50,
  ),
  cursor: v.optional(CursorSchema),
});
export const PageInfoSchema = v.object({
  nextCursor: v.nullable(CursorSchema),
  hasMore: v.boolean(),
});

export const ApiErrorCodeSchema = v.picklist([
  "bad_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "idempotency_conflict",
  "rate_limited",
  "internal_error",
]);
export const ApiErrorSchema = v.object({
  error: v.object({
    code: ApiErrorCodeSchema,
    message: v.string(),
    requestId: v.optional(v.string()),
    details: v.optional(JsonObjectSchema),
  }),
});

export type Organization = v.InferOutput<typeof OrganizationSchema>;
export type Project = v.InferOutput<typeof ProjectSchema>;
export type CreateProjectInput = v.InferOutput<typeof CreateProjectInputSchema>;
export type ProjectMemberRole = v.InferOutput<typeof ProjectMemberRoleSchema>;
export type ProjectMember = v.InferOutput<typeof ProjectMemberSchema>;
export type CreateProjectMemberInput = v.InferOutput<
  typeof CreateProjectMemberInputSchema
>;
export type CreateIapProjectMemberInput = v.InferOutput<
  typeof CreateIapProjectMemberInputSchema
>;
export type UpdateProjectMemberInput = v.InferOutput<
  typeof UpdateProjectMemberInputSchema
>;
export type AgentDefinition = v.InferOutput<typeof AgentDefinitionSchema>;
export type AgentVersion = v.InferOutput<typeof AgentVersionSchema>;
export type Skill = v.InferOutput<typeof SkillSchema>;
export type SkillVersion = v.InferOutput<typeof SkillVersionSchema>;
export type SkillDraft = v.InferOutput<typeof SkillDraftSchema>;
export type SkillDraftEntry = v.InferOutput<typeof SkillDraftEntrySchema>;
export type SkillLifecycleStatus = v.InferOutput<
  typeof SkillLifecycleStatusSchema
>;
export type ManagedSkillBindingSnapshot = v.InferOutput<
  typeof ManagedSkillBindingSnapshotSchema
>;
export type ManagedAgentDelegate = v.InferOutput<
  typeof ManagedAgentDelegateSchema
>;
export type ManagedAgentPinnedDelegate = v.InferOutput<
  typeof ManagedAgentPinnedDelegateSchema
>;
export type ManagedAgentFollowingDelegate = v.InferOutput<
  typeof ManagedAgentFollowingDelegateSchema
>;
export type SessionResolvedSkill = v.InferOutput<
  typeof SessionResolvedSkillSchema
>;
export type SessionResolvedDelegate = v.InferOutput<
  typeof SessionResolvedDelegateSchema
>;
export type SessionResolvedAgentVersion = v.InferOutput<
  typeof SessionResolvedAgentVersionSchema
>;
export type SessionVersionResolution = v.InferOutput<
  typeof SessionVersionResolutionSchema
>;
export type ManagedHarnessOperation = v.InferOutput<
  typeof ManagedHarnessOperationSchema
>;
export type ManagedMcpBinding = v.InferOutput<typeof ManagedMcpBindingSchema>;
export type ManagedAgentOaoTools = v.InferOutput<
  typeof ManagedAgentOaoToolsSchema
>;
export type ManagedMcpToolSnapshot = v.InferOutput<
  typeof ManagedMcpToolSnapshotSchema
>;
export type Thread = v.InferOutput<typeof ThreadSchema>;
export type Session = v.InferOutput<typeof SessionSchema>;
export type RunState = v.InferOutput<typeof RunStateSchema>;
export type Run = v.InferOutput<typeof RunSchema>;
export type RunSubmissionMode = v.InferOutput<typeof RunSubmissionModeSchema>;
export type RunMessageMode = v.InferOutput<typeof RunMessageModeSchema>;
export type RunMessageOnSettled = v.InferOutput<
  typeof RunMessageOnSettledSchema
>;
export type RunSteeringState = v.InferOutput<typeof RunSteeringStateSchema>;
export type RunSteeringWaitingOn = v.InferOutput<
  typeof RunSteeringWaitingOnSchema
>;
export type MessageDeliveryKind = v.InferOutput<
  typeof MessageDeliveryKindSchema
>;
export type RunSteeringMessage = v.InferOutput<typeof RunSteeringMessageSchema>;
export type Message = v.InferOutput<typeof MessageSchema>;
export type RunFile = v.InferOutput<typeof RunFileSchema>;
export type SessionWorkspaceFile = v.InferOutput<
  typeof SessionWorkspaceFileSchema
>;
export type SessionWorkspaceFileList = v.InferOutput<
  typeof SessionWorkspaceFileListSchema
>;
export type ToolCall = v.InferOutput<typeof ToolCallSchema>;
export type ToolOwner = v.InferOutput<typeof ToolOwnerSchema>;
export type ToolStage = v.InferOutput<typeof ToolStageSchema>;
export type Approval = v.InferOutput<typeof ApprovalSchema>;
export type ProductEventKind = v.InferOutput<typeof ProductEventKindSchema>;
export type ProductEvent = v.InferOutput<typeof ProductEventSchema>;
export type EventStreamFrom = v.InferOutput<typeof EventStreamFromSchema>;
export type ManagedAgentSnapshot = v.InferOutput<
  typeof ManagedAgentSnapshotSchema
>;
export type ManagedAgentPublicationConfig = v.InferOutput<
  typeof ManagedAgentPublicationConfigSchema
>;
export type SandboxCapability = v.InferOutput<typeof SandboxCapabilitySchema>;
export type ManagedAgentInstanceData = v.InferOutput<
  typeof ManagedAgentInstanceDataSchema
>;
export type AgentDelegation = v.InferOutput<typeof AgentDelegationSchema>;
export type AgentDelegationState = v.InferOutput<
  typeof AgentDelegationStateSchema
>;
export type ManagedRunDelivery = v.InferOutput<typeof ManagedRunDeliverySchema>;
export type SessionPromptCache = v.InferOutput<typeof SessionPromptCacheSchema>;
export type ManagedRunInputV1 = v.InferOutput<typeof ManagedRunInputV1Schema>;
export type ToolResultEnvelope = v.InferOutput<typeof ToolResultEnvelopeSchema>;
export type ApiError = v.InferOutput<typeof ApiErrorSchema>;
export type Page<T> = {
  readonly data: readonly T[];
  readonly pageInfo: v.InferOutput<typeof PageInfoSchema>;
};

/**
 * Model presets are the only way an agent version names a model. The key is
 * stable and versioned so an already published, immutable agent version can
 * never be silently repointed at a different model or routing policy.
 */
export const MODEL_PRESET_KEY_PATTERN =
  /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*-v[1-9][0-9]{0,4}$/u;

const ProviderSlugSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(80),
  v.regex(/^[a-z0-9][a-z0-9._-]*$/u),
);
const ProviderSlugListSchema = v.pipe(
  v.array(ProviderSlugSchema),
  v.minLength(1),
  v.maxLength(16),
  v.check(
    (value: string[]) => new Set(value).size === value.length,
    "Provider list entries must be unique",
  ),
);
const PriceCapSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(0),
  v.maxValue(1_000_000),
);

/**
 * Provider-neutral routing and data-handling policy. Provider specific wire
 * names stay behind the model adapter; the public contract never carries a
 * provider credential.
 */
export const ModelRoutingPolicySchema = v.strictObject({
  allowFallbacks: v.optional(v.boolean()),
  requireParameters: v.optional(v.boolean()),
  dataCollection: v.optional(v.picklist(["deny", "allow"])),
  zeroDataRetention: v.optional(v.boolean()),
  providerOrder: v.optional(ProviderSlugListSchema),
  providerAllowlist: v.optional(ProviderSlugListSchema),
  providerDenylist: v.optional(ProviderSlugListSchema),
  sort: v.optional(v.picklist(["price", "throughput", "latency"])),
  maxPromptPriceUsdPerMillion: v.optional(PriceCapSchema),
  maxCompletionPriceUsdPerMillion: v.optional(PriceCapSchema),
});

export const ModelPresetOriginSchema = v.picklist(["deployment", "project"]);
export const ModelProviderTypeSchema = v.picklist([
  "openrouter",
  "openrouter-eu",
  "openai",
  "anthropic",
  "xai",
  "bedrock",
]);

/**
 * Provider-neutral generation controls stored with an immutable model preset.
 * Adapters translate these names to the selected provider's wire contract.
 */
export const OpenAIModelGenerationSettingsSchema = v.strictObject({
  textFormat: v.literal("text"),
  mode: v.picklist(["standard", "pro"]),
  effort: v.picklist(["none", "low", "medium", "high", "xhigh", "max"]),
  verbosity: v.picklist(["low", "medium", "high"]),
  summary: v.picklist(["auto", "concise", "detailed"]),
});

export const AnthropicModelGenerationSettingsSchema = v.strictObject({
  thinking: v.picklist(["disabled", "adaptive"]),
  maxTokens: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(300_000),
  ),
  effort: v.picklist(["low", "medium", "high", "xhigh", "max"]),
});

export const XAIModelGenerationSettingsSchema = v.strictObject({
  textFormat: v.literal("text"),
  effort: v.picklist(["low", "medium", "high", "xhigh"]),
});

/**
 * Request format for OpenRouter saved presets (`@preset/<slug>`), where the
 * slug alone does not identify the upstream provider.
 */
export const OPENROUTER_API_FORMATS = [
  "responses",
  "anthropic-messages",
] as const;
export const OpenRouterApiFormatSchema = v.picklist(OPENROUTER_API_FORMATS);

export const OpenRouterModelGenerationSettingsSchema = v.strictObject({
  apiFormat: OpenRouterApiFormatSchema,
});

export const ModelGenerationSettingsSchema = v.union([
  OpenAIModelGenerationSettingsSchema,
  AnthropicModelGenerationSettingsSchema,
  XAIModelGenerationSettingsSchema,
  OpenRouterModelGenerationSettingsSchema,
]);

export const DEFAULT_OPENAI_MODEL_GENERATION_SETTINGS = Object.freeze({
  textFormat: "text",
  mode: "standard",
  effort: "medium",
  verbosity: "medium",
  summary: "auto",
} as const);

export const DEFAULT_ANTHROPIC_MODEL_GENERATION_SETTINGS = Object.freeze({
  thinking: "adaptive",
  maxTokens: 20_000,
  effort: "high",
} as const);

export const DEFAULT_XAI_MODEL_GENERATION_SETTINGS = Object.freeze({
  textFormat: "text",
  effort: "high",
} as const);

const McpResourceKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(120),
  v.regex(
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u,
    "key must be lowercase and hyphen separated",
  ),
);

const McpEndpointSchema = v.pipe(
  v.string(),
  v.maxLength(2_048),
  v.url(),
  v.check((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.hash
    );
  }, "MCP endpoint must be an HTTPS URL without user information or a fragment"),
);

export const McpTransportSchema = v.picklist(["streamable_http", "legacy_sse"]);
export const McpLifecycleStatusSchema = v.picklist([
  "active",
  "deprecated",
  "revoked",
]);
export const McpCredentialKindSchema = v.picklist([
  "static_bearer",
  "api_key_header",
  "oauth_client_credentials",
]);

/** How OAO authenticates to the token endpoint. `client_secret_post` is the default. */
export const McpTokenEndpointAuthMethodSchema = v.picklist([
  "client_secret_post",
  "client_secret_basic",
]);

const McpCredentialHeaderSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(64),
  v.regex(/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/u),
  v.check(
    (value) =>
      !new Set([
        "connection",
        "content-length",
        "cookie",
        "host",
        "proxy-authorization",
        "set-cookie",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
      ]).has(value.toLowerCase()),
    "credential header is not allowed",
  ),
  v.check(
    (value) => !value.toLowerCase().startsWith("x-oao-"),
    "x-oao-* headers are reserved for OAO call context",
  ),
);

export const McpDiscoveredToolSchema = v.object({
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  title: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
  inputSchema: PublishedObjectSchema,
  outputSchema: v.nullable(PublishedObjectSchema),
  schemaHash: v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u)),
});

export const McpServerSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  latestVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  endpointUrl: McpEndpointSchema,
  transport: McpTransportSchema,
  status: McpLifecycleStatusSchema,
  tools: v.array(McpDiscoveredToolSchema),
  lastDiscoveredAt: v.nullable(TimestampSchema),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CreateMcpServerInputSchema = v.strictObject({
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  endpointUrl: McpEndpointSchema,
  transport: v.optional(McpTransportSchema, "streamable_http"),
});

export const DiscoverMcpServerInputSchema = v.strictObject({
  credentialPolicyVersionId: v.optional(IdSchema),
});

const McpResourceSummarySchema = v.object({
  id: IdSchema,
  key: v.string(),
  displayName: v.string(),
});

/**
 * What still uses an MCP server, and what removing it would revoke. A server
 * cannot be removed while any live agent's current version binds its tools.
 */
export const McpServerUsageSchema = v.object({
  /** Live agents in this project whose current version binds the server. */
  agents: v.array(
    v.object({ id: IdSchema, key: v.string(), name: v.string() }),
  ),
  /** Other projects of the organization with such agents, by count only. */
  otherProjects: v.array(
    v.object({
      id: IdSchema,
      slug: v.string(),
      name: v.string(),
      agentCount: v.number(),
    }),
  ),
  /** This project's active toolsets for the server. */
  toolsets: v.array(McpResourceSummarySchema),
  /** Active credential policies no other active server uses. */
  credentialPolicies: v.array(McpResourceSummarySchema),
  /** Active credentials used only by those policies. */
  credentials: v.array(McpResourceSummarySchema),
});

export const RemoveMcpServerResultSchema = v.object({
  server: McpServerSchema,
  revokedToolsetIds: v.array(IdSchema),
  revokedCredentialPolicyIds: v.array(IdSchema),
  revokedCredentialIds: v.array(IdSchema),
});

const McpHttpsOriginSchema = v.pipe(
  v.string(),
  v.maxLength(512),
  v.url(),
  v.check((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.pathname === "/" &&
      !url.search &&
      !url.hash &&
      !url.username &&
      !url.password
    );
  }, "origin must be an HTTPS origin without a path, query, user information or fragment"),
);

const McpPathPrefixSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1_024),
  v.regex(
    /^\/[^?#]*$/u,
    "pathPrefix must be absolute and contain no query or fragment",
  ),
);

/**
 * The only HTTPS origin and path prefix a credential version's secret may be
 * sent to. Policies that use the credential must lie inside it.
 */
export const McpCredentialDestinationSchema = v.strictObject({
  origin: McpHttpsOriginSchema,
  pathPrefix: McpPathPrefixSchema,
});

/** The canonical form OAO stores an HTTPS origin in: lowercase, no default port. */
export function canonicalMcpOrigin(value: string): string {
  return new URL(value).origin;
}

/**
 * True when `path` equals `prefix` or continues it after a "/" boundary:
 * "/mcp" contains "/mcp" and "/mcp/v2" but not "/mcpx".
 */
export function mcpPathWithin(path: string, prefix: string): boolean {
  return (
    path === prefix ||
    (path.startsWith(prefix) &&
      (prefix.endsWith("/") || path.charAt(prefix.length) === "/"))
  );
}

/**
 * The destination of an OAuth credential: the origin and path of its pinned
 * resource, without a trailing slash.
 */
export function mcpResourceDestination(resource: string): {
  readonly origin: string;
  readonly pathPrefix: string;
} {
  const url = new URL(resource);
  return {
    origin: url.origin,
    pathPrefix:
      url.pathname.length > 1 && url.pathname.endsWith("/")
        ? url.pathname.slice(0, -1)
        : url.pathname,
  };
}

/** True when a policy's origin and path prefix lie inside a credential destination. */
export function mcpDestinationContains(
  destination: { readonly origin: string; readonly pathPrefix: string },
  target: { readonly origin: string; readonly pathPrefix: string },
): boolean {
  return (
    canonicalMcpOrigin(target.origin) ===
      canonicalMcpOrigin(destination.origin) &&
    mcpPathWithin(target.pathPrefix, destination.pathPrefix)
  );
}

const McpHttpsUrlSchema = v.pipe(
  v.string(),
  v.maxLength(2_048),
  v.url(),
  v.check((value) => {
    const url = new URL(value);
    return (
      url.protocol === "https:" && !url.username && !url.password && !url.hash
    );
  }, "must be an HTTPS URL without user information or a fragment"),
);

/** RFC 6749 §3.3: space-separated scope tokens. */
const McpOAuthScopeSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1_024),
  v.regex(
    /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/u,
    "scope must be space-separated OAuth scope tokens",
  ),
);

const McpOAuthClientIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
  v.regex(/^[\x20-\x7e]+$/u, "clientId must be printable ASCII"),
);

/**
 * The OAuth client-credentials configuration pinned on a credential version,
 * as confirmed from authorization discovery. `resource` is the protected
 * resource metadata `resource`, which identifies the MCP endpoint.
 */
export const McpOAuthClientCredentialsConfigSchema = v.strictObject({
  resource: McpEndpointSchema,
  resourceMetadataUrl: McpHttpsUrlSchema,
  issuer: McpHttpsUrlSchema,
  tokenEndpoint: McpHttpsUrlSchema,
  clientId: McpOAuthClientIdSchema,
  tokenEndpointAuthMethod: v.optional(
    McpTokenEndpointAuthMethodSchema,
    "client_secret_post",
  ),
  scope: McpOAuthScopeSchema,
  /**
   * False omits the RFC 8707 `resource` token request parameter, a deliberate
   * deviation for authorization servers that reject it.
   */
  sendResource: v.optional(v.boolean(), true),
});

/**
 * Re-pins an OAuth credential on rotation. Every field is optional and keeps
 * the current value when left out; the resource never changes.
 */
export const McpOAuthClientCredentialsRotationSchema = v.strictObject({
  resourceMetadataUrl: v.optional(McpHttpsUrlSchema),
  issuer: v.optional(McpHttpsUrlSchema),
  tokenEndpoint: v.optional(McpHttpsUrlSchema),
  clientId: v.optional(McpOAuthClientIdSchema),
  tokenEndpointAuthMethod: v.optional(McpTokenEndpointAuthMethodSchema),
  scope: v.optional(McpOAuthScopeSchema),
  sendResource: v.optional(v.boolean()),
});

const McpCredentialOAuthSchema = v.object({
  resource: v.string(),
  resourceMetadataUrl: v.string(),
  issuer: v.string(),
  tokenEndpoint: v.string(),
  clientId: v.string(),
  tokenEndpointAuthMethod: McpTokenEndpointAuthMethodSchema,
  scope: v.string(),
  sendResource: v.boolean(),
});

export const McpCredentialSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  kind: McpCredentialKindSchema,
  headerName: v.nullable(McpCredentialHeaderSchema),
  /** Null only for a credential stored before destinations were pinned. */
  destination: v.nullable(
    v.object({ origin: v.string(), pathPrefix: v.string() }),
  ),
  /** The pinned OAuth configuration of an `oauth_client_credentials` credential. */
  oauth: v.nullable(McpCredentialOAuthSchema),
  credentialConfigured: v.literal(true),
  credentialFingerprint: v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
  credentialVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  status: McpLifecycleStatusSchema,
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

const McpCredentialSecretSchema = v.pipe(
  v.string(),
  v.minLength(8),
  v.maxLength(16_384),
);

export const CreateMcpCredentialInputSchema = v.variant("kind", [
  v.strictObject({
    key: McpResourceKeySchema,
    displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    kind: v.literal("static_bearer"),
    headerName: v.optional(
      v.null("headerName is required only for API-key-header credentials"),
      null,
    ),
    destination: McpCredentialDestinationSchema,
    secret: McpCredentialSecretSchema,
  }),
  v.strictObject({
    key: McpResourceKeySchema,
    displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    kind: v.literal("api_key_header"),
    headerName: McpCredentialHeaderSchema,
    destination: McpCredentialDestinationSchema,
    secret: McpCredentialSecretSchema,
  }),
  /**
   * The destination is the pinned resource, and `secret` is the client
   * secret: it is only ever sent to the pinned token endpoint.
   */
  v.strictObject({
    key: McpResourceKeySchema,
    displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    kind: v.literal("oauth_client_credentials"),
    headerName: v.optional(v.null(), null),
    oauth: McpOAuthClientCredentialsConfigSchema,
    secret: McpCredentialSecretSchema,
  }),
]);

export const RotateMcpCredentialInputSchema = v.strictObject({
  /** The new secret; for an OAuth credential, the new client secret. */
  secret: McpCredentialSecretSchema,
  /**
   * Pins a credential stored before destinations existed. A pinned
   * credential keeps its destination; this must then be omitted or equal.
   */
  destination: v.optional(McpCredentialDestinationSchema),
  /** Only for an OAuth credential: changes to its pinned configuration. */
  oauth: v.optional(McpOAuthClientCredentialsRotationSchema),
});

export const DiscoverMcpAuthorizationInputSchema = v.strictObject({
  endpointUrl: McpEndpointSchema,
});

const McpMetadataListSchema = v.nullable(v.array(v.string()));

/**
 * What credential-free discovery found for an MCP endpoint, for an operator
 * to confirm before entering a client ID and secret.
 */
export const McpAuthorizationDiscoverySchema = v.object({
  endpointUrl: v.string(),
  resource: v.string(),
  resourceName: v.nullable(v.string()),
  resourceMetadataUrl: v.string(),
  resourceMetadataSource: v.picklist(["www_authenticate", "well_known"]),
  challengeScope: v.nullable(v.string()),
  scopesSupported: v.array(v.string()),
  authorizationServers: v.array(
    v.object({
      issuer: v.string(),
      tokenEndpoint: v.nullable(v.string()),
      metadataSource: v.nullable(v.picklist(["oauth", "oidc"])),
      tokenEndpointAuthMethodsSupported: McpMetadataListSchema,
      grantTypesSupported: McpMetadataListSchema,
      scopesSupported: McpMetadataListSchema,
      /** Null when OAO can request tokens from this server. */
      problem: v.nullable(
        v.picklist([
          "metadata_unavailable",
          "issuer_mismatch",
          "token_endpoint_missing",
          "token_endpoint_insecure",
          "token_endpoint_unreachable",
        ]),
      ),
    }),
  ),
});

/** Safe error codes of OAuth MCP credential failures. */
export const McpCredentialErrorCodeSchema = v.picklist([
  "authorization_discovery_failed",
  "resource_mismatch",
  "authorization_server_changed",
  "credential_token_failed",
  "credential_rejected",
  "insufficient_scope",
  "remote_forbidden",
]);

/** The result of testing an OAuth credential. The token itself is never returned. */
export const McpCredentialTestResultSchema = v.variant("ok", [
  v.object({
    ok: v.literal(true),
    expiresIn: v.nullable(v.number()),
    grantedScope: v.nullable(v.string()),
  }),
  v.object({ ok: v.literal(false), errorCode: McpCredentialErrorCodeSchema }),
]);

export const McpCredentialPolicySchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  latestVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  credentialId: IdSchema,
  exactOrigin: v.pipe(v.string(), v.url()),
  pathPrefix: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
  timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1_000)),
  maximumResponseBytes: v.pipe(v.number(), v.integer(), v.minValue(1_024)),
  /** Whether requests carry the X-OAO-* call identity headers. */
  forwardCallContext: v.boolean(),
  status: McpLifecycleStatusSchema,
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CreateMcpCredentialPolicyInputSchema = v.strictObject({
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  credentialId: IdSchema,
  exactOrigin: v.pipe(
    v.string(),
    v.url(),
    v.check((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.pathname === "/" &&
        !url.search &&
        !url.hash &&
        !url.username &&
        !url.password
      );
    }, "exactOrigin must be an HTTPS origin without a path, query, user information or fragment"),
  ),
  pathPrefix: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(1_024),
    v.check((value) => value.startsWith("/"), "pathPrefix must be absolute"),
  ),
  timeoutMs: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1_000), v.maxValue(120_000)),
    30_000,
  ),
  maximumResponseBytes: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1_024), v.maxValue(10_485_760)),
    1_048_576,
  ),
  /**
   * Sends the organization, project, session, run, tool-call, and run-key
   * identity to the approved MCP server as X-OAO-* headers. Off by default:
   * opting in discloses OAO identifiers to that server.
   */
  forwardCallContext: v.optional(v.boolean(), false),
});

export const McpToolsetToolSchema = v.object({
  remoteToolName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  description: v.pipe(v.string(), v.minLength(1), v.maxLength(2_000)),
  inputSchema: PublishedObjectSchema,
  outputSchema: v.nullable(PublishedObjectSchema),
  approval: v.picklist(["never", "always"]),
});

export const McpToolsetSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  latestVersionId: IdSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** The MCP server the toolset's version belongs to. */
  serverId: IdSchema,
  serverVersionId: IdSchema,
  status: McpLifecycleStatusSchema,
  tools: v.array(McpToolsetToolSchema),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CreateMcpToolsetInputSchema = v.strictObject({
  key: McpResourceKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  serverVersionId: IdSchema,
  tools: v.pipe(
    v.array(
      v.strictObject({
        remoteToolName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
        approval: v.optional(v.picklist(["never", "always"]), "always"),
      }),
    ),
    v.minLength(1),
    v.maxLength(64),
    v.check(
      (tools) =>
        new Set(tools.map((tool) => tool.remoteToolName)).size === tools.length,
      "toolset tool names must be unique",
    ),
  ),
});

export const ProjectModelProviderSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerType: ModelProviderTypeSchema,
  credentialConfigured: v.literal(true),
  credentialFingerprint: v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
  credentialVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

const ModelProviderKeySchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(120),
  v.regex(
    /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/u,
    "key must be lowercase and hyphen separated",
  ),
);

export const CreateProjectModelProviderInputSchema = v.strictObject({
  key: ModelProviderKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerType: ModelProviderTypeSchema,
  apiKey: v.pipe(v.string(), v.minLength(8), v.maxLength(4096)),
});

export const RotateProjectModelProviderCredentialInputSchema = v.strictObject({
  apiKey: v.pipe(v.string(), v.minLength(8), v.maxLength(4096)),
});

const SandboxDomainSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(253),
  v.regex(
    /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
    "domain must be a hostname or wildcard hostname",
  ),
);

const SandboxCidrSchema = v.pipe(
  v.string(),
  v.minLength(3),
  v.maxLength(64),
  v.regex(/^[0-9a-f:.]+\/[0-9]{1,3}$/u, "CIDR must include a prefix length"),
);

export const SandboxRestrictedEgressSchema = v.strictObject({
  allowedDomains: v.optional(v.array(SandboxDomainSchema), []),
  allowedCidrs: v.optional(v.array(SandboxCidrSchema), []),
});

export const SandboxProviderTypeSchema = v.picklist(["daytona", "boxd"]);
export type SandboxProviderType = v.InferOutput<
  typeof SandboxProviderTypeSchema
>;

/** Agents select a size. Only the worker may resolve an OAO-owned tool snapshot. */
export const BOXD_MACHINE_PRESETS = [
  { id: "bc3bf353-375d-4632-8d7c-60382b55806b", cpu: 1, memoryGiB: 4 },
  { id: "ffc7f03d-78ea-4457-a18e-c2f7b9901b23", cpu: 2, memoryGiB: 8 },
  { id: "cae885b3-b158-4509-9b14-7b289cc3efa9", cpu: 4, memoryGiB: 16 },
  { id: "573dda7f-5364-4747-9836-06663464f18b", cpu: 8, memoryGiB: 32 },
].map((preset) => ({
  ...preset,
  providerType: "boxd" as const,
  name: "boxd Linux",
  state: "active",
  available: true,
}));

export const BOXD_REGIONS = ["fra", "nyc"] as const;
export type BoxdRegion = (typeof BOXD_REGIONS)[number];
export const DEFAULT_BOXD_REGION = "fra" satisfies BoxdRegion;

export function isBoxdRegion(target: string): target is BoxdRegion {
  return BOXD_REGIONS.some((region) => region === target);
}

export function boxdConfigurationError(
  target: string | null,
  egress: {
    readonly allowedDomains?: readonly string[];
    readonly allowedCidrs?: readonly string[];
  },
): string | undefined {
  if (target !== null && !isBoxdRegion(target))
    return "Choose Frankfurt (fra) or New York (nyc) for boxd";
  const domains = egress.allowedDomains ?? [];
  const cidrs = egress.allowedCidrs ?? [];
  if (domains.length + cidrs.length > 256)
    return "boxd supports at most 256 egress entries";
  if (domains.some((domain) => domain === "none" || /^[0-9.]+$/u.test(domain)))
    return "Use hostnames for boxd domains and specify addresses as public IPv4 CIDRs";
  for (const cidr of cidrs) {
    const [address, prefix] = cidr.split("/");
    const octets = address?.split(".") ?? [];
    if (
      !prefix ||
      !/^(?:[1-9]|[12][0-9]|3[0-2])$/u.test(prefix) ||
      octets.length !== 4 ||
      octets.some(
        (value) =>
          !/^(?:0|[1-9][0-9]{0,2})$/u.test(value) || Number(value) > 255,
      )
    )
      return "boxd requires public IPv4 CIDRs";
    const ip = octets.reduce((n, value) => n * 256 + Number(value), 0);
    const size = 2 ** (32 - Number(prefix));
    if (ip % size !== 0) return "Use a network address for boxd CIDRs";
    // Reject ranges overlapping private, link-local, loopback and non-unicast addresses.
    for (const [base, bits] of [
      [0, 8],
      [0x0a000000, 8],
      [0x64400000, 10],
      [0x7f000000, 8],
      [0xa9fe0000, 16],
      [0xac100000, 12],
      [0xc0a80000, 16],
      [0xe0000000, 3],
    ] as const) {
      if (ip < base + 2 ** (32 - bits) && ip + size > base)
        return "boxd requires public IPv4 CIDRs";
    }
  }
  return undefined;
}

export const ProjectSandboxProviderSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: ProjectSandboxProviderKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerType: SandboxProviderTypeSchema,
  credentialConfigured: v.literal(true),
  credentialFingerprint: v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
  credentialVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  target: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  restrictedEgress: SandboxRestrictedEgressSchema,
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

/** Credential-free catalog entries. boxd presets have no saved disk or timestamps. */
export const SandboxSnapshotEntrySchema = v.variant("providerType", [
  v.object({
    id: IdSchema,
    providerType: v.literal("boxd"),
    name: v.string(),
    state: v.string(),
    available: v.boolean(),
    cpu: v.number(),
    memoryGiB: v.number(),
  }),
  v.object({
    id: IdSchema,
    providerType: v.literal("daytona"),
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
    state: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
    available: v.boolean(),
    imageName: v.nullable(v.pipe(v.string(), v.maxLength(500))),
    general: v.boolean(),
    cpu: v.pipe(v.number(), v.minValue(0)),
    gpu: v.pipe(v.number(), v.minValue(0)),
    memoryGiB: v.pipe(v.number(), v.minValue(0)),
    diskGiB: v.pipe(v.number(), v.minValue(0)),
    regionIds: v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    sandboxClass: v.nullable(
      v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
    ),
    createdAt: TimestampSchema,
    updatedAt: TimestampSchema,
    lastUsedAt: v.nullable(TimestampSchema),
  }),
]);

export const CreateProjectSandboxProviderInputSchema = v.pipe(
  v.strictObject({
    key: ProjectSandboxProviderKeySchema,
    displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    providerType: SandboxProviderTypeSchema,
    apiKey: v.pipe(v.string(), v.minLength(8), v.maxLength(4096)),
    target: v.optional(
      v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
      null,
    ),
    restrictedEgress: v.optional(SandboxRestrictedEgressSchema, {
      allowedDomains: [],
      allowedCidrs: [],
    }),
  }),
  v.check(
    (input) =>
      input.providerType !== "boxd" ||
      !boxdConfigurationError(input.target, input.restrictedEgress),
    "Invalid boxd region or egress policy",
  ),
  v.transform((input) =>
    input.providerType === "boxd"
      ? { ...input, target: input.target ?? DEFAULT_BOXD_REGION }
      : input,
  ),
);

export const RotateProjectSandboxProviderCredentialInputSchema = v.strictObject(
  {
    apiKey: v.pipe(v.string(), v.minLength(8), v.maxLength(4096)),
  },
);

export const UpdateProjectSandboxProviderConfigurationInputSchema =
  v.strictObject({
    target: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    restrictedEgress: SandboxRestrictedEgressSchema,
  });

const PRODUCT_EVENT_KINDS: readonly string[] = ProductEventKindSchema.options;

/** An exact product-event kind, or a family wildcard such as `run.*`. */
export const EventWebhookKindFilterSchema = v.pipe(
  v.string(),
  v.maxLength(120),
  v.check(
    (value) =>
      value.endsWith(".*")
        ? /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*\.\*$/u.test(value) &&
          PRODUCT_EVENT_KINDS.some((kind) =>
            kind.startsWith(value.slice(0, -1)),
          )
        : PRODUCT_EVENT_KINDS.includes(value),
    "event kinds must be product event kinds or family wildcards such as run.*",
  ),
);

const EventWebhookEndpointSchema = v.pipe(
  v.string(),
  v.maxLength(2_048),
  v.url(),
  v.check((value) => {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      !url.hash
    );
  }, "Webhook endpoint must be an HTTPS URL without user information or a fragment"),
);

/**
 * A Standard Webhooks signing secret: `whsec_` followed by base64 encoding
 * 24 to 64 random bytes. OAO stores it encrypted and never returns it.
 */
export const EventWebhookSigningSecretSchema = v.pipe(
  v.string(),
  v.regex(
    /^whsec_[A-Za-z0-9+/]+={0,2}$/u,
    "signing secret must start with whsec_",
  ),
  v.check((value) => {
    try {
      const bytes = atob(value.slice(6)).length;
      return bytes >= 24 && bytes <= 64;
    } catch {
      return false;
    }
  }, "signing secret must encode 24 to 64 bytes"),
);

const EventWebhookDisplayNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(200),
);

const EventWebhookKindsSchema = v.nullable(
  v.pipe(
    v.array(EventWebhookKindFilterSchema),
    v.minLength(1),
    v.maxLength(100),
  ),
);

export const EventWebhookStatusSchema = v.picklist([
  "active",
  "failing",
  "disabled",
]);

export const EventWebhookSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  projectId: IdSchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  endpointUrl: v.pipe(v.string(), v.maxLength(2_048)),
  enabled: v.boolean(),
  disabledReason: v.nullable(v.picklist(["user", "endpoint_gone"])),
  eventKinds: v.nullable(v.array(v.string())),
  includeMessageContent: v.boolean(),
  credentialConfigured: v.literal(true),
  credentialFingerprint: v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
  credentialVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  /** While set, deliveries are also signed with the previous secret. */
  previousCredentialExpiresAt: v.nullable(TimestampSchema),
  status: EventWebhookStatusSchema,
  /** Project position of the last event this endpoint acknowledged or filtered out. */
  deliveredPosition: v.pipe(v.string(), v.regex(/^\d+$/u)),
  /** The same opaque cursor format as the SSE `id` field. */
  cursor: v.string(),
  pendingEvents: v.pipe(v.number(), v.integer(), v.minValue(0)),
  consecutiveFailures: v.pipe(v.number(), v.integer(), v.minValue(0)),
  nextAttemptAt: TimestampSchema,
  lastAttemptAt: v.nullable(TimestampSchema),
  lastSuccessAt: v.nullable(TimestampSchema),
  lastFailureAt: v.nullable(TimestampSchema),
  lastResponseStatus: v.nullable(v.pipe(v.number(), v.integer())),
  lastErrorCode: v.nullable(v.string()),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

export const CreateEventWebhookInputSchema = v.strictObject({
  displayName: EventWebhookDisplayNameSchema,
  endpointUrl: EventWebhookEndpointSchema,
  signingSecret: EventWebhookSigningSecretSchema,
  eventKinds: v.optional(EventWebhookKindsSchema, null),
  includeMessageContent: v.optional(v.boolean(), false),
  /** `now` skips existing events; `beginning` replays the project's full history. */
  deliverFrom: v.optional(v.picklist(["now", "beginning"]), "now"),
  enabled: v.optional(v.boolean(), true),
});

export const UpdateEventWebhookInputSchema = v.pipe(
  v.strictObject({
    displayName: v.optional(EventWebhookDisplayNameSchema),
    endpointUrl: v.optional(EventWebhookEndpointSchema),
    eventKinds: v.optional(EventWebhookKindsSchema),
    includeMessageContent: v.optional(v.boolean()),
    enabled: v.optional(v.boolean()),
  }),
  v.check(
    (value) => Object.values(value).some((field) => field !== undefined),
    "at least one field must change",
  ),
);

export const RotateEventWebhookCredentialInputSchema = v.strictObject({
  signingSecret: EventWebhookSigningSecretSchema,
  /** How long deliveries stay signed with the previous secret too; 0 ends it at once. */
  previousCredentialTtlSeconds: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(604_800)),
    86_400,
  ),
});

const S3EndpointSchema = v.pipe(
  v.string(),
  v.maxLength(2048),
  v.url(),
  v.check(
    (value) => ["http:", "https:"].includes(new URL(value).protocol),
    "endpoint must use HTTP or HTTPS",
  ),
);

const S3ObjectPrefixSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(512),
  v.check(
    (value) =>
      !value.startsWith("/") &&
      !value.endsWith("/") &&
      !value.includes("\\") &&
      value
        .split("/")
        .every((segment) => segment && segment !== "." && segment !== ".."),
    "object prefix must be a safe relative path",
  ),
);

export const ProjectStorageProviderSchema = v.object({
  id: IdSchema,
  organizationId: IdSchema,
  key: ProjectSandboxProviderKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerType: v.literal("s3"),
  endpoint: v.nullable(S3EndpointSchema),
  region: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  bucket: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  prefix: v.nullable(S3ObjectPrefixSchema),
  forcePathStyle: v.boolean(),
  default: v.boolean(),
  credentialConfigured: v.literal(true),
  credentialFingerprint: v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
  credentialVersion: v.pipe(v.number(), v.integer(), v.minValue(1)),
  createdByPrincipalId: IdSchema,
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});

const S3CredentialFields = {
  accessKeyId: v.pipe(v.string(), v.minLength(3), v.maxLength(512)),
  secretAccessKey: v.pipe(v.string(), v.minLength(8), v.maxLength(4096)),
  sessionToken: v.optional(
    v.pipe(v.string(), v.minLength(1), v.maxLength(8192)),
  ),
};

export const CreateProjectStorageProviderInputSchema = v.strictObject({
  key: ProjectSandboxProviderKeySchema,
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerType: v.literal("s3"),
  endpoint: v.nullable(S3EndpointSchema),
  region: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  bucket: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  prefix: v.nullable(S3ObjectPrefixSchema),
  forcePathStyle: v.boolean(),
  setDefault: v.optional(v.boolean(), true),
  ...S3CredentialFields,
});

export const RotateProjectStorageProviderCredentialInputSchema =
  v.strictObject(S3CredentialFields);

const UsdPerMillionSchema = v.pipe(
  v.number(),
  v.finite(),
  v.minValue(0),
  v.maxValue(99_999_999),
);

const ModelPriceTierEntries = {
  inputUsdPerMillion: UsdPerMillionSchema,
  cachedInputUsdPerMillion: UsdPerMillionSchema,
  cacheWriteUsdPerMillion: UsdPerMillionSchema,
  outputUsdPerMillion: UsdPerMillionSchema,
};

const ModelPriceLongContextSchema = v.strictObject({
  aboveInputTokens: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(1),
    v.maxValue(Number.MAX_SAFE_INTEGER),
  ),
  ...ModelPriceTierEntries,
});

/** What a model preset charges, per one million tokens in USD. */
export const ModelPriceRatesSchema = v.strictObject({
  ...ModelPriceTierEntries,
  longContext: v.optional(v.nullable(ModelPriceLongContextSchema), null),
});

/** One entry of a preset's append-only price history. */
export const ModelPresetPriceSchema = v.object({
  id: IdSchema,
  presetId: IdSchema,
  ...ModelPriceTierEntries,
  longContext: v.nullable(ModelPriceLongContextSchema),
  validFrom: TimestampSchema,
  createdByPrincipalId: v.nullable(IdSchema),
  createdAt: TimestampSchema,
});

/** Adds a price to a preset's history, starting now or at a later time. */
export const SetModelPresetPriceInputSchema = v.strictObject({
  ...ModelPriceRatesSchema.entries,
  validFrom: v.optional(TimestampSchema),
});

/** The largest context window, in tokens, a preset can set. */
export const MODEL_PRESET_CONTEXT_WINDOW_MAX = 10_000_000;
/** The smallest context window, in tokens, a preset can set. */
export const MODEL_PRESET_CONTEXT_WINDOW_MIN = 1_024;
/** The largest output limit, in tokens, a preset can set. */
export const MODEL_PRESET_MAX_OUTPUT_TOKENS_MAX = 1_000_000;

const ModelContextWindowSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(MODEL_PRESET_CONTEXT_WINDOW_MIN),
  v.maxValue(MODEL_PRESET_CONTEXT_WINDOW_MAX),
);

const ModelMaxOutputTokensSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MODEL_PRESET_MAX_OUTPUT_TOKENS_MAX),
);

const ModelMaxPromptCachePrefixCharsSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(1),
  v.maxValue(MODEL_PRESET_MAX_PROMPT_CACHE_PREFIX_CHARS_MAX),
);

/** Extended prompt cache lifetimes a model preset can request from its provider. */
export const PROMPT_CACHE_TTLS = ["1h", "12h", "24h"] as const;
export const PromptCacheTtlSchema = v.picklist(PROMPT_CACHE_TTLS);

const ModelPresetLimitEntries = {
  /**
   * The tokens a model call may hold, input and output together. Flue
   * compacts a conversation once a call passes it minus an output reserve.
   */
  contextWindow: v.nullable(ModelContextWindowSchema),
  /** The most output tokens, reasoning included, a model call may write. */
  maxOutputTokens: v.nullable(ModelMaxOutputTokensSchema),
  /**
   * The longest cached start (`promptCache.prefixChars`), in JavaScript string
   * length, allowed when starting a session on this preset. Null keeps OAO's
   * default ({@link PROMPT_CACHE_PREFIX_MAX_LENGTH}).
   */
  maxPromptCachePrefixChars: v.nullable(ModelMaxPromptCachePrefixCharsSchema),
  /**
   * Extended prompt cache lifetime requested from the provider. Null keeps the
   * provider's default lifetime.
   */
  promptCacheTtl: v.nullable(PromptCacheTtlSchema),
};

function outputFitsContextWindow(limits: {
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
}): boolean {
  return (
    limits.contextWindow === null ||
    limits.maxOutputTokens === null ||
    limits.maxOutputTokens <= limits.contextWindow
  );
}

/**
 * A preset's own context window, output limit, prompt cache prefix limit, and
 * prompt cache lifetime. A null one leaves the model's catalog value or
 * provider default in place.
 */
export const ModelPresetLimitValueEntries = {
  contextWindow: v.optional(ModelPresetLimitEntries.contextWindow, null),
  maxOutputTokens: v.optional(ModelPresetLimitEntries.maxOutputTokens, null),
  maxPromptCachePrefixChars: v.optional(
    ModelPresetLimitEntries.maxPromptCachePrefixChars,
    null,
  ),
  promptCacheTtl: v.optional(ModelPresetLimitEntries.promptCacheTtl, null),
};

export const ModelPresetLimitValuesSchema = v.pipe(
  v.strictObject(ModelPresetLimitValueEntries),
  v.check(
    (limits) => outputFitsContextWindow(limits),
    "maxOutputTokens must not be larger than contextWindow",
  ),
);

/** One entry of a preset's append-only limits history; the latest applies. */
export const ModelPresetLimitsSchema = v.object({
  id: IdSchema,
  presetId: IdSchema,
  ...ModelPresetLimitEntries,
  createdByPrincipalId: v.nullable(IdSchema),
  createdAt: TimestampSchema,
});

/** Replaces a preset's limits from the next run on; null clears one. */
export const SetModelPresetLimitsInputSchema = ModelPresetLimitValuesSchema;

const UsageTotalsEntries = {
  modelCalls: v.number(),
  inputTokens: v.number(),
  cacheReadTokens: v.number(),
  cacheWriteTokens: v.number(),
  outputTokens: v.number(),
  /** Millionths of a USD. */
  costMicrounits: v.number(),
  /** Model calls that used tokens but had no price, so the cost leaves them out. */
  unpricedCalls: v.number(),
};

/** A cost split by the kind of token; null when a charged call has no split recorded. */
const CostByKindEntries = {
  costByKind: v.nullable(
    v.object({
      inputMicrounits: v.number(),
      cacheReadMicrounits: v.number(),
      cacheWriteMicrounits: v.number(),
      outputMicrounits: v.number(),
    }),
  ),
};

export const CostProvenanceSchema = v.picklist([
  "provider_observed",
  "estimated",
  "unpriced",
  "unavailable",
]);

const CacheRetentionTelemetryEntries = {
  /** In-session cache read tokens after an idle gap of at most 5 minutes. */
  cacheRead5mTokens: v.number(),
  /** In-session cache read tokens after an idle gap between 5 minutes and 1 hour. */
  cacheRead1hTokens: v.number(),
  /** In-session cache read tokens after an idle gap longer than 1 hour. */
  cacheReadOver1hTokens: v.number(),
  /** Calls with cache read tokens after an in-session idle gap longer than 5 minutes. */
  longCacheHitCalls: v.number(),
  /** Provider-reported 5-minute cache write tokens (Anthropic, Bedrock, OpenRouter Claude). */
  cacheWrite5mTokens: v.number(),
  /** Provider-reported 1-hour cache write tokens (Anthropic, Bedrock, OpenRouter Claude). */
  cacheWrite1hTokens: v.number(),
};

/** What a session and the delegates it started used and cost, and where the time went. */
export const SessionUsageSchema = v.object({
  sessionId: IdSchema,
  sessionCount: v.number(),
  costProvenance: CostProvenanceSchema,
  ...UsageTotalsEntries,
  ...CostByKindEntries,
  ...CacheRetentionTelemetryEntries,
  time: v.object({
    startedAt: v.nullable(TimestampSchema),
    completedAt: v.nullable(TimestampSchema),
    /** First run start to last run end, including any wait between runs. */
    wallMs: v.number(),
    /** Time at least one run was active. */
    activeMs: v.number(),
    /** Time at least one model call was running. */
    modelMs: v.number(),
    /**
     * Time at least one tool was running. An approval wait is left out, and a
     * delegate's tool call too, since its child session's time counts itself.
     */
    toolMs: v.number(),
  }),
  byAgent: v.array(
    v.object({
      agentId: IdSchema,
      agentName: v.string(),
      sessionCount: v.number(),
      modelMs: v.number(),
      ...UsageTotalsEntries,
      ...CostByKindEntries,
    }),
  ),
  byModel: v.array(
    v.object({
      modelPreset: v.nullable(v.string()),
      model: v.string(),
      modelMs: v.number(),
      ...UsageTotalsEntries,
      ...CostByKindEntries,
    }),
  ),
});

export const ProjectUsageGroupSchema = v.picklist([
  "hour",
  "day",
  "agent",
  "model",
]);

/** A project's model usage over a period, one row per hour, day, agent, or model. */
export const ProjectUsageSchema = v.object({
  from: TimestampSchema,
  to: TimestampSchema,
  groupBy: ProjectUsageGroupSchema,
  totals: v.object({ sessionCount: v.number(), ...UsageTotalsEntries }),
  data: v.array(
    v.object({
      key: v.string(),
      label: v.string(),
      sessionCount: v.number(),
      ...UsageTotalsEntries,
    }),
  ),
});

export const ProjectUsageBucketSchema = v.picklist(["hour", "day"]);
export const PromptCacheTtlBucketSchema = v.picklist([
  "default",
  "1h",
  "12h",
  "24h",
]);

const ProjectUsageDashboardMetricsEntries = {
  failedCalls: v.number(),
  cacheHitRate: v.nullable(v.number()),
  cachedCalls: v.number(),
  cacheSavingsCalls: v.number(),
  estimatedCacheSavingsMicrounits: v.nullable(v.number()),
  ...UsageTotalsEntries,
  ...CostByKindEntries,
  ...CacheRetentionTelemetryEntries,
};

export const ProjectUsageDashboardSeriesPointSchema = v.object({
  bucketStart: TimestampSchema,
  label: v.string(),
  runsStarted: v.number(),
  ...ProjectUsageDashboardMetricsEntries,
});

export const ProjectUsageDashboardCacheTtlRowSchema = v.object({
  ttl: PromptCacheTtlBucketSchema,
  modelCalls: v.number(),
  inputTokens: v.number(),
  cacheReadTokens: v.number(),
  cacheWriteTokens: v.number(),
  outputTokens: v.number(),
  cacheHitRate: v.nullable(v.number()),
  costMicrounits: v.number(),
  cacheWriteCostMicrounits: v.nullable(v.number()),
  cachedCalls: v.number(),
  cacheSavingsCalls: v.number(),
  estimatedCacheSavingsMicrounits: v.nullable(v.number()),
  ...CacheRetentionTelemetryEntries,
});

export const ProjectUsageDashboardAgentRowSchema = v.object({
  agentId: IdSchema,
  agentName: v.string(),
  runsStarted: v.number(),
  ...ProjectUsageDashboardMetricsEntries,
});

export const ProjectUsageDashboardModelRowSchema = v.object({
  modelPreset: v.nullable(v.string()),
  model: v.string(),
  ...ProjectUsageDashboardMetricsEntries,
});

/** Pre-aggregated project cost and prompt cache dashboard over a period. */
export const ProjectUsageDashboardSchema = v.object({
  from: TimestampSchema,
  to: TimestampSchema,
  bucket: ProjectUsageBucketSchema,
  filters: v.object({
    agentId: v.nullable(IdSchema),
    model: v.nullable(v.string()),
  }),
  availableModels: v.array(v.string()),
  summary: v.object({
    runsStarted: v.number(),
    callsPerHour: v.number(),
    averageCallMs: v.nullable(v.number()),
    totalPromptTokens: v.number(),
    ...ProjectUsageDashboardMetricsEntries,
  }),
  series: v.array(ProjectUsageDashboardSeriesPointSchema),
  byCacheTtl: v.array(ProjectUsageDashboardCacheTtlRowSchema),
  byAgent: v.array(ProjectUsageDashboardAgentRowSchema),
  byModel: v.array(ProjectUsageDashboardModelRowSchema),
});

export const ModelPresetSchema = v.object({
  id: v.nullable(IdSchema),
  organizationId: v.nullable(IdSchema),
  projectId: v.nullable(IdSchema),
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  origin: ModelPresetOriginSchema,
  providerId: v.nullable(IdSchema),
  providerType: v.nullable(ModelProviderTypeSchema),
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  routing: ModelRoutingPolicySchema,
  settings: v.nullable(ModelGenerationSettingsSchema),
  hosted: v.boolean(),
  available: v.boolean(),
  createdByPrincipalId: v.nullable(IdSchema),
  createdAt: v.nullable(TimestampSchema),
  /** The price in effect now; null when none is set. */
  price: v.optional(v.nullable(ModelPresetPriceSchema)),
  /** The limits in effect now; null when none were ever set. */
  limits: v.optional(v.nullable(ModelPresetLimitsSchema)),
  /** Extended prompt cache lifetimes this preset's provider/model supports. */
  promptCacheTtls: v.optional(v.array(PromptCacheTtlSchema)),
});

export const CreateModelPresetInputSchema = v.strictObject({
  key: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(120),
    v.regex(
      MODEL_PRESET_KEY_PATTERN,
      "key must be lowercase, hyphen separated, and end with a version suffix such as -v1",
    ),
  ),
  displayName: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  providerId: IdSchema,
  model: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(300),
    v.regex(
      /^(?:openrouter(?:-eu)?\/(?:@preset\/)?[a-zA-Z0-9~][a-zA-Z0-9._:~/-]*|(?:openai|anthropic|xai|bedrock)\/[a-z0-9~][a-z0-9._:~/-]*)$/u,
      "model must be an approved OpenRouter, OpenRouter EU, OpenAI, Anthropic, xAI, or Bedrock model or OpenRouter preset reference",
    ),
  ),
  routing: v.optional(ModelRoutingPolicySchema, {}),
  settings: v.optional(v.nullable(ModelGenerationSettingsSchema), null),
  /** The preset's first price. Later changes add to its price history. */
  price: v.optional(v.nullable(ModelPriceRatesSchema), null),
  /** The preset's first limits. Later changes add to its limits history. */
  limits: v.optional(v.nullable(ModelPresetLimitValuesSchema), null),
});

/** Safe, credential-free metadata for one provider catalog model or preset. */
export const ModelCatalogEntrySchema = v.object({
  providerType: ModelProviderTypeSchema,
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  catalogId: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  contextWindow: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  maxOutputTokens: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0))),
  reasoning: v.boolean(),
  adaptiveThinking: v.optional(v.boolean()),
  thinkingCanBeDisabled: v.optional(v.boolean()),
  /** False for live-discovered models awaiting verified runtime metadata. Omitted means supported. */
  runtimeSupported: v.optional(v.boolean()),
  effortLevels: v.optional(
    v.array(v.picklist(["low", "medium", "high", "xhigh", "max"])),
  ),
  /** The provider's list price where OAO knows it, to prefill a new preset. */
  listPrice: v.optional(ModelPriceRatesSchema),
  /** Extended prompt cache lifetimes supported by this provider and model. */
  promptCacheTtls: v.optional(v.array(PromptCacheTtlSchema)),
  /** Suggested OpenRouter API format for a saved `@preset/<slug>`, when known. */
  suggestedApiFormat: v.optional(OpenRouterApiFormatSchema),
});

export function parseCreateProjectInput(input: unknown): CreateProjectInput {
  return v.parse(CreateProjectInputSchema, input);
}

export function parseCreateProjectMemberInput(
  input: unknown,
): CreateProjectMemberInput {
  return v.parse(CreateProjectMemberInputSchema, input);
}

export function parseSessionPromptCache(input: unknown): SessionPromptCache {
  return v.parse(SessionPromptCacheSchema, input);
}

export function parseSetModelPresetPriceInput(
  input: unknown,
): SetModelPresetPriceInput {
  return v.parse(SetModelPresetPriceInputSchema, input);
}

export function parseSetModelPresetLimitsInput(
  input: unknown,
): SetModelPresetLimitsInput {
  return v.parse(SetModelPresetLimitsInputSchema, input);
}

export function parseCreateModelPresetInput(
  input: unknown,
): CreateModelPresetInput {
  return v.parse(CreateModelPresetInputSchema, input);
}

export function parseCreateProjectModelProviderInput(
  input: unknown,
): CreateProjectModelProviderInput {
  return v.parse(CreateProjectModelProviderInputSchema, input);
}

export function parseRotateProjectModelProviderCredentialInput(
  input: unknown,
): RotateProjectModelProviderCredentialInput {
  return v.parse(RotateProjectModelProviderCredentialInputSchema, input);
}

export function parseCreateProjectSandboxProviderInput(
  input: unknown,
): CreateProjectSandboxProviderInput {
  return v.parse(CreateProjectSandboxProviderInputSchema, input);
}

export function parseRotateProjectSandboxProviderCredentialInput(
  input: unknown,
): RotateProjectSandboxProviderCredentialInput {
  return v.parse(RotateProjectSandboxProviderCredentialInputSchema, input);
}

export function parseUpdateProjectSandboxProviderConfigurationInput(
  input: unknown,
): UpdateProjectSandboxProviderConfigurationInput {
  return v.parse(UpdateProjectSandboxProviderConfigurationInputSchema, input);
}

export function parseCreateEventWebhookInput(
  input: unknown,
): CreateEventWebhookInput {
  return v.parse(CreateEventWebhookInputSchema, input);
}

export function parseUpdateEventWebhookInput(
  input: unknown,
): UpdateEventWebhookInput {
  return v.parse(UpdateEventWebhookInputSchema, input);
}

export function parseRotateEventWebhookCredentialInput(
  input: unknown,
): RotateEventWebhookCredentialInput {
  return v.parse(RotateEventWebhookCredentialInputSchema, input);
}

export function parseCreateProjectStorageProviderInput(
  input: unknown,
): CreateProjectStorageProviderInput {
  return v.parse(CreateProjectStorageProviderInputSchema, input);
}

export function parseRotateProjectStorageProviderCredentialInput(
  input: unknown,
): RotateProjectStorageProviderCredentialInput {
  return v.parse(RotateProjectStorageProviderCredentialInputSchema, input);
}

export function parseCreateMcpServerInput(
  input: unknown,
): CreateMcpServerInput {
  return v.parse(CreateMcpServerInputSchema, input);
}

export function parseDiscoverMcpServerInput(
  input: unknown,
): DiscoverMcpServerInput {
  return v.parse(DiscoverMcpServerInputSchema, input);
}

export function parseCreateMcpCredentialInput(
  input: unknown,
): CreateMcpCredentialInput {
  return v.parse(CreateMcpCredentialInputSchema, input);
}

export function parseDiscoverMcpAuthorizationInput(
  input: unknown,
): DiscoverMcpAuthorizationInput {
  return v.parse(DiscoverMcpAuthorizationInputSchema, input);
}

export function parseRotateMcpCredentialInput(
  input: unknown,
): RotateMcpCredentialInput {
  return v.parse(RotateMcpCredentialInputSchema, input);
}

export function parseCreateMcpCredentialPolicyInput(
  input: unknown,
): CreateMcpCredentialPolicyInput {
  return v.parse(CreateMcpCredentialPolicyInputSchema, input);
}

export function parseCreateMcpToolsetInput(
  input: unknown,
): CreateMcpToolsetInput {
  return v.parse(CreateMcpToolsetInputSchema, input);
}

export function parseModelRoutingPolicy(input: unknown): ModelRoutingPolicy {
  return v.parse(ModelRoutingPolicySchema, input);
}

export type ModelRoutingPolicy = v.InferOutput<typeof ModelRoutingPolicySchema>;
export type PublicPrincipal = v.InferOutput<typeof PublicPrincipalSchema>;
export type AuthLogoutResult = v.InferOutput<typeof AuthLogoutResultSchema>;
export type ModelPresetOrigin = v.InferOutput<typeof ModelPresetOriginSchema>;
export type ModelProviderType = v.InferOutput<typeof ModelProviderTypeSchema>;

/**
 * Provider types served by OpenRouter. `openrouter-eu` is the same API on
 * OpenRouter's EU host, which routes requests only to its shared provider
 * endpoints in Europe (or the account's own BYOK deployments) and fails
 * rather than leave the region; it shares OpenRouter's routing policy and
 * preset references.
 */
export type OpenRouterProviderType = Extract<
  ModelProviderType,
  "openrouter" | "openrouter-eu"
>;

export function isOpenRouterProviderType(
  providerType: string | null | undefined,
): providerType is OpenRouterProviderType {
  return providerType === "openrouter" || providerType === "openrouter-eu";
}
export type McpTransport = v.InferOutput<typeof McpTransportSchema>;
export type McpLifecycleStatus = v.InferOutput<typeof McpLifecycleStatusSchema>;
export type McpCredentialKind = v.InferOutput<typeof McpCredentialKindSchema>;
export type McpDiscoveredTool = v.InferOutput<typeof McpDiscoveredToolSchema>;
export type McpServer = v.InferOutput<typeof McpServerSchema>;
export type CreateMcpServerInput = v.InferOutput<
  typeof CreateMcpServerInputSchema
>;
export type DiscoverMcpServerInput = v.InferOutput<
  typeof DiscoverMcpServerInputSchema
>;
export type McpServerUsage = v.InferOutput<typeof McpServerUsageSchema>;
export type RemoveMcpServerResult = v.InferOutput<
  typeof RemoveMcpServerResultSchema
>;
export type McpCredential = v.InferOutput<typeof McpCredentialSchema>;
export type CreateMcpCredentialInput = v.InferOutput<
  typeof CreateMcpCredentialInputSchema
>;
export type RotateMcpCredentialInput = v.InferOutput<
  typeof RotateMcpCredentialInputSchema
>;
export type McpCredentialDestination = v.InferOutput<
  typeof McpCredentialDestinationSchema
>;
export type McpTokenEndpointAuthMethod = v.InferOutput<
  typeof McpTokenEndpointAuthMethodSchema
>;
export type McpOAuthClientCredentialsConfig = v.InferOutput<
  typeof McpOAuthClientCredentialsConfigSchema
>;
export type DiscoverMcpAuthorizationInput = v.InferOutput<
  typeof DiscoverMcpAuthorizationInputSchema
>;
export type McpAuthorizationDiscovery = v.InferOutput<
  typeof McpAuthorizationDiscoverySchema
>;
export type McpCredentialErrorCode = v.InferOutput<
  typeof McpCredentialErrorCodeSchema
>;
export type McpCredentialTestResult = v.InferOutput<
  typeof McpCredentialTestResultSchema
>;
export type McpCredentialPolicy = v.InferOutput<
  typeof McpCredentialPolicySchema
>;
export type CreateMcpCredentialPolicyInput = v.InferOutput<
  typeof CreateMcpCredentialPolicyInputSchema
>;
export type McpToolsetTool = v.InferOutput<typeof McpToolsetToolSchema>;
export type McpToolset = v.InferOutput<typeof McpToolsetSchema>;
export type CreateMcpToolsetInput = v.InferOutput<
  typeof CreateMcpToolsetInputSchema
>;
export type ProjectModelProvider = v.InferOutput<
  typeof ProjectModelProviderSchema
>;
export type CreateProjectModelProviderInput = v.InferOutput<
  typeof CreateProjectModelProviderInputSchema
>;
export type RotateProjectModelProviderCredentialInput = v.InferOutput<
  typeof RotateProjectModelProviderCredentialInputSchema
>;
export type SandboxRestrictedEgress = v.InferOutput<
  typeof SandboxRestrictedEgressSchema
>;
export type ProjectSandboxProvider = v.InferOutput<
  typeof ProjectSandboxProviderSchema
>;
export type SandboxSnapshotEntry = v.InferOutput<
  typeof SandboxSnapshotEntrySchema
>;
export type CreateProjectSandboxProviderInput = v.InferOutput<
  typeof CreateProjectSandboxProviderInputSchema
>;
export type RotateProjectSandboxProviderCredentialInput = v.InferOutput<
  typeof RotateProjectSandboxProviderCredentialInputSchema
>;
export type UpdateProjectSandboxProviderConfigurationInput = v.InferOutput<
  typeof UpdateProjectSandboxProviderConfigurationInputSchema
>;
export type EventWebhook = v.InferOutput<typeof EventWebhookSchema>;
export type EventWebhookStatus = v.InferOutput<typeof EventWebhookStatusSchema>;
export type CreateEventWebhookInput = v.InferOutput<
  typeof CreateEventWebhookInputSchema
>;
export type UpdateEventWebhookInput = v.InferOutput<
  typeof UpdateEventWebhookInputSchema
>;
export type RotateEventWebhookCredentialInput = v.InferOutput<
  typeof RotateEventWebhookCredentialInputSchema
>;
export type ProjectStorageProvider = v.InferOutput<
  typeof ProjectStorageProviderSchema
>;
export type CreateProjectStorageProviderInput = v.InferOutput<
  typeof CreateProjectStorageProviderInputSchema
>;
export type RotateProjectStorageProviderCredentialInput = v.InferOutput<
  typeof RotateProjectStorageProviderCredentialInputSchema
>;
export type ModelPreset = v.InferOutput<typeof ModelPresetSchema>;
export type PromptCacheTtl = v.InferOutput<typeof PromptCacheTtlSchema>;
export type OpenRouterApiFormat = v.InferOutput<
  typeof OpenRouterApiFormatSchema
>;
export type OpenRouterModelGenerationSettings = v.InferOutput<
  typeof OpenRouterModelGenerationSettingsSchema
>;
export type ModelGenerationSettings = v.InferOutput<
  typeof ModelGenerationSettingsSchema
>;
export type CreateModelPresetInput = v.InferOutput<
  typeof CreateModelPresetInputSchema
>;
export type ModelCatalogEntry = v.InferOutput<typeof ModelCatalogEntrySchema>;
export type ModelPriceRates = v.InferOutput<typeof ModelPriceRatesSchema>;
export type ModelPresetPrice = v.InferOutput<typeof ModelPresetPriceSchema>;
export type SetModelPresetPriceInput = v.InferOutput<
  typeof SetModelPresetPriceInputSchema
>;
export type ModelPresetLimitValues = v.InferOutput<
  typeof ModelPresetLimitValuesSchema
>;
export type ModelPresetLimits = v.InferOutput<typeof ModelPresetLimitsSchema>;
export type SetModelPresetLimitsInput = v.InferOutput<
  typeof SetModelPresetLimitsInputSchema
>;
export type CostProvenance = v.InferOutput<typeof CostProvenanceSchema>;
export type SessionUsage = v.InferOutput<typeof SessionUsageSchema>;
export type ProjectUsageGroup = v.InferOutput<typeof ProjectUsageGroupSchema>;
export type ProjectUsage = v.InferOutput<typeof ProjectUsageSchema>;
export type ProjectUsageBucket = v.InferOutput<typeof ProjectUsageBucketSchema>;
export type PromptCacheTtlBucket = v.InferOutput<
  typeof PromptCacheTtlBucketSchema
>;
export type ProjectUsageDashboardSeriesPoint = v.InferOutput<
  typeof ProjectUsageDashboardSeriesPointSchema
>;
export type ProjectUsageDashboardCacheTtlRow = v.InferOutput<
  typeof ProjectUsageDashboardCacheTtlRowSchema
>;
export type ProjectUsageDashboardAgentRow = v.InferOutput<
  typeof ProjectUsageDashboardAgentRowSchema
>;
export type ProjectUsageDashboardModelRow = v.InferOutput<
  typeof ProjectUsageDashboardModelRowSchema
>;
export type ProjectUsageDashboard = v.InferOutput<
  typeof ProjectUsageDashboardSchema
>;

// ---------------------------------------------------------------------------
// Organization configuration backups
// ---------------------------------------------------------------------------

/** Identifies an OAO organization configuration backup file. */
export const CONFIGURATION_BACKUP_FORMAT = "oao.organization-configuration";
export const CONFIGURATION_BACKUP_FORMAT_VERSION = 1;

const BackupNameSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(200));
const BackupKeySchema = v.pipe(v.string(), v.minLength(1), v.maxLength(120));
const BackupVersionSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const BackupHashSchema = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
/** The 12-character fingerprint the console shows, to recognise the original key. */
const BackupFingerprintSchema = v.nullable(
  v.pipe(v.string(), v.regex(/^[a-f0-9]{12}$/u)),
);
const BackupLifecycleSchema = v.picklist(["active", "deprecated", "revoked"]);
const BackupJsonObjectSchema = v.record(v.string(), v.unknown());

/** Versions are listed in ascending order and numbered from 1 without gaps. */
function contiguousVersions<T extends { readonly version: number }>(
  versions: readonly T[],
): boolean {
  return versions.every((entry, index) => entry.version === index + 1);
}

const BackupModelProviderSchema = v.strictObject({
  id: IdSchema,
  key: ModelProviderKeySchema,
  displayName: BackupNameSchema,
  providerType: ModelProviderTypeSchema,
  archived: v.boolean(),
  credentialFingerprint: BackupFingerprintSchema,
});

const BackupSandboxProviderSchema = v.pipe(
  v.strictObject({
    id: IdSchema,
    key: ProjectSandboxProviderKeySchema,
    displayName: BackupNameSchema,
    providerType: SandboxProviderTypeSchema,
    target: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    restrictedEgress: v.strictObject({
      allowedDomains: v.array(SandboxDomainSchema),
      allowedCidrs: v.array(SandboxCidrSchema),
    }),
    credentialFingerprint: BackupFingerprintSchema,
  }),
  v.check(
    (input) =>
      input.providerType !== "boxd" ||
      !boxdConfigurationError(input.target, input.restrictedEgress),
    "Invalid boxd region or egress policy",
  ),
  v.transform((input) =>
    input.providerType === "boxd"
      ? { ...input, target: input.target ?? DEFAULT_BOXD_REGION }
      : input,
  ),
);

const BackupStorageProviderSchema = v.strictObject({
  id: IdSchema,
  key: ProjectSandboxProviderKeySchema,
  displayName: BackupNameSchema,
  providerType: v.literal("s3"),
  endpoint: v.nullable(S3EndpointSchema),
  region: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  bucket: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
  prefix: v.nullable(S3ObjectPrefixSchema),
  forcePathStyle: v.boolean(),
  default: v.boolean(),
  credentialFingerprint: BackupFingerprintSchema,
});

const BackupMcpServerSchema = v.strictObject({
  id: IdSchema,
  key: McpResourceKeySchema,
  displayName: BackupNameSchema,
  versions: v.pipe(
    v.array(
      v.strictObject({
        id: IdSchema,
        version: BackupVersionSchema,
        endpointUrl: McpEndpointSchema,
        transport: McpTransportSchema,
        status: BackupLifecycleSchema,
        contentHash: BackupHashSchema,
        tools: v.array(
          v.strictObject({
            name: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
            title: v.nullable(v.pipe(v.string(), v.maxLength(200))),
            description: v.pipe(v.string(), v.maxLength(2_000)),
            inputSchema: BackupJsonObjectSchema,
            outputSchema: v.nullable(BackupJsonObjectSchema),
            schemaHash: BackupHashSchema,
          }),
        ),
      }),
    ),
    v.minLength(1),
    v.check(contiguousVersions, "server versions must be numbered 1, 2, 3, …"),
  ),
});

const BackupMcpCredentialSchema = v.strictObject({
  id: IdSchema,
  key: McpResourceKeySchema,
  displayName: BackupNameSchema,
  kind: McpCredentialKindSchema,
  headerName: v.nullable(McpCredentialHeaderSchema),
  /** Absent in backups made before destinations were pinned. */
  destination: v.optional(v.nullable(McpCredentialDestinationSchema), null),
  /** The pinned OAuth configuration; the client secret is never included. */
  oauth: v.optional(
    v.nullable(
      v.strictObject({
        ...McpOAuthClientCredentialsConfigSchema.entries,
        tokenEndpointAuthMethod: McpTokenEndpointAuthMethodSchema,
        sendResource: v.boolean(),
      }),
    ),
    null,
  ),
  status: v.picklist(["active", "revoked"]),
  credentialFingerprint: BackupFingerprintSchema,
});

const BackupMcpCredentialPolicySchema = v.strictObject({
  id: IdSchema,
  key: McpResourceKeySchema,
  displayName: BackupNameSchema,
  versions: v.pipe(
    v.array(
      v.strictObject({
        id: IdSchema,
        version: BackupVersionSchema,
        credentialId: IdSchema,
        exactOrigin: v.pipe(v.string(), v.url()),
        pathPrefix: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
        timeoutMs: v.pipe(v.number(), v.integer(), v.minValue(1_000)),
        maximumResponseBytes: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1_024),
        ),
        /** Absent in backups made before call context could be forwarded. */
        forwardCallContext: v.optional(v.boolean(), false),
        status: BackupLifecycleSchema,
        contentHash: BackupHashSchema,
      }),
    ),
    v.minLength(1),
    v.check(contiguousVersions, "policy versions must be numbered 1, 2, 3, …"),
  ),
});

const BackupModelPresetSchema = v.strictObject({
  id: IdSchema,
  key: v.pipe(v.string(), v.minLength(1), v.maxLength(120)),
  displayName: BackupNameSchema,
  providerId: IdSchema,
  model: v.pipe(v.string(), v.minLength(1), v.maxLength(300)),
  routing: ModelRoutingPolicySchema,
  settings: v.nullable(ModelGenerationSettingsSchema),
  archived: v.boolean(),
  /** The price history. Backups made before prices existed leave it out. */
  prices: v.optional(
    v.array(
      v.strictObject({
        id: IdSchema,
        ...ModelPriceTierEntries,
        longContext: v.nullable(ModelPriceLongContextSchema),
        validFrom: TimestampSchema,
      }),
    ),
    [],
  ),
  /** The limits history. Backups made before limits existed leave it out. */
  limits: v.optional(
    v.array(
      v.pipe(
        v.strictObject({
          id: IdSchema,
          contextWindow: ModelPresetLimitEntries.contextWindow,
          maxOutputTokens: ModelPresetLimitEntries.maxOutputTokens,
          /** Absent in backups made before cached prefix limits existed. */
          maxPromptCachePrefixChars: v.optional(
            ModelPresetLimitEntries.maxPromptCachePrefixChars,
            null,
          ),
          /** Absent in backups made before prompt cache lifetime existed. */
          promptCacheTtl: v.optional(
            ModelPresetLimitEntries.promptCacheTtl,
            null,
          ),
          createdAt: TimestampSchema,
        }),
        v.check(
          (limits) => outputFitsContextWindow(limits),
          "maxOutputTokens must not be larger than contextWindow",
        ),
      ),
    ),
    [],
  ),
});

const BackupSkillSchema = v.strictObject({
  id: IdSchema,
  key: BackupKeySchema,
  displayName: BackupNameSchema,
  disabled: v.boolean(),
  archived: v.boolean(),
  versions: v.pipe(
    v.array(
      v.strictObject({
        id: IdSchema,
        version: BackupVersionSchema,
        name: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
        description: v.pipe(v.string(), v.minLength(1), v.maxLength(1_024)),
        instructions: v.pipe(v.string(), v.minLength(1), v.maxLength(200_000)),
        license: v.nullable(v.pipe(v.string(), v.maxLength(500))),
        compatibility: v.nullable(v.pipe(v.string(), v.maxLength(500))),
        metadata: v.record(v.string(), v.string()),
        allowedTools: v.nullable(v.pipe(v.string(), v.maxLength(2_000))),
        status: BackupLifecycleSchema,
        files: v.array(
          v.strictObject({
            path: v.pipe(v.string(), v.minLength(1), v.maxLength(512)),
            contentType: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
            dataBase64: v.string(),
          }),
        ),
      }),
    ),
    v.minLength(1),
    v.check(contiguousVersions, "Skill versions must be numbered 1, 2, 3, …"),
  ),
});

const BackupMcpToolsetSchema = v.strictObject({
  id: IdSchema,
  key: McpResourceKeySchema,
  displayName: BackupNameSchema,
  versions: v.pipe(
    v.array(
      v.strictObject({
        id: IdSchema,
        version: BackupVersionSchema,
        serverVersionId: IdSchema,
        status: BackupLifecycleSchema,
        contentHash: BackupHashSchema,
        tools: v.array(
          v.strictObject({
            remoteToolName: v.pipe(
              v.string(),
              v.minLength(1),
              v.maxLength(200),
            ),
            approval: v.picklist(["never", "always"]),
          }),
        ),
      }),
    ),
    v.minLength(1),
    v.check(contiguousVersions, "toolset versions must be numbered 1, 2, 3, …"),
  ),
});

const BackupAgentSchema = v.strictObject({
  id: IdSchema,
  key: BackupKeySchema,
  name: BackupNameSchema,
  description: v.nullable(v.pipe(v.string(), v.maxLength(2_000))),
  archived: v.boolean(),
  versions: v.pipe(
    v.array(
      v.strictObject({
        id: IdSchema,
        version: BackupVersionSchema,
        publishedAt: TimestampSchema,
        /** The published configuration, exactly as stored; IDs refer to entries in this backup. */
        config: BackupJsonObjectSchema,
      }),
    ),
    v.minLength(1),
    v.check(contiguousVersions, "agent versions must be numbered 1, 2, 3, …"),
  ),
});

const BackupEventWebhookSchema = v.strictObject({
  id: IdSchema,
  displayName: BackupNameSchema,
  endpointUrl: v.pipe(v.string(), v.maxLength(2_048), v.url()),
  enabled: v.boolean(),
  disabledReason: v.nullable(v.picklist(["user", "endpoint_gone"])),
  eventKinds: v.nullable(v.array(EventWebhookKindFilterSchema)),
  includeMessageContent: v.boolean(),
  credentialFingerprint: BackupFingerprintSchema,
});

const BackupProjectSchema = v.strictObject({
  // Any slug a project can be created with.
  slug: ProjectSlugSchema,
  name: BackupNameSchema,
  modelPresets: v.array(BackupModelPresetSchema),
  skills: v.array(BackupSkillSchema),
  mcpToolsets: v.array(BackupMcpToolsetSchema),
  agents: v.array(BackupAgentSchema),
  eventWebhooks: v.array(BackupEventWebhookSchema),
});

/**
 * The configuration of one organization: its projects with their agents,
 * Skills, MCP toolsets, model presets, and event webhooks, and the shared
 * connections they use. Every version is kept with its lifecycle state.
 * Credentials are never included; restore asks for them.
 */
export const ConfigurationBackupSchema = v.strictObject({
  format: v.literal(CONFIGURATION_BACKUP_FORMAT),
  formatVersion: v.literal(CONFIGURATION_BACKUP_FORMAT_VERSION),
  exportedAt: TimestampSchema,
  organization: v.strictObject({
    slug: v.pipe(v.string(), v.minLength(1), v.maxLength(80)),
    name: BackupNameSchema,
  }),
  modelProviders: v.array(BackupModelProviderSchema),
  sandboxProviders: v.array(BackupSandboxProviderSchema),
  storageProviders: v.array(BackupStorageProviderSchema),
  mcpServers: v.array(BackupMcpServerSchema),
  mcpCredentials: v.array(BackupMcpCredentialSchema),
  mcpCredentialPolicies: v.array(BackupMcpCredentialPolicySchema),
  projects: v.array(BackupProjectSchema),
});

/** What a connection needs at restore, keyed by its ID in the backup. */
export const ConfigurationRestoreCredentialsSchema = v.strictObject({
  modelProviders: v.optional(
    v.record(IdSchema, v.pipe(v.string(), v.minLength(8), v.maxLength(4096))),
    {},
  ),
  sandboxProviders: v.optional(
    v.record(IdSchema, v.pipe(v.string(), v.minLength(8), v.maxLength(4096))),
    {},
  ),
  storageProviders: v.optional(
    v.record(IdSchema, v.strictObject(S3CredentialFields)),
    {},
  ),
  mcpCredentials: v.optional(
    v.record(IdSchema, v.pipe(v.string(), v.minLength(8), v.maxLength(16_384))),
    {},
  ),
  eventWebhooks: v.optional(
    v.record(IdSchema, EventWebhookSigningSecretSchema),
    {},
  ),
});

export const ConfigurationRestorePreviewInputSchema = v.strictObject({
  backup: ConfigurationBackupSchema,
});

export const ConfigurationRestoreInputSchema = v.strictObject({
  backup: ConfigurationBackupSchema,
  credentials: v.optional(ConfigurationRestoreCredentialsSchema, {}),
});

export const ConfigurationRestoreCredentialKindSchema = v.picklist([
  "model_provider",
  "sandbox_provider",
  "storage_provider",
  "mcp_credential",
  "event_webhook",
]);

const ConfigurationRestoreCountsSchema = v.strictObject({
  projects: v.number(),
  modelProviders: v.number(),
  sandboxProviders: v.number(),
  storageProviders: v.number(),
  mcpServers: v.number(),
  mcpCredentials: v.number(),
  mcpCredentialPolicies: v.number(),
  modelPresets: v.number(),
  skills: v.number(),
  skillVersions: v.number(),
  mcpToolsets: v.number(),
  agents: v.number(),
  agentVersions: v.number(),
  eventWebhooks: v.number(),
});

export const ConfigurationRestorePlanSchema = v.strictObject({
  organization: v.strictObject({ slug: v.string(), name: v.string() }),
  exportedAt: TimestampSchema,
  /** True when nothing blocks the restore once every required credential is given. */
  ready: v.boolean(),
  projects: v.array(
    v.strictObject({
      slug: v.string(),
      name: v.string(),
      action: v.picklist(["create", "use_empty_project", "blocked"]),
      projectId: v.nullable(IdSchema),
    }),
  ),
  /** Every connection whose key, secret, or signing key must be entered. */
  requiredCredentials: v.array(
    v.strictObject({
      kind: ConfigurationRestoreCredentialKindSchema,
      id: IdSchema,
      key: v.nullable(v.string()),
      displayName: v.string(),
      providerType: v.nullable(v.string()),
      projectSlug: v.nullable(v.string()),
      credentialFingerprint: BackupFingerprintSchema,
    }),
  ),
  conflicts: v.array(v.strictObject({ kind: v.string(), message: v.string() })),
  warnings: v.array(v.string()),
  counts: ConfigurationRestoreCountsSchema,
});

export const ConfigurationRestoreResultSchema = v.strictObject({
  restored: v.literal(true),
  projects: v.array(
    v.strictObject({
      slug: v.string(),
      projectId: IdSchema,
      created: v.boolean(),
    }),
  ),
  counts: ConfigurationRestoreCountsSchema,
  warnings: v.array(v.string()),
});

export type ConfigurationBackup = v.InferOutput<
  typeof ConfigurationBackupSchema
>;
export type ConfigurationBackupProject =
  ConfigurationBackup["projects"][number];
export type ConfigurationRestoreCredentials = v.InferOutput<
  typeof ConfigurationRestoreCredentialsSchema
>;
/** Credentials as sent: groups without entries may be left out. */
export type ConfigurationRestoreCredentialsInput = v.InferInput<
  typeof ConfigurationRestoreCredentialsSchema
>;
export type ConfigurationRestoreInput = v.InferOutput<
  typeof ConfigurationRestoreInputSchema
>;
export type ConfigurationRestoreCredentialKind = v.InferOutput<
  typeof ConfigurationRestoreCredentialKindSchema
>;
export type ConfigurationRestorePlan = v.InferOutput<
  typeof ConfigurationRestorePlanSchema
>;
export type ConfigurationRestoreCounts = ConfigurationRestorePlan["counts"];
export type ConfigurationRestoreResult = v.InferOutput<
  typeof ConfigurationRestoreResultSchema
>;

export function parseConfigurationBackup(input: unknown): ConfigurationBackup {
  return v.parse(ConfigurationBackupSchema, input);
}

export function parseConfigurationRestoreInput(
  input: unknown,
): ConfigurationRestoreInput {
  return v.parse(ConfigurationRestoreInputSchema, input);
}

/** Counts of what a backup holds. */
export function configurationBackupCounts(
  backup: ConfigurationBackup,
): ConfigurationRestoreCounts {
  const projects = backup.projects;
  const sum = (count: (project: ConfigurationBackupProject) => number) =>
    projects.reduce((total, project) => total + count(project), 0);
  return {
    projects: projects.length,
    modelProviders: backup.modelProviders.length,
    sandboxProviders: backup.sandboxProviders.length,
    storageProviders: backup.storageProviders.length,
    mcpServers: backup.mcpServers.length,
    mcpCredentials: backup.mcpCredentials.length,
    mcpCredentialPolicies: backup.mcpCredentialPolicies.length,
    modelPresets: sum((project) => project.modelPresets.length),
    skills: sum((project) => project.skills.length),
    skillVersions: sum((project) =>
      project.skills.reduce((total, skill) => total + skill.versions.length, 0),
    ),
    mcpToolsets: sum((project) => project.mcpToolsets.length),
    agents: sum((project) => project.agents.length),
    agentVersions: sum((project) =>
      project.agents.reduce((total, agent) => total + agent.versions.length, 0),
    ),
    eventWebhooks: sum((project) => project.eventWebhooks.length),
  };
}

function uuidArray(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function objectArray(
  value: unknown,
): readonly Readonly<Record<string, unknown>>[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Readonly<Record<string, unknown>> =>
          entry !== null && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
}

type BackupAgent = ConfigurationBackupProject["agents"][number];
type BackupAgentVersion = BackupAgent["versions"][number];

/**
 * Orders a project's agent versions for publication: each agent's versions
 * stay in ascending order and every delegate comes before the coordinator
 * version that names it. Earlier original publication only breaks ties.
 * Returns undefined when versions delegate to each other in a cycle.
 */
export function agentVersionPublicationOrder(agents: readonly BackupAgent[]):
  | readonly {
      readonly agent: BackupAgent;
      readonly version: BackupAgentVersion;
    }[]
  | undefined {
  const entries = agents.flatMap((agent) =>
    agent.versions.map((version, position) => ({ agent, version, position })),
  );
  const ids = new Set(entries.map((entry) => entry.version.id));
  // A delegate that follows an agent needs that agent to have a published
  // version; earlier original publication orders the rest.
  const firstVersions = new Map(
    agents.flatMap((agent) =>
      agent.versions[0] ? [[agent.id, agent.versions[0].id] as const] : [],
    ),
  );
  const remaining = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const entry of entries) {
    const dependencies = new Set(
      objectArray(entry.version.config.delegates)
        .map((delegate) =>
          delegate.agentId === undefined
            ? String(delegate.agentVersionId)
            : (firstVersions.get(String(delegate.agentId)) ?? ""),
        )
        .filter((id) => ids.has(id)),
    );
    const previous = entry.agent.versions[entry.position - 1];
    if (previous) dependencies.add(previous.id);
    remaining.set(entry.version.id, dependencies.size);
    for (const dependency of dependencies)
      dependents.set(dependency, [
        ...(dependents.get(dependency) ?? []),
        entry.version.id,
      ]);
  }
  const byId = new Map(entries.map((entry) => [entry.version.id, entry]));
  const ready = entries.filter(
    (entry) => remaining.get(entry.version.id) === 0,
  );
  const order: { agent: BackupAgent; version: BackupAgentVersion }[] = [];
  while (ready.length > 0) {
    ready.sort(
      (left, right) =>
        left.version.publishedAt.localeCompare(right.version.publishedAt) ||
        left.version.version - right.version.version,
    );
    const next = ready.shift()!;
    order.push({ agent: next.agent, version: next.version });
    for (const id of dependents.get(next.version.id) ?? []) {
      const count = remaining.get(id)! - 1;
      remaining.set(id, count);
      if (count === 0) ready.push(byId.get(id)!);
    }
  }
  return order.length === entries.length ? order : undefined;
}

/**
 * Problems that make a backup impossible to restore as an exact copy:
 * duplicate IDs or live keys, and references to entries that are not in the
 * backup. Returns an empty list for a consistent backup.
 */
export function checkConfigurationBackupReferences(
  backup: ConfigurationBackup,
): readonly string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const unique = (id: string, label: string) => {
    if (ids.has(id)) problems.push(`${label} reuses the ID ${id}`);
    ids.add(id);
  };
  const uniqueKeys = (
    entries: readonly { readonly key: string; readonly archived?: boolean }[],
    label: string,
  ) => {
    const seen = new Set<string>();
    for (const entry of entries) {
      if (entry.archived) continue;
      if (seen.has(entry.key))
        problems.push(`${label} key ${entry.key} appears twice`);
      seen.add(entry.key);
    }
  };

  for (const provider of backup.modelProviders)
    unique(provider.id, "A model provider");
  for (const provider of backup.sandboxProviders)
    unique(provider.id, "A sandbox provider");
  for (const provider of backup.storageProviders)
    unique(provider.id, "A storage provider");
  uniqueKeys(backup.modelProviders, "Model provider");
  uniqueKeys(backup.sandboxProviders, "Sandbox provider");
  uniqueKeys(backup.storageProviders, "Storage provider");
  if (backup.storageProviders.filter((provider) => provider.default).length > 1)
    problems.push("More than one storage provider is the default");
  // A removed MCP resource frees its key, like an archived agent.
  const removed = <
    T extends { readonly versions: readonly { readonly status: string }[] },
  >(
    entries: readonly (T & { readonly key: string })[],
  ) =>
    entries.map((entry) => ({
      key: entry.key,
      archived: entry.versions.at(-1)?.status === "revoked",
    }));
  uniqueKeys(removed(backup.mcpServers), "MCP server");
  uniqueKeys(
    backup.mcpCredentials.map((credential) => ({
      key: credential.key,
      archived: credential.status === "revoked",
    })),
    "MCP credential",
  );
  uniqueKeys(removed(backup.mcpCredentialPolicies), "MCP credential policy");

  const serverVersions = new Map<string, readonly string[]>();
  for (const server of backup.mcpServers) {
    unique(server.id, `MCP server ${server.key}`);
    for (const version of server.versions) {
      unique(version.id, `MCP server ${server.key} version ${version.version}`);
      serverVersions.set(
        version.id,
        version.tools.map((tool) => tool.name),
      );
    }
  }
  const credentials = new Set<string>();
  for (const credential of backup.mcpCredentials) {
    unique(credential.id, `MCP credential ${credential.key}`);
    credentials.add(credential.id);
    if (
      (credential.kind === "api_key_header") !==
      (credential.headerName !== null)
    )
      problems.push(
        `MCP credential ${credential.key} needs a header name exactly when it is an API-key header`,
      );
    if (
      (credential.kind === "oauth_client_credentials") !==
      Boolean(credential.oauth)
    )
      problems.push(
        `MCP credential ${credential.key} needs an OAuth configuration exactly when it uses OAuth client credentials`,
      );
  }
  const policyVersions = new Set<string>();
  for (const policy of backup.mcpCredentialPolicies) {
    unique(policy.id, `MCP credential policy ${policy.key}`);
    for (const version of policy.versions) {
      unique(
        version.id,
        `MCP credential policy ${policy.key} version ${version.version}`,
      );
      policyVersions.add(version.id);
      if (!credentials.has(version.credentialId))
        problems.push(
          `MCP credential policy ${policy.key} version ${version.version} uses a credential that is not in the backup`,
        );
    }
  }
  const modelProviderTypes = new Map(
    backup.modelProviders.map((provider) => [
      provider.id,
      provider.providerType,
    ]),
  );
  const sandboxKeys = new Set(
    backup.sandboxProviders.map((provider) => provider.key),
  );
  const slugs = new Set<string>();

  for (const project of backup.projects) {
    const where = `In project ${project.slug},`;
    if (slugs.has(project.slug))
      problems.push(`Project ${project.slug} appears twice`);
    slugs.add(project.slug);
    const presetKeys = new Set<string>();
    for (const preset of project.modelPresets) {
      unique(preset.id, `${where} model preset ${preset.key}`);
      if (presetKeys.has(preset.key))
        problems.push(`${where} model preset key ${preset.key} appears twice`);
      presetKeys.add(preset.key);
      const providerType = modelProviderTypes.get(preset.providerId);
      if (!providerType)
        problems.push(
          `${where} model preset ${preset.key} uses a model provider that is not in the backup`,
        );
      else if (preset.settings !== null) {
        if ("apiFormat" in preset.settings) {
          if (
            !isOpenRouterProviderType(providerType) ||
            !preset.model.startsWith(`${providerType}/@preset/`)
          )
            problems.push(
              `${where} model preset ${preset.key} uses OpenRouter API format settings on a model that does not support them`,
            );
        } else if (isOpenRouterProviderType(providerType)) {
          problems.push(
            `${where} model preset ${preset.key} uses direct provider settings on an OpenRouter model`,
          );
        } else if (providerType === "bedrock") {
          problems.push(
            `${where} model preset ${preset.key} uses generation settings on a Bedrock model`,
          );
        } else if (providerType === "openai" && !("mode" in preset.settings)) {
          problems.push(
            `${where} model preset ${preset.key} uses non-OpenAI settings on an OpenAI model`,
          );
        } else if (
          providerType === "anthropic" &&
          !("thinking" in preset.settings)
        ) {
          problems.push(
            `${where} model preset ${preset.key} uses non-Anthropic settings on an Anthropic model`,
          );
        } else if (
          providerType === "xai" &&
          ("thinking" in preset.settings || "mode" in preset.settings)
        ) {
          problems.push(
            `${where} model preset ${preset.key} uses non-xAI settings on an xAI model`,
          );
        }
      }
      for (const price of preset.prices)
        unique(price.id, `${where} price of model preset ${preset.key}`);
    }
    uniqueKeys(project.skills, `${where} Skill`);
    uniqueKeys(removed(project.mcpToolsets), `${where} MCP toolset`);
    uniqueKeys(project.agents, `${where} agent`);
    const skillVersions = new Set<string>();
    const skills = new Set(project.skills.map((skill) => skill.id));
    for (const skill of project.skills) {
      unique(skill.id, `${where} Skill ${skill.key}`);
      for (const version of skill.versions) {
        unique(
          version.id,
          `${where} Skill ${skill.key} version ${version.version}`,
        );
        skillVersions.add(version.id);
      }
    }
    const toolsetVersions = new Set<string>();
    for (const toolset of project.mcpToolsets) {
      unique(toolset.id, `${where} MCP toolset ${toolset.key}`);
      for (const version of toolset.versions) {
        unique(
          version.id,
          `${where} MCP toolset ${toolset.key} version ${version.version}`,
        );
        toolsetVersions.add(version.id);
        const tools = serverVersions.get(version.serverVersionId);
        if (!tools) {
          problems.push(
            `${where} MCP toolset ${toolset.key} version ${version.version} uses an MCP server version that is not in the backup`,
          );
          continue;
        }
        for (const tool of version.tools)
          if (!tools.includes(tool.remoteToolName))
            problems.push(
              `${where} MCP toolset ${toolset.key} version ${version.version} selects ${tool.remoteToolName}, which its server version does not offer`,
            );
      }
    }
    const agentVersions = new Set<string>();
    const agents = new Set(project.agents.map((agent) => agent.id));
    for (const agent of project.agents) {
      unique(agent.id, `${where} agent ${agent.key}`);
      for (const version of agent.versions) {
        unique(
          version.id,
          `${where} agent ${agent.key} version ${version.version}`,
        );
        agentVersions.add(version.id);
      }
    }
    if (!agentVersionPublicationOrder(project.agents))
      problems.push(
        `${where} agent versions delegate to each other in a cycle`,
      );
    for (const agent of project.agents)
      for (const version of agent.versions) {
        const label = `${where} agent ${agent.key} version ${version.version}`;
        const config = version.config;
        for (const id of uuidArray(config.skillVersionIds))
          if (!skillVersions.has(id))
            problems.push(
              `${label} uses a Skill version that is not in this project's backup`,
            );
        for (const id of uuidArray(config.skillIds))
          if (!skills.has(id))
            problems.push(
              `${label} follows a Skill that is not in this project's backup`,
            );
        for (const binding of objectArray(config.mcpBindings)) {
          if (!toolsetVersions.has(String(binding.toolsetVersionId)))
            problems.push(
              `${label} uses an MCP toolset version that is not in this project's backup`,
            );
          if (!policyVersions.has(String(binding.credentialPolicyVersionId)))
            problems.push(
              `${label} uses an MCP credential policy version that is not in the backup`,
            );
        }
        for (const delegate of objectArray(config.delegates))
          if (delegate.agentId !== undefined) {
            if (!agents.has(String(delegate.agentId)))
              problems.push(
                `${label} follows a delegate agent that is not in this project's backup`,
              );
          } else if (!agentVersions.has(String(delegate.agentVersionId)))
            problems.push(
              `${label} delegates to an agent version that is not in this project's backup`,
            );
        // Only an enabled sandbox needs its provider; a disabled one may name
        // any key.
        const sandbox = config.sandbox;
        if (
          sandbox &&
          typeof sandbox === "object" &&
          !Array.isArray(sandbox) &&
          (sandbox as Record<string, unknown>).enabled === true &&
          typeof (sandbox as Record<string, unknown>).provider === "string" &&
          !sandboxKeys.has(
            (sandbox as Record<string, unknown>).provider as string,
          )
        )
          problems.push(
            `${label} uses the sandbox provider ${String((sandbox as Record<string, unknown>).provider)}, which is not in the backup`,
          );
      }
    for (const webhook of project.eventWebhooks)
      unique(webhook.id, `${where} event webhook ${webhook.displayName}`);
  }
  return problems;
}

// Private observability classifications never expand the public product feed.
export const OBSERVABILITY_LEVELS = [
  "debug",
  "info",
  "warning",
  "error",
  "fatal",
] as const;
export const OBSERVABILITY_TYPES = [
  ...ProductEventKindSchema.options,
  "run.failed",
  "run.timed_out",
  "run.completed",
  "run.cancelled",
  "api.internal_error",
  "runtime.job_failed",
  "runtime.unhandled_exception",
  "sandbox.recovery_failed",
  "tool_call.failed",
  "integration.test",
] as const;
export type ObservabilityType = (typeof OBSERVABILITY_TYPES)[number];
export type ObservabilityLevel = (typeof OBSERVABILITY_LEVELS)[number];
export const SentrySettingsSchema = v.strictObject({
  environment: v.pipe(v.string(), v.regex(/^(?!None$)[\w.-]{1,64}$/u)),
  minimumLevel: v.picklist(OBSERVABILITY_LEVELS),
  eventTypes: v.nullable(
    v.pipe(
      v.array(
        v.pipe(
          v.string(),
          v.check((value) =>
            OBSERVABILITY_TYPES.some(
              (type) => type === value || value === type.split(".")[0] + ".*",
            ),
          ),
        ),
      ),
      v.minLength(1),
      v.maxLength(100),
    ),
  ),
});
const sentrySlug = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_-]{1,128}$/u));
const SentryInputSchema = v.strictObject({
  ...SentrySettingsSchema.entries,
  dsn: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(2048),
      v.regex(/^https:\/\/[a-zA-Z0-9_-]{8,128}@[^@?#\s]+\/\d+$/u),
    ),
  ),
  destination: v.optional(
    v.strictObject({ organization: sentrySlug, project: sentrySlug }),
  ),
});
export type SentryInput = v.InferOutput<typeof SentryInputSchema>;
export function parseSentryInput(input: unknown): SentryInput {
  const parsed = v.parse(SentryInputSchema, input);
  if (parsed.dsn && parsed.destination)
    throw new TypeError("Choose one Sentry destination");
  return parsed;
}
export interface SentryStatus {
  configured: boolean;
  oauthAvailable: boolean;
  connection:
    | (v.InferOutput<typeof SentrySettingsSchema> & {
        destination: { organization: string; project: string } | null;
        fingerprint: string;
        version: number;
        lastDeliveredAt: string | null;
        lastError: string | null;
      })
    | null;
}
export interface SentryAuthorization {
  url: string;
  state: string;
}
export interface SentryExchange {
  code: string;
  state: string;
}
export interface SentryChoices {
  choices: string[];
}
export interface SentryTestResult {
  eventId: string;
}

/** Receiver-only MCP transport. The ID is public metadata, never a credential. */
export const FILE_REFERENCE_ID = /^oaofile_[a-f0-9]{64}$/u;
export const FILE_DELIVERY_HEADER = "X-OAO-File-Token";
export interface FileReference {
  readonly fileId: string;
  readonly name: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly sha256: string;
  readonly expiresAt: string;
}
export * from "./completions.js";
