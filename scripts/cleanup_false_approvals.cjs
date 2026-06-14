const { DatabaseSync } = require("node:sqlite");

const db = new DatabaseSync("/data/codexremote.db");
const before = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
db.exec(`
  DELETE FROM approvals
  WHERE status = 'pending'
    AND event_id IN (SELECT id FROM events WHERE hook_name = 'PreToolUse');
  UPDATE events SET requires_decision = 0 WHERE hook_name = 'PreToolUse';
`);
const after = db.prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'").get().n;
console.log(JSON.stringify({ before, after }));
db.close();
