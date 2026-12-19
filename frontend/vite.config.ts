import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      onwarn(message, warn) {
        // Приложение работает в браузере. Директивы TanStack для серверных компонентов React здесь не нужны.
        if (
          message.code === 'MODULE_LEVEL_DIRECTIVE' &&
          message.message.includes('"use client"') &&
          message.id?.includes('/node_modules/')
        ) {
          return;
        }

        warn(message);
      },
    },
  },
});
