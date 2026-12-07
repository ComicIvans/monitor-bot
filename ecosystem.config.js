module.exports = {
  apps: [
    {
      name: "monitor-bot",
      script: "index.js",
      cwd: __dirname,
      instances: 1,
      exec_mode: "fork",
      watch: false,
      max_memory_restart: "100M",
      // Reinicios con espera creciente si el proceso cae (p. ej. configuración inválida).
      exp_backoff_restart_delay: 1000,
      // El bot espera hasta 5 s a que termine el ciclo en curso antes de salir.
      kill_timeout: 8000,
      // Los logs ya llevan fecha y hora.
      out_file: "./logs/out.log",
      error_file: "./logs/error.log",
      merge_logs: true,
      env: {
        NODE_ENV: "production",
      },
    },
  ],
};
