import { createDemo } from './api.js';
import './style.css';

export { ApiError, fileData, download } from '../web/client.js';
export const playground = true;
export const { request, readEvents } = createDemo();
