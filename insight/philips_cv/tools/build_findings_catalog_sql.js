#!/usr/bin/env node
"use strict";
// Prints the INSERT of the 8 pcv_* insight.finding_catalog rows for the CV-4 migration in hhm_rpp_ge (Q82), from
// ../findings/rules.js. The migration holds the printed text verbatim; findings.test.js checks they agree.
//   node insight/philips_cv/tools/build_findings_catalog_sql.js
const { pcv_catalog_rows } = require("../findings/rules");

const q = (v) => (typeof v === "string" ? `'${v.replace(/'/g, "''")}'` : String(v));
function catalog_insert(rows = pcv_catalog_rows()) {
  const cols = ["finding_key", "label", "description", "category", "default_severity", "rule_version", "customer_visible"];
  return `INSERT INTO insight.finding_catalog (${cols.join(", ")}) VALUES\n`
    + rows.map((r) => `  (${cols.map((c) => q(r[c])).join(", ")})`).join(",\n") + ";";
}

if (require.main === module) console.log(catalog_insert());
module.exports = { catalog_insert };
