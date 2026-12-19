import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    rollupOptions: {
      onwarn(message, warn) {
        // This is a client-only SPA. TanStack also ships directives for React Server Components.
        if (
          message.code === 'MODULE_LEVEL_DIRECTIVE' &&
          message.message.includes('"use client"') &&
          message.id?.includes('/node_modules/')
        )
          return;
        warn(message);
      },
    },
  },
});
