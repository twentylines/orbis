import { client } from './api-client/client.gen';
import { TranslatableError } from './types/error.types';

client.interceptors.request.use((request) => {
  if (request.method === 'GET' && new URL(request.url).pathname === '/api/apps/installed') {
    request.headers.set('X-Orbis-Context', 'desktop');
  }
  return request;
});

client.interceptors.response.use(async (response) => {
  if (response.status >= 400) {
    const data = await response.json();
    throw new TranslatableError(data.message, data.intlParams ?? {});
  }

  return response;
});

client.setConfig({
  credentials: 'include',
  throwOnError: true,
});
