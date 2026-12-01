// PM2 process for the HireAI API (DEPLOY_MODE=pm2; see deploy/pm2/README.md).
// The API reads its settings from /srv/hireai/.env itself, so no secrets are
// written here or into PM2's saved process list.
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const nodeBin = process.env.HIREAI_NODE_BIN;

module.exports = {
  apps: [
    {
      name: 'hireai-api',
      cwd: root,
      script: 'dist/src/main.js',
      // A dedicated Node.js 24 when the server's default node is another version.
      ...(nodeBin ? { interpreter: path.join(nodeBin, 'node') } : {}),
      // Exactly one process: live AI calls, call dispatch and their WebSockets
      // keep state in memory. Never use cluster mode or more instances.
      exec_mode: 'fork',
      instances: 1,
      env: { NODE_ENV: 'production' },
      max_memory_restart: '768M',
      // Lets in-flight requests and calls finish on restart.
      kill_timeout: 15000,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 5000,
      time: true,
      out_file: path.join(root, 'var', 'log', 'api.log'),
      error_file: path.join(root, 'var', 'log', 'api-error.log'),
      merge_logs: true,
    },
  ],
};
