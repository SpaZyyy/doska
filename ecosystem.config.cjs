module.exports = {
  apps: [
    {
      name: 'koddoska-platform',
      script: 'npx',
      args: 'tsx server.ts',
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
      },
      max_memory_restart: '512M',
      restart_delay: 2000,
    },
  ],
};
