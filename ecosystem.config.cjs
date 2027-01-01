/**
 * PM2 process definition for running Engram in the background.
 *
 * Usage:
 *   pnpm --filter @engram-ai-memory/server... build
 *   pm2 start ecosystem.config.cjs
 *   pm2 logs engram
 *   pm2 stop engram
 *
 * Set HOST, PORT and ENGRAM_DB_PATH in the shell (see docs/CONFIGURATION.md).
 */
module.exports = {
  apps: [
    {
      name: 'engram',
      cwd: __dirname,
      script: 'apps/server/dist/index.js',
      instances: 1,
      exec_mode: 'fork',
      watch: false,
      max_memory_restart: '1500M',
      env: {
        NODE_ENV: 'production',
        ENGRAM_DB_PATH: process.env.ENGRAM_DB_PATH || require('path').join(require('os').homedir(), '.engram', 'engram.db'),
      },
    },
  ],
};
