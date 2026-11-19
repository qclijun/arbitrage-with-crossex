import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';

/** A successful axios adapter reply. Adapters read only `data`/`status`, but the
 * response type (and error handling) needs the whole shape, so tests should not
 * hand-write it. */
export function axiosReply(config: InternalAxiosRequestConfig, data: unknown, status = 200): AxiosResponse {
  return { data, status, statusText: 'OK', headers: {}, config };
}
