"use strict";

/**
 * ESLint rule: disallow interpolated values (${...}) inside SQL query strings.
 *
 * SQL must be built with parameterized queries ($1, $2, ...) and bound values,
 * never by concatenating raw values into the query string. This rule flags any
 * template literal that contains SQL keywords and an interpolation expression.
 */

const SQL_KEYWORDS = [
  "SELECT",
  "INSERT",
  "UPDATE",
  "DELETE",
  "FROM",
  "WHERE",
  "INTO",
  "SET",
  "VALUES",
];

function containsSqlKeyword(node) {
  const text = node.raw || "";
  const upper = text.toUpperCase();
  return SQL_KEYWORDS.some((kw) => upper.includes(kw));
}

module.exports = {
  meta: {
    type: "problem",
    docs: {
      description:
        "disallow interpolated values inside SQL query strings (SQL injection)",
      category: "Best Practices",
      recommended: true,
    },
    fixable: null,
    schema: [],
    messages: {
      noSqlInterpolation:
        "Possible SQL injection: do not interpolate values into SQL query strings. Use parameterized queries ($1, $2, ...) with bound values instead.",
    },
  },
  create(context) {
    return {
      TemplateLiteral(node) {
        if (!containsSqlKeyword(node)) return;
        const hasInterpolation = node.expressions.some(
          (expr) => expr.type !== "TemplateElement",
        );
        if (hasInterpolation) {
          context.report({
            node,
            messageId: "noSqlInterpolation",
          });
        }
      },
    };
  },
};
