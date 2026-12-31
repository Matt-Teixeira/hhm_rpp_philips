const phil_mri_monitor_jsonb = require("../insert_jsonb_data");
const phil_mri_monitor_display = require("../insert_display_data");
const {
  update_jsonb_state
} = require("../../../../util/phil_mri_monitor_helpers");
const [addLogEvent] = require("../../../../utils/logger/log");
const safe_error = require("../../../../util/safe_error");
const {
  type: { I, W, E },
  tag: { cal, cat, det }
} = require("../../../../utils/logger/enums");

async function type_1(System, directory) {
  let note = {
    job_id: System.job_id,
    sme: System.sme
  };

  try {
    await addLogEvent(I, System.run_log, "type_1", cal, note, null);

    const [json_data, date, redis_cache] = await phil_mri_monitor_jsonb(
      System,
      directory
    );

    if (json_data) {
      // Find index of monitoring object within config data
      /* let monitoring_index;
      for (let i = 0; i < System.sysConfigData.monitoring_config.length; i++) {
        let key = Object.keys(System.sysConfigData.monitoring_config[i]);
        if (key[0] === "monitoring") monitoring_index = i;
      } */

      let successful_agg = await phil_mri_monitor_display(
        System.job_id,
        System.sysConfigData.id,
        System.sysConfigData.modality,
        System.sysConfigData.monitoring_config, // System.sysConfigData.hhm_file_config[monitoring_index].monitoring,
        json_data,
        date,
        System.run_log,
        System.sysConfigData.time_zone_id
      );

      if (successful_agg) {
        // The JSON row is marked processed BEFORE any checkpoint (Codex MRI round 7 P2-4): a failure here throws, no
        // checkpoint is written, and the next capture re-reads (a duplicate row, not a capture left unprocessed behind
        // an advanced cache).
        await update_jsonb_state(System.run_log, System.sysConfigData.id, [date]);
        // conditional on the pair each read must replace (Codex MRI round 6 P2-3, P2-5); a checkpoint not written
        // leaves the previous one, and the next capture re-reads (duplicates, never a skip)
        for (const c of redis_cache) {
          const r = await System.update_redis_monitor_line(c.file_name, c.line, c.pos, c.start, c.expect, c.prefix, c.tail);
          if (r !== "ok") {
            await addLogEvent(W, System.run_log, "type_1", det,
              { ...note, file: c.file_name, result: r, message: "Monitor checkpoint not written: the next capture re-reads" }, null);
          }
        }
      }
    }
  } catch (error) {
    // safe_error only (Codex MRI round 4 P1.1): an error here can carry device text
    await addLogEvent(I, System.run_log, "type_1", cat, note, safe_error(error, "type_1"));
  }
}

module.exports = type_1;
