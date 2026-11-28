const db = require('../config/db');

function findByHash(userId, fileHash) {
  return db.prepare('SELECT * FROM materials WHERE user_id = ? AND file_hash = ?').get(userId, fileHash);
}

function createMaterial({ userId, fileName, fileHash, fileType }) {
  const stmt = db.prepare(`
    INSERT INTO materials (user_id, file_name, file_hash, file_type, status)
    VALUES (?, ?, ?, ?, 'pending')
  `);
  const result = stmt.run(userId, fileName, fileHash, fileType);
  return result.lastInsertRowid;
}

function getMaterialById(id, userId) {
  return db.prepare('SELECT * FROM materials WHERE id = ? AND user_id = ?').get(id, userId);
}

function updateStatus(id, status) {
  db.prepare('UPDATE materials SET status = ? WHERE id = ?').run(status, id);
}

function resetForReprocessing(id, { fileName, fileType }) {
  db.prepare(`
    UPDATE materials
    SET file_name = ?, file_type = ?, status = 'processing', units_done = 0, units_total = NULL
    WHERE id = ?
  `).run(fileName, fileType, id);
}

function updateProgress(id, { unitsDone, unitsTotal }) {
  db.prepare('UPDATE materials SET units_done = ?, units_total = ? WHERE id = ?')
    .run(unitsDone, unitsTotal, id);
}

/**
 * Deletes all concepts, questions and answer history belonging to a material.
 * Used when reprocessing a previously failed run, so partial results of the
 * failed attempt are never mixed with the new ones. Deletion order respects
 * the foreign keys: answer_history -> questions -> concepts.
 */
const deleteContentTx = db.transaction((materialId) => {
  db.prepare(`
    DELETE FROM answer_history
    WHERE question_id IN (
      SELECT q.id FROM questions q JOIN concepts c ON q.concept_id = c.id
      WHERE c.material_id = ?
    )
  `).run(materialId);
  db.prepare(`
    DELETE FROM questions
    WHERE concept_id IN (SELECT id FROM concepts WHERE material_id = ?)
  `).run(materialId);
  db.prepare('DELETE FROM concepts WHERE material_id = ?').run(materialId);
});

function deleteMaterialContent(materialId) {
  deleteContentTx(materialId);
}

/**
 * In-process background jobs do not survive a server restart, so any row
 * still marked 'processing' at startup is an orphan from a previous run.
 * Returns the number of rows swept.
 */
function sweepOrphanedProcessing() {
  const result = db.prepare("UPDATE materials SET status = 'failed' WHERE status = 'processing'").run();
  return result.changes;
}

module.exports = {
  findByHash,
  createMaterial,
  getMaterialById,
  updateStatus,
  resetForReprocessing,
  updateProgress,
  deleteMaterialContent,
  sweepOrphanedProcessing,
};