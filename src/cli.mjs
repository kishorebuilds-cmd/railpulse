import { loadConfig } from './config.mjs';
import { runTrainWorkflow } from './workflow.mjs';

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      parsed[key] = next;
      i += 1;
    } else {
      parsed[key] = true;
    }
  }
  return parsed;
}

const args = parseArgs(process.argv.slice(2));
const config = loadConfig();

const input = {
  trainNo: args.train || args.trainNo || '17230',
  startDay: args.startDay || '1',
  fromStationCode: args.from || args.fromStationCode || '',
  toStationCode: args.to || args.toStationCode || '',
  date: args.date || (args.from && args.to ? new Date().toISOString().slice(0, 10) : ''),
  classType: args.class || args.classType || '3A',
  quota: args.quota || 'GN',
  emailTo: args.email || args.emailTo || '',
  forceMock: Boolean(args.mock),
};

try {
  const result = await runTrainWorkflow(input, config);
  console.log('\n=== Indian Railways Workflow Completed ===');
  console.log(`Train: ${result.params.trainNo} | Railway mode: ${result.steps.railway.mode} | Groq mode: ${result.steps.groq.mode} | Email mode: ${result.steps.email.mode}`);
  console.log('\n--- AI Summary ---\n');
  console.log(result.steps.groq.summary);
  console.log('\n--- Email Output ---\n');
  console.log(`Subject: ${result.steps.email.subject}`);
  console.log(`To: ${result.steps.email.to}`);
  if (result.steps.email.previewFile) {
    console.log(`Preview saved to: ${result.steps.email.previewFile}`);
  }
  console.log(`\nDone in ${result.timingsMs.total}ms.`);
} catch (err) {
  console.error('Workflow failed:', err.message);
  process.exitCode = 1;
}
