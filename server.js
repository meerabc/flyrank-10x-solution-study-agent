const app = require('./src/app');
const { sweepOrphanedProcessing } = require('./src/models/material.model');

const PORT = process.env.PORT || 3000;

// Background jobs run in process, so they die with the server. Any row still
// marked 'processing' at startup is therefore an orphan from a previous run.
const swept = sweepOrphanedProcessing();
if (swept > 0) {
  console.log(`Marked ${swept} orphaned 'processing' material(s) as failed. Re-upload them to retry.`);
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});