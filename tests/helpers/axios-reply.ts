import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios';

/** A 200 axios adapter reply (error replies stay hand-written). Adapters read only `data`/`status`, but the
 * response type (and error handling) needs the whole shape, so tests should not
 * hand-write it. */
export function axiosReply(config: InternalAxiosRequestConfig, data: unknown): AxiosResponse {
  return { data, status: 200, statusText: 'OK', headers: {}, config };
}
