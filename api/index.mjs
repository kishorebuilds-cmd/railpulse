import { loadConfig } from '../src/config.mjs';
import { createAppServer } from '../src/server.mjs';

const config = loadConfig();
const server = createAppServer(config);

export default function handler(req, res) {
  server.emit('request', req, res);
}
