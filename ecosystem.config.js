// PM2 process file — keeps the gateway running and restarts it on crash/reboot.
//   npm install -g pm2
//   pm2 start ecosystem.config.js
//   pm2 save && pm2 startup
module.exports = {
    apps: [
        {
            name: 'whatsapp-gateway',
            script: 'server.js',
            instances: 1,
            exec_mode: 'fork',
            autorestart: true,
            max_memory_restart: '500M',
            watch: false,
            env: {
                NODE_ENV: 'production',
            },
        },
    ],
};
