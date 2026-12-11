/**
 * Writing a tool without writing its validator twice.
 *
 * A tool the agent will accept needs a JSON Schema and a `validate` function
 * that agrees with it. Written by hand they drift: the schema says a field is
 * required, the validator forgets, and a model's malformed call reaches
 * `execute` where it becomes a crash instead of a retry.
 *
 *   const weather = defineTool({
 *     name: "get_weather",
 *     description: "Current weather for a city.",
 *     input: { city: str({ required: true, max: 80 }) },
 *     run: async ({ city }) => fetchWeather(city),
 *   })
 *
 * The schema and the validator are generated from the same declaration, so
 * they cannot disagree. What the model is told and what is enforced are one
 * statement.
 *
 * This validates shape, not meaning. A city name that passes is a string of
 * the right length, not a real place — `run` still has to be careful with
 * what it was handed.
 */

const NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/** A string field. */
export function str({ required = false, min = 0, max = 4096, pattern = null, enum: choices = null, description = "" } = {}) {
  return { kind: "string", required, min, max, pattern, choices, description };
}

/** A whole number. */
export function int({ required = false, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER, description = "" } = {}) {
  return { kind: "integer", required, min, max, description };
}

/** A number, whole or not. */
export function num({ required = false, min = -Infinity, max = Infinity, description = "" } = {}) {
  return { kind: "number", required, min, max, description };
}

/** True or false. */
export function bool({ required = false, description = "" } = {}) {
  return { kind: "boolean", required, description };
}

/** A list of one field type. */
export function list(of, { required = false, max = 100, description = "" } = {}) {
  return { kind: "array", of, required, max, description };
}

/** The JSON Schema the model is shown. */
function toSchema(input) {
  const properties = {};
  const required = [];

  for (const [name, field] of Object.entries(input)) {
    if (field.required) required.push(name);
    const schema = { type: field.kind === "array" ? "array" : field.kind };
    if (field.description) schema.description = field.description;

    if (field.kind === "string") {
      if (field.min > 0) schema.minLength = field.min;
      if (Number.isFinite(field.max)) schema.maxLength = field.max;
      if (field.choices) schema.enum = field.choices;
      if (field.pattern) schema.pattern = String(field.pattern.source ?? field.pattern);
    } else if (field.kind === "integer" || field.kind === "number") {
      if (Number.isFinite(field.min)) schema.minimum = field.min;
      if (Number.isFinite(field.max)) schema.maximum = field.max;
    } else if (field.kind === "array") {
      schema.items = toSchema({ item: field.of }).properties.item;
      schema.maxItems = field.max;
    }
    properties[name] = schema;
  }

  // additionalProperties is false so a model inventing a field is a
  // validation failure it can be told about, not a silently ignored argument.
  return { type: "object", properties, required, additionalProperties: false };
}

/** Does one value satisfy one field? Returns null, or why not. */
function checkField(name, field, value) {
  if (value === undefined || value === null) {
    return field.required ? `${name} is required` : null;
  }

  if (field.kind === "string") {
    if (typeof value !== "string") return `${name} must be a string`;
    if (value.length < field.min) return `${name} must be at least ${field.min} characters`;
    if (value.length > field.max) return `${name} must be at most ${field.max} characters`;
    if (field.choices && !field.choices.includes(value)) return `${name} must be one of: ${field.choices.join(", ")}`;
    if (field.pattern && !new RegExp(field.pattern).test(value)) return `${name} is not in the expected format`;
    return null;
  }

  if (field.kind === "integer" || field.kind === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${name} must be a number`;
    if (field.kind === "integer" && !Number.isSafeInteger(value)) return `${name} must be a whole number`;
    if (value < field.min) return `${name} must be at least ${field.min}`;
    if (value > field.max) return `${name} must be at most ${field.max}`;
    return null;
  }

  if (field.kind === "boolean") {
    return typeof value === "boolean" ? null : `${name} must be true or false`;
  }

  if (field.kind === "array") {
    if (!Array.isArray(value)) return `${name} must be a list`;
    if (value.length > field.max) return `${name} may hold at most ${field.max} items`;
    for (const [index, item] of value.entries()) {
      const problem = checkField(`${name}[${index}]`, field.of, item);
      if (problem) return problem;
    }
    return null;
  }

  return `${name} has an unsupported type`;
}

/**
 * A tool the agent will accept, from one declaration.
 *
 * `run` receives the validated arguments and a context carrying the abort
 * signal, so a long call can be cancelled with the rest of the turn rather
 * than outliving it.
 */
export function defineTool({ name, description, input = {}, run }) {
  if (typeof name !== "string" || !NAME.test(name)) {
    throw new Error("defineTool: name must be 1-64 characters of letters, digits, underscore or hyphen");
  }
  if (typeof description !== "string" || description.trim().length < 10) {
    throw new Error("defineTool: a description the model can act on is required — it is how the tool gets chosen");
  }
  if (typeof run !== "function") throw new Error("defineTool: run must be a function");

  for (const [field, declaration] of Object.entries(input)) {
    if (!declaration?.kind) throw new Error(`defineTool: ${field} must be declared with str(), int(), num(), bool() or list()`);
  }

  const parameters = toSchema(input);
  const names = new Set(Object.keys(input));

  /** Why these arguments are unacceptable, or null. */
  function validationIssue(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) return "expected an object of arguments";
    for (const given of Object.keys(args)) {
      if (!names.has(given)) return `${given} is not an argument this tool takes`;
    }
    for (const [field, declaration] of Object.entries(input)) {
      const problem = checkField(field, declaration, args[field]);
      if (problem) return problem;
    }
    return null;
  }

  return {
    name,
    description,
    parameters,
    validationIssue,
    validate(args) { return validationIssue(args) === null; },
    async execute(args, context = {}) {
      context.signal?.throwIfAborted();
      return run(args, context);
    },
  };
}
