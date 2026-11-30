const db = require('../config/db');

// Replaces all chunks of a material for one strategy in a single transaction,
// so a re-index never leaves a mix of old and new chunks behind.
const replaceChunksTx = db.transaction((materialId, strategy, chunks) => {
  db.prepare('DELETE FROM chunks WHERE material_id = ? AND strategy = ?').run(materialId, strategy);
  const stmt = db.prepare('INSERT INTO chunks (material_id, strategy, location, text) VALUES (?, ?, ?, ?)');
  for (const c of chunks) stmt.run(materialId, strategy, c.location, c.text);
});

function replaceChunks(materialId, strategy, chunks) {
  return replaceChunksTx(materialId, strategy, chunks);
}

function hasChunks(materialId, strategy) {
  return !!db
    .prepare('SELECT 1 FROM chunks WHERE material_id = ? AND strategy = ? LIMIT 1')
    .get(materialId, strategy);
}

function getChunks(materialId, strategy) {
  return db
    .prepare('SELECT id, location, text, embedding FROM chunks WHERE material_id = ? AND strategy = ? ORDER BY id')
    .all(materialId, strategy);
}

function saveEmbedding(chunkId, vector) {
  // Copy the exact vector bytes into a standalone buffer before storing.
  const buffer = Buffer.from(new Float32Array(vector).buffer);
  db.prepare('UPDATE chunks SET embedding = ? WHERE id = ?').run(buffer, chunkId);
}

function bytesToVector(buffer) {
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
}

function deleteChunksForMaterial(materialId) {
  db.prepare('DELETE FROM chunks WHERE material_id = ?').run(materialId);
}

module.exports = { replaceChunks, hasChunks, getChunks, saveEmbedding, bytesToVector, deleteChunksForMaterial };
