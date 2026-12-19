import { createApi } from './app.ts';

const api = createApi();
const url = await api.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) });
console.log('Schedule API', url);
