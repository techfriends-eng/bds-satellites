// stdin и stdout в сокет стенда и обратно: node client.mjs /run/bds-sat-<site>-stand.sock (ops/sat-remote.sh).
import { connect } from "node:net";

const socket = connect({ path: process.argv[2], allowHalfOpen: true });
socket.on("error", (err) => {
  console.error(err.message);
  process.exitCode = 1;
});
process.stdin.pipe(socket);
socket.pipe(process.stdout);
