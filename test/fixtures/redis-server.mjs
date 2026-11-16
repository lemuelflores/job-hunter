import { createServer } from 'node:net';

function parseCommand(buffer) {
  const header = /^\*(\d+)\r\n/.exec(buffer);
  if (!header) return null;
  let offset = header[0].length;
  const args = [];
  for (let i = 0; i < Number(header[1]); i++) {
    const length = /^\$(\d+)\r\n/.exec(buffer.slice(offset));
    if (!length) return null;
    offset += length[0].length;
    const end = offset + Number(length[1]);
    if (buffer.length < end + 2) return null;
    args.push(buffer.slice(offset, end));
    offset = end + 2;
  }
  return { args, offset };
}

function reply(available, args) {
  if (!available) return '-ERR unavailable\r\n';
  const command = args[0].toUpperCase();
  if (
    (command === 'EVAL' || command === 'EVALSHA') &&
    args[2] === '1' &&
    args.at(-1) === 'wait'
  )
    return '*1\r\n:0\r\n';
  return command === 'PING' ? '+PONG\r\n' : '+OK\r\n';
}

export async function redisServer(t) {
  let available = true;
  const server = createServer((socket) => {
    let buffer = '';
    socket.on('error', () => socket.destroy());
    socket.on('data', (data) => {
      buffer += data.toString();
      while (buffer.startsWith('*')) {
        const command = parseCommand(buffer);
        if (!command) return;
        buffer = buffer.slice(command.offset);
        socket.write(reply(available, command.args));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `redis://127.0.0.1:${server.address().port}`,
    setAvailable(value) {
      available = value;
    },
  };
}
