/* REYZ Inc. — LINE 受け口 Worker の入口。本体と契約の説明は lib.js、手順は README.md */
import { handle } from './lib.js';

export default {
  async fetch(request, env, ctx) {
    return handle(request, env, { fetch: (...a) => fetch(...a), now: () => Date.now(), waitUntil: (p) => ctx.waitUntil(p) });
  }
};
