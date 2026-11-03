import { isAlias, isCollection, isMap, isPair, isScalar, parseDocument, visit } from "yaml";

/** Read data-only YAML 1.2. Never resolve application tags or expand aliases.
 * Reject ambiguous/non-JSON values before existing agent JSON Schema validation.
 * Catch every parser/conversion error, including stack overflow errors, at this
 * boundary so malformed configuration cannot escape as an unhandled exception.
 */
export function parseAgentYAML(text: string, filename: string): unknown {
  try {
    const document = parseDocument(text, {
      version: "1.2", schema: "core", customTags: [], resolveKnownTags: false,
      merge: false, strict: true, uniqueKeys: true,
      // Do not coerce numeric/boolean keys into strings; reject them below.
      stringKeys: false,
    });
    const problem = document.errors[0] ?? document.warnings[0];
    if (problem) throw problem;
    if (document.directives?.yaml.explicit) throw new Error("YAML version directives are not allowed");
    if (!isMap(document.contents)) throw new Error("Agent definition must be a mapping");
    visit(document, (_key, node, path) => {
      if (path.length > 64) throw new Error("YAML nesting is too deep");
      if (isAlias(node)) throw new Error("YAML aliases are not allowed");
      if (isScalar(node) || isCollection(node)) {
        if (node.tag) throw new Error("Explicit YAML tags are not allowed");
        if (node.anchor) throw new Error("YAML anchors are not allowed");
      }
      if (isPair(node)) {
        if (!isScalar(node.key) || typeof node.key.value !== "string") {
          throw new Error("Mapping keys must be strings");
        }
        if (["<<", "__proto__", "prototype", "constructor"].includes(node.key.value)) {
          throw new Error(`Forbidden mapping key: ${node.key.value}`);
        }
      }
      if (isScalar(node) && typeof node.value === "number" && !Number.isFinite(node.value)) {
        throw new Error("Non-finite numbers are not allowed");
      }
    });
    return document.toJS({ maxAliasCount: 0 });
  } catch (error) {
    throw new Error(`${filename}: invalid agent YAML: ${error instanceof Error ? error.message : "parse failed"}`);
  }
}
