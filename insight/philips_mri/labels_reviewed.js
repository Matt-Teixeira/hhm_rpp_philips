"use strict";
// Reviewed wording for Philips MRI severity dims (insight.philips_mri_families.label; Q5, as Philips CV Q35).
// Empty in v1: every label is the bare family (allow_families.js: masked, cross-site reviewed). An entry is added
// only by a reviewed edit: dim_key ('<subsystem>|<family>') -> label, wording written by a person, never row text.
const LABELS = Object.freeze(new Map([]));
module.exports = { LABELS };
