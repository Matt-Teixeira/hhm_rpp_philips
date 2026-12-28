const util = require("util");
const execFile = util.promisify(require("node:child_process").execFile);

// read/sh/get_monitor_delta.sh (Codex MRI-1-2 P2.10):
//   -> { found: true, data }   the anchor was found; data = the lines after it ('' = nothing new)
//   -> { found: false }        the anchor is not in the file (exit 3)
//   throws                     anything else (unreadable file, exec failure): never mistaken for "nothing new"
async function exec_monitor_delta(jobId, exec_path, args) {
  const execOptions = {
    maxBuffer: 1024 * 1024 * 500,
  };
  try {
    const { stdout } = await execFile(exec_path, args, execOptions);
    return { found: true, data: stdout };
  } catch (error) {
    if (error && error.code === 3) return { found: false };
    throw error;
  }
}

module.exports = exec_monitor_delta;
